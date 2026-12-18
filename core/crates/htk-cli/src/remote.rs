//! Remote companion listener: TLS gRPC, device tokens and pairing claims.
//!
//! The local control plane keeps its plaintext transport and single bearer
//! token. The optional remote listener is a separate, TLS-only gRPC server
//! exposed on the LAN. It serves:
//!
//! - `PairingService.ClaimPairing` (the only unauthenticated remote RPC, guarded
//!   by the one-time pairing code), plus explicitly rejected management RPCs.
//! - the read-only/control subset a companion needs: status, sessions,
//!   exchanges, full-text search, event streaming, blobs, HAR export, pause
//!   and resume.
//!
//! Every other remote RPC requires `authorization: Bearer <device token>`.
//! Administrative/destructive RPCs and pairing management stay local.

use std::{
    net::SocketAddr,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use htk_core::{offer_host, ClaimError, DeviceInfo, DeviceStore, PairingSessions, RemoteIdentity};
use htk_proto::v1::{
    capture_service_server::{CaptureService, CaptureServiceServer},
    pairing_service_server::{PairingService, PairingServiceServer},
    ApiCollectionDocument, ApiCollectionList, ApiDocumentId, ApiHistoryRequest, ApiHistoryResponse,
    ApiSendRequest, ApiSendResponse, ApiStreamEvent, BeginPairingRequest, BlobChunk, CaCertificate,
    CaptureEvent, ClaimPairingRequest, DaemonStatus, DeleteSessionRequest, Empty,
    ExportSessionRequest, ExportSessionResponse, GetBlobRangeRequest, GetRulesRequest,
    GetSettingsRequest, GetSseEventsRequest, GetSseEventsResponse, ImportHarRequest,
    ListPausedRequest, ListPausedResponse, ListSessionsRequest, ListSessionsResponse,
    PairedDeviceList, PairingOffer, PairingResult, RemoteAccessRequest, RemoteStatus,
    RenameSessionRequest, ReplayExchangeRequest, ReplayResult, ResolvePausedRequest,
    RevokeDeviceRequest, RulesDocument, SearchExchangesRequest, SearchExchangesResponse,
    SendWebSocketFrameRequest, SendWebSocketFrameResponse, SendWebSocketFramesRequest,
    SendWebSocketFramesResponse, SessionControlRequest, SessionExchangesRequest,
    SessionExchangesResponse, SetRulesRequest, SetSettingsRequest, SettingsDocument,
    StartSessionRequest, StopSessionRequest, StreamEventsRequest, TunnelData, UpdateFilterRequest,
    WebSocketFramesRequest, WebSocketFramesResponse,
};
use tokio::{
    net::TcpListener,
    sync::{oneshot, watch, Mutex as AsyncMutex},
    task::JoinHandle,
};
use tokio_stream::{wrappers::TcpListenerStream, Stream, StreamExt};
use tonic::{
    transport::{server::ServerTlsConfig, Identity, Server},
    Request, Response, Status,
};

use crate::daemon::Daemon;

/// Inserted into a request's extensions only after a device token has been
/// verified. `Daemon::authorize` trusts this marker instead of the local
/// bearer token; clients can never set extensions themselves.
#[derive(Clone, Debug)]
pub(crate) struct RemoteAuthenticated;

/// The authenticated device behind a remote request, inserted only after token
/// verification. Tunnel concurrency is scoped by this id.
#[derive(Clone, Debug)]
pub(crate) struct RemoteDevice {
    pub id: String,
}

/// Shared pairing/remote state. Lives on `Daemon` for the local management
/// RPCs and is cloned into the remote services.
#[derive(Clone)]
pub struct PairingState {
    pub devices: Arc<DeviceStore>,
    pub sessions: Arc<PairingSessions>,
    pub remote: Arc<RemoteControl>,
}

impl PairingState {
    pub fn new(
        devices_file: PathBuf,
        remote_dir: PathBuf,
        listen: SocketAddr,
        remote_host: Option<String>,
        sessions: PairingSessions,
    ) -> anyhow::Result<Self> {
        let devices = Arc::new(DeviceStore::open(&devices_file)?);
        let identity = Arc::new(RemoteIdentity::load_or_create(&remote_dir)?);
        let remote = Arc::new(RemoteControl::new(
            identity,
            Arc::clone(&devices),
            Arc::new(sessions),
            listen,
            remote_host,
        ));
        Ok(Self {
            devices,
            sessions: Arc::clone(&remote.sessions),
            remote,
        })
    }
}

struct Running {
    shutdown: Option<oneshot::Sender<()>>,
    /// Flipped before shutdown so long-lived event streams end promptly;
    /// otherwise tonic's graceful shutdown waits for them forever.
    streams: watch::Sender<bool>,
    task: JoinHandle<()>,
    actual: SocketAddr,
}

struct RemoteState {
    configured_listen: SocketAddr,
    running: Option<Running>,
    error: String,
}

/// Owns the listener lifecycle. `SetRemoteAccess` calls [`set_enabled`], which
/// binds, starts and can stop the server at runtime. The server holds an `Arc`
/// of the daemon, so this type keeps only a `Weak` back-reference.
pub struct RemoteControl {
    identity: Arc<RemoteIdentity>,
    devices: Arc<DeviceStore>,
    sessions: Arc<PairingSessions>,
    remote_host: Option<String>,
    daemon: Mutex<Weak<Daemon>>,
    state: Arc<AsyncMutex<RemoteState>>,
}

impl RemoteControl {
    pub fn new(
        identity: Arc<RemoteIdentity>,
        devices: Arc<DeviceStore>,
        sessions: Arc<PairingSessions>,
        configured_listen: SocketAddr,
        remote_host: Option<String>,
    ) -> Self {
        Self {
            identity,
            devices,
            sessions,
            remote_host: remote_host.filter(|host| !host.trim().is_empty()),
            daemon: Mutex::new(Weak::new()),
            state: Arc::new(AsyncMutex::new(RemoteState {
                configured_listen,
                running: None,
                error: String::new(),
            })),
        }
    }

    pub fn attach_daemon(&self, daemon: Weak<Daemon>) {
        *self.daemon.lock().expect("remote daemon mutex") = daemon;
    }

    pub fn identity(&self) -> &Arc<RemoteIdentity> {
        &self.identity
    }

    /// Host and port the phone should dial, or `None` while disabled.
    ///
    /// The advertised host must be something the phone can actually reach.
    /// An explicit `--remote-host` wins (that is how loopback-only simulator
    /// setups opt in), unless it is an unspecified address such as `0.0.0.0`.
    /// Otherwise the listener's own bound address is used when it is specific,
    /// falling back to the primary LAN IPv4 (then loopback) for wildcard binds.
    pub async fn offer_address(&self) -> Option<(String, u32)> {
        let state = self.state.lock().await;
        let running = state.running.as_ref()?;
        Some((
            advertised_host(self.remote_host.as_deref(), running.actual),
            running.actual.port().into(),
        ))
    }

    /// Current status document. `enabled` reflects the listener, not the saved
    /// preference; a failed bind leaves it disabled with a message in `error`.
    pub async fn status(&self) -> RemoteStatus {
        let state = self.state.lock().await;
        let (enabled, listen) = match &state.running {
            Some(running) => (true, running.actual.to_string()),
            None => (false, state.configured_listen.to_string()),
        };
        RemoteStatus {
            enabled,
            listen,
            certificate_fingerprint: self.identity.fingerprint().to_vec(),
            certificate: self.identity.certificate_pem().as_bytes().to_vec(),
            paired_devices: self.devices.count().min(u32::MAX as usize) as u32,
            error: state.error.clone(),
        }
    }

    /// Start or stop the listener. A bind (or TLS) failure is reported in the
    /// returned status' `error` field and leaves the listener stopped.
    #[allow(clippy::result_large_err)] // tonic::Status is the RPC error type
    pub async fn set_enabled(
        &self,
        enabled: bool,
        listen: Option<SocketAddr>,
    ) -> Result<RemoteStatus, Status> {
        let mut state = self.state.lock().await;
        if let Some(listen) = listen {
            state.configured_listen = listen;
        }
        self.stop_locked(&mut state).await;
        state.error.clear();

        if !enabled {
            return Ok(status_locked(&self.identity, &self.devices, &state));
        }

        let Some(daemon) = self.daemon.lock().expect("remote daemon mutex").upgrade() else {
            state.error = "daemon is not ready to serve remote RPCs".to_string();
            return Ok(status_locked(&self.identity, &self.devices, &state));
        };

        let configured = state.configured_listen;
        let listener = match TcpListener::bind(configured).await {
            Ok(listener) => listener,
            Err(error) => {
                state.error = format!("bind {configured} failed: {error}");
                return Ok(status_locked(&self.identity, &self.devices, &state));
            }
        };
        let actual = match listener.local_addr() {
            Ok(addr) => addr,
            Err(error) => {
                state.error = format!("read listener address failed: {error}");
                return Ok(status_locked(&self.identity, &self.devices, &state));
            }
        };

        let tls = ServerTlsConfig::new().identity(Identity::from_pem(
            self.identity.certificate_pem(),
            self.identity.private_key_pem(),
        ));
        let facts = Arc::new(RemoteFacts {
            identity: Arc::clone(&self.identity),
            host: advertised_host(self.remote_host.as_deref(), actual),
            port: actual.port(),
        });
        let (streams_tx, streams_rx) = watch::channel(false);
        let capture = RemoteCapture {
            daemon: Arc::clone(&daemon),
            devices: Arc::clone(&self.devices),
            streams: streams_rx,
        };
        let pairing = RemotePairing {
            sessions: Arc::clone(&self.sessions),
            devices: Arc::clone(&self.devices),
            facts: Arc::clone(&facts),
        };

        let server = match Server::builder().tls_config(tls) {
            Ok(server) => server,
            Err(error) => {
                state.error = format!("build TLS configuration failed: {error}");
                return Ok(status_locked(&self.identity, &self.devices, &state));
            }
        };
        let mut server = server;
        let router = server
            .add_service(CaptureServiceServer::new(capture))
            .add_service(PairingServiceServer::new(pairing));
        let incoming = TcpListenerStream::new(listener);
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let state_handle = Arc::clone(&self.state);
        let task = tokio::spawn(async move {
            let result = router
                .serve_with_incoming_shutdown(incoming, async move {
                    let _ = shutdown_rx.await;
                })
                .await;
            if let Err(error) = result {
                let mut state = state_handle.lock().await;
                state.error = format!("remote listener stopped: {error}");
                state.running = None;
            }
        });

        state.running = Some(Running {
            shutdown: Some(shutdown_tx),
            streams: streams_tx,
            task,
            actual,
        });
        tracing::info!(%actual, "remote companion listener started");
        Ok(status_locked(&self.identity, &self.devices, &state))
    }

    async fn stop_locked(&self, state: &mut RemoteState) {
        let Some(mut running) = state.running.take() else {
            return;
        };
        // End live streams first: tonic's graceful shutdown only finishes once
        // every in-flight request completes, and event streams never do.
        let _ = running.streams.send(true);
        if let Some(shutdown) = running.shutdown.take() {
            let _ = shutdown.send(());
        }
        match tokio::time::timeout(Duration::from_secs(2), &mut running.task).await {
            Ok(_) => {}
            Err(_) => {
                tracing::warn!("remote listener did not stop promptly; aborting");
                running.task.abort();
            }
        }
    }

    pub async fn stop(&self) {
        let mut state = self.state.lock().await;
        self.stop_locked(&mut state).await;
    }
}

fn status_locked(
    identity: &RemoteIdentity,
    devices: &DeviceStore,
    state: &RemoteState,
) -> RemoteStatus {
    let (enabled, listen) = match &state.running {
        Some(running) => (true, running.actual.to_string()),
        None => (false, state.configured_listen.to_string()),
    };
    RemoteStatus {
        enabled,
        listen,
        certificate_fingerprint: identity.fingerprint().to_vec(),
        certificate: identity.certificate_pem().as_bytes().to_vec(),
        paired_devices: devices.count().min(u32::MAX as usize) as u32,
        error: state.error.clone(),
    }
}

/// True when [host] is a literal address that no peer can dial (wildcard,
/// broadcast or multicast). Names are always treated as dialable.
fn is_unreachable_literal(host: &str) -> bool {
    use std::net::IpAddr;
    match host.parse::<IpAddr>() {
        Ok(addr) => {
            addr.is_unspecified()
                || addr.is_multicast()
                || matches!(addr, IpAddr::V4(v4) if v4.is_broadcast())
        }
        Err(_) => false,
    }
}

/// Host to advertise in a pairing offer, given the optional override and the
/// address the listener is actually bound to.
fn advertised_host(override_host: Option<&str>, actual: SocketAddr) -> String {
    if let Some(host) = override_host.map(str::trim).filter(|host| !host.is_empty()) {
        if !is_unreachable_literal(host) {
            return host.to_string();
        }
    }
    if !actual.ip().is_unspecified() && !actual.ip().is_loopback() {
        return actual.ip().to_string();
    }
    if actual.ip().is_loopback() {
        // The listener only accepts loopback connections, so that is the only
        // honest address to advertise (simulator / port-forwarded setups).
        return actual.ip().to_string();
    }
    offer_host(None)
}

struct RemoteFacts {
    identity: Arc<RemoteIdentity>,
    host: String,
    port: u16,
}

struct RemoteCapture {
    daemon: Arc<Daemon>,
    devices: Arc<DeviceStore>,
    /// Fires when the listener stops so open event streams end instead of
    /// keeping the connection (and the shutdown) alive.
    streams: watch::Receiver<bool>,
}

impl RemoteCapture {
    #[allow(clippy::result_large_err)] // tonic::Status is the RPC error type
    fn authenticate<T>(&self, request: &mut Request<T>) -> Result<DeviceInfo, Status> {
        let presented = request
            .metadata()
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .ok_or_else(|| Status::unauthenticated("missing device token"))?;
        let device = self
            .devices
            .authenticate(presented)
            .map_err(|error| Status::internal(error.to_string()))?
            .ok_or_else(|| Status::unauthenticated("invalid or revoked device token"))?;
        request.extensions_mut().insert(RemoteAuthenticated);
        request.extensions_mut().insert(RemoteDevice {
            id: device.id.clone(),
        });
        Ok(device)
    }
}

fn remote_unavailable() -> Status {
    Status::unimplemented("not available over remote companion access")
}

#[tonic::async_trait]
impl CaptureService for RemoteCapture {
    type StreamEventsStream =
        Pin<Box<dyn Stream<Item = Result<CaptureEvent, Status>> + Send + 'static>>;
    type ProxyTunnelStream =
        Pin<Box<dyn Stream<Item = Result<TunnelData, Status>> + Send + 'static>>;
    type StreamApiRequestStream =
        Pin<Box<dyn Stream<Item = Result<ApiStreamEvent, Status>> + Send + 'static>>;
    type BidiApiRequestStream =
        Pin<Box<dyn Stream<Item = Result<ApiStreamEvent, Status>> + Send + 'static>>;

    async fn get_status(
        &self,
        mut request: Request<Empty>,
    ) -> Result<Response<DaemonStatus>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::get_status(&*self.daemon, request).await
    }

    async fn list_sessions(
        &self,
        mut request: Request<ListSessionsRequest>,
    ) -> Result<Response<ListSessionsResponse>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::list_sessions(&*self.daemon, request).await
    }

    async fn get_session_exchanges(
        &self,
        mut request: Request<SessionExchangesRequest>,
    ) -> Result<Response<SessionExchangesResponse>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::get_session_exchanges(&*self.daemon, request).await
    }

    async fn search_exchanges(
        &self,
        mut request: Request<SearchExchangesRequest>,
    ) -> Result<Response<SearchExchangesResponse>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::search_exchanges(&*self.daemon, request).await
    }

    async fn stream_events(
        &self,
        mut request: Request<StreamEventsRequest>,
    ) -> Result<Response<Self::StreamEventsStream>, Status> {
        self.authenticate(&mut request)?;
        let mut upstream = CaptureService::stream_events(&*self.daemon, request)
            .await?
            .into_inner();
        let mut shutdown = self.streams.clone();
        let stream = async_stream::stream! {
            loop {
                if *shutdown.borrow() {
                    break;
                }
                tokio::select! {
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() {
                            break;
                        }
                    }
                    item = upstream.next() => {
                        match item {
                            Some(item) => yield item,
                            None => break,
                        }
                    }
                }
            }
        };
        Ok(Response::new(Box::pin(stream)))
    }

    async fn get_blob_range(
        &self,
        mut request: Request<GetBlobRangeRequest>,
    ) -> Result<Response<BlobChunk>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::get_blob_range(&*self.daemon, request).await
    }

    async fn export_session(
        &self,
        mut request: Request<ExportSessionRequest>,
    ) -> Result<Response<ExportSessionResponse>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::export_session(&*self.daemon, request).await
    }

    async fn pause_session(
        &self,
        mut request: Request<SessionControlRequest>,
    ) -> Result<Response<htk_proto::v1::Session>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::pause_session(&*self.daemon, request).await
    }

    async fn resume_session(
        &self,
        mut request: Request<SessionControlRequest>,
    ) -> Result<Response<htk_proto::v1::Session>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::resume_session(&*self.daemon, request).await
    }

    // Destructive, administrative and desktop-only RPCs stay local. Returning
    // UNIMPLEMENTED (rather than silently succeeding) keeps the boundary
    // explicit for companion clients and audits.
    async fn start_session(
        &self,
        _request: Request<StartSessionRequest>,
    ) -> Result<Response<htk_proto::v1::Session>, Status> {
        Err(remote_unavailable())
    }
    async fn stop_session(
        &self,
        _request: Request<StopSessionRequest>,
    ) -> Result<Response<htk_proto::v1::Session>, Status> {
        Err(remote_unavailable())
    }
    async fn get_rules(
        &self,
        _request: Request<GetRulesRequest>,
    ) -> Result<Response<RulesDocument>, Status> {
        Err(remote_unavailable())
    }
    async fn set_rules(
        &self,
        _request: Request<SetRulesRequest>,
    ) -> Result<Response<RulesDocument>, Status> {
        Err(remote_unavailable())
    }
    async fn get_settings(
        &self,
        _request: Request<GetSettingsRequest>,
    ) -> Result<Response<SettingsDocument>, Status> {
        Err(remote_unavailable())
    }
    async fn set_settings(
        &self,
        _request: Request<SetSettingsRequest>,
    ) -> Result<Response<SettingsDocument>, Status> {
        Err(remote_unavailable())
    }
    async fn list_paused(
        &self,
        _request: Request<ListPausedRequest>,
    ) -> Result<Response<ListPausedResponse>, Status> {
        Err(remote_unavailable())
    }
    async fn resolve_paused(
        &self,
        _request: Request<ResolvePausedRequest>,
    ) -> Result<Response<Empty>, Status> {
        Err(remote_unavailable())
    }
    async fn get_web_socket_frames(
        &self,
        _request: Request<WebSocketFramesRequest>,
    ) -> Result<Response<WebSocketFramesResponse>, Status> {
        Err(remote_unavailable())
    }
    async fn send_web_socket_frame(
        &self,
        _request: Request<SendWebSocketFrameRequest>,
    ) -> Result<Response<SendWebSocketFrameResponse>, Status> {
        Err(remote_unavailable())
    }
    async fn send_web_socket_frames(
        &self,
        _request: Request<SendWebSocketFramesRequest>,
    ) -> Result<Response<SendWebSocketFramesResponse>, Status> {
        Err(remote_unavailable())
    }
    async fn get_sse_events(
        &self,
        _request: Request<GetSseEventsRequest>,
    ) -> Result<Response<GetSseEventsResponse>, Status> {
        Err(remote_unavailable())
    }
    async fn update_filter(
        &self,
        _request: Request<UpdateFilterRequest>,
    ) -> Result<Response<htk_proto::v1::Filter>, Status> {
        Err(remote_unavailable())
    }
    async fn replay_exchange(
        &self,
        _request: Request<ReplayExchangeRequest>,
    ) -> Result<Response<ReplayResult>, Status> {
        Err(remote_unavailable())
    }
    async fn import_har(
        &self,
        _request: Request<ImportHarRequest>,
    ) -> Result<Response<htk_proto::v1::Session>, Status> {
        Err(remote_unavailable())
    }
    async fn rename_session(
        &self,
        _request: Request<RenameSessionRequest>,
    ) -> Result<Response<htk_proto::v1::Session>, Status> {
        Err(remote_unavailable())
    }
    async fn delete_session(
        &self,
        _request: Request<DeleteSessionRequest>,
    ) -> Result<Response<Empty>, Status> {
        Err(remote_unavailable())
    }
    async fn send_api_request(
        &self,
        _request: Request<ApiSendRequest>,
    ) -> Result<Response<ApiSendResponse>, Status> {
        Err(remote_unavailable())
    }
    async fn stream_api_request(
        &self,
        _request: Request<ApiSendRequest>,
    ) -> Result<Response<Self::StreamApiRequestStream>, Status> {
        Err(remote_unavailable())
    }
    async fn bidi_api_request(
        &self,
        _request: Request<tonic::Streaming<htk_proto::v1::ApiStreamClientMessage>>,
    ) -> Result<Response<Self::BidiApiRequestStream>, Status> {
        Err(remote_unavailable())
    }
    async fn list_api_collections(
        &self,
        _request: Request<Empty>,
    ) -> Result<Response<ApiCollectionList>, Status> {
        Err(remote_unavailable())
    }
    async fn save_api_collection(
        &self,
        _request: Request<ApiCollectionDocument>,
    ) -> Result<Response<ApiCollectionDocument>, Status> {
        Err(remote_unavailable())
    }
    async fn delete_api_collection(
        &self,
        _request: Request<ApiDocumentId>,
    ) -> Result<Response<Empty>, Status> {
        Err(remote_unavailable())
    }
    async fn clear_api_cookies(
        &self,
        _request: Request<ApiDocumentId>,
    ) -> Result<Response<Empty>, Status> {
        Err(remote_unavailable())
    }
    async fn list_api_history(
        &self,
        _request: Request<ApiHistoryRequest>,
    ) -> Result<Response<ApiHistoryResponse>, Status> {
        Err(remote_unavailable())
    }
    async fn clear_api_history(&self, _request: Request<Empty>) -> Result<Response<Empty>, Status> {
        Err(remote_unavailable())
    }

    async fn proxy_tunnel(
        &self,
        mut request: Request<tonic::Streaming<TunnelData>>,
    ) -> Result<Response<Self::ProxyTunnelStream>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::proxy_tunnel(&*self.daemon, request).await
    }

    async fn get_ca_certificate(
        &self,
        mut request: Request<Empty>,
    ) -> Result<Response<CaCertificate>, Status> {
        self.authenticate(&mut request)?;
        CaptureService::get_ca_certificate(&*self.daemon, request).await
    }
}

struct RemotePairing {
    sessions: Arc<PairingSessions>,
    devices: Arc<DeviceStore>,
    facts: Arc<RemoteFacts>,
}

#[tonic::async_trait]
impl PairingService for RemotePairing {
    async fn begin_pairing(
        &self,
        _request: Request<BeginPairingRequest>,
    ) -> Result<Response<PairingOffer>, Status> {
        Err(Status::permission_denied(
            "pairing is initiated on the desktop's local control service",
        ))
    }

    async fn claim_pairing(
        &self,
        request: Request<ClaimPairingRequest>,
    ) -> Result<Response<PairingResult>, Status> {
        let request = request.into_inner();
        let grant = self
            .sessions
            .claim(&request.pairing_id, &request.code)
            .map_err(|error| match error {
                ClaimError::NotFound => Status::not_found("unknown or already-used pairing"),
                ClaimError::Expired => Status::deadline_exceeded("pairing code expired"),
                ClaimError::WrongCode => Status::unauthenticated("invalid pairing code"),
                ClaimError::TooManyAttempts => {
                    Status::resource_exhausted("too many pairing attempts; begin a new pairing")
                }
            })?;
        let (device, token) = self
            .devices
            .issue_token(&grant.device_name, &grant.device_kind)
            .map_err(|error| Status::internal(error.to_string()))?;
        Ok(Response::new(PairingResult {
            device_id: device.id,
            access_token: token,
            host: self.facts.host.clone(),
            port: self.facts.port as u32,
            host_certificate_fingerprint: self.facts.identity.fingerprint().to_vec(),
            host_certificate: self.facts.identity.certificate_der().to_vec(),
        }))
    }

    async fn revoke_device(
        &self,
        _request: Request<RevokeDeviceRequest>,
    ) -> Result<Response<Empty>, Status> {
        Err(Status::permission_denied(
            "device management is only available on the desktop",
        ))
    }

    async fn list_devices(
        &self,
        _request: Request<Empty>,
    ) -> Result<Response<PairedDeviceList>, Status> {
        Err(Status::permission_denied(
            "device management is only available on the desktop",
        ))
    }

    async fn get_remote_status(
        &self,
        _request: Request<Empty>,
    ) -> Result<Response<RemoteStatus>, Status> {
        Err(Status::permission_denied(
            "remote status is only available on the desktop",
        ))
    }

    async fn set_remote_access(
        &self,
        _request: Request<RemoteAccessRequest>,
    ) -> Result<Response<RemoteStatus>, Status> {
        Err(Status::permission_denied(
            "remote access is managed on the desktop",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn advertised_host_prefers_a_dialable_override() {
        let wildcard = SocketAddr::from((Ipv4Addr::UNSPECIFIED, 8091));
        assert_eq!(
            advertised_host(Some("192.168.1.20"), wildcard),
            "192.168.1.20"
        );
        assert_eq!(advertised_host(Some("mac.local"), wildcard), "mac.local");
        assert_eq!(
            advertised_host(Some("127.0.0.1"), wildcard),
            "127.0.0.1",
            "loopback stays available for simulator setups"
        );
    }

    #[test]
    fn advertised_host_ignores_wildcard_overrides_and_uses_the_bind_address() {
        let lan = SocketAddr::from((Ipv4Addr::new(192, 168, 1, 20), 8091));
        assert_eq!(advertised_host(Some("0.0.0.0"), lan), "192.168.1.20");
        assert_eq!(advertised_host(Some("::"), lan), "192.168.1.20");
        assert_eq!(
            advertised_host(Some("0.0.0.0"), wildcard()),
            offer_host(None)
        );
    }

    #[test]
    fn advertised_host_matches_a_loopback_listener() {
        let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 8091));
        assert_eq!(advertised_host(None, loopback), "127.0.0.1");
        let loopback6 = SocketAddr::from((Ipv6Addr::LOCALHOST, 8091));
        assert_eq!(advertised_host(None, loopback6), "::1");
    }

    fn wildcard() -> SocketAddr {
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 8091))
    }
}
