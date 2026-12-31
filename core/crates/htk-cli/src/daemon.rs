//! Phase 1 daemon: gRPC over a Unix domain socket (TCP fallback) with bearer
//! auth, server-side session/filter semantics, and a `htk tail` client.

use std::{
    collections::HashMap,
    future::Future,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use anyhow::{bail, Context, Result};
use bytes::Bytes;
use htk_core::{
    har, har_import, redact_api_url, redact_request_document, replay, ApiClient, ApiStore,
    CaptureBus, CollectionDocument, Exchange, FrameLimits, HistoryInsert, PairingSessions,
    ProxyConfig, RequestSpec, SessionRow, Store,
};
use htk_proto::v1::{
    capture_event,
    capture_service_client::CaptureServiceClient,
    capture_service_server::{CaptureService, CaptureServiceServer},
    pairing_service_server::{PairingService, PairingServiceServer},
    ApiCollectionDocument, ApiCollectionList, ApiDocumentId, ApiHistoryEntry, ApiHistoryRequest,
    ApiHistoryResponse, ApiSendRequest, ApiSendResponse, ApiStreamClientMessage, ApiStreamEvent,
    BeginPairingRequest, BlobChunk, CaCertificate, CaptureEvent, CaptureStats, ClaimPairingRequest,
    DaemonStatus, DeleteSessionRequest, Empty, ExchangeCompleted, ExchangeHeaders, ExchangeStarted,
    ExportFormat, ExportSessionRequest, ExportSessionResponse, Filter, GetBlobRangeRequest,
    GetRulesRequest, GetSettingsRequest, GetSseEventsRequest, GetSseEventsResponse,
    Header as ProtoHeader, ImportHarRequest, ListPausedRequest, ListPausedResponse,
    ListSessionsRequest, ListSessionsResponse, PairedDevice, PairedDeviceList, PairingOffer,
    PairingResult, PauseAction, PauseDirection, PausedRequest, RemoteAccessRequest, RemoteStatus,
    RenameSessionRequest, ReplayExchangeRequest, ReplayResult, ResolvePausedRequest,
    RevokeDeviceRequest, RulesDocument, SearchExchangesRequest, SearchExchangesResponse,
    SendWebSocketFrameRequest, SendWebSocketFrameResponse, SendWebSocketFramesRequest,
    SendWebSocketFramesResponse, Session, SessionControlRequest, SessionExchangesRequest,
    SessionExchangesResponse, SessionState, SetRulesRequest, SetSettingsRequest, SettingsDocument,
    SseEvent as ProtoSseEvent, StartSessionRequest, StopSessionRequest, StoredExchange,
    StreamEventsRequest, Timing, TunnelData, UpdateFilterRequest, WebSocketDirection,
    WebSocketFrame, WebSocketFramesRequest, WebSocketFramesResponse,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::{mpsc, OwnedSemaphorePermit, Semaphore},
};
use tokio_stream::{wrappers::ReceiverStream, Stream, StreamExt};
use tonic::{
    transport::{server::Router, Server},
    Request, Response, Status, Streaming,
};

use crate::{remote::PairingState, settings::SettingsStore};

/// Where the control plane listens. UDS on Unix; TCP exists for Windows and
/// for debugging with standard gRPC tools.
#[derive(Debug, Clone)]
pub enum Transport {
    Uds(PathBuf),
    Tcp(SocketAddr),
}

pub struct DaemonConfig {
    pub transport: Transport,
    pub proxy: SocketAddr,
    /// Direct UDP/QUIC endpoint for HTTP/3 clients; `None` disables it.
    pub h3_listen: Option<SocketAddr>,
    /// Query HTTPS/SVCB records to discover upstream HTTP/3.
    pub h3_svcb: bool,
    /// Allow 0-RTT for idempotent upstream HTTP/3 requests.
    pub h3_0rtt: bool,
    /// Advertise server push and capture pushed responses as child exchanges.
    pub h3_push: bool,
    pub ca_dir: PathBuf,
    pub capture: PathBuf,
    pub store_dir: PathBuf,
    pub token_file: PathBuf,
    /// Finished sessions to keep; `0` keeps every session.
    pub max_sessions: usize,
    /// Exchanges to keep per session; `0` keeps every exchange.
    pub max_session_exchanges: usize,
    /// Extra PEM roots trusted for upstream TLS.
    pub upstream_cas: Vec<PathBuf>,
    /// Interception rules file (JSON).
    pub rules: PathBuf,
    /// Persistent daemon settings (JSON), also exposed over Get/SetSettings.
    pub settings: PathBuf,
    /// How long a breakpoint waits for a client decision before continuing the
    /// exchange unchanged.
    pub pause_timeout_secs: u64,
    /// Largest response body buffered for a paused exchange.
    pub pause_body_limit_bytes: usize,
    /// Largest body buffered per exchange for rules and pauses.
    pub max_body_bytes: usize,
    /// WebSocket payload capture budgets (0 disables payload capture).
    pub frame_limits: FrameLimits,
    /// Start the remote TLS gRPC listener for companion devices.
    pub remote_access: bool,
    /// Address the remote listener binds.
    pub remote_listen: SocketAddr,
    /// Host/IP advertised to companions (empty = primary LAN IPv4).
    pub remote_host: Option<String>,
}

/// Replays are best-effort debugging calls; 30 s covers a slow origin without
/// hanging a CLI invocation forever.
const REPLAY_TIMEOUT: Duration = Duration::from_secs(30);

/// Largest HAR document accepted over `ImportHar`. Bodies inside are capped
/// separately by [`HAR_IMPORT_BODY_CAP`].
const MAX_HAR_IMPORT_BYTES: usize = 50 * 1024 * 1024;
/// Stored body cap for imported entries, matching live capture.
const HAR_IMPORT_BODY_CAP: usize = 1024 * 1024;

pub async fn run(config: DaemonConfig) -> Result<()> {
    config
        .frame_limits
        .validate()
        .context("invalid WebSocket payload budgets")?;
    anyhow::ensure!(
        config.pause_body_limit_bytes <= htk_core::pause::MAX_PAUSE_BODY_LIMIT,
        "pause-body-limit-bytes must be <= {} (got {})",
        htk_core::pause::MAX_PAUSE_BODY_LIMIT,
        config.pause_body_limit_bytes
    );
    let token = load_or_create_token(&config.token_file)?;
    let capture = CaptureBus::open_with_store_and_limits(
        &config.capture,
        &config.store_dir,
        config.frame_limits,
    )?;
    let store = Arc::new(Store::open(&config.store_dir)?);

    // Retention runs at startup and when a session stops, never during live
    // capture, so rows the UI is showing are not pulled from under it.
    match store.prune(config.max_sessions, config.max_session_exchanges) {
        Ok(report) => {
            if report.sessions_removed + report.exchanges_removed + report.blobs_removed > 0 {
                tracing::info!(
                    sessions = report.sessions_removed,
                    exchanges = report.exchanges_removed,
                    blobs = report.blobs_removed,
                    "retention pruned stored captures"
                );
            }
        }
        Err(error) => tracing::warn!(%error, "retention pass failed"),
    }

    let ca = Arc::new(htk_core::Ca::load_or_create(&config.ca_dir)?);
    let upstream_tls = if config.upstream_cas.is_empty() {
        None
    } else {
        let mut certificates = Vec::new();
        for path in &config.upstream_cas {
            certificates.extend(htk_core::ca::load_certificates(path)?);
        }
        Some(Arc::new(htk_core::ca::client_config_with_extra_roots(
            &certificates,
        )?))
    };
    let rules = Arc::new(htk_core::RuleStore::open(&config.rules)?);
    let settings = Arc::new(SettingsStore::open(&config.settings)?);
    let pause = Arc::new(htk_core::PauseStore::with_body_limit(
        Duration::from_secs(config.pause_timeout_secs),
        config.pause_body_limit_bytes,
    ));
    let pool = std::sync::Arc::new(htk_core::UpstreamPool::default());
    pool.h3().configure(htk_core::h3_upstream::H3Options {
        svcb: config.h3_svcb,
        zero_rtt: config.h3_0rtt,
        push: config.h3_push,
    });
    // API-client documents live beside the daemon settings (`~/.htk`).
    let api_root = config
        .settings
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let api = Arc::new(ApiStore::open(&api_root)?);
    let pairing = PairingState::new(
        api_root.join("devices.json"),
        api_root.join("remote"),
        config.remote_listen,
        config.remote_host.clone(),
        PairingSessions::new(),
    )
    .context("open companion pairing state")?;
    let api_client = ApiClient::new(Arc::clone(&pool), upstream_tls.clone()).with_cookie_jar(
        Arc::new(htk_core::CookieJar::open(api_root.join("api-cookies.json"))),
    );
    let proxy_config = ProxyConfig {
        listen: config.proxy,
        ca,
        capture: capture.clone(),
        timeout: Duration::from_secs(120),
        max_body_bytes: config.max_body_bytes,
        pool,
        upstream_tls,
        rules: Some(Arc::clone(&rules)),
        pause: Some(Arc::clone(&pause)),
    };

    // HTTP/3 is a direct UDP endpoint next to the TCP proxy: a system HTTP
    // proxy cannot carry QUIC. Bind before the status snapshot so the reported
    // address is real; a bind failure only disables h3, never the daemon.
    let h3_address = match config.h3_listen {
        Some(h3_listen) => match htk_core::h3_server::bind(&proxy_config, h3_listen) {
            Ok(endpoint) => {
                let local = endpoint.local_addr().unwrap_or(h3_listen);
                let h3_config = Arc::new(proxy_config.clone());
                tokio::spawn(async move {
                    if let Err(error) = htk_core::h3_server::serve(endpoint, h3_config).await {
                        tracing::warn!(%error, "HTTP/3 listener stopped");
                    }
                });
                Some(local)
            }
            Err(error) => {
                tracing::warn!(
                    addr = %h3_listen,
                    %error,
                    "HTTP/3 listener unavailable; continuing without it"
                );
                None
            }
        },
        None => None,
    };

    tokio::spawn(async move {
        if let Err(error) = htk_core::run(proxy_config).await {
            eprintln!("proxy stopped: {error:#}");
        }
    });

    wait_for_listener(config.proxy).await?;

    println!("HTK2 daemon");
    println!("  proxy:    http://{}", config.proxy);
    match h3_address {
        Some(addr) => println!(
            "  h3:       https://{addr} (direct QUIC endpoint; system proxies cannot route HTTP/3)"
        ),
        None => println!("  h3:       disabled"),
    }
    match &config.transport {
        Transport::Uds(path) => println!("  control:  unix://{}", path.display()),
        Transport::Tcp(addr) => println!("  control:  http://{addr}"),
    }
    println!(
        "  remote:   {} ({}; fingerprint {})",
        if config.remote_access { "on" } else { "off" },
        config.remote_listen,
        pairing.remote.identity().fingerprint_hex()
    );
    println!("  CA:       {}", config.ca_dir.join("ca.pem").display());
    println!("  capture:  {}", config.capture.display());
    println!("  store:    {}", config.store_dir.display());
    println!("  settings: {}", config.settings.display());
    println!("  token:    {}", config.token_file.display());
    println!(
        "  pause:    {} s breakpoint timeout",
        config.pause_timeout_secs
    );
    println!(
        "  pause buffer: {} B per response",
        config.pause_body_limit_bytes
    );
    println!(
        "  ws frames: {} B/frame, {} B/exchange payload budget{}",
        config.frame_limits.max_frame_payload,
        config.frame_limits.max_exchange_payload,
        if config.frame_limits.max_exchange_payload == 0 {
            " (payload capture off)"
        } else {
            ""
        }
    );
    println!();
    println!("Stream events with:");
    let tail_hint = match &config.transport {
        Transport::Uds(path) => format!("  htk tail --socket {}", path.display()),
        Transport::Tcp(addr) => format!("  htk tail --grpc {addr}"),
    };
    println!("{tail_hint} --token-file {}", config.token_file.display());

    let daemon = Arc::new(Daemon {
        capture: capture.clone(),
        store,
        rules,
        settings,
        pause,
        api,
        api_client,
        retention: Retention {
            max_sessions: config.max_sessions,
            max_session_exchanges: config.max_session_exchanges,
        },
        token: Arc::new(token),
        sequence: Arc::new(AtomicU64::new(0)),
        status: DaemonStatus {
            proxy_host: config.proxy.ip().to_string(),
            proxy_port: config.proxy.port() as u32,
            ca_path: config.ca_dir.join("ca.pem").display().to_string(),
            store_path: config.store_dir.display().to_string(),
            h3_address: h3_address.map(|addr| addr.to_string()).unwrap_or_default(),
        },
        pairing,
        tunnels: Arc::new(TunnelManager::default()),
    });
    daemon.pairing.remote.attach_daemon(Arc::downgrade(&daemon));

    if config.remote_access {
        let status = daemon
            .pairing
            .remote
            .set_enabled(true, Some(config.remote_listen))
            .await
            .map_err(|error| anyhow::anyhow!("start remote listener: {error}"))?;
        if status.enabled {
            println!(
                "  remote listener: https://{} (pin SHA-256 {})",
                status.listen,
                daemon.pairing.remote.identity().fingerprint_hex()
            );
        } else {
            tracing::warn!(
                listen = %status.listen,
                error = %status.error,
                "remote companion listener unavailable; local control is unaffected"
            );
            println!(
                "  remote listener: unavailable ({})",
                if status.error.is_empty() {
                    "unknown error"
                } else {
                    status.error.as_str()
                }
            );
        }
    }

    let drain = capture.clone();
    tokio::select! {
        result = serve(config.transport, (*daemon).clone()) => result,
        _ = shutdown_signal() => {
            tracing::info!("shutdown signal; draining capture queues");
            daemon.pairing.remote.stop().await;
            let drained =
                tokio::time::timeout(Duration::from_millis(500), drain.flush()).await;
            if drained.is_err() {
                tracing::warn!("capture drain timed out; some frame batches may be lost");
            }
            Ok(())
        }
    }
}

/// Daemon shutdown: drain both capture writers (best effort, 500 ms) so frame
/// batches enqueued by closing tunnels and the last exchanges land on disk.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve(transport: Transport, daemon: Daemon) -> Result<()> {
    // Inbound RPCs carry whole HAR documents and injected WebSocket frames
    // inline, so the transport's default 4 MiB decode cap is too small. Each
    // handler still enforces its own limit (HAR 50 MiB, frames
    // `MAX_INJECT_PAYLOAD`).
    let decode_limit = MAX_HAR_IMPORT_BYTES.max(htk_core::MAX_INJECT_PAYLOAD) + 1024 * 1024;
    let router: Router = Server::builder()
        .add_service(
            CaptureServiceServer::new(daemon.clone()).max_decoding_message_size(decode_limit),
        )
        .add_service(PairingServiceServer::new(daemon).max_decoding_message_size(decode_limit));

    match transport {
        Transport::Tcp(addr) => router.serve(addr).await.context("serve gRPC over TCP"),
        Transport::Uds(path) => {
            #[cfg(unix)]
            {
                if path.exists() {
                    let _ = std::fs::remove_file(&path);
                }
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let listener = tokio::net::UnixListener::bind(&path)
                    .with_context(|| format!("bind {}", path.display()))?;
                {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
                }
                let incoming = tokio_stream::wrappers::UnixListenerStream::new(listener);
                router
                    .serve_with_incoming(incoming)
                    .await
                    .context("serve gRPC over UDS")
            }
            #[cfg(not(unix))]
            {
                let _ = path;
                bail!("Unix domain sockets are not supported on this platform; use --grpc")
            }
        }
    }
}

async fn wait_for_listener(addr: SocketAddr) -> Result<()> {
    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    bail!("proxy did not start on {addr}")
}

#[derive(Clone, Copy)]
struct Retention {
    max_sessions: usize,
    max_session_exchanges: usize,
}

/// Largest proxy-tunnel chunk read from the local proxy socket. The gRPC
/// message carrying it is bounded by the same value, so a tunnel never buffers
/// an unbounded amount of payload.
const TUNNEL_READ_BYTES: usize = 16 * 1024;
/// Outgoing queue between the proxy reader and the gRPC response stream.
const TUNNEL_OUTGOING_QUEUE: usize = 16;
/// Matches the companion's own limit (`LocalHttpProxy.maxConcurrentTunnels`): a
/// lower value here makes a busy phone lose connections it already accepted.
const TUNNEL_DEFAULT_MAX_PER_DEVICE: usize = 64;
const TUNNEL_DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Per-device proxy-tunnel concurrency and idle policy.
///
/// Each device gets its own semaphore so one companion cannot exhaust another
/// device's allowance. Permits are held for the lifetime of a tunnel and
/// released when either direction closes.
struct TunnelManager {
    max_per_device: usize,
    idle_timeout: Duration,
    devices: Mutex<HashMap<String, Arc<Semaphore>>>,
}

impl Default for TunnelManager {
    fn default() -> Self {
        Self::new(TUNNEL_DEFAULT_MAX_PER_DEVICE, TUNNEL_DEFAULT_IDLE_TIMEOUT)
    }
}

impl TunnelManager {
    fn new(max_per_device: usize, idle_timeout: Duration) -> Self {
        Self {
            max_per_device,
            idle_timeout,
            devices: Mutex::new(HashMap::new()),
        }
    }

    fn max_per_device(&self) -> usize {
        self.max_per_device
    }

    fn idle_timeout(&self) -> Duration {
        self.idle_timeout
    }

    /// Reserve one tunnel slot for `device`. Returns `None` instead of waiting
    /// so a client that opens too many streams gets a clear RESOURCE_EXHAUSTED.
    fn try_acquire(&self, device: &str) -> Option<OwnedSemaphorePermit> {
        let semaphore = {
            let mut devices = self.devices.lock().expect("tunnel limiter mutex");
            Arc::clone(
                devices
                    .entry(device.to_string())
                    .or_insert_with(|| Arc::new(Semaphore::new(self.max_per_device))),
            )
        };
        semaphore.try_acquire_owned().ok()
    }
}

/// Pipe raw proxy bytes between one gRPC tunnel stream and one local TCP
/// connection.
///
/// The phone writes an ordinary HTTP proxy byte stream (absolute-form requests
/// or CONNECT), so no framing is added. Upload chunks are written straight to
/// the socket (no queue), and proxy reads are copied into a bounded outgoing
/// channel. Closing either half closes the other: a graceful client half-close
/// shuts the TCP write side, a proxy EOF ends the response stream, and a reset
/// or idle timeout aborts both directions.
fn tunnel_stream(
    mut incoming: tonic::Streaming<TunnelData>,
    upstream: TcpStream,
    idle_timeout: Duration,
    permit: impl Send + 'static,
) -> ReceiverStream<Result<TunnelData, Status>> {
    let (tx, rx) = mpsc::channel(TUNNEL_OUTGOING_QUEUE);
    let (mut tcp_read, mut tcp_write) = upstream.into_split();
    let activity = Arc::new(Mutex::new(Instant::now()));
    let cancelled = Arc::new(tokio::sync::Notify::new());

    let upload_activity = Arc::clone(&activity);
    let upload_cancelled = Arc::clone(&cancelled);
    let upload = tokio::spawn(async move {
        loop {
            match incoming.next().await {
                Some(Ok(chunk)) => {
                    if chunk.data.is_empty() {
                        continue;
                    }
                    if tcp_write.write_all(&chunk.data).await.is_err() {
                        break;
                    }
                    if tcp_write.flush().await.is_err() {
                        break;
                    }
                    *upload_activity.lock().expect("tunnel activity mutex") = Instant::now();
                }
                // The gRPC request stream failed or was reset: stop the relay
                // instead of leaving the proxy connection idle until timeout.
                Some(Err(_)) => {
                    upload_cancelled.notify_waiters();
                    break;
                }
                None => break,
            }
        }
        // Both a half-close (client finished sending) and a reset end up here;
        // a half-close lets the response continue until the proxy closes.
        let _ = tcp_write.shutdown().await;
    });

    tokio::spawn(async move {
        let _permit = permit;
        let mut buffer = vec![0u8; TUNNEL_READ_BYTES];
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                read = tcp_read.read(&mut buffer) => match read {
                    Ok(0) => break,
                    Ok(bytes) => {
                        *activity.lock().expect("tunnel activity mutex") = Instant::now();
                        if tx
                            .send(Ok(TunnelData {
                                data: buffer[..bytes].to_vec(),
                            }))
                            .await
                            .is_err()
                        {
                            // The client stopped reading the response stream.
                            break;
                        }
                    }
                    Err(_) => break,
                },
                _ = cancelled.notified() => break,
                _ = ticker.tick() => {
                    let idle = activity
                        .lock()
                        .expect("tunnel activity mutex")
                        .elapsed();
                    if idle >= idle_timeout {
                        break;
                    }
                }
            }
        }
        upload.abort();
        let _ = upload.await;
    });

    ReceiverStream::new(rx)
}

#[derive(Clone)]
pub(crate) struct Daemon {
    capture: CaptureBus,
    store: Arc<Store>,
    rules: Arc<htk_core::RuleStore>,
    settings: Arc<SettingsStore>,
    pause: Arc<htk_core::PauseStore>,
    api: Arc<ApiStore>,
    api_client: ApiClient,
    retention: Retention,
    token: Arc<String>,
    sequence: Arc<AtomicU64>,
    status: DaemonStatus,
    pairing: PairingState,
    tunnels: Arc<TunnelManager>,
}

impl Daemon {
    /// Local RPCs require the daemon token; remote RPCs were already
    /// authenticated against the device store by `RemoteCapture`, which marks
    /// the request with its own extension. Extensions are server-side only, so
    /// a client cannot forge the marker.
    #[allow(clippy::result_large_err)] // tonic::Status is the contract's error type
    fn authorize<T>(&self, request: &Request<T>) -> Result<(), Status> {
        if request
            .extensions()
            .get::<crate::remote::RemoteAuthenticated>()
            .is_some()
        {
            return Ok(());
        }
        authorize(request, &self.token)
    }

    /// Turn an injected frame into the RPC response, attaching the payload blob
    /// so the client can fetch it immediately. The background writer stores the
    /// same content-addressed blob (and the row with it), so ids always agree.
    fn injected_frame_message(&self, captured: htk_core::CapturedFrame) -> WebSocketFrame {
        let mut row = captured.row;
        if !captured.payload.is_empty() && !row.payload_truncated {
            match self.store.put_blob(&captured.payload) {
                Ok(blob) => {
                    row.payload_blob = Some(blob.id);
                    row.payload_size = blob.size;
                }
                Err(error) => tracing::warn!(%error, "store injected frame payload failed"),
            }
        }
        ws_frame_message(&row)
    }
}

#[allow(clippy::result_large_err)] // tonic::Status is the contract's error type
fn authorize<T>(request: &Request<T>, token: &str) -> Result<(), Status> {
    let presented = request
        .metadata()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if presented != format!("Bearer {token}") {
        return Err(Status::unauthenticated("missing or invalid bearer token"));
    }
    Ok(())
}

fn to_proto_session(session: &SessionRow, recording: bool) -> Session {
    Session {
        id: session.id.clone(),
        name: session.name.clone(),
        started_at_unix_ms: chrono::DateTime::parse_from_rfc3339(&session.started_at)
            .map(|value| value.timestamp_millis())
            .unwrap_or(0),
        ended_at_unix_ms: session
            .ended_at
            .as_ref()
            .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
            .map(|value| value.timestamp_millis())
            .unwrap_or(0),
        state: if session.ended_at.is_some() {
            SessionState::Closed as i32
        } else if recording {
            SessionState::Recording as i32
        } else {
            SessionState::Paused as i32
        },
        request_count: session.request_count,
        bytes_captured: session.bytes_captured,
        capture_file: String::new(),
    }
}

fn started_at_ms(exchange: &Exchange) -> i64 {
    chrono::DateTime::parse_from_rfc3339(&exchange.started_at)
        .map(|value| value.timestamp_millis())
        .unwrap_or(0)
}

fn started_event(exchange: &Exchange, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Started(ExchangeStarted {
            exchange_id: exchange.id.clone(),
            started_at_unix_ms: started_at_ms(exchange),
            method: exchange.method.clone(),
            url: exchange.url.clone(),
            http_version: exchange.protocol.clone(),
            tls: exchange.tls,
            client_address: exchange.client.clone(),
            parent_exchange_id: exchange.parent_exchange_id.clone().unwrap_or_default(),
        })),
    }
}

fn headers_event(exchange: &Exchange, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Headers(ExchangeHeaders {
            request_headers: to_proto_headers(&exchange.request_headers),
            response_headers: to_proto_headers(&exchange.response_headers),
            status_code: exchange.status as u32,
            exchange_id: exchange.id.clone(),
        })),
    }
}

fn to_proto_headers(headers: &[(String, String)]) -> Vec<ProtoHeader> {
    headers
        .iter()
        .map(|(name, value)| ProtoHeader {
            name: name.clone(),
            value: value.clone(),
            sensitive: value.starts_with("<redacted:"),
        })
        .collect()
}

/// Record one API send (successful or not) with credentials redacted.
async fn record_api_history(
    api: Arc<ApiStore>,
    method: &str,
    url: &str,
    document: &str,
    status: u16,
    duration_ms: u64,
    started_at_unix_ms: i64,
) {
    let history = HistoryInsert {
        method: method.to_string(),
        url: redact_api_url(url),
        status,
        duration_ms,
        started_at_unix_ms,
        request_document: redact_request_document(document),
    };
    match tokio::task::spawn_blocking(move || api.record_history(history)).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!(%error, "record API history failed"),
        Err(error) => tracing::warn!(%error, "API history task failed"),
    }
}

/// Push one event to a streaming RPC, reporting whether the client is still
/// connected so the producer can stop reading the upstream body.
async fn send_stream_event(
    sender: &mpsc::Sender<Result<ApiStreamEvent, Status>>,
    event: ApiStreamEvent,
) -> bool {
    sender.send(Ok(event)).await.is_ok()
}

/// Drive one server-streaming API request: forward response DATA as it
/// arrives, then trailers and a terminal completion event.
async fn run_stream_api_request(
    client: ApiClient,
    api: Arc<ApiStore>,
    spec: RequestSpec,
    document: String,
    started_at_unix_ms: i64,
    sender: mpsc::Sender<Result<ApiStreamEvent, Status>>,
) {
    let started = Instant::now();
    let cap = client.max_response_bytes();
    let mut status = 0u16;
    let mut redirect_count = 0u32;
    let mut protocol = String::new();
    let mut final_url = spec.url.clone();
    let mut error: Option<String> = None;
    let mut client_connected = true;

    match client.send_streaming(&spec).await {
        Ok(head) => {
            status = head.status;
            redirect_count = head.redirect_count;
            protocol = head.protocol.as_str().to_string();
            final_url = head.final_url.clone();
            let headers = ApiStreamEvent {
                kind: "headers".to_string(),
                status: status as u32,
                headers: to_proto_headers(&head.headers),
                final_url: final_url.clone(),
                redirect_count,
                protocol: protocol.clone(),
                ..Default::default()
            };
            if send_stream_event(&sender, headers).await {
                let mut body = head.body;
                let mut total = 0usize;
                let mut truncated = false;
                loop {
                    match body.next_chunk(spec.settings.timeout()).await {
                        Ok(Some(data)) => {
                            let length = data.len();
                            if length > 0 {
                                let take = cap.saturating_sub(total).min(length);
                                if take > 0 {
                                    let event = ApiStreamEvent {
                                        kind: "data".to_string(),
                                        data: data[..take].to_vec(),
                                        ..Default::default()
                                    };
                                    if !send_stream_event(&sender, event).await {
                                        client_connected = false;
                                        break;
                                    }
                                    total += take;
                                }
                                if take < length {
                                    truncated = true;
                                }
                            }
                            if truncated {
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(read) => {
                            error = Some(format!("{read:#}"));
                            break;
                        }
                    }
                }
                if client_connected && !truncated && error.is_none() {
                    match body.trailers(spec.settings.timeout()).await {
                        Ok(trailers) if !trailers.is_empty() => {
                            let event = ApiStreamEvent {
                                kind: "trailers".to_string(),
                                trailers: to_proto_headers(&trailers),
                                ..Default::default()
                            };
                            let _ = send_stream_event(&sender, event).await;
                        }
                        Ok(_) => {}
                        Err(read) => error = Some(format!("{read:#}")),
                    }
                }
                if truncated {
                    error = Some(format!(
                        "response body exceeded the {cap} byte limit and was truncated"
                    ));
                }
            }
        }
        Err(failure) => error = Some(format!("{failure:#}")),
    }

    let elapsed = started.elapsed();
    let duration_ms = elapsed.as_millis().min(i64::MAX as u128) as i64;
    if let Some(message) = &error {
        let event = ApiStreamEvent {
            kind: "error".to_string(),
            status: status as u32,
            final_url: final_url.clone(),
            redirect_count,
            protocol: protocol.clone(),
            error: message.clone(),
            ..Default::default()
        };
        let _ = send_stream_event(&sender, event).await;
    }
    let complete = ApiStreamEvent {
        kind: "complete".to_string(),
        status: status as u32,
        duration_ms,
        final_url,
        redirect_count,
        protocol,
        error: error.unwrap_or_default(),
        ..Default::default()
    };
    let _ = send_stream_event(&sender, complete).await;

    record_api_history(
        api,
        &spec.method,
        &spec.url,
        &document,
        status,
        elapsed.as_millis() as u64,
        started_at_unix_ms,
    )
    .await;
}

fn set_bidi_error(slot: &Mutex<Option<String>>, message: String) {
    let mut slot = slot.lock().expect("bidi error slot");
    if slot.is_none() {
        *slot = Some(message);
    }
}

/// Forward client `data` messages to the upstream request stream and close it
/// when the client sends `close` (or ends its half of the RPC).
async fn drive_bidi_request<S>(
    mut inbound: S,
    mut sender: htk_core::api_client::ApiBidiSender,
    max_body_bytes: usize,
    initial_bytes: usize,
    timeout: Duration,
    writer_error: Arc<Mutex<Option<String>>>,
) where
    S: Stream<Item = Result<ApiStreamClientMessage, Status>> + Unpin,
{
    let mut sent = initial_bytes;
    loop {
        let message = match inbound.next().await {
            Some(Ok(message)) => message,
            Some(Err(status)) => {
                set_bidi_error(&writer_error, format!("read request stream: {status}"));
                return;
            }
            None => {
                // The client half-closed without an explicit `close`.
                if let Err(error) = sender.finish(&[], timeout).await {
                    set_bidi_error(&writer_error, format!("finish request stream: {error:#}"));
                }
                return;
            }
        };

        match message.kind.as_str() {
            "data" => {
                if message.data.is_empty() {
                    continue;
                }
                if sent.saturating_add(message.data.len()) > max_body_bytes {
                    set_bidi_error(
                        &writer_error,
                        format!(
                            "request body exceeded the {max_body_bytes} byte limit and was aborted"
                        ),
                    );
                    return;
                }
                match sender
                    .send_data(Bytes::from(message.data.clone()), timeout)
                    .await
                {
                    Ok(()) => {}
                    Err(error) => {
                        set_bidi_error(&writer_error, format!("send request body: {error:#}"));
                        return;
                    }
                }
                sent += message.data.len();
            }
            "close" => {
                if let Err(error) = sender.finish(&[], timeout).await {
                    set_bidi_error(&writer_error, format!("finish request stream: {error:#}"));
                }
                return;
            }
            "open" => {
                set_bidi_error(
                    &writer_error,
                    "unexpected `open` message after the request started".to_string(),
                );
                return;
            }
            other => {
                set_bidi_error(
                    &writer_error,
                    format!("unexpected client message kind {other:?}"),
                );
                return;
            }
        }
    }
}

/// Emit the terminal `error`/`complete` events for a bidi request that never
/// produced a response head, and record it in history.
#[allow(clippy::too_many_arguments)]
async fn finish_bidi_with_error(
    api: Arc<ApiStore>,
    spec: &RequestSpec,
    document: &str,
    started_at_unix_ms: i64,
    started: Instant,
    final_url: String,
    redirect_count: u32,
    sender: &mpsc::Sender<Result<ApiStreamEvent, Status>>,
    message: String,
) {
    let error = ApiStreamEvent {
        kind: "error".to_string(),
        final_url: final_url.clone(),
        redirect_count,
        error: message.clone(),
        ..Default::default()
    };
    let _ = send_stream_event(sender, error).await;
    let complete = ApiStreamEvent {
        kind: "complete".to_string(),
        duration_ms: started.elapsed().as_millis().min(i64::MAX as u128) as i64,
        final_url,
        redirect_count,
        error: message,
        ..Default::default()
    };
    let _ = send_stream_event(sender, complete).await;
    record_api_history(
        api,
        &spec.method,
        &spec.url,
        document,
        0,
        started.elapsed().as_millis() as u64,
        started_at_unix_ms,
    )
    .await;
}

/// Stream response events for a bidirectional request until the origin's body
/// and trailers end, then emit `error` (when needed) and `complete`.
#[allow(clippy::too_many_arguments)]
async fn run_bidi_api_response(
    client: ApiClient,
    api: Arc<ApiStore>,
    spec: RequestSpec,
    document: String,
    started_at_unix_ms: i64,
    started: Instant,
    head: htk_core::api_client::ApiStreamResponseHead,
    final_url: String,
    redirect_count: u32,
    writer_error: Arc<Mutex<Option<String>>>,
    sender: mpsc::Sender<Result<ApiStreamEvent, Status>>,
) {
    let cap = client.max_response_bytes();
    let status = head.status;
    let protocol = head.protocol.as_str().to_string();
    let mut error: Option<String> = None;
    let mut client_connected = true;

    client.store_response_cookies(&spec, &final_url, &head.headers);
    let headers_event = ApiStreamEvent {
        kind: "headers".to_string(),
        status: status as u32,
        headers: to_proto_headers(&head.headers),
        final_url: final_url.clone(),
        redirect_count,
        protocol: protocol.clone(),
        ..Default::default()
    };
    if send_stream_event(&sender, headers_event).await {
        let mut body = head.body;
        let mut total = 0usize;
        let mut truncated = false;
        loop {
            match body.next_chunk(spec.settings.timeout()).await {
                Ok(Some(data)) => {
                    let length = data.len();
                    if length > 0 {
                        let take = cap.saturating_sub(total).min(length);
                        if take > 0 {
                            let event = ApiStreamEvent {
                                kind: "data".to_string(),
                                data: data[..take].to_vec(),
                                ..Default::default()
                            };
                            if !send_stream_event(&sender, event).await {
                                client_connected = false;
                                break;
                            }
                            total += take;
                        }
                        if take < length {
                            truncated = true;
                        }
                    }
                    if truncated {
                        break;
                    }
                }
                Ok(None) => break,
                Err(read) => {
                    error = Some(format!("{read:#}"));
                    break;
                }
            }
        }
        if client_connected && !truncated && error.is_none() {
            match body.trailers(spec.settings.timeout()).await {
                Ok(trailers) if !trailers.is_empty() => {
                    let event = ApiStreamEvent {
                        kind: "trailers".to_string(),
                        trailers: to_proto_headers(&trailers),
                        ..Default::default()
                    };
                    let _ = send_stream_event(&sender, event).await;
                }
                Ok(_) => {}
                Err(read) => error = Some(format!("{read:#}")),
            }
        }
        if truncated {
            error = Some(format!(
                "response body exceeded the {cap} byte limit and was truncated"
            ));
        }
    }

    // A writer failure (body cap, reset by the origin, client disconnect) is
    // more actionable than the transport error it usually causes downstream.
    if let Some(message) = writer_error.lock().expect("bidi error slot").take() {
        error = Some(message);
    }

    let elapsed = started.elapsed();
    let duration_ms = elapsed.as_millis().min(i64::MAX as u128) as i64;
    if let Some(message) = &error {
        let event = ApiStreamEvent {
            kind: "error".to_string(),
            status: status as u32,
            final_url: final_url.clone(),
            redirect_count,
            protocol: protocol.clone(),
            error: message.clone(),
            ..Default::default()
        };
        let _ = send_stream_event(&sender, event).await;
    }
    let complete = ApiStreamEvent {
        kind: "complete".to_string(),
        status: status as u32,
        duration_ms,
        final_url,
        redirect_count,
        protocol,
        error: error.unwrap_or_default(),
        ..Default::default()
    };
    let _ = send_stream_event(&sender, complete).await;

    record_api_history(
        api,
        &spec.method,
        &spec.url,
        &document,
        status,
        elapsed.as_millis() as u64,
        started_at_unix_ms,
    )
    .await;
}

/// Drive one bidirectional API request: open the upstream stream, then run the
/// request writer and response reader independently.
///
/// Redirects are resolved before any client DATA is forwarded. The response
/// head races the next client message; following is only safe when the head
/// wins and no request DATA has been sent. If the client starts first, a
/// redirect becomes a clear error instead of a replay that might duplicate
/// side effects.
#[allow(clippy::too_many_arguments)]
async fn run_bidi_api_request(
    client: ApiClient,
    api: Arc<ApiStore>,
    spec: RequestSpec,
    document: String,
    started_at_unix_ms: i64,
    mut inbound: Streaming<ApiStreamClientMessage>,
    sender: mpsc::Sender<Result<ApiStreamEvent, Status>>,
) {
    let started = Instant::now();
    let mut head = match client.send_bidi(&spec).await {
        Ok(head) => head,
        Err(failure) => {
            finish_bidi_with_error(
                api,
                &spec,
                &document,
                started_at_unix_ms,
                started,
                spec.url.clone(),
                0,
                &sender,
                format!("{failure:#}"),
            )
            .await;
            return;
        }
    };

    let timeout = spec.settings.timeout();
    let mut prefix: Option<ApiStreamClientMessage> = None;

    enum Preflight {
        /// The response head was read before any client message: safe to treat
        /// a redirect as replayable (subject to DATA checks in the core).
        Head(htk_core::api_client::ApiStreamResponseHead),
        /// The response head is still pending. The writer starts immediately so
        /// a server that waits for request DATA can still answer. When
        /// `redirect_is_error` is set (the client raced ahead) a redirect must
        /// be reported rather than replayed.
        Waiting {
            response: Pin<
                Box<
                    dyn Future<Output = Result<htk_core::api_client::ApiStreamResponseHead>> + Send,
                >,
            >,
            redirect_is_error: bool,
        },
    }

    let preflight = loop {
        let Some(response_future) = head.take_response() else {
            finish_bidi_with_error(
                api,
                &spec,
                &document,
                started_at_unix_ms,
                started,
                head.final_url.clone(),
                head.redirect_count,
                &sender,
                "bidi response head was already consumed".to_string(),
            )
            .await;
            return;
        };
        let mut response_future: Pin<
            Box<dyn Future<Output = Result<htk_core::api_client::ApiStreamResponseHead>> + Send>,
        > = Box::pin(response_future.head(timeout));

        if !spec.settings.follow_redirects {
            // No redirect preflight is needed, but the writer must still start
            // before we wait for the head so servers that wait for request DATA
            // can respond.
            break Preflight::Waiting {
                response: response_future,
                redirect_is_error: false,
            };
        }

        tokio::select! {
            result = &mut response_future => {
                match result {
                    Ok(response) => {
                        let Some(location) =
                            htk_core::api_client::redirect_location_for(response.status, &response.headers)
                        else {
                            break Preflight::Head(response);
                        };
                        let current_url = head.final_url.clone();
                        let current_redirects = head.redirect_count;
                        // Store cookies from the redirect before the next hop
                        // recomputes its Cookie header for the new origin.
                        client.store_response_cookies(
                            &spec,
                            &current_url,
                            &response.headers,
                        );
                        match client
                            .follow_bidi_redirect(&spec, head, response.status, &location)
                            .await
                        {
                            Ok(next) => {
                                head = next;
                                continue;
                            }
                            Err(failure) => {
                                finish_bidi_with_error(
                                    api,
                                    &spec,
                                    &document,
                                    started_at_unix_ms,
                                    started,
                                    current_url,
                                    current_redirects,
                                    &sender,
                                    format!("{failure:#}"),
                                )
                                .await;
                                return;
                            }
                        }
                    }
                    Err(failure) => {
                        finish_bidi_with_error(
                            api,
                            &spec,
                            &document,
                            started_at_unix_ms,
                            started,
                            head.final_url.clone(),
                            head.redirect_count,
                            &sender,
                            format!("{failure:#}"),
                        )
                        .await;
                        return;
                    }
                }
            }
            message = inbound.message() => {
                match message {
                    Ok(Some(message)) => prefix = Some(message),
                    Ok(None) => {}
                    Err(status) => {
                        finish_bidi_with_error(
                            api,
                            &spec,
                            &document,
                            started_at_unix_ms,
                            started,
                            head.final_url.clone(),
                            head.redirect_count,
                            &sender,
                            format!("read request stream: {status}"),
                        )
                        .await;
                        return;
                    }
                }
                break Preflight::Waiting {
                    response: response_future,
                    redirect_is_error: true,
                };
            }
        }
    };

    let final_url = head.final_url;
    let redirect_count = head.redirect_count;
    let initial_bytes = head.initial_body_bytes;
    let initial_sender = head.sender;
    let writer_error = Arc::new(Mutex::new(None::<String>));
    // A client message that won the redirect race is replayed to the writer
    // before the rest of the inbound stream.
    let inbound = tokio_stream::iter(prefix.map(Ok)).chain(inbound);
    let writer = tokio::spawn(drive_bidi_request(
        inbound,
        initial_sender,
        client.max_body_bytes(),
        initial_bytes,
        timeout,
        Arc::clone(&writer_error),
    ));

    let pending = match preflight {
        Preflight::Head(pending) => pending,
        Preflight::Waiting {
            response,
            redirect_is_error,
        } => {
            let pending = match response.await {
                Ok(pending) => pending,
                Err(failure) => {
                    writer.abort();
                    finish_bidi_with_error(
                        api,
                        &spec,
                        &document,
                        started_at_unix_ms,
                        started,
                        final_url,
                        redirect_count,
                        &sender,
                        format!("{failure:#}"),
                    )
                    .await;
                    return;
                }
            };
            if redirect_is_error {
                // The writer is already forwarding client DATA, so a redirect
                // head cannot be replayed safely.
                if let Some(location) =
                    htk_core::api_client::redirect_location_for(pending.status, &pending.headers)
                {
                    writer.abort();
                    finish_bidi_with_error(
                        api,
                        &spec,
                        &document,
                        started_at_unix_ms,
                        started,
                        final_url.clone(),
                        redirect_count,
                        &sender,
                        format!(
                            "cannot follow redirect to {location:?} from {final_url}: the client \
                             started the request before the origin's redirect was known, so \
                             replaying could duplicate side effects"
                        ),
                    )
                    .await;
                    return;
                }
            }
            pending
        }
    };

    run_bidi_api_response(
        client,
        api,
        spec,
        document,
        started_at_unix_ms,
        started,
        pending,
        final_url,
        redirect_count,
        writer_error,
        sender,
    )
    .await;

    // The response ended; stop accepting further request DATA.
    writer.abort();
}

fn to_stored_exchange(exchange: &Exchange) -> StoredExchange {
    StoredExchange {
        id: exchange.id.clone(),
        started_at_unix_ms: started_at_ms(exchange),
        method: exchange.method.clone(),
        url: exchange.url.clone(),
        status: exchange.status as u32,
        duration_ms: exchange.duration_ms,
        request_body_bytes: exchange.request_body_bytes as u64,
        response_body_bytes: exchange.response_body_bytes as u64,
        tls: exchange.tls,
        http_version: exchange.protocol.clone(),
        trailers: to_proto_headers(&exchange.trailers),
        request_trailers: to_proto_headers(&exchange.request_trailers),
        request_headers: to_proto_headers(&exchange.request_headers),
        response_headers: to_proto_headers(&exchange.response_headers),
        request_body: exchange.request_body.as_ref().map(to_proto_blob),
        response_body: exchange.response_body.as_ref().map(to_proto_blob),
        parent_exchange_id: exchange.parent_exchange_id.clone().unwrap_or_default(),
    }
}

fn to_proto_blob(blob: &htk_core::BlobRef) -> htk_proto::v1::BlobRef {
    htk_proto::v1::BlobRef {
        blob_id: blob.id.clone(),
        size: blob.size,
        compression: blob.compression.clone(),
    }
}

fn completed_event(exchange: &Exchange, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Completed(ExchangeCompleted {
            exchange_id: exchange.id.clone(),
            ended_at_unix_ms: started_at_ms(exchange) + exchange.duration_ms as i64,
            status_code: exchange.status as u32,
            response_body_bytes: exchange.response_body_bytes as u64,
            timing: Some(Timing {
                ttfb_ms: exchange.duration_ms.min(u32::MAX as u64) as u32,
                ..Default::default()
            }),
            request_body: exchange.request_body.as_ref().map(to_proto_blob),
            response_body: exchange.response_body.as_ref().map(to_proto_blob),
            trailers: to_proto_headers(&exchange.trailers),
            request_trailers: to_proto_headers(&exchange.request_trailers),
        })),
    }
}

fn stats_event(dropped: u64, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Stats(CaptureStats {
            total_requests: 0,
            total_bytes: 0,
            active_connections: 0,
            dropped_events: dropped.min(u32::MAX as u64) as u32,
        })),
    }
}

fn live_sse_event(
    envelope: &htk_core::SseEventEnvelope,
    session: &str,
    sequence: &AtomicU64,
) -> CaptureEvent {
    let event = &envelope.event;
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Sse(ProtoSseEvent {
            exchange_id: envelope.exchange_id.clone(),
            sequence: event.sequence,
            event: event.name.clone(),
            id: event.id.clone(),
            retry: event.retry,
            data_preview: event.preview(htk_core::store::SSE_PREVIEW_BYTES),
            data_blob_id: String::new(),
            data_size: event.data.len() as u64,
            data_bytes: event.data_bytes,
            truncated: event.truncated,
            timestamp_ms: event.timestamp_ms,
            data: event.data.clone(),
        })),
    }
}

/// Cap on how long `SendWebSocketFrame`/`SendWebSocketFrames` waits for the
/// pump to write. A stalled peer must not hang a control RPC.
const INJECTION_TIMEOUT: Duration = Duration::from_secs(5);

fn injection_error(error: htk_core::InjectError) -> Status {
    match error {
        htk_core::InjectError::NotLive => Status::failed_precondition(
            "WebSocket tunnel is not live (unknown exchange or socket closed)",
        ),
        htk_core::InjectError::Busy => {
            Status::resource_exhausted("WebSocket tunnel is busy; retry in a moment")
        }
    }
}

fn ws_frame_message(frame: &htk_core::WsFrameRow) -> WebSocketFrame {
    WebSocketFrame {
        sequence: frame.sequence,
        client_to_server: frame.client_to_server,
        opcode: frame.opcode as u32,
        length: frame.length,
        timestamp_ms: frame.timestamp_ms,
        preview: frame.preview.clone(),
        truncated: frame.truncated,
        payload_blob_id: frame.payload_blob.clone().unwrap_or_default(),
        payload_truncated: frame.payload_truncated,
        payload_size: frame.payload_size,
        message_first_sequence: frame.message_first_sequence,
        message_bytes: frame.message_bytes,
        reassembled: frame.reassembled,
        payload_hex_truncated: frame.payload_hex_truncated,
        injected: frame.injected,
    }
}

fn stored_sse_event(exchange_id: &str, row: &htk_core::SseEventRow) -> ProtoSseEvent {
    ProtoSseEvent {
        exchange_id: exchange_id.to_string(),
        sequence: row.sequence,
        event: row.event.clone(),
        id: row.id.clone(),
        retry: row.retry,
        data_preview: row.preview.clone(),
        data_blob_id: row.data_blob.clone().unwrap_or_default(),
        data_size: row.data_size,
        data_bytes: row.data_bytes,
        truncated: row.truncated,
        timestamp_ms: row.timestamp_ms,
        data: Vec::new(),
    }
}

#[tonic::async_trait]
impl CaptureService for Daemon {
    type StreamEventsStream =
        Pin<Box<dyn Stream<Item = Result<CaptureEvent, Status>> + Send + 'static>>;
    type ProxyTunnelStream =
        Pin<Box<dyn Stream<Item = Result<TunnelData, Status>> + Send + 'static>>;
    type StreamApiRequestStream =
        Pin<Box<dyn Stream<Item = Result<ApiStreamEvent, Status>> + Send + 'static>>;
    type BidiApiRequestStream =
        Pin<Box<dyn Stream<Item = Result<ApiStreamEvent, Status>> + Send + 'static>>;

    async fn get_status(&self, request: Request<Empty>) -> Result<Response<DaemonStatus>, Status> {
        self.authorize(&request)?;
        Ok(Response::new(self.status.clone()))
    }

    async fn start_session(
        &self,
        request: Request<StartSessionRequest>,
    ) -> Result<Response<Session>, Status> {
        self.authorize(&request)?;
        let name = request.into_inner().name;
        let name = if name.is_empty() {
            "session".to_string()
        } else {
            name
        };
        let session = self
            .capture
            .start_session(&name)
            .map_err(|error| Status::failed_precondition(error.to_string()))?;
        Ok(Response::new(to_proto_session(&session, true)))
    }

    async fn pause_session(
        &self,
        request: Request<SessionControlRequest>,
    ) -> Result<Response<Session>, Status> {
        self.authorize(&request)?;
        let requested = request.into_inner().session_id;
        let active = self.capture.active_session();
        if !requested.is_empty()
            && active
                .as_ref()
                .is_some_and(|session| session.id != requested)
        {
            return Err(Status::not_found("that session is not the active one"));
        }
        match self
            .capture
            .pause_session()
            .map_err(|error| Status::internal(error.to_string()))?
        {
            Some(session) => Ok(Response::new(to_proto_session(&session, false))),
            None => Err(Status::not_found("no active session to pause")),
        }
    }

    async fn resume_session(
        &self,
        request: Request<SessionControlRequest>,
    ) -> Result<Response<Session>, Status> {
        self.authorize(&request)?;
        let requested = request.into_inner().session_id;
        let active = self.capture.active_session();
        if !requested.is_empty()
            && active
                .as_ref()
                .is_some_and(|session| session.id != requested)
        {
            return Err(Status::not_found("that session is not the active one"));
        }
        match self
            .capture
            .resume_session()
            .map_err(|error| Status::internal(error.to_string()))?
        {
            Some(session) => Ok(Response::new(to_proto_session(&session, true))),
            None => Err(Status::not_found("no paused session to resume")),
        }
    }

    async fn stop_session(
        &self,
        request: Request<StopSessionRequest>,
    ) -> Result<Response<Session>, Status> {
        self.authorize(&request)?;
        let requested = request.into_inner().session_id;
        let active = self.capture.active_session();
        if !requested.is_empty()
            && active
                .as_ref()
                .is_some_and(|session| session.id != requested)
        {
            return Err(Status::not_found("that session is not the active one"));
        }
        let stopped = self
            .capture
            .stop_session()
            .map_err(|error| Status::internal(error.to_string()))?;
        if stopped.is_some() {
            if let Err(error) = self.store.prune(
                self.retention.max_sessions,
                self.retention.max_session_exchanges,
            ) {
                tracing::warn!(%error, "retention pass failed");
            }
        }
        match stopped {
            Some(session) => Ok(Response::new(to_proto_session(&session, false))),
            None => Err(Status::not_found("no session is recording")),
        }
    }

    async fn stream_events(
        &self,
        request: Request<StreamEventsRequest>,
    ) -> Result<Response<Self::StreamEventsStream>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();

        let session = if request.session_id.is_empty() {
            self.capture.active_session().ok_or_else(|| {
                Status::failed_precondition("no session is recording; start one first")
            })?
        } else {
            self.capture
                .session(&request.session_id)
                .map_err(|error| Status::internal(error.to_string()))?
                .ok_or_else(|| Status::not_found("unknown session"))?
        };
        let session_id = session.id;
        let filter = request.filter.unwrap_or_default();
        let mut receiver = self.capture.subscribe();
        let mut sse_receiver = self.capture.subscribe_sse();
        let sequence = Arc::clone(&self.sequence);

        let stream = async_stream::stream! {
            loop {
                tokio::select! {
                    result = receiver.recv() => match result {
                        Ok(exchange) => {
                            if exchange.session_id.as_deref() != Some(session_id.as_str()) {
                                continue;
                            }
                            if !matches_filter(&filter, &exchange) {
                                continue;
                            }
                            yield Ok(started_event(&exchange, &session_id, &sequence));
                            yield Ok(headers_event(&exchange, &session_id, &sequence));
                            yield Ok(completed_event(&exchange, &session_id, &sequence));
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            yield Ok(stats_event(skipped, &session_id, &sequence));
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    },
                    result = sse_receiver.recv() => match result {
                        Ok(envelope) => {
                            if envelope.session_id.as_deref() != Some(session_id.as_str()) {
                                continue;
                            }
                            yield Ok(live_sse_event(&envelope, &session_id, &sequence));
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            yield Ok(stats_event(skipped, &session_id, &sequence));
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    },
                }
            }
        };

        Ok(Response::new(Box::pin(stream)))
    }

    async fn get_blob_range(
        &self,
        request: Request<GetBlobRangeRequest>,
    ) -> Result<Response<BlobChunk>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();

        if !self.capture.has_store() {
            return Err(Status::failed_precondition(
                "this daemon was started without a store",
            ));
        }

        let (bytes, last) = if request.length == 0 {
            let mut collected = Vec::new();
            let mut offset = request.offset;
            loop {
                let chunk = self
                    .capture
                    .get_blob_range(&request.blob_id, offset, 64 * 1024)
                    .ok_or_else(|| Status::not_found("unknown blob"))?;
                if chunk.is_empty() {
                    break;
                }
                offset += chunk.len() as u64;
                collected.extend_from_slice(&chunk);
                if chunk.len() < 64 * 1024 {
                    break;
                }
            }
            (collected, true)
        } else {
            let chunk = self
                .capture
                .get_blob_range(&request.blob_id, request.offset, request.length)
                .ok_or_else(|| Status::not_found("unknown blob"))?;
            (chunk, true)
        };

        Ok(Response::new(BlobChunk {
            blob_id: request.blob_id,
            offset: request.offset,
            data: bytes,
            last,
        }))
    }

    async fn list_sessions(
        &self,
        request: Request<ListSessionsRequest>,
    ) -> Result<Response<ListSessionsResponse>, Status> {
        self.authorize(&request)?;
        let limit = request.into_inner().limit.clamp(1, 500) as usize;
        let sessions = self
            .capture
            .list_sessions(limit)
            .map_err(|error| Status::internal(error.to_string()))?
            .iter()
            .map(|session| to_proto_session(session, self.capture.is_recording()))
            .collect();
        Ok(Response::new(ListSessionsResponse { sessions }))
    }

    async fn get_session_exchanges(
        &self,
        request: Request<SessionExchangesRequest>,
    ) -> Result<Response<SessionExchangesResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.session_id.is_empty() {
            return Err(Status::invalid_argument("session_id is required"));
        }
        if self
            .capture
            .session(&request.session_id)
            .map_err(|error| Status::internal(error.to_string()))?
            .is_none()
        {
            return Err(Status::not_found("unknown session"));
        }

        let limit = if request.limit == 0 {
            500
        } else {
            request.limit.min(5000) as usize
        };
        let offset = request.offset as usize;
        let page = self
            .capture
            .session_exchanges_page(&request.session_id, offset, limit)
            .map_err(|error| Status::internal(error.to_string()))?;
        let total = page.total;
        let exchanges = page.exchanges;

        Ok(Response::new(SessionExchangesResponse {
            exchanges: exchanges.iter().map(to_stored_exchange).collect(),
            total,
        }))
    }

    async fn get_rules(
        &self,
        request: Request<GetRulesRequest>,
    ) -> Result<Response<RulesDocument>, Status> {
        self.authorize(&request)?;
        Ok(Response::new(RulesDocument {
            json: self.rules.document(),
        }))
    }

    async fn set_rules(
        &self,
        request: Request<SetRulesRequest>,
    ) -> Result<Response<RulesDocument>, Status> {
        self.authorize(&request)?;
        let document = self
            .rules
            .replace_json(&request.into_inner().json)
            .map_err(|error| Status::invalid_argument(format!("invalid rules: {error:#}")))?;
        Ok(Response::new(RulesDocument { json: document }))
    }

    async fn get_settings(
        &self,
        request: Request<GetSettingsRequest>,
    ) -> Result<Response<SettingsDocument>, Status> {
        self.authorize(&request)?;
        Ok(Response::new(SettingsDocument {
            json: self.settings.document(),
        }))
    }

    async fn set_settings(
        &self,
        request: Request<SetSettingsRequest>,
    ) -> Result<Response<SettingsDocument>, Status> {
        self.authorize(&request)?;
        let document = self
            .settings
            .replace_json(&request.into_inner().json)
            .map_err(|error| Status::invalid_argument(format!("invalid settings: {error:#}")))?;
        Ok(Response::new(SettingsDocument { json: document }))
    }

    async fn list_paused(
        &self,
        request: Request<ListPausedRequest>,
    ) -> Result<Response<ListPausedResponse>, Status> {
        self.authorize(&request)?;
        let requests = self
            .pause
            .list()
            .into_iter()
            .map(|paused| PausedRequest {
                id: paused.id,
                method: paused.method,
                url: paused.url,
                headers: to_proto_headers(&paused.headers),
                body: paused.body,
                body_bytes: paused.body_len as u64,
                body_truncated: paused.body_truncated,
                rule_name: paused.rule_name,
                paused_at_unix_ms: paused.paused_at_unix_ms,
                direction: match paused.direction {
                    htk_core::pause::PauseDirection::Request => PauseDirection::Request as i32,
                    htk_core::pause::PauseDirection::Response => PauseDirection::Response as i32,
                },
                status: paused.status.map(u32::from).unwrap_or(0),
                body_limit_bytes: self.pause.body_limit() as u64,
            })
            .collect();
        Ok(Response::new(ListPausedResponse { requests }))
    }

    async fn resolve_paused(
        &self,
        request: Request<ResolvePausedRequest>,
    ) -> Result<Response<Empty>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.id.is_empty() {
            return Err(Status::invalid_argument("id is required"));
        }
        let action = PauseAction::try_from(request.action).unwrap_or(PauseAction::Unspecified);
        let decision = match action {
            PauseAction::Continue => htk_core::PauseDecision {
                continue_request: true,
                headers: (!request.override_headers.is_empty()).then(|| {
                    request
                        .override_headers
                        .iter()
                        .map(|header| (header.name.clone(), header.value.clone()))
                        .collect()
                }),
                body: request.override_body.clone(),
                status: request
                    .override_status
                    .and_then(|status| u16::try_from(status).ok()),
            },
            PauseAction::Abort => htk_core::PauseDecision {
                continue_request: false,
                ..Default::default()
            },
            PauseAction::Unspecified => {
                return Err(Status::invalid_argument("action must be CONTINUE or ABORT"))
            }
        };
        self.pause
            .resolve(&request.id, decision)
            .map_err(|error| match error {
                htk_core::PauseError::Unknown => {
                    Status::not_found("no paused request with that id")
                }
                htk_core::PauseError::AlreadyResolved => {
                    Status::failed_precondition("request was already resolved")
                }
            })?;
        Ok(Response::new(Empty {}))
    }

    async fn search_exchanges(
        &self,
        request: Request<SearchExchangesRequest>,
    ) -> Result<Response<SearchExchangesResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        let method = request.method.trim().to_string();
        let host_contains = request.host_contains.trim().to_string();
        let protocol = request.protocol.trim().to_string();
        if request.status_class > 5 {
            return Err(Status::invalid_argument(
                "status_class must be 0 (any) or 1-5",
            ));
        }
        let status_class = (request.status_class > 0).then_some(request.status_class as u8);
        let has_filter = !method.is_empty()
            || status_class.is_some()
            || !host_contains.is_empty()
            || !protocol.is_empty()
            || !request.session_id.is_empty();
        if request.query.trim().is_empty() && !has_filter {
            return Err(Status::invalid_argument(
                "query or at least one filter is required",
            ));
        }

        let limit = if request.limit == 0 {
            100
        } else {
            request.limit.min(500) as usize
        };
        let filter = htk_core::store::SearchFilter {
            query: request.query,
            session_id: (!request.session_id.is_empty()).then_some(request.session_id),
            method: (!method.is_empty()).then_some(method),
            status_class,
            host_contains: (!host_contains.is_empty()).then_some(host_contains),
            protocol: (!protocol.is_empty()).then_some(protocol),
        };
        let page = self
            .store
            .search_page(&filter, request.offset as usize, limit)
            .map_err(|error| Status::internal(error.to_string()))?;
        let total = page.total;

        Ok(Response::new(SearchExchangesResponse {
            exchanges: page.exchanges.iter().map(to_stored_exchange).collect(),
            total,
        }))
    }

    async fn get_web_socket_frames(
        &self,
        request: Request<WebSocketFramesRequest>,
    ) -> Result<Response<WebSocketFramesResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.exchange_id.is_empty() {
            return Err(Status::invalid_argument("exchange_id is required"));
        }
        let limit = request.limit.clamp(1, 10_000) as usize;
        let page = self
            .store
            .search_ws_frames(&request.exchange_id, &request.query, limit)
            .map_err(|error| Status::internal(error.to_string()))?;

        Ok(Response::new(WebSocketFramesResponse {
            frames: page.frames.iter().map(ws_frame_message).collect(),
            matched: page.matched,
            total: page.total,
            live: self.capture.ws_tunnels().is_live(&request.exchange_id),
            max_frame_payload_bytes: htk_core::MAX_INJECT_PAYLOAD as u32,
        }))
    }

    /// Inject one complete frame into a live tunnel. The proxy owns the framing
    /// and the capture; this RPC only validates protocol-level constraints and
    /// maps registry outcomes onto gRPC statuses.
    async fn send_web_socket_frame(
        &self,
        request: Request<SendWebSocketFrameRequest>,
    ) -> Result<Response<SendWebSocketFrameResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.exchange_id.is_empty() {
            return Err(Status::invalid_argument("exchange_id is required"));
        }
        let direction = match WebSocketDirection::try_from(request.direction) {
            Ok(WebSocketDirection::ClientToServer) => htk_core::WsDirection::ClientToServer,
            Ok(WebSocketDirection::ServerToClient) => htk_core::WsDirection::ServerToClient,
            _ => {
                return Err(Status::invalid_argument(
                    "direction must be CLIENT_TO_SERVER or SERVER_TO_CLIENT",
                ))
            }
        };
        let opcode = u8::try_from(request.opcode)
            .map_err(|_| Status::invalid_argument("opcode must fit in one byte"))?;
        htk_core::ws::validate_outgoing_frame(opcode, &request.payload, request.fin)
            .map_err(Status::invalid_argument)?;

        let receiver = self
            .capture
            .ws_tunnels()
            .send(
                &request.exchange_id,
                direction,
                opcode,
                &request.payload,
                request.fin,
            )
            .map_err(injection_error)?;

        let reply = tokio::time::timeout(INJECTION_TIMEOUT, receiver)
            .await
            .map_err(|_| Status::failed_precondition("WebSocket tunnel did not accept the frame"))?
            .map_err(|_| Status::failed_precondition("WebSocket tunnel closed"))?;
        match reply {
            htk_core::InjectionReply::Failed => {
                Err(Status::failed_precondition("WebSocket tunnel closed"))
            }
            htk_core::InjectionReply::Captured(frame) => {
                Ok(Response::new(SendWebSocketFrameResponse {
                    frame: frame.map(|captured| self.injected_frame_message(captured)),
                }))
            }
            // The single-frame RPC never queues more than one frame; treat a
            // message reply defensively by returning its first frame.
            htk_core::InjectionReply::CapturedMessage(frames) => {
                Ok(Response::new(SendWebSocketFrameResponse {
                    frame: frames
                        .into_iter()
                        .next()
                        .map(|captured| self.injected_frame_message(captured)),
                }))
            }
        }
    }

    /// Inject exactly one (optionally fragmented) message. Validation happens
    /// before the tunnel lookup, so malformed sequences are INVALID_ARGUMENT
    /// even for a closed exchange.
    async fn send_web_socket_frames(
        &self,
        request: Request<SendWebSocketFramesRequest>,
    ) -> Result<Response<SendWebSocketFramesResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.exchange_id.is_empty() {
            return Err(Status::invalid_argument("exchange_id is required"));
        }
        let direction = match WebSocketDirection::try_from(request.direction) {
            Ok(WebSocketDirection::ClientToServer) => htk_core::WsDirection::ClientToServer,
            Ok(WebSocketDirection::ServerToClient) => htk_core::WsDirection::ServerToClient,
            _ => {
                return Err(Status::invalid_argument(
                    "direction must be CLIENT_TO_SERVER or SERVER_TO_CLIENT",
                ))
            }
        };
        if request.frames.is_empty() {
            return Err(Status::invalid_argument(
                "frames must contain one complete message",
            ));
        }

        let mut owned: Vec<(u8, Vec<u8>, bool)> = Vec::with_capacity(request.frames.len());
        for (index, frame) in request.frames.iter().enumerate() {
            let opcode = u8::try_from(frame.opcode).map_err(|_| {
                Status::invalid_argument(format!("frame {index}: opcode must fit in one byte"))
            })?;
            owned.push((opcode, frame.payload.to_vec(), frame.fin));
        }
        let frames: Vec<htk_core::ws::OutgoingFrame<'_>> = owned
            .iter()
            .map(|(opcode, payload, fin)| htk_core::ws::OutgoingFrame {
                opcode: *opcode,
                payload,
                fin: *fin,
            })
            .collect();
        htk_core::ws::validate_outgoing_message(&frames).map_err(Status::invalid_argument)?;

        let receiver = self
            .capture
            .ws_tunnels()
            .send_message(&request.exchange_id, direction, &frames)
            .map_err(injection_error)?;

        let reply = tokio::time::timeout(INJECTION_TIMEOUT, receiver)
            .await
            .map_err(|_| {
                Status::failed_precondition("WebSocket tunnel did not accept the message")
            })?
            .map_err(|_| Status::failed_precondition("WebSocket tunnel closed"))?;
        let captured = match reply {
            htk_core::InjectionReply::Failed => {
                return Err(Status::failed_precondition("WebSocket tunnel closed"))
            }
            htk_core::InjectionReply::Captured(frame) => frame.into_iter().collect(),
            htk_core::InjectionReply::CapturedMessage(frames) => frames,
        };
        Ok(Response::new(SendWebSocketFramesResponse {
            frames: captured
                .into_iter()
                .map(|frame| self.injected_frame_message(frame))
                .collect(),
        }))
    }

    async fn get_sse_events(
        &self,
        request: Request<GetSseEventsRequest>,
    ) -> Result<Response<GetSseEventsResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.exchange_id.is_empty() {
            return Err(Status::invalid_argument("exchange_id is required"));
        }
        let limit = request.limit.min(10_000) as usize;
        let page = self
            .capture
            .sse_events(&request.exchange_id, request.offset as usize, limit)
            .map_err(|error| Status::internal(error.to_string()))?;
        Ok(Response::new(GetSseEventsResponse {
            events: page
                .events
                .iter()
                .map(|event| stored_sse_event(&request.exchange_id, event))
                .collect(),
            total: page.total,
        }))
    }

    async fn update_filter(
        &self,
        request: Request<UpdateFilterRequest>,
    ) -> Result<Response<Filter>, Status> {
        self.authorize(&request)?;
        Ok(Response::new(Filter::default()))
    }

    async fn replay_exchange(
        &self,
        request: Request<ReplayExchangeRequest>,
    ) -> Result<Response<ReplayResult>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();

        let body_override = match (&request.override_body_bytes, &request.override_body) {
            (Some(bytes), _) => Some(bytes.clone()),
            (None, Some(blob)) if !blob.blob_id.is_empty() => Some(
                self.store
                    .get_blob(&blob.blob_id)
                    .map_err(|error| Status::internal(error.to_string()))?
                    .ok_or_else(|| Status::not_found("unknown override body blob"))?,
            ),
            _ => None,
        };
        let overrides = replay::ReplayOverrides {
            method: request.override_method.clone(),
            url: request.override_url.clone(),
            headers: request
                .override_headers
                .iter()
                .map(|header| (header.name.clone(), header.value.clone()))
                .collect(),
            remove_headers: request.remove_headers.clone(),
            body: body_override,
        };

        let outcome = replay::replay(
            &self.store,
            &request.exchange_id,
            &overrides,
            REPLAY_TIMEOUT,
        )
        .await
        .map_err(|error| Status::unavailable(format!("replay failed: {error:#}")))?
        .ok_or_else(|| Status::not_found("unknown exchange"))?;

        let now_ms = chrono::Utc::now().timestamp_millis();
        let replay_id = format!(
            "rp_{now_ms}_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let started = ExchangeStarted {
            exchange_id: replay_id.clone(),
            started_at_unix_ms: now_ms,
            method: outcome.request_method.clone(),
            url: outcome.request_url.clone(),
            http_version: "http/1.1".to_string(),
            tls: outcome.request_url.starts_with("https://"),
            client_address: "replay".to_string(),
            parent_exchange_id: String::new(),
        };
        let request_stored = if outcome.request_body.is_empty() {
            None
        } else {
            Some(
                self.store
                    .put_blob(&outcome.request_body)
                    .map_err(|error| Status::internal(error.to_string()))?,
            )
        };
        let response_stored = if outcome.response.body.is_empty() {
            None
        } else {
            Some(
                self.store
                    .put_blob(&outcome.response.body)
                    .map_err(|error| Status::internal(error.to_string()))?,
            )
        };
        let trailers = outcome.response.trailers.clone();
        let completed = ExchangeCompleted {
            exchange_id: replay_id.clone(),
            ended_at_unix_ms: now_ms + outcome.response.duration_ms as i64,
            status_code: outcome.response.status as u32,
            response_body_bytes: outcome.response.body.len() as u64,
            timing: Some(Timing {
                ttfb_ms: outcome.response.duration_ms.min(u32::MAX as u64) as u32,
                ..Default::default()
            }),
            request_body: request_stored.as_ref().map(to_proto_blob),
            response_body: response_stored.as_ref().map(to_proto_blob),
            trailers: to_proto_headers(&trailers),
            request_trailers: to_proto_headers(&outcome.request_trailers),
        };

        // Replays are first-class traffic: record them so they appear as rows
        // in the active session and survive alongside captures. The row keeps
        // the final request (after redirects), not the stored one.
        self.capture.record(&Exchange {
            id: replay_id,
            started_at: chrono::Local::now()
                .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
                .to_string(),
            duration_ms: outcome.response.duration_ms,
            tls: outcome.request_url.starts_with("https://"),
            method: outcome.request_method.clone(),
            url: outcome.request_url.clone(),
            status: outcome.response.status,
            protocol: "http/1.1".to_string(),
            request_headers: outcome.request_headers.clone(),
            response_headers: outcome.response.headers.clone(),
            trailers: outcome.response.trailers.clone(),
            request_trailers: outcome.request_trailers.clone(),
            request_body_bytes: outcome.request_body.len(),
            response_body_bytes: outcome.response.body.len(),
            client: "replay".to_string(),
            parent_exchange_id: None,
            session_id: None,
            request_body: request_stored,
            response_body: response_stored,
        });

        Ok(Response::new(ReplayResult {
            started: Some(started),
            completed: Some(completed),
            redirect_count: outcome.redirects.len() as u32,
            trailers: to_proto_headers(&outcome.response.trailers),
        }))
    }

    async fn export_session(
        &self,
        request: Request<ExportSessionRequest>,
    ) -> Result<Response<ExportSessionResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        let format = ExportFormat::try_from(request.format).unwrap_or(ExportFormat::Unspecified);
        if !matches!(format, ExportFormat::Unspecified | ExportFormat::Har) {
            return Err(Status::invalid_argument("only HAR export is supported"));
        }

        let session = self
            .store
            .session(&request.session_id)
            .map_err(|error| Status::internal(error.to_string()))?
            .ok_or_else(|| Status::not_found("unknown session"))?;
        let exchanges = self
            .store
            .session_exchanges(&session.id)
            .map_err(|error| Status::internal(error.to_string()))?;
        let har = har::export(&session, &exchanges, &self.store)
            .map_err(|error| Status::internal(format!("HAR export failed: {error:#}")))?;
        let blob = self
            .store
            .put_blob(&har)
            .map_err(|error| Status::internal(error.to_string()))?;

        Ok(Response::new(ExportSessionResponse {
            blob_id: blob.id,
            size: blob.size,
        }))
    }

    async fn import_har(
        &self,
        request: Request<ImportHarRequest>,
    ) -> Result<Response<Session>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.json.is_empty() {
            return Err(Status::invalid_argument("HAR document is empty"));
        }
        if request.json.len() > MAX_HAR_IMPORT_BYTES {
            return Err(Status::invalid_argument(format!(
                "HAR document is {} bytes; the limit is {MAX_HAR_IMPORT_BYTES}",
                request.json.len()
            )));
        }

        let name = request.name.trim().to_string();
        let store = Arc::clone(&self.store);
        let bytes = request.json;
        let outcome = tokio::task::spawn_blocking(move || {
            har_import::import(
                &bytes,
                &name,
                &store,
                har_import::ImportOptions {
                    max_body_bytes: HAR_IMPORT_BODY_CAP,
                },
            )
        })
        .await
        .map_err(|error| Status::internal(format!("HAR import task failed: {error}")))?
        .map_err(|error| Status::invalid_argument(format!("HAR import failed: {error:#}")))?;

        // The imported session is closed by construction: `to_proto_session`
        // derives CLOSED from `ended_at`.
        Ok(Response::new(to_proto_session(&outcome.session, false)))
    }

    async fn rename_session(
        &self,
        request: Request<RenameSessionRequest>,
    ) -> Result<Response<Session>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.session_id.is_empty() {
            return Err(Status::invalid_argument("session_id is required"));
        }
        let name = request.name.trim();
        if name.is_empty() {
            return Err(Status::invalid_argument("name must not be empty"));
        }
        let session = self
            .capture
            .rename_session(&request.session_id, name)
            .map_err(|error| Status::internal(error.to_string()))?
            .ok_or_else(|| Status::not_found("unknown session"))?;
        let recording = self.capture.is_recording()
            && self
                .capture
                .active_session()
                .is_some_and(|active| active.id == session.id);
        Ok(Response::new(to_proto_session(&session, recording)))
    }

    async fn delete_session(
        &self,
        request: Request<DeleteSessionRequest>,
    ) -> Result<Response<Empty>, Status> {
        self.authorize(&request)?;
        let session_id = request.into_inner().session_id;
        if session_id.is_empty() {
            return Err(Status::invalid_argument("session_id is required"));
        }
        // The active session is still receiving captures (recording or paused);
        // deleting it would pull rows out from under the live view.
        if self
            .capture
            .active_session()
            .is_some_and(|active| active.id == session_id)
        {
            return Err(Status::failed_precondition(
                "cannot delete the active session; stop it first",
            ));
        }
        self.store
            .delete_session(&session_id)
            .map_err(|error| Status::internal(error.to_string()))?
            .ok_or_else(|| Status::not_found("unknown session"))?;
        Ok(Response::new(Empty {}))
    }

    async fn send_api_request(
        &self,
        request: Request<ApiSendRequest>,
    ) -> Result<Response<ApiSendResponse>, Status> {
        self.authorize(&request)?;
        let document = request.into_inner().document;
        if document.trim().is_empty() {
            return Err(Status::invalid_argument("request document is required"));
        }
        let parse_document = document.clone();
        let max_body_bytes = self.api_client.max_body_bytes();
        let parse_started = std::time::Instant::now();
        let spec = tokio::task::spawn_blocking(move || {
            RequestSpec::parse_with_limits(&parse_document, max_body_bytes)
        })
        .await
        .map_err(|error| Status::internal(format!("request parse task failed: {error}")))?
        .map_err(|error| Status::invalid_argument(format!("invalid request spec: {error:#}")))?;
        let parse_ms = parse_started.elapsed().as_secs_f64() * 1000.0;

        let started_at_unix_ms = chrono::Utc::now().timestamp_millis();
        let response = self.api_client.send(&spec).await;

        // Record every send, including transport failures (status 0), so the
        // history list explains what happened.
        record_api_history(
            Arc::clone(&self.api),
            &spec.method,
            &spec.url,
            &document,
            response.status,
            response.duration_ms,
            started_at_unix_ms,
        )
        .await;

        Ok(Response::new(ApiSendResponse {
            status: response.status as u32,
            headers: to_proto_headers(&response.headers),
            body: response.body,
            trailers: to_proto_headers(&response.trailers),
            duration_ms: response.duration_ms.min(i64::MAX as u64) as i64,
            final_url: response.final_url,
            redirect_count: response.redirect_count,
            protocol: response.protocol,
            error: response.error.unwrap_or_default(),
            redirect_set_cookies: to_proto_headers(&response.redirect_set_cookies),
            prepare_ms: response.timings.prepare_ms + parse_ms,
            socket_ms: response.timings.socket_ms,
            dns_ms: response.timings.dns_ms,
            tcp_ms: response.timings.tcp_ms,
            tls_ms: response.timings.tls_ms,
            ttfb_ms: response.timings.ttfb_ms,
            download_ms: response.timings.download_ms,
            process_ms: response.timings.process_ms,
            certificate_cn: response.timings.certificate_cn.unwrap_or_default(),
            certificate_issuer_cn: response.timings.certificate_issuer_cn.unwrap_or_default(),
            certificate_valid_until: response.timings.certificate_valid_until.unwrap_or_default(),
        }))
    }

    async fn stream_api_request(
        &self,
        request: Request<ApiSendRequest>,
    ) -> Result<Response<Self::StreamApiRequestStream>, Status> {
        self.authorize(&request)?;
        let document = request.into_inner().document;
        if document.trim().is_empty() {
            return Err(Status::invalid_argument("request document is required"));
        }
        let parse_document = document.clone();
        let max_body_bytes = self.api_client.max_body_bytes();
        let spec = tokio::task::spawn_blocking(move || {
            RequestSpec::parse_with_limits(&parse_document, max_body_bytes)
        })
        .await
        .map_err(|error| Status::internal(format!("request parse task failed: {error}")))?
        .map_err(|error| Status::invalid_argument(format!("invalid request spec: {error:#}")))?;

        let started_at_unix_ms = chrono::Utc::now().timestamp_millis();
        // Runtime failures after the stream starts (connect, TLS, timeout,
        // h1/h3 rejection) become `error` events, never RPC failures.
        let (sender, receiver) = mpsc::channel(32);
        let client = self.api_client.clone();
        let api = Arc::clone(&self.api);
        tokio::spawn(run_stream_api_request(
            client,
            api,
            spec,
            document,
            started_at_unix_ms,
            sender,
        ));
        Ok(Response::new(Box::pin(ReceiverStream::new(receiver))))
    }

    async fn bidi_api_request(
        &self,
        request: Request<Streaming<ApiStreamClientMessage>>,
    ) -> Result<Response<Self::BidiApiRequestStream>, Status> {
        self.authorize(&request)?;
        let mut inbound = request.into_inner();

        // The stream must start with `open`, so the RequestSpec can be parsed
        // and rejected before any upstream connection is opened. Failures after
        // this point become `error` events, never RPC failures.
        let first = inbound
            .message()
            .await
            .map_err(|status| Status::internal(format!("read request stream: {status}")))?;
        let Some(first) = first else {
            return Err(Status::invalid_argument(
                "the request stream must start with an `open` message",
            ));
        };
        if first.kind != "open" {
            return Err(Status::invalid_argument(format!(
                "the first client message must be `open` (got {:?})",
                first.kind
            )));
        }
        let document = first.document;
        if document.trim().is_empty() {
            return Err(Status::invalid_argument("request document is required"));
        }
        let parse_document = document.clone();
        let max_body_bytes = self.api_client.max_body_bytes();
        let spec = tokio::task::spawn_blocking(move || {
            RequestSpec::parse_with_limits(&parse_document, max_body_bytes)
        })
        .await
        .map_err(|error| Status::internal(format!("request parse task failed: {error}")))?
        .map_err(|error| Status::invalid_argument(format!("invalid request spec: {error:#}")))?;

        let started_at_unix_ms = chrono::Utc::now().timestamp_millis();
        let (sender, receiver) = mpsc::channel(32);
        let client = self.api_client.clone();
        let api = Arc::clone(&self.api);
        tokio::spawn(run_bidi_api_request(
            client,
            api,
            spec,
            document,
            started_at_unix_ms,
            inbound,
            sender,
        ));
        Ok(Response::new(Box::pin(ReceiverStream::new(receiver))))
    }

    async fn list_api_collections(
        &self,
        request: Request<Empty>,
    ) -> Result<Response<ApiCollectionList>, Status> {
        self.authorize(&request)?;
        let api = Arc::clone(&self.api);
        let collections = tokio::task::spawn_blocking(move || api.list_collections())
            .await
            .map_err(|error| Status::internal(format!("collection task failed: {error}")))?
            .map_err(api_store_status)?;
        Ok(Response::new(ApiCollectionList {
            collections: collections.into_iter().map(collection_message).collect(),
        }))
    }

    async fn save_api_collection(
        &self,
        request: Request<ApiCollectionDocument>,
    ) -> Result<Response<ApiCollectionDocument>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        if request.document.trim().is_empty() {
            return Err(Status::invalid_argument("collection document is required"));
        }
        let input = CollectionDocument {
            id: request.id,
            name: request.name,
            document: request.document,
            updated_at_unix_ms: request.updated_at_unix_ms,
        };
        let api = Arc::clone(&self.api);
        let saved = tokio::task::spawn_blocking(move || api.save_collection(input))
            .await
            .map_err(|error| Status::internal(format!("collection task failed: {error}")))?
            .map_err(api_store_status)?;
        Ok(Response::new(collection_message(saved)))
    }

    async fn delete_api_collection(
        &self,
        request: Request<ApiDocumentId>,
    ) -> Result<Response<Empty>, Status> {
        self.authorize(&request)?;
        let id = request.into_inner().id;
        if id.trim().is_empty() {
            return Err(Status::invalid_argument("collection id is required"));
        }
        let delete_id = id.clone();
        let api = Arc::clone(&self.api);
        let deleted = tokio::task::spawn_blocking(move || api.delete_collection(&delete_id))
            .await
            .map_err(|error| Status::internal(format!("collection task failed: {error}")))?
            .map_err(api_store_status)?;
        if !deleted {
            return Err(Status::not_found("unknown collection"));
        }
        // Deleting a collection also drops its API cookie-jar context so old
        // session cookies can never be reattached to a future collection id.
        self.api_client.clear_cookie_context(&id);
        Ok(Response::new(Empty {}))
    }

    async fn clear_api_cookies(
        &self,
        request: Request<ApiDocumentId>,
    ) -> Result<Response<Empty>, Status> {
        self.authorize(&request)?;
        let id = request.into_inner().id;
        if id.trim().is_empty() {
            return Err(Status::invalid_argument("collection id is required"));
        }
        self.api_client.clear_cookie_context(&id);
        Ok(Response::new(Empty {}))
    }

    async fn list_api_history(
        &self,
        request: Request<ApiHistoryRequest>,
    ) -> Result<Response<ApiHistoryResponse>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        let api = Arc::clone(&self.api);
        let page =
            tokio::task::spawn_blocking(move || api.list_history(request.offset, request.limit))
                .await
                .map_err(|error| Status::internal(format!("history task failed: {error}")))?
                .map_err(api_store_status)?;
        Ok(Response::new(ApiHistoryResponse {
            entries: page
                .entries
                .into_iter()
                .map(|entry| ApiHistoryEntry {
                    id: entry.id,
                    method: entry.method,
                    url: entry.url,
                    status: entry.status as u32,
                    duration_ms: entry.duration_ms.min(i64::MAX as u64) as i64,
                    started_at_unix_ms: entry.started_at_unix_ms,
                    request_document: entry.request_document,
                })
                .collect(),
            total: page.total,
        }))
    }

    async fn clear_api_history(&self, request: Request<Empty>) -> Result<Response<Empty>, Status> {
        self.authorize(&request)?;
        let api = Arc::clone(&self.api);
        tokio::task::spawn_blocking(move || api.clear_history())
            .await
            .map_err(|error| Status::internal(format!("history task failed: {error}")))?
            .map_err(api_store_status)?;
        Ok(Response::new(Empty {}))
    }

    async fn proxy_tunnel(
        &self,
        request: Request<tonic::Streaming<TunnelData>>,
    ) -> Result<Response<Self::ProxyTunnelStream>, Status> {
        self.authorize(&request)?;
        // Remote calls carry the device id so each companion has its own
        // concurrency allowance; local CLI/test callers share one bucket.
        let device = request
            .extensions()
            .get::<crate::remote::RemoteDevice>()
            .map(|device| device.id.clone())
            .unwrap_or_else(|| "local".to_string());
        let Some(permit) = self.tunnels.try_acquire(&device) else {
            return Err(Status::resource_exhausted(format!(
                "too many active proxy tunnels for this device (max {})",
                self.tunnels.max_per_device()
            )));
        };
        let port = self.status.proxy_port;
        if port == 0 || port > u16::MAX as u32 {
            return Err(Status::failed_precondition(
                "the daemon proxy listener is not configured",
            ));
        }
        let proxy = SocketAddr::from((Ipv4Addr::LOCALHOST, port as u16));
        let upstream = TcpStream::connect(proxy).await.map_err(|error| {
            Status::unavailable(format!("connect to the local proxy failed: {error}"))
        })?;
        // The proxy sees this socket's address as its client, which is how it
        // knows the traffic comes from a phone.
        let phone = upstream
            .local_addr()
            .map(|address| self.capture.tls_passthrough().register_phone(address))
            .map_err(|error| Status::internal(format!("local proxy address: {error}")))?;
        let stream = tunnel_stream(
            request.into_inner(),
            upstream,
            self.tunnels.idle_timeout(),
            (permit, phone),
        );
        Ok(Response::new(Box::pin(stream)))
    }

    async fn get_ca_certificate(
        &self,
        request: Request<Empty>,
    ) -> Result<Response<CaCertificate>, Status> {
        self.authorize(&request)?;
        let path = self.status.ca_path.trim();
        if path.is_empty() {
            return Err(Status::failed_precondition(
                "the daemon CA path is not configured",
            ));
        }
        let path = PathBuf::from(path);
        let pem = tokio::fs::read(&path).await.map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                Status::not_found(format!("CA certificate not found at {}", path.display()))
            } else {
                Status::internal(format!("read CA certificate failed: {error}"))
            }
        })?;
        if pem.is_empty() {
            return Err(Status::failed_precondition(format!(
                "CA certificate at {} is empty",
                path.display()
            )));
        }
        // The phone fetches this when it checks whether the certificate is
        // installed, so apps that refused it before may accept it now.
        self.capture.tls_passthrough().forget_rejections();
        // The trust anchor only: the private key lives beside it and is never
        // returned over any RPC.
        Ok(Response::new(CaCertificate {
            pem,
            path: path.display().to_string(),
        }))
    }
}

#[tonic::async_trait]
impl PairingService for Daemon {
    async fn begin_pairing(
        &self,
        request: Request<BeginPairingRequest>,
    ) -> Result<Response<PairingOffer>, Status> {
        self.authorize(&request)?;
        let status = self.pairing.remote.status().await;
        if !status.enabled {
            return Err(Status::failed_precondition(
                "remote access is disabled; enable it (--remote on or SetRemoteAccess) before pairing",
            ));
        }
        let Some((host, port)) = self.pairing.remote.offer_address().await else {
            return Err(Status::failed_precondition(
                "remote listener is not running; enable remote access before pairing",
            ));
        };
        let request = request.into_inner();
        let name = if request.device_name.trim().is_empty() {
            "Companion".to_string()
        } else {
            request.device_name.trim().chars().take(64).collect()
        };
        let kind = if request.device_kind.trim().is_empty() {
            "unknown".to_string()
        } else {
            request.device_kind.trim().chars().take(32).collect()
        };
        let begin = self
            .pairing
            .sessions
            .begin(&name, &kind)
            .map_err(|error| Status::resource_exhausted(error.to_string()))?;
        let identity = self.pairing.remote.identity();
        Ok(Response::new(PairingOffer {
            pairing_id: begin.pairing_id,
            code: begin.code,
            expires_at_unix_ms: begin.expires_at_unix_ms,
            host_certificate_fingerprint: identity.fingerprint().to_vec(),
            host,
            port,
            host_certificate: identity.certificate_der().to_vec(),
        }))
    }

    async fn claim_pairing(
        &self,
        request: Request<ClaimPairingRequest>,
    ) -> Result<Response<PairingResult>, Status> {
        self.authorize(&request)?;
        Err(Status::failed_precondition(
            "pairing must be claimed over the remote TLS listener",
        ))
    }

    async fn revoke_device(
        &self,
        request: Request<RevokeDeviceRequest>,
    ) -> Result<Response<Empty>, Status> {
        self.authorize(&request)?;
        let device_id = request.into_inner().device_id;
        if device_id.trim().is_empty() {
            return Err(Status::invalid_argument("device_id is required"));
        }
        match self
            .pairing
            .devices
            .revoke(device_id.trim())
            .map_err(|error| Status::internal(error.to_string()))?
        {
            true => Ok(Response::new(Empty {})),
            false => Err(Status::not_found("unknown device")),
        }
    }

    async fn list_devices(
        &self,
        request: Request<Empty>,
    ) -> Result<Response<PairedDeviceList>, Status> {
        self.authorize(&request)?;
        let devices = self
            .pairing
            .devices
            .list()
            .into_iter()
            .map(|device| PairedDevice {
                id: device.id,
                name: device.name,
                kind: device.kind,
                created_at_unix_ms: device.created_at_unix_ms,
                last_seen_unix_ms: device.last_seen_unix_ms,
            })
            .collect();
        Ok(Response::new(PairedDeviceList { devices }))
    }

    async fn get_remote_status(
        &self,
        request: Request<Empty>,
    ) -> Result<Response<RemoteStatus>, Status> {
        self.authorize(&request)?;
        Ok(Response::new(self.pairing.remote.status().await))
    }

    async fn set_remote_access(
        &self,
        request: Request<RemoteAccessRequest>,
    ) -> Result<Response<RemoteStatus>, Status> {
        self.authorize(&request)?;
        let request = request.into_inner();
        let listen = if request.listen.trim().is_empty() {
            None
        } else {
            Some(
                request
                    .listen
                    .trim()
                    .parse::<SocketAddr>()
                    .map_err(|error| {
                        Status::invalid_argument(format!("listen must be host:port: {error}"))
                    })?,
            )
        };
        self.settings
            .set_remote_access(
                request.enabled,
                listen.map(|addr| addr.to_string()).as_deref(),
            )
            .map_err(|error| Status::internal(format!("persist remote access: {error}")))?;
        let status = self
            .pairing
            .remote
            .set_enabled(request.enabled, listen)
            .await?;
        Ok(Response::new(status))
    }
}

fn collection_message(document: CollectionDocument) -> ApiCollectionDocument {
    ApiCollectionDocument {
        id: document.id,
        name: document.name,
        document: document.document,
        updated_at_unix_ms: document.updated_at_unix_ms,
    }
}

fn api_store_status(error: htk_core::ApiStoreError) -> Status {
    match error {
        htk_core::ApiStoreError::InvalidArgument(message) => Status::invalid_argument(message),
        htk_core::ApiStoreError::NotFound(message) => Status::not_found(message),
        htk_core::ApiStoreError::Internal(message) => Status::internal(message),
    }
}

fn host_of(url: &str) -> &str {
    let rest = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    let end = rest.find(['/', '?']).unwrap_or(rest.len());
    let authority = &rest[..end];
    match authority.rsplit_once(':') {
        Some((host, port)) if port.parse::<u16>().is_ok() => host,
        _ => authority,
    }
}

fn host_matches(host: &str, pattern: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let pattern = pattern.to_ascii_lowercase();
    host == pattern || host.ends_with(&format!(".{pattern}"))
}

/// Server-side filter: an event that does not match is never sent to the client.
fn matches_filter(filter: &Filter, exchange: &Exchange) -> bool {
    let host = host_of(&exchange.url);

    if !filter.include_hosts.is_empty()
        && !filter
            .include_hosts
            .iter()
            .any(|pattern| host_matches(host, pattern))
    {
        return false;
    }
    if filter
        .exclude_hosts
        .iter()
        .any(|pattern| host_matches(host, pattern))
    {
        return false;
    }
    if !filter.methods.is_empty()
        && !filter
            .methods
            .iter()
            .any(|method| method.eq_ignore_ascii_case(&exchange.method))
    {
        return false;
    }
    if !filter.status_classes.is_empty()
        && !filter
            .status_classes
            .contains(&((exchange.status / 100) as u32))
    {
        return false;
    }
    if !filter.text.is_empty() {
        let needle = filter.text.to_ascii_lowercase();
        let mut haystack = format!(
            "{} {} {} {}",
            exchange.url, exchange.method, exchange.status, exchange.client
        );
        for (name, value) in exchange
            .request_headers
            .iter()
            .chain(exchange.response_headers.iter())
            .chain(exchange.request_trailers.iter())
            .chain(exchange.trailers.iter())
        {
            haystack.push(' ');
            haystack.push_str(name);
            haystack.push_str(": ");
            haystack.push_str(value);
        }
        let haystack = haystack.to_ascii_lowercase();
        if !haystack.contains(&needle) {
            return false;
        }
    }
    true
}

async fn connect(transport: &Transport) -> Result<CaptureServiceClient<tonic::transport::Channel>> {
    match transport {
        Transport::Tcp(addr) => Ok(CaptureServiceClient::connect(format!("http://{addr}")).await?),
        Transport::Uds(path) => {
            #[cfg(unix)]
            {
                let path = path.clone();
                let channel = tonic::transport::Endpoint::try_from("http://[::]:50051")?
                    .connect_with_connector(tower::service_fn(move |_: tonic::transport::Uri| {
                        let path = path.clone();
                        async move {
                            Ok::<_, std::io::Error>(hyper_util::rt::TokioIo::new(
                                tokio::net::UnixStream::connect(path).await?,
                            ))
                        }
                    }))
                    .await?;
                Ok(CaptureServiceClient::new(channel))
            }
            #[cfg(not(unix))]
            {
                let _ = path;
                bail!("Unix domain sockets are not supported on this platform; use --grpc")
            }
        }
    }
}

#[allow(clippy::result_large_err)]
fn authorized<T>(message: T, token: &str) -> Result<Request<T>> {
    let mut request = Request::new(message);
    request.metadata_mut().insert(
        "authorization",
        tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
            .context("token metadata")?,
    );
    Ok(request)
}

/// `htk start` — begin a session (idempotent while one is recording).
pub async fn start_capture(transport: Transport, token_file: &Path, name: &str) -> Result<Session> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;
    let response = client
        .start_session(authorized(
            StartSessionRequest {
                name: name.to_string(),
                retention: None,
            },
            &token,
        )?)
        .await?;
    Ok(response.into_inner())
}

/// `htk stop` — end the recording session.
pub async fn stop_capture(transport: Transport, token_file: &Path) -> Result<Session> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;
    let response = client
        .stop_session(authorized(
            StopSessionRequest {
                session_id: String::new(),
            },
            &token,
        )?)
        .await?;
    Ok(response.into_inner())
}

/// `htk pause` — stop recording without closing the session.
pub async fn pause_capture(transport: Transport, token_file: &Path) -> Result<Session> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;
    let response = client
        .pause_session(authorized(
            SessionControlRequest {
                session_id: String::new(),
            },
            &token,
        )?)
        .await?;
    Ok(response.into_inner())
}

/// `htk resume` — continue the paused session.
pub async fn resume_capture(transport: Transport, token_file: &Path) -> Result<Session> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;
    let response = client
        .resume_session(authorized(
            SessionControlRequest {
                session_id: String::new(),
            },
            &token,
        )?)
        .await?;
    Ok(response.into_inner())
}

/// `htk sessions` — list recorded sessions.
pub async fn list_sessions(
    transport: Transport,
    token_file: &Path,
    limit: u32,
) -> Result<Vec<Session>> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;
    let response = client
        .list_sessions(authorized(ListSessionsRequest { limit }, &token)?)
        .await?;
    Ok(response.into_inner().sessions)
}

/// `htk sessions rename` — set a session's display name.
pub async fn rename_session(
    transport: Transport,
    token_file: &Path,
    session_id: &str,
    name: &str,
) -> Result<Session> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;
    let response = client
        .rename_session(authorized(
            RenameSessionRequest {
                session_id: session_id.to_string(),
                name: name.to_string(),
            },
            &token,
        )?)
        .await?;
    Ok(response.into_inner())
}

/// `htk sessions delete` — remove a historical session and its data.
pub async fn delete_session(
    transport: Transport,
    token_file: &Path,
    session_id: &str,
) -> Result<()> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;
    client
        .delete_session(authorized(
            DeleteSessionRequest {
                session_id: session_id.to_string(),
            },
            &token,
        )?)
        .await?;
    Ok(())
}

/// `htk get-blob` — fetch a stored body by id.
pub async fn get_blob(
    transport: Transport,
    token_file: &Path,
    blob_id: &str,
    offset: u64,
    length: u64,
) -> Result<Vec<u8>> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;

    let mut request = Request::new(GetBlobRangeRequest {
        blob_id: blob_id.to_string(),
        offset,
        length,
    });
    request.metadata_mut().insert(
        "authorization",
        tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
            .context("token metadata")?,
    );

    let response = client.get_blob_range(request).await?.into_inner();
    Ok(response.data)
}

/// `htk replay` — resend a stored exchange to its origin.
pub async fn replay(
    transport: Transport,
    token_file: &Path,
    exchange_id: &str,
    headers: Vec<(String, String)>,
    remove_headers: Vec<String>,
    body: Option<Vec<u8>>,
) -> Result<ReplayResult> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;

    let request = ReplayExchangeRequest {
        exchange_id: exchange_id.to_string(),
        override_method: None,
        override_url: None,
        override_headers: headers
            .into_iter()
            .map(|(name, value)| ProtoHeader {
                name,
                value,
                sensitive: false,
            })
            .collect(),
        override_body: None,
        override_body_bytes: body,
        remove_headers,
    };

    let response = client.replay_exchange(authorized(request, &token)?).await?;
    Ok(response.into_inner())
}

/// `htk export` — build a HAR for a session and write it to `out`.
pub async fn export(
    transport: Transport,
    token_file: &Path,
    session_id: &str,
    out: &Path,
) -> Result<ExportSessionResponse> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;

    let response = client
        .export_session(authorized(
            ExportSessionRequest {
                session_id: session_id.to_string(),
                format: ExportFormat::Har as i32,
            },
            &token,
        )?)
        .await?
        .into_inner();

    let bytes = get_blob(transport, token_file, &response.blob_id, 0, 0).await?;
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    std::fs::write(out, &bytes).with_context(|| format!("write {}", out.display()))?;
    Ok(response)
}

/// `htk import` — parse a HAR document into a new closed session.
pub async fn import_har(
    transport: Transport,
    token_file: &Path,
    bytes: Vec<u8>,
    name: Option<String>,
) -> Result<Session> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;

    let response = client
        .import_har(authorized(
            ImportHarRequest {
                json: bytes,
                name: name.unwrap_or_default(),
            },
            &token,
        )?)
        .await?;
    Ok(response.into_inner())
}

/// `htk rules` — read or replace the interception rules.
pub async fn rules(transport: Transport, token_file: &Path, set: Option<PathBuf>) -> Result<()> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;

    if let Some(path) = set {
        let json = std::fs::read_to_string(&path)
            .with_context(|| format!("read rules {}", path.display()))?;
        let mut request = Request::new(SetRulesRequest { json });
        request.metadata_mut().insert(
            "authorization",
            tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
                .context("token metadata")?,
        );
        let document = client.set_rules(request).await?.into_inner();
        println!("{}", document.json);
    } else {
        let mut request = Request::new(GetRulesRequest {});
        request.metadata_mut().insert(
            "authorization",
            tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
                .context("token metadata")?,
        );
        let document = client.get_rules(request).await?.into_inner();
        println!("{}", document.json);
    }
    Ok(())
}

/// `htk search` — full-text search over stored captures.
pub async fn search(
    transport: Transport,
    token_file: &Path,
    query: String,
    session_id: Option<String>,
    limit: u32,
) -> Result<()> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;

    let mut request = Request::new(SearchExchangesRequest {
        query,
        session_id: session_id.unwrap_or_default(),
        limit,
        ..Default::default()
    });
    request.metadata_mut().insert(
        "authorization",
        tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
            .context("token metadata")?,
    );
    let response = client.search_exchanges(request).await?.into_inner();

    for exchange in &response.exchanges {
        println!(
            "{} {:>3} {} {}",
            exchange.started_at_unix_ms, exchange.status, exchange.method, exchange.url
        );
    }
    println!("{} of {} matches", response.exchanges.len(), response.total);
    Ok(())
}

/// `htk tail` — stream capture events for the daemon.
pub async fn tail(transport: Transport, token_file: &Path, filter: Filter) -> Result<()> {
    let token = load_or_create_token(token_file)?;
    let mut client = connect(&transport).await?;

    let mut start = Request::new(StartSessionRequest {
        name: "tail".to_string(),
        retention: None,
    });
    start.metadata_mut().insert(
        "authorization",
        tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
            .context("token metadata")?,
    );
    let session = client.start_session(start).await?.into_inner();
    println!("attached to {} ({})", session.id, session.name);

    let mut request = Request::new(StreamEventsRequest {
        session_id: session.id.clone(),
        from_sequence: 0,
        filter: Some(filter),
    });
    request.metadata_mut().insert(
        "authorization",
        tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
            .context("token metadata")?,
    );

    let mut stream = client.stream_events(request).await?.into_inner();
    let mut pending: HashMap<String, (String, String)> = HashMap::new();

    while let Some(event) = stream.next().await {
        let event = event?;
        match event.event {
            Some(capture_event::Event::Started(started)) => {
                println!("→ {} {}", started.method, started.url);
                pending.insert(started.exchange_id, (started.method, started.url));
            }
            Some(capture_event::Event::Headers(headers)) => {
                println!(
                    "  {} request headers, {} response headers, status {}",
                    headers.request_headers.len(),
                    headers.response_headers.len(),
                    headers.status_code
                );
            }
            Some(capture_event::Event::Completed(completed)) => {
                let (method, url) = pending
                    .remove(&completed.exchange_id)
                    .unwrap_or_else(|| ("?".to_string(), String::new()));
                let elapsed = completed
                    .timing
                    .as_ref()
                    .map(|timing| timing.ttfb_ms)
                    .unwrap_or(0);
                println!(
                    "← {} {} {} ({} ms, {} B)",
                    completed.status_code, method, url, elapsed, completed.response_body_bytes
                );
                if let Some(blob) = &completed.response_body {
                    println!(
                        "  body {} ({} B, {})",
                        blob.blob_id, blob.size, blob.compression
                    );
                }
            }
            Some(capture_event::Event::Stats(stats)) => {
                eprintln!("! dropped {} events (backpressure)", stats.dropped_events);
            }
            _ => {}
        }
    }

    Ok(())
}

fn load_or_create_token(path: &Path) -> Result<String> {
    if let Ok(existing) = std::fs::read_to_string(path) {
        let token = existing.trim();
        if !token.is_empty() {
            return Ok(token.to_string());
        }
    }

    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, &token)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::*;
    use htk_proto::v1::WebSocketFrameSpec;

    fn exchange(method: &str, url: &str, status: u16) -> Exchange {
        Exchange {
            id: "ex_test".to_string(),
            started_at: "2026-01-01T00:00:00.000+00:00".to_string(),
            duration_ms: 5,
            tls: url.starts_with("https"),
            method: method.to_string(),
            url: url.to_string(),
            status,
            protocol: "http/1.1".to_string(),
            request_headers: Vec::new(),
            response_headers: Vec::new(),
            trailers: Vec::new(),
            request_trailers: Vec::new(),
            request_body_bytes: 0,
            response_body_bytes: 0,
            client: "127.0.0.1:5000".to_string(),
            parent_exchange_id: None,
            session_id: None,
            request_body: None,
            response_body: None,
        }
    }

    #[test]
    fn exposes_parent_exchange_id_on_start_and_stored_rows() {
        let mut child = exchange("GET", "https://example.com/asset.js", 200);
        child.parent_exchange_id = Some("ex_parent".to_string());

        let started = started_event(&child, "sess_1", &AtomicU64::new(0));
        let Some(capture_event::Event::Started(started)) = started.event else {
            panic!("expected a started event");
        };
        assert_eq!(started.parent_exchange_id, "ex_parent");

        let stored = to_stored_exchange(&child);
        assert_eq!(stored.parent_exchange_id, "ex_parent");
    }

    #[test]
    fn extracts_host_with_port_and_path() {
        assert_eq!(host_of("http://example.com/a/b"), "example.com");
        assert_eq!(
            host_of("https://api.example.com:8443/x?y=1"),
            "api.example.com"
        );
        assert_eq!(host_of("http://127.0.0.1:8080/"), "127.0.0.1");
    }

    #[test]
    fn includes_hosts_with_suffix_match() {
        let filter = Filter {
            include_hosts: vec!["example.com".to_string()],
            ..Default::default()
        };
        assert!(matches_filter(
            &filter,
            &exchange("GET", "https://example.com/", 200)
        ));
        assert!(matches_filter(
            &filter,
            &exchange("GET", "https://api.example.com/", 200)
        ));
        assert!(!matches_filter(
            &filter,
            &exchange("GET", "https://example.org/", 200)
        ));
    }

    #[test]
    fn excludes_hosts() {
        let filter = Filter {
            exclude_hosts: vec!["example.com".to_string()],
            ..Default::default()
        };
        assert!(!matches_filter(
            &filter,
            &exchange("GET", "https://example.com/", 200)
        ));
        assert!(matches_filter(
            &filter,
            &exchange("GET", "https://other.test/", 200)
        ));
    }

    #[test]
    fn filters_methods_status_and_text() {
        let filter = Filter {
            methods: vec!["POST".to_string()],
            ..Default::default()
        };
        assert!(matches_filter(
            &filter,
            &exchange("post", "https://example.com/", 201)
        ));
        assert!(!matches_filter(
            &filter,
            &exchange("GET", "https://example.com/", 200)
        ));

        let status = Filter {
            status_classes: vec![4, 5],
            ..Default::default()
        };
        assert!(matches_filter(
            &status,
            &exchange("GET", "https://example.com/", 404)
        ));
        assert!(!matches_filter(
            &status,
            &exchange("GET", "https://example.com/", 200)
        ));

        let text = Filter {
            text: "api".to_string(),
            ..Default::default()
        };
        assert!(matches_filter(
            &text,
            &exchange("GET", "https://api.example.com/", 200)
        ));
        assert!(!matches_filter(
            &text,
            &exchange("GET", "https://example.com/", 200)
        ));
    }

    #[test]
    fn empty_filter_matches_everything() {
        assert!(matches_filter(
            &Filter::default(),
            &exchange("GET", "http://x.test/", 200)
        ));
    }

    #[tokio::test]
    async fn rename_session_rpc_updates_the_active_session() {
        let (daemon, token, dir) = test_daemon("rename");
        let session = daemon.capture.start_session("before").expect("start");

        let renamed = daemon
            .rename_session(
                authorized(
                    RenameSessionRequest {
                        session_id: session.id.clone(),
                        name: "  After  ".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("rename")
            .into_inner();
        assert_eq!(renamed.name, "After");
        assert_eq!(renamed.state, SessionState::Recording as i32);
        assert_eq!(
            daemon.capture.active_session().expect("active").name,
            "After"
        );
        assert_eq!(
            daemon
                .store
                .session(&session.id)
                .expect("session")
                .expect("row")
                .name,
            "After"
        );

        let blank = daemon
            .rename_session(
                authorized(
                    RenameSessionRequest {
                        session_id: session.id.clone(),
                        name: "   ".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("blank name");
        assert_eq!(blank.code(), tonic::Code::InvalidArgument);

        let missing = daemon
            .rename_session(
                authorized(
                    RenameSessionRequest {
                        session_id: "sess_missing".to_string(),
                        name: "x".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("missing");
        assert_eq!(missing.code(), tonic::Code::NotFound);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn delete_session_rpc_rejects_the_active_session_and_removes_history() {
        let (daemon, token, dir) = test_daemon("delete");
        let active = daemon.capture.start_session("active").expect("start");

        let rejected = daemon
            .delete_session(
                authorized(
                    DeleteSessionRequest {
                        session_id: active.id.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("active delete");
        assert_eq!(rejected.code(), tonic::Code::FailedPrecondition);
        assert!(daemon.store.session(&active.id).expect("get").is_some());

        let old = daemon.store.create_session("old").expect("old");
        let mut former = exchange("GET", "https://old.test/", 200);
        former.session_id = Some(old.id.clone());
        daemon.store.insert(&former).expect("insert");

        daemon
            .delete_session(
                authorized(
                    DeleteSessionRequest {
                        session_id: old.id.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("delete");
        assert!(daemon.store.session(&old.id).expect("get").is_none());
        assert!(daemon.store.recent(10).expect("recent").is_empty());

        let missing = daemon
            .delete_session(
                authorized(DeleteSessionRequest { session_id: old.id }, &token)
                    .expect("authorized"),
            )
            .await
            .expect_err("missing");
        assert_eq!(missing.code(), tonic::Code::NotFound);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn import_har_rpc_creates_a_closed_session_with_counts() {
        let (daemon, token, dir) = test_daemon("import");
        let json = br#"{
            "log": {
                "version": "1.2",
                "creator": {"name": "test", "version": "1"},
                "entries": [
                    {
                        "startedDateTime": "2026-01-01T00:00:00.000Z",
                        "time": 12.5,
                        "request": {
                            "method": "GET",
                            "url": "https://example.com/a",
                            "httpVersion": "HTTP/2.0",
                            "headers": [{"name": "Accept", "value": "*/*"}]
                        },
                        "response": {
                            "status": 200,
                            "httpVersion": "HTTP/2.0",
                            "headers": [{"name": "Content-Type", "value": "text/plain"}],
                            "content": {"mimeType": "text/plain", "text": "ok"}
                        }
                    },
                    {
                        "startedDateTime": "2026-01-01T00:00:01.000Z",
                        "time": 3,
                        "request": {
                            "method": "POST",
                            "url": "https://api.test/items",
                            "headers": [],
                            "postData": {"mimeType": "text/plain", "text": "body"}
                        },
                        "response": {
                            "status": 201,
                            "headers": [],
                            "content": {"mimeType": "application/octet-stream", "text": "AAEC", "encoding": "base64"}
                        }
                    }
                ]
            }
        }"#
        .to_vec();

        let session = daemon
            .import_har(
                authorized(
                    ImportHarRequest {
                        json,
                        name: "from har".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("import")
            .into_inner();

        assert_eq!(session.name, "from har");
        assert_eq!(session.request_count, 2);
        assert_eq!(session.bytes_captured, 2 + 4 + 3);
        assert_eq!(session.state, SessionState::Closed as i32);
        assert!(session.ended_at_unix_ms > 0);

        let stored = daemon
            .store
            .session(&session.id)
            .expect("get")
            .expect("row");
        assert!(stored.ended_at.is_some());
        assert_eq!(stored.request_count, 2);
        let sessions = daemon.store.list_sessions(10).expect("sessions");
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, session.id);

        let exchanges = daemon
            .store
            .session_exchanges(&session.id)
            .expect("exchanges");
        assert_eq!(exchanges.len(), 2);
        assert_eq!(exchanges[0].client, "har");
        assert_eq!(exchanges[0].protocol, "h2");
        assert_eq!(
            exchanges[0].request_headers,
            [("Accept".to_string(), "*/*".to_string())]
        );
        assert!(exchanges[0].response_body.is_some());

        // Clear errors: empty document and a document without entries.
        let empty = daemon
            .import_har(
                authorized(
                    ImportHarRequest {
                        json: Vec::new(),
                        name: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("empty");
        assert_eq!(empty.code(), tonic::Code::InvalidArgument);

        let missing = daemon
            .import_har(
                authorized(
                    ImportHarRequest {
                        json: br#"{"log":{"version":"1.2"}}"#.to_vec(),
                        name: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("missing entries");
        assert_eq!(missing.code(), tonic::Code::InvalidArgument);
        assert!(missing.message().contains("log.entries"), "{missing:?}");
        assert_eq!(daemon.store.list_sessions(10).expect("sessions").len(), 1);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn replay_rpc_returns_and_records_response_trailers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            // Drain the request head; the replayed request has no body.
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                let read = socket.read(&mut byte).await.expect("read");
                if read == 0 {
                    break;
                }
                head.push(byte[0]);
            }
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/grpc\r\n\
                      Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n\
                      5\r\nhello\r\n0\r\ngrpc-status: 0\r\ngrpc-message: OK\r\n\r\n",
                )
                .await
                .expect("response");
            let _ = socket.shutdown().await;
        });

        let (daemon, token, dir) = test_daemon("replay-trailers");
        let mut ex = exchange("POST", &format!("http://{addr}/grpc"), 200);
        ex.id = "ex_replay_trailers".to_string();
        daemon.store.insert(&ex).expect("insert");

        let result = daemon
            .replay_exchange(
                authorized(
                    ReplayExchangeRequest {
                        exchange_id: "ex_replay_trailers".to_string(),
                        ..Default::default()
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("replay")
            .into_inner();

        assert_eq!(
            result
                .trailers
                .iter()
                .map(|header| (header.name.as_str(), header.value.as_str()))
                .collect::<Vec<_>>(),
            [("grpc-status", "0"), ("grpc-message", "OK")]
        );
        let completed = result.completed.expect("completed");
        assert_eq!(completed.trailers.len(), 2);
        assert_eq!(completed.trailers[0].name, "grpc-status");

        // The replay is recorded as a first-class row with the trailers.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let recent = daemon.store.recent(20).expect("recent");
            if let Some(recorded) = recent.iter().find(|row| row.client == "replay") {
                assert_eq!(
                    recorded.trailers,
                    [
                        ("grpc-status".to_string(), "0".to_string()),
                        ("grpc-message".to_string(), "OK".to_string())
                    ]
                );
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "replay exchange was not recorded"
            );
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn search_rpc_filters_pages_and_reports_total() {
        let (daemon, token, dir) = test_daemon("search-rpc");
        let rows = [
            ("ex_a", "GET", 200, "https://api.example.com/a", "h2"),
            ("ex_b", "POST", 404, "https://api.example.com/b", "h2"),
            ("ex_c", "GET", 500, "https://other.test/c", "h2"),
            ("ex_d", "GET", 200, "https://api.example.com/d", "http/1.1"),
            ("ex_e", "GET", 200, "https://api.example.com/e", "h2"),
        ];
        for (index, (id, method, status, url, protocol)) in rows.iter().enumerate() {
            let mut ex = exchange(method, url, *status);
            ex.id = id.to_string();
            ex.protocol = protocol.to_string();
            ex.started_at = format!("2026-01-01T00:00:{index:02}.000+00:00");
            daemon.store.insert(&ex).expect("insert");
        }

        let page = daemon
            .search_exchanges(
                authorized(
                    SearchExchangesRequest {
                        query: "api".to_string(),
                        method: "get".to_string(),
                        status_class: 2,
                        host_contains: "api.example".to_string(),
                        protocol: "h2".to_string(),
                        limit: 2,
                        ..Default::default()
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("search")
            .into_inner();
        assert_eq!(page.total, 2);
        assert_eq!(page.exchanges.len(), 2);
        assert_eq!(page.exchanges[0].id, "ex_e");
        assert_eq!(page.exchanges[1].id, "ex_a");

        let older = daemon
            .search_exchanges(
                authorized(
                    SearchExchangesRequest {
                        query: "api".to_string(),
                        offset: 2,
                        limit: 2,
                        ..Default::default()
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("search")
            .into_inner();
        assert_eq!(older.total, 4, "api matches ex_a, ex_b, ex_d and ex_e");
        assert_eq!(older.exchanges.len(), 2);
        assert_eq!(older.exchanges[0].id, "ex_b");
        assert_eq!(older.exchanges[1].id, "ex_a");

        let invalid = daemon
            .search_exchanges(
                authorized(
                    SearchExchangesRequest {
                        query: "api".to_string(),
                        status_class: 9,
                        ..Default::default()
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("bad status class");
        assert_eq!(invalid.code(), tonic::Code::InvalidArgument);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn session_exchanges_rpc_pages_and_reports_total() {
        let (daemon, token, dir) = test_daemon("session-rpc");
        let session = daemon.store.create_session("pages").expect("session");
        for index in 0..5 {
            let mut ex = exchange("GET", &format!("https://example.test/{index}"), 200);
            ex.id = format!("ex_{index}");
            ex.session_id = Some(session.id.clone());
            ex.started_at = format!("2026-01-01T00:00:{index:02}.000+00:00");
            daemon.store.insert(&ex).expect("insert");
        }

        let newest = daemon
            .get_session_exchanges(
                authorized(
                    SessionExchangesRequest {
                        session_id: session.id.clone(),
                        limit: 2,
                        offset: 0,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("newest")
            .into_inner();
        assert_eq!(newest.total, 5);
        assert_eq!(
            newest
                .exchanges
                .iter()
                .map(|exchange| exchange.id.as_str())
                .collect::<Vec<_>>(),
            ["ex_3", "ex_4"]
        );

        let older = daemon
            .get_session_exchanges(
                authorized(
                    SessionExchangesRequest {
                        session_id: session.id.clone(),
                        limit: 2,
                        offset: 2,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("older")
            .into_inner();
        assert_eq!(older.total, 5);
        assert_eq!(
            older
                .exchanges
                .iter()
                .map(|exchange| exchange.id.as_str())
                .collect::<Vec<_>>(),
            ["ex_1", "ex_2"]
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn settings_rpcs_round_trip_and_reject_invalid_values() {
        let (daemon, token, dir) = test_daemon("settings-rpc");
        let loaded = daemon
            .get_settings(authorized(GetSettingsRequest {}, &token).expect("authorized"))
            .await
            .expect("get")
            .into_inner();
        let parsed = crate::settings::AppSettings::from_json(&loaded.json).expect("parse");
        assert_eq!(parsed, crate::settings::AppSettings::default());

        let saved = daemon
            .set_settings(
                authorized(
                    SetSettingsRequest {
                        json: r#"{"max_sessions":7,"h3_listen":"off","max_body_bytes":4096,"pause_body_limit_bytes":2048}"#
                            .to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("set")
            .into_inner();
        let parsed = crate::settings::AppSettings::from_json(&saved.json).expect("parse");
        assert_eq!(parsed.max_sessions, 7);
        assert_eq!(parsed.h3_listen, "off");
        assert_eq!(parsed.max_body_bytes, 4096);
        assert_eq!(parsed.pause_body_limit_bytes, 2048);
        assert!(dir.join("config.json").exists());

        let invalid = daemon
            .set_settings(
                authorized(
                    SetSettingsRequest {
                        json: r#"{"pause_timeout_secs":0}"#.to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("invalid settings");
        assert_eq!(invalid.code(), tonic::Code::InvalidArgument);
        assert_eq!(
            crate::settings::AppSettings::from_json(
                &daemon
                    .get_settings(authorized(GetSettingsRequest {}, &token).expect("authorized"))
                    .await
                    .expect("get")
                    .into_inner()
                    .json
            )
            .expect("parse"),
            parsed,
            "rejected saves leave the document untouched"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn get_web_socket_frames_filters_indexed_payload_text() {
        let (daemon, token, dir) = test_daemon("ws-frame-rpc-search");
        let frame = |sequence: u64, opcode: u8, text: Option<&str>| htk_core::store::WsFrameRow {
            sequence,
            client_to_server: sequence.is_multiple_of(2),
            opcode,
            length: 12,
            timestamp_ms: sequence as i64,
            preview: b"preview".to_vec(),
            truncated: false,
            payload_blob: None,
            payload_truncated: false,
            payload_size: 12,
            payload_text: text.map(str::to_string),
            message_first_sequence: sequence,
            message_bytes: 12,
            reassembled: false,
            payload_hex: None,
            payload_hex_truncated: false,
            injected: false,
        };
        daemon
            .store
            .insert_ws_frames(
                "ex_ws_search",
                &[
                    frame(0, 1, Some("greeting hello frame")),
                    frame(1, 2, Some("hello binary payload")),
                    frame(2, 1, Some("goodbye frame")),
                ],
            )
            .expect("frames");

        let filtered = daemon
            .get_web_socket_frames(
                authorized(
                    WebSocketFramesRequest {
                        exchange_id: "ex_ws_search".to_string(),
                        limit: 100,
                        query: "HELLO".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("filtered")
            .into_inner();
        assert_eq!(filtered.matched, 1);
        assert_eq!(filtered.total, 3);
        assert_eq!(filtered.frames.len(), 1);
        assert_eq!(filtered.frames[0].sequence, 0);
        // Metadata, preview and payload fields survive the filter.
        assert_eq!(filtered.frames[0].preview, b"preview");
        assert_eq!(filtered.frames[0].payload_size, 12);
        assert!(!filtered.frames[0].payload_truncated);

        let binary = daemon
            .get_web_socket_frames(
                authorized(
                    WebSocketFramesRequest {
                        exchange_id: "ex_ws_search".to_string(),
                        limit: 100,
                        query: "binary".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("binary")
            .into_inner();
        assert_eq!(binary.matched, 0, "binary frames are not indexed");

        let all = daemon
            .get_web_socket_frames(
                authorized(
                    WebSocketFramesRequest {
                        exchange_id: "ex_ws_search".to_string(),
                        limit: 100,
                        query: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("all")
            .into_inner();
        assert_eq!(all.matched, 3);
        assert_eq!(all.total, 3);
        assert_eq!(all.frames.len(), 3);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn get_web_socket_frames_returns_reassembled_and_binary_hits() {
        let (daemon, token, dir) = test_daemon("ws-frame-rpc-reassembled");
        let text_start = htk_core::store::WsFrameRow {
            sequence: 0,
            client_to_server: false,
            opcode: 1,
            length: 5,
            timestamp_ms: 0,
            preview: b"hello".to_vec(),
            truncated: false,
            payload_blob: None,
            payload_truncated: false,
            payload_size: 11,
            payload_text: Some("hello world".to_string()),
            message_first_sequence: 0,
            message_bytes: 11,
            reassembled: true,
            payload_hex: None,
            payload_hex_truncated: false,
            injected: false,
        };
        let mut text_cont = text_start.clone();
        text_cont.sequence = 1;
        text_cont.opcode = 0;
        text_cont.length = 6;
        text_cont.preview = b"world".to_vec();
        text_cont.payload_text = None;
        text_cont.payload_size = 0;
        let mut binary = text_start.clone();
        binary.sequence = 2;
        binary.opcode = 2;
        binary.length = 2;
        binary.preview = vec![0xde, 0xad];
        binary.payload_text = None;
        binary.payload_hex = Some(htk_core::store::ws_hex_index(&[0xde, 0xad, 0xbe, 0xef]));
        binary.payload_hex_truncated = true;
        binary.payload_size = 4;
        binary.message_bytes = 4;
        binary.message_first_sequence = 2;
        let mut binary_cont = binary.clone();
        binary_cont.sequence = 3;
        binary_cont.opcode = 0;
        binary_cont.message_first_sequence = 2;
        binary_cont.payload_hex = None;
        binary_cont.payload_size = 0;

        daemon
            .store
            .insert_ws_frames(
                "ex_ws_reassembled",
                &[text_start, text_cont, binary, binary_cont],
            )
            .expect("frames");

        let text = daemon
            .get_web_socket_frames(
                authorized(
                    WebSocketFramesRequest {
                        exchange_id: "ex_ws_reassembled".to_string(),
                        limit: 100,
                        query: "world".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("text")
            .into_inner();
        assert_eq!(text.total, 4);
        assert_eq!(text.matched, 1, "a reassembled message matches once");
        assert_eq!(text.frames.len(), 1);
        let frame = &text.frames[0];
        assert_eq!(frame.sequence, 0);
        assert!(frame.reassembled);
        assert_eq!(frame.message_first_sequence, 0);
        assert_eq!(frame.message_bytes, 11);

        let hex = daemon
            .get_web_socket_frames(
                authorized(
                    WebSocketFramesRequest {
                        exchange_id: "ex_ws_reassembled".to_string(),
                        limit: 100,
                        query: "DEADBEEF".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("hex")
            .into_inner();
        assert_eq!(hex.matched, 1);
        assert_eq!(hex.frames[0].sequence, 2);
        assert!(hex.frames[0].reassembled);
        assert!(hex.frames[0].payload_hex_truncated);
        assert_eq!(hex.frames[0].message_bytes, 4);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// The RPC rejects protocol-invalid frames before looking up a tunnel, and
    /// reports a missing/closed tunnel as FAILED_PRECONDITION.
    #[tokio::test]
    async fn send_web_socket_frame_validates_and_rejects_closed_tunnels() {
        let (daemon, token, dir) = test_daemon("ws-inject-rpc-validation");

        let request = |direction: i32, opcode: u32, payload: &[u8], fin: bool| {
            authorized(
                SendWebSocketFrameRequest {
                    exchange_id: "ex_closed".to_string(),
                    direction,
                    opcode,
                    payload: payload.to_vec(),
                    fin,
                    masked: false,
                },
                &token,
            )
            .expect("authorized")
        };

        let invalid_text = daemon
            .send_web_socket_frame(request(
                WebSocketDirection::ClientToServer as i32,
                1,
                &[0xff, 0xfe],
                true,
            ))
            .await
            .expect_err("invalid UTF-8");
        assert_eq!(invalid_text.code(), tonic::Code::InvalidArgument);

        let fragment = daemon
            .send_web_socket_frame(request(
                WebSocketDirection::ServerToClient as i32,
                1,
                b"partial",
                false,
            ))
            .await
            .expect_err("fragments are rejected");
        assert_eq!(fragment.code(), tonic::Code::InvalidArgument);
        assert!(fragment.message().contains("FIN"));

        let oversized_control = daemon
            .send_web_socket_frame(request(
                WebSocketDirection::ClientToServer as i32,
                9,
                &[0u8; 126],
                true,
            ))
            .await
            .expect_err("control frames cap at 125 bytes");
        assert_eq!(oversized_control.code(), tonic::Code::InvalidArgument);

        let continuation = daemon
            .send_web_socket_frame(request(
                WebSocketDirection::ClientToServer as i32,
                0,
                b"",
                true,
            ))
            .await
            .expect_err("continuations are not injectable");
        assert_eq!(continuation.code(), tonic::Code::InvalidArgument);

        let no_direction = daemon
            .send_web_socket_frame(request(
                WebSocketDirection::Unspecified as i32,
                1,
                b"hi",
                true,
            ))
            .await
            .expect_err("direction is required");
        assert_eq!(no_direction.code(), tonic::Code::InvalidArgument);

        // A valid frame against an exchange with no live tunnel.
        let closed = daemon
            .send_web_socket_frame(request(
                WebSocketDirection::ClientToServer as i32,
                1,
                b"hi",
                true,
            ))
            .await
            .expect_err("no live tunnel");
        assert_eq!(closed.code(), tonic::Code::FailedPrecondition);
        assert!(closed.message().contains("not live"));

        let _ = std::fs::remove_dir_all(dir);
    }

    /// A live tunnel is advertised on GetWebSocketFrames, accepts a frame, and
    /// the reply carries the captured injected row with its payload blob.
    #[tokio::test]
    async fn send_web_socket_frame_returns_the_captured_frame() {
        let (daemon, token, dir) = test_daemon("ws-inject-rpc-live");
        let (guard, mut to_server, _to_client) =
            daemon.capture.ws_tunnels().register("ex_live", true);

        let page = daemon
            .get_web_socket_frames(
                authorized(
                    WebSocketFramesRequest {
                        exchange_id: "ex_live".to_string(),
                        limit: 10,
                        query: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("frames")
            .into_inner();
        assert!(page.live, "open tunnel is advertised as live");
        assert_eq!(
            page.max_frame_payload_bytes as usize,
            htk_core::MAX_INJECT_PAYLOAD
        );

        let pump = tokio::spawn(async move {
            let injection = to_server.recv().await.expect("injection");
            assert_eq!(injection.wire[0], 0x81);
            assert_eq!(injection.wire[1] & 0x80, 0x80, "h1 frames are masked");
            let row = htk_core::WsFrameRow {
                sequence: 7,
                client_to_server: true,
                opcode: 1,
                length: 5,
                timestamp_ms: 1,
                preview: b"hello".to_vec(),
                truncated: false,
                payload_blob: None,
                payload_truncated: false,
                payload_size: 5,
                payload_text: None,
                message_first_sequence: 7,
                message_bytes: 5,
                reassembled: false,
                payload_hex: None,
                payload_hex_truncated: false,
                injected: true,
            };
            let _ = injection
                .reply
                .send(htk_core::InjectionReply::Captured(Some(
                    htk_core::CapturedFrame {
                        row,
                        payload: b"hello".to_vec(),
                    },
                )));
        });

        let response = daemon
            .send_web_socket_frame(
                authorized(
                    SendWebSocketFrameRequest {
                        exchange_id: "ex_live".to_string(),
                        direction: WebSocketDirection::ClientToServer as i32,
                        opcode: 1,
                        payload: b"hello".to_vec(),
                        fin: true,
                        masked: true,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("sent")
            .into_inner();
        pump.await.expect("pump task");
        let frame = response.frame.expect("captured frame");
        assert!(frame.injected);
        assert_eq!(frame.sequence, 7);
        assert_eq!(frame.opcode, 1);
        assert_eq!(frame.payload_size, 5);
        assert_eq!(frame.payload_blob_id.len(), 64, "sha256 blob id attached");
        assert_eq!(
            daemon.store.get_blob(&frame.payload_blob_id).expect("blob"),
            Some(b"hello".to_vec())
        );

        // Closing the tunnel flips `live` and rejects further sends.
        drop(guard);
        let page = daemon
            .get_web_socket_frames(
                authorized(
                    WebSocketFramesRequest {
                        exchange_id: "ex_live".to_string(),
                        limit: 10,
                        query: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("frames")
            .into_inner();
        assert!(!page.live);
        let closed = daemon
            .send_web_socket_frame(
                authorized(
                    SendWebSocketFrameRequest {
                        exchange_id: "ex_live".to_string(),
                        direction: WebSocketDirection::ClientToServer as i32,
                        opcode: 1,
                        payload: b"late".to_vec(),
                        fin: true,
                        masked: false,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("closed");
        assert_eq!(closed.code(), tonic::Code::FailedPrecondition);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// Fragmented injection validates the whole sequence before touching the
    /// tunnel, queues it as one message and returns every captured frame.
    #[tokio::test]
    async fn send_web_socket_frames_validates_and_returns_the_message() {
        let (daemon, token, dir) = test_daemon("ws-inject-fragments");

        let spec = |opcode: u32, payload: &[u8], fin: bool| WebSocketFrameSpec {
            opcode,
            payload: payload.to_vec(),
            fin,
        };
        let request = |frames: Vec<WebSocketFrameSpec>| {
            authorized(
                SendWebSocketFramesRequest {
                    exchange_id: "ex_closed".to_string(),
                    direction: WebSocketDirection::ClientToServer as i32,
                    frames,
                },
                &token,
            )
            .expect("authorized")
        };

        // A continuation without its start, and a non-FIN last frame, are both
        // rejected before the tunnel lookup.
        for frames in [
            vec![spec(0, b"tail", true)],
            vec![spec(1, b"a", false), spec(0, b"b", false)],
            vec![spec(1, b"a", true), spec(0, b"b", true)],
            vec![spec(2, b"a", false), spec(1, b"b", true)],
        ] {
            let error = daemon
                .send_web_socket_frames(request(frames))
                .await
                .expect_err("invalid sequence");
            assert_eq!(error.code(), tonic::Code::InvalidArgument);
        }
        // Invalid UTF-8 across the fragment boundary.
        let error = daemon
            .send_web_socket_frames(request(vec![
                spec(1, &[0xe2], false),
                spec(0, &[0x28, 0xa1], true),
            ]))
            .await
            .expect_err("invalid utf-8");
        assert_eq!(error.code(), tonic::Code::InvalidArgument);

        let valid = vec![spec(1, b"hel", false), spec(0, b"lo", true)];
        let closed = daemon
            .send_web_socket_frames(request(valid.clone()))
            .await
            .expect_err("no live tunnel");
        assert_eq!(closed.code(), tonic::Code::FailedPrecondition);

        // A live tunnel receives one injection carrying both frames.
        let (guard, mut to_server, _to_client) =
            daemon.capture.ws_tunnels().register("ex_frames", true);
        let pump = tokio::spawn(async move {
            let injection = to_server.recv().await.expect("injection");
            assert_eq!(injection.frame_count, 2);
            let mut rows = Vec::new();
            for (sequence, opcode, payload) in [(0u64, 1u8, b"hello".to_vec()), (1, 0, Vec::new())]
            {
                rows.push(htk_core::CapturedFrame {
                    row: htk_core::WsFrameRow {
                        sequence,
                        client_to_server: true,
                        opcode,
                        length: if sequence == 0 { 5 } else { 0 },
                        timestamp_ms: 1,
                        preview: payload.clone(),
                        truncated: false,
                        payload_blob: None,
                        payload_truncated: false,
                        payload_size: payload.len() as u64,
                        payload_text: None,
                        message_first_sequence: 0,
                        message_bytes: 5,
                        reassembled: true,
                        payload_hex: None,
                        payload_hex_truncated: false,
                        injected: true,
                    },
                    payload,
                });
            }
            let _ = injection
                .reply
                .send(htk_core::InjectionReply::CapturedMessage(rows));
        });

        let response = daemon
            .send_web_socket_frames(
                authorized(
                    SendWebSocketFramesRequest {
                        exchange_id: "ex_frames".to_string(),
                        direction: WebSocketDirection::ClientToServer as i32,
                        frames: valid,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("sent")
            .into_inner();
        pump.await.expect("pump task");
        assert_eq!(response.frames.len(), 2);
        assert!(response.frames.iter().all(|frame| frame.injected));
        assert_eq!(response.frames[0].opcode, 1);
        assert!(response.frames[0].reassembled);
        assert_eq!(response.frames[0].message_bytes, 5);
        assert_eq!(response.frames[1].opcode, 0);
        let blob = &response.frames[0].payload_blob_id;
        assert_eq!(blob.len(), 64, "the reassembled payload is stored");
        assert_eq!(
            daemon.store.get_blob(blob).expect("blob"),
            Some(b"hello".to_vec())
        );
        drop(guard);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn api_client_rpcs_execute_and_persist_collections_and_history() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let (head, leftover) = match htk_core::proxy::read_head(&mut socket).await {
                        Ok(head) => head,
                        Err(_) => return,
                    };
                    let length = head
                        .lines()
                        .skip(1)
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
                        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    let mut body = leftover;
                    while body.len() < length {
                        let mut rest = vec![0u8; length - body.len()];
                        if socket.read_exact(&mut rest).await.is_err() {
                            return;
                        }
                        body.extend_from_slice(&rest);
                    }
                    let _ = socket
                        .write_all(
                            b"HTTP/1.1 201 Created\r\nX-Origin: api-test\r\n\
                              Content-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        let (daemon, token, dir) = test_daemon("api-client");
        let document = format!(
            r#"{{"method":"POST","url":"http://{addr}/items","headers":{{"X-Test":"1"}},"body":{{"mode":"json","text":"{{\"a\":1}}"}}}}"#
        );
        let sent = daemon
            .send_api_request(
                authorized(
                    ApiSendRequest {
                        document: document.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("send")
            .into_inner();
        assert_eq!(sent.status, 201);
        assert_eq!(sent.body, b"ok");
        assert_eq!(sent.protocol, "http/1.1");
        assert_eq!(sent.redirect_count, 0);
        assert_eq!(sent.final_url, format!("http://{addr}/items"));
        assert!(sent.error.is_empty());
        assert!(sent
            .headers
            .iter()
            .any(|header| header.name.eq_ignore_ascii_case("x-origin")));

        // Malformed specs are RPC errors, not inline transport errors.
        let invalid = daemon
            .send_api_request(
                authorized(
                    ApiSendRequest {
                        document: "{not json".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("invalid spec");
        assert_eq!(invalid.code(), tonic::Code::InvalidArgument);

        // A refused connection is recorded with status 0.
        let failed = daemon
            .send_api_request(
                authorized(
                    ApiSendRequest {
                        document: r#"{"method":"GET","url":"http://127.0.0.1:1/down","settings":{"timeout_ms":1000}}"#
                            .to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("inline failure")
            .into_inner();
        assert_eq!(failed.status, 0);
        assert!(!failed.error.is_empty());

        let history = daemon
            .list_api_history(
                authorized(
                    ApiHistoryRequest {
                        offset: 0,
                        limit: 10,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("history")
            .into_inner();
        assert_eq!(history.total, 2);
        assert_eq!(history.entries.len(), 2);
        assert_eq!(history.entries[0].status, 0);
        assert_eq!(history.entries[0].method, "GET");
        assert_eq!(history.entries[1].status, 201);
        assert_eq!(history.entries[1].url, format!("http://{addr}/items"));
        let stored: serde_json::Value =
            serde_json::from_str(&history.entries[1].request_document).expect("stored json");
        let original: serde_json::Value = serde_json::from_str(&document).expect("original json");
        assert_eq!(stored, original);

        daemon
            .clear_api_history(authorized(Empty {}, &token).expect("authorized"))
            .await
            .expect("clear");
        let empty = daemon
            .list_api_history(authorized(ApiHistoryRequest::default(), &token).expect("authorized"))
            .await
            .expect("history")
            .into_inner();
        assert_eq!(empty.total, 0);

        // Collection CRUD over the RPC surface.
        let created = daemon
            .save_api_collection(
                authorized(
                    ApiCollectionDocument {
                        id: String::new(),
                        name: String::new(),
                        document: r#"{"name":"Demo","items":[]}"#.to_string(),
                        updated_at_unix_ms: 0,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("create")
            .into_inner();
        assert!(created.id.starts_with("col_"));
        assert_eq!(created.name, "Demo");
        assert!(created.updated_at_unix_ms > 0);

        let listed = daemon
            .list_api_collections(authorized(Empty {}, &token).expect("authorized"))
            .await
            .expect("list")
            .into_inner();
        assert_eq!(listed.collections.len(), 1);
        assert_eq!(listed.collections[0].id, created.id);

        let updated = daemon
            .save_api_collection(
                authorized(
                    ApiCollectionDocument {
                        id: created.id.clone(),
                        name: String::new(),
                        document: r#"{"name":"Demo v2","items":[{"type":"request"}]}"#.to_string(),
                        updated_at_unix_ms: 1,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("update")
            .into_inner();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "Demo v2");
        assert!(updated.updated_at_unix_ms >= created.updated_at_unix_ms);

        let malformed = daemon
            .save_api_collection(
                authorized(
                    ApiCollectionDocument {
                        id: String::new(),
                        name: "bad".to_string(),
                        document: "nope".to_string(),
                        updated_at_unix_ms: 0,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("malformed");
        assert_eq!(malformed.code(), tonic::Code::InvalidArgument);

        daemon
            .delete_api_collection(
                authorized(
                    ApiDocumentId {
                        id: created.id.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("delete");
        let missing = daemon
            .delete_api_collection(
                authorized(
                    ApiDocumentId {
                        id: created.id.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("missing");
        assert_eq!(missing.code(), tonic::Code::NotFound);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn api_history_redacts_session_bearer_token_before_sqlite() {
        let sentinel = "htk-session-daemon-sentinel-7b2e5c";
        let (daemon, token, dir) = test_daemon("api-history-redact");
        let documents = [
            serde_json::json!({
                "method": "GET",
                "url": "http://127.0.0.1:1/session",
                "headers": [{
                    "name": "Authorization",
                    "value": format!("Bearer {sentinel}"),
                }],
                "settings": {"timeout_ms": 1000}
            })
            .to_string(),
            serde_json::json!({
                "method": "GET",
                "url": "http://127.0.0.1:1/map-session",
                "headers": {
                    "Authorization": format!("Bearer {sentinel}"),
                    "Accept": "*/*",
                },
                "settings": {"timeout_ms": 1000}
            })
            .to_string(),
        ];
        for document in documents {
            let response = daemon
                .send_api_request(
                    authorized(ApiSendRequest { document }, &token).expect("authorized"),
                )
                .await
                .expect("send")
                .into_inner();
            assert_eq!(response.status, 0);
        }

        let history = daemon
            .list_api_history(
                authorized(
                    ApiHistoryRequest {
                        offset: 0,
                        limit: 10,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("history")
            .into_inner();
        assert_eq!(history.total, 2);
        for entry in &history.entries {
            assert!(
                !entry.request_document.contains(sentinel),
                "history request document leaked the bearer token: {}",
                entry.request_document
            );
            let stored: serde_json::Value =
                serde_json::from_str(&entry.request_document).expect("stored json");
            match &stored["headers"] {
                serde_json::Value::Array(items) => {
                    assert_eq!(items[0]["value"], "[redacted]");
                }
                serde_json::Value::Object(map) => {
                    assert_eq!(map["Authorization"], "[redacted]");
                }
                other => panic!("unexpected headers shape: {other:?}"),
            }
        }

        // The raw bearer value must never have reached SQLite (including WAL).
        for entry in std::fs::read_dir(dir.join("api")).expect("read api dir") {
            let path = entry.expect("entry").path();
            let name = path
                .file_name()
                .and_then(std::ffi::OsStr::to_str)
                .unwrap_or_default();
            if !name.starts_with("api-history.db") {
                continue;
            }
            let bytes = std::fs::read(&path).expect("read history file");
            assert!(
                !bytes
                    .windows(sentinel.len())
                    .any(|window| window == sentinel.as_bytes()),
                "sentinel persisted in {}",
                path.display()
            );
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn api_redirect_cookies_are_surfaced_and_clear_rpc_and_delete_clear_jar() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let (head, _) = match htk_core::proxy::read_head(&mut socket).await {
                        Ok(head) => head,
                        Err(_) => return,
                    };
                    let mut lines = head.lines();
                    let path = lines
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let cookie = lines
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.trim().eq_ignore_ascii_case("cookie"))
                        .map(|(_, value)| value.trim().to_string())
                        .unwrap_or_default();
                    let response = match path {
                        "/login" => "HTTP/1.1 302 Found\r\n\
                            Location: /home\r\n\
                            Set-Cookie: session=redirect-secret; Path=/\r\n\
                            Content-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_string(),
                        "/home" => format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            cookie.len(),
                            cookie
                        ),
                        _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_string(),
                    };
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        let (daemon, token, dir) = test_daemon("api-cookie-rpc");
        let created = daemon
            .save_api_collection(
                authorized(
                    ApiCollectionDocument {
                        id: String::new(),
                        name: "Cookies".to_string(),
                        document: r#"{"name":"Cookies","items":[]}"#.to_string(),
                        updated_at_unix_ms: 0,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("create")
            .into_inner();
        let context = created.id.clone();
        let login_document =
            format!(r#"{{"method":"GET","url":"http://{addr}/login","context_id":"{context}"}}"#);
        let login = daemon
            .send_api_request(
                authorized(
                    ApiSendRequest {
                        document: login_document,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("login")
            .into_inner();
        assert_eq!(login.status, 200);
        assert_eq!(login.redirect_count, 1);
        assert_eq!(login.body, b"session=redirect-secret");
        assert_eq!(login.redirect_set_cookies.len(), 1);
        assert_eq!(
            login.redirect_set_cookies[0].name.to_ascii_lowercase(),
            "set-cookie"
        );
        assert_eq!(
            login.redirect_set_cookies[0].value,
            "session=redirect-secret; Path=/"
        );
        assert!(login
            .headers
            .iter()
            .all(|header| !header.name.eq_ignore_ascii_case("set-cookie")));

        let home_document =
            format!(r#"{{"method":"GET","url":"http://{addr}/home","context_id":"{context}"}}"#);
        let home = |document: String| {
            let daemon = Arc::clone(&daemon);
            let token = Arc::clone(&token);
            async move {
                daemon
                    .send_api_request(
                        authorized(ApiSendRequest { document }, &token).expect("authorized"),
                    )
                    .await
                    .expect("home")
                    .into_inner()
            }
        };
        assert_eq!(
            home(home_document.clone()).await.body,
            b"session=redirect-secret"
        );

        daemon
            .clear_api_cookies(
                authorized(
                    ApiDocumentId {
                        id: context.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("clear cookies");
        assert_eq!(home(home_document.clone()).await.body, b"");

        // A fresh login repopulates the jar, and deleting the collection also
        // clears its cookie context.
        daemon
            .send_api_request(
                authorized(
                    ApiSendRequest {
                        document: format!(
                            r#"{{"method":"GET","url":"http://{addr}/login","context_id":"{context}"}}"#
                        ),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("relogin");
        assert_eq!(
            home(home_document.clone()).await.body,
            b"session=redirect-secret"
        );
        daemon
            .delete_api_collection(
                authorized(
                    ApiDocumentId {
                        id: context.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("delete collection");
        assert_eq!(home(home_document).await.body, b"");

        let invalid = daemon
            .clear_api_cookies(
                authorized(
                    ApiDocumentId {
                        id: "  ".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("empty id");
        assert_eq!(invalid.code(), tonic::Code::InvalidArgument);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stream_api_request_forwards_h2_events_and_records_history() {
        htk_core::init_crypto();
        let dir = test_dir("api-stream");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let origin = start_h2_tls_origin(Arc::clone(&ca)).await;

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client = ApiClient::new(
                Arc::new(htk_core::UpstreamPool::default()),
                Some(origin_tls),
            )
            .with_max_response_bytes(32 * 1024 * 1024);
        });

        let url = format!("https://127.0.0.1:{}/rpc", origin.port());
        let document = format!(
            r#"{{"method":"POST","url":"{url}","headers":{{"content-type":"application/grpc"}},"body":{{"mode":"raw","text":"req"}},"settings":{{"http_version":"h2"}}}}"#
        );
        let mut stream = daemon
            .stream_api_request(
                authorized(
                    ApiSendRequest {
                        document: document.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds.first(), Some(&"headers"));
        assert_eq!(kinds.last(), Some(&"complete"));
        assert!(kinds.contains(&"trailers"));
        assert_eq!(
            kinds.iter().filter(|kind| **kind == "data").count(),
            2,
            "each response DATA frame becomes a data event"
        );

        let headers = &events[0];
        assert_eq!(headers.status, 200);
        assert_eq!(headers.protocol, "h2");
        assert_eq!(headers.final_url, url);
        assert_eq!(headers.redirect_count, 0);
        assert!(headers
            .headers
            .iter()
            .any(|header| header.name.eq_ignore_ascii_case("content-type")
                && header.value.contains("application/grpc")));

        let body: Vec<u8> = events
            .iter()
            .filter(|event| event.kind == "data")
            .flat_map(|event| event.data.clone())
            .collect();
        assert_eq!(body, b"firstsecond");

        let trailers = events
            .iter()
            .find(|event| event.kind == "trailers")
            .expect("trailers");
        assert_eq!(
            trailers
                .trailers
                .iter()
                .find(|header| header.name == "grpc-status")
                .map(|header| header.value.as_str()),
            Some("0")
        );

        let complete = events.last().expect("complete");
        assert_eq!(complete.status, 200);
        assert_eq!(complete.protocol, "h2");
        assert!(complete.error.is_empty());
        assert_eq!(complete.final_url, url);

        let history = daemon
            .list_api_history(authorized(ApiHistoryRequest::default(), &token).expect("authorized"))
            .await
            .expect("history")
            .into_inner();
        assert_eq!(history.total, 1);
        assert_eq!(history.entries[0].status, 200);
        assert_eq!(history.entries[0].method, "POST");
        assert_eq!(history.entries[0].url, url);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stream_api_request_rejects_h1_h3_and_insecure_urls_as_events() {
        let (daemon, token, dir) = test_daemon("api-stream-unsupported");
        for document in [
            r#"{"method":"GET","url":"https://127.0.0.1:1/x","settings":{"http_version":"h1"}}"#,
            r#"{"method":"GET","url":"https://127.0.0.1:1/x","settings":{"http_version":"h3"}}"#,
            r#"{"method":"GET","url":"http://127.0.0.1:1/x"}"#,
        ] {
            let mut stream = daemon
                .stream_api_request(
                    authorized(
                        ApiSendRequest {
                            document: document.to_string(),
                        },
                        &token,
                    )
                    .expect("authorized"),
                )
                .await
                .expect("stream")
                .into_inner();
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(event.expect("event"));
            }
            assert_eq!(events[0].kind, "error", "{document}");
            assert!(!events[0].error.is_empty());
            let complete = events.last().expect("complete");
            assert_eq!(complete.kind, "complete");
            assert_eq!(complete.status, 0);
            assert!(!complete.error.is_empty());
        }

        // Malformed documents are still rejected before the stream starts.
        let invalid = daemon
            .stream_api_request(
                authorized(
                    ApiSendRequest {
                        document: "{not json".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .err()
            .expect("invalid spec");
        assert_eq!(invalid.code(), tonic::Code::InvalidArgument);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bidi_api_request_streams_client_data_and_response_events() {
        htk_core::init_crypto();
        let dir = test_dir("api-bidi");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let (origin, received) = start_bidi_echo_origin(Arc::clone(&ca)).await;

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client = ApiClient::new(
                Arc::new(htk_core::UpstreamPool::default()),
                Some(origin_tls),
            )
            .with_max_response_bytes(32 * 1024 * 1024);
        });

        let url = format!("https://127.0.0.1:{}/rpc", origin.port());
        let document = format!(
            r#"{{"method":"POST","url":"{url}","headers":{{"content-type":"application/grpc"}},"settings":{{"http_version":"h2"}}}}"#
        );
        let messages = vec![
            ApiStreamClientMessage {
                kind: "open".to_string(),
                document: document.clone(),
                data: Vec::new(),
            },
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"one".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"two".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "close".to_string(),
                ..Default::default()
            },
        ];
        let mut client = start_local_capture_client(Arc::clone(&daemon)).await;
        let mut stream = client
            .bidi_api_request(authorized(tokio_stream::iter(messages), &token).expect("authorized"))
            .await
            .expect("bidi stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds.first(), Some(&"headers"));
        assert_eq!(kinds.last(), Some(&"complete"));
        assert!(kinds.contains(&"data"), "{kinds:?}");
        assert!(kinds.contains(&"trailers"), "{kinds:?}");
        assert!(!kinds.contains(&"error"), "{kinds:?}");

        let headers = &events[0];
        assert_eq!(headers.status, 200);
        assert_eq!(headers.protocol, "h2");
        assert_eq!(headers.final_url, url);
        assert!(headers
            .headers
            .iter()
            .any(|header| header.name.eq_ignore_ascii_case("content-type")
                && header.value.contains("application/grpc")));

        let body: Vec<u8> = events
            .iter()
            .filter(|event| event.kind == "data")
            .flat_map(|event| event.data.clone())
            .collect();
        assert_eq!(body, b"onetwo");

        let trailers = events
            .iter()
            .find(|event| event.kind == "trailers")
            .expect("trailers");
        assert_eq!(
            trailers
                .trailers
                .iter()
                .find(|header| header.name == "grpc-status")
                .map(|header| header.value.as_str()),
            Some("0")
        );

        let complete = events.last().expect("complete");
        assert_eq!(complete.status, 200);
        assert_eq!(complete.protocol, "h2");
        assert!(complete.error.is_empty());
        assert_eq!(complete.final_url, url);

        // Every `data` message reached the origin, in order.
        assert_eq!(
            received.lock().expect("bidi received").as_slice(),
            b"onetwo"
        );

        let history = daemon
            .list_api_history(authorized(ApiHistoryRequest::default(), &token).expect("authorized"))
            .await
            .expect("history")
            .into_inner();
        assert_eq!(history.total, 1);
        assert_eq!(history.entries[0].status, 200);
        assert_eq!(history.entries[0].method, "POST");
        assert_eq!(history.entries[0].url, url);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stream_api_request_forwards_h3_events_and_reports_protocol() {
        htk_core::init_crypto();
        let dir = test_dir("api-stream-h3");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let (quic_port, _received) =
            start_h3_test_origin(Arc::clone(&ca), H3TestMode::Stream).await;
        let pool = Arc::new(htk_core::UpstreamPool::default());
        prime_h3_target(&pool, quic_port, 8443);

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client =
                ApiClient::new(pool, Some(origin_tls)).with_max_response_bytes(32 * 1024 * 1024);
        });

        let url = "https://127.0.0.1:8443/stream".to_string();
        let document = format!(
            r#"{{"method":"POST","url":"{url}","headers":{{"content-type":"application/grpc"}},"body":{{"mode":"raw","text":"req"}},"settings":{{"http_version":"h3"}}}}"#
        );
        let mut stream = daemon
            .stream_api_request(
                authorized(
                    ApiSendRequest {
                        document: document.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds.first(), Some(&"headers"));
        assert_eq!(kinds.last(), Some(&"complete"));
        assert!(kinds.contains(&"trailers"));
        assert_eq!(
            kinds.iter().filter(|kind| **kind == "data").count(),
            2,
            "each h3 response DATA chunk becomes a data event"
        );

        let headers = &events[0];
        assert_eq!(headers.status, 200);
        assert_eq!(headers.protocol, "h3");
        assert_eq!(headers.final_url, url);

        let body: Vec<u8> = events
            .iter()
            .filter(|event| event.kind == "data")
            .flat_map(|event| event.data.clone())
            .collect();
        assert_eq!(body, b"firstsecond");

        let trailers = events
            .iter()
            .find(|event| event.kind == "trailers")
            .expect("trailers");
        assert_eq!(
            trailers
                .trailers
                .iter()
                .find(|header| header.name == "grpc-status")
                .map(|header| header.value.as_str()),
            Some("0")
        );

        let complete = events.last().expect("complete");
        assert_eq!(complete.status, 200);
        assert_eq!(complete.protocol, "h3");
        assert!(complete.error.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bidi_api_request_streams_h3_data_and_reports_protocol() {
        htk_core::init_crypto();
        let dir = test_dir("api-bidi-h3");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let (quic_port, received) = start_h3_test_origin(Arc::clone(&ca), H3TestMode::Bidi).await;
        let pool = Arc::new(htk_core::UpstreamPool::default());
        prime_h3_target(&pool, quic_port, 8443);

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client =
                ApiClient::new(pool, Some(origin_tls)).with_max_response_bytes(32 * 1024 * 1024);
        });

        let url = "https://127.0.0.1:8443/bidi".to_string();
        let document = format!(
            r#"{{"method":"POST","url":"{url}","headers":{{"content-type":"application/grpc"}},"settings":{{"http_version":"h3"}}}}"#
        );
        let messages = vec![
            ApiStreamClientMessage {
                kind: "open".to_string(),
                document,
                data: Vec::new(),
            },
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"one".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"two".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "close".to_string(),
                ..Default::default()
            },
        ];
        let mut client = start_local_capture_client(Arc::clone(&daemon)).await;
        let mut stream = client
            .bidi_api_request(authorized(tokio_stream::iter(messages), &token).expect("authorized"))
            .await
            .expect("bidi stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds.first(), Some(&"headers"));
        assert_eq!(kinds.last(), Some(&"complete"));
        assert!(kinds.contains(&"data"), "{kinds:?}");
        assert!(kinds.contains(&"trailers"), "{kinds:?}");
        assert!(!kinds.contains(&"error"), "{kinds:?}");

        let headers = &events[0];
        assert_eq!(headers.status, 200);
        assert_eq!(headers.protocol, "h3");
        assert_eq!(headers.final_url, url);

        let body: Vec<u8> = events
            .iter()
            .filter(|event| event.kind == "data")
            .flat_map(|event| event.data.clone())
            .collect();
        assert_eq!(body, b"onetwo");

        let complete = events.last().expect("complete");
        assert_eq!(complete.status, 200);
        assert_eq!(complete.protocol, "h3");
        assert!(complete.error.is_empty());

        assert_eq!(
            received.lock().expect("bidi received").as_slice(),
            b"onetwo"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stream_api_request_auto_falls_back_to_h2_without_h3() {
        htk_core::init_crypto();
        let dir = test_dir("api-stream-auto-h2");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let origin = start_h2_tls_origin(Arc::clone(&ca)).await;
        let pool = Arc::new(htk_core::UpstreamPool::default());
        pool.h3().configure(htk_core::h3_upstream::H3Options {
            svcb: false,
            ..Default::default()
        });

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client =
                ApiClient::new(pool, Some(origin_tls)).with_max_response_bytes(32 * 1024 * 1024);
        });

        let url = format!("https://127.0.0.1:{}/auto", origin.port());
        let document =
            format!(r#"{{"method":"POST","url":"{url}","settings":{{"http_version":"auto"}}}}"#);
        let mut stream = daemon
            .stream_api_request(
                authorized(
                    ApiSendRequest {
                        document: document.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        assert_eq!(events[0].kind, "headers");
        assert_eq!(events[0].protocol, "h2");
        let body: Vec<u8> = events
            .iter()
            .filter(|event| event.kind == "data")
            .flat_map(|event| event.data.clone())
            .collect();
        assert_eq!(body, b"firstsecond");
        let complete = events.last().expect("complete");
        assert_eq!(complete.protocol, "h2");
        assert!(complete.error.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bidi_api_request_rejects_missing_or_invalid_open_before_streaming() {
        let (daemon, token, dir) = test_daemon("api-bidi-open");
        let mut client = start_local_capture_client(Arc::clone(&daemon)).await;

        // Empty request streams must start with `open`.
        let empty = client
            .bidi_api_request(
                authorized(tokio_stream::empty::<ApiStreamClientMessage>(), &token)
                    .expect("authorized"),
            )
            .await
            .expect_err("empty stream");
        assert_eq!(empty.code(), tonic::Code::InvalidArgument);

        // A `data` message cannot open the request.
        let not_open = client
            .bidi_api_request(
                authorized(
                    tokio_stream::iter(vec![ApiStreamClientMessage {
                        kind: "data".to_string(),
                        data: b"x".to_vec(),
                        ..Default::default()
                    }]),
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("not open");
        assert_eq!(not_open.code(), tonic::Code::InvalidArgument);

        // Empty and malformed documents are rejected before the upstream opens.
        for document in [String::new(), "{not json".to_string()] {
            let failed = client
                .bidi_api_request(
                    authorized(
                        tokio_stream::iter(vec![ApiStreamClientMessage {
                            kind: "open".to_string(),
                            document,
                            data: Vec::new(),
                        }]),
                        &token,
                    )
                    .expect("authorized"),
                )
                .await
                .expect_err("invalid document");
            assert_eq!(failed.code(), tonic::Code::InvalidArgument);
        }

        // Unsupported transports surface as `error` + `complete` events, like
        // server streaming, because the RPC itself is established.
        for document in [
            r#"{"method":"POST","url":"https://127.0.0.1:1/x","settings":{"http_version":"h1"}}"#,
            r#"{"method":"POST","url":"https://127.0.0.1:1/x","settings":{"http_version":"h3"}}"#,
            r#"{"method":"POST","url":"http://127.0.0.1:1/x"}"#,
        ] {
            let mut stream = client
                .bidi_api_request(
                    authorized(
                        tokio_stream::iter(vec![ApiStreamClientMessage {
                            kind: "open".to_string(),
                            document: document.to_string(),
                            data: Vec::new(),
                        }]),
                        &token,
                    )
                    .expect("authorized"),
                )
                .await
                .expect("stream")
                .into_inner();
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(event.expect("event"));
            }
            assert_eq!(events[0].kind, "error", "{document}");
            assert!(!events[0].error.is_empty());
            let complete = events.last().expect("complete");
            assert_eq!(complete.kind, "complete");
            assert_eq!(complete.status, 0);
            assert!(!complete.error.is_empty());
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bidi_api_request_reports_writer_errors_after_the_stream_starts() {
        htk_core::init_crypto();
        let dir = test_dir("api-bidi-cap");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let (origin, _received) = start_bidi_echo_origin(Arc::clone(&ca)).await;

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client = ApiClient::new(
                Arc::new(htk_core::UpstreamPool::default()),
                Some(origin_tls),
            )
            .with_max_response_bytes(32 * 1024 * 1024)
            .with_max_body_bytes(4);
        });

        let url = format!("https://127.0.0.1:{}/rpc", origin.port());
        // A short timeout keeps the test fast: the writer aborts the request
        // before the response can finish, so the reader eventually times out.
        let document = format!(
            r#"{{"method":"POST","url":"{url}","settings":{{"http_version":"h2","timeoutMs":250}}}}"#
        );
        let messages = vec![
            ApiStreamClientMessage {
                kind: "open".to_string(),
                document,
                data: Vec::new(),
            },
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"toolong".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "close".to_string(),
                ..Default::default()
            },
        ];
        let mut client = start_local_capture_client(Arc::clone(&daemon)).await;
        let mut stream = client
            .bidi_api_request(authorized(tokio_stream::iter(messages), &token).expect("authorized"))
            .await
            .expect("stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let error = events
            .iter()
            .find(|event| event.kind == "error")
            .expect("error event");
        assert!(
            error.error.contains("4 byte limit"),
            "unexpected error: {}",
            error.error
        );
        let complete = events.last().expect("complete");
        assert_eq!(complete.kind, "complete");
        assert!(complete.error.contains("4 byte limit"));

        let history = daemon
            .list_api_history(authorized(ApiHistoryRequest::default(), &token).expect("authorized"))
            .await
            .expect("history")
            .into_inner();
        assert_eq!(history.total, 1);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bidi_api_request_reports_response_errors_mid_stream() {
        htk_core::init_crypto();
        let dir = test_dir("api-bidi-reset");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let origin = start_bidi_reset_origin(Arc::clone(&ca)).await;

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client = ApiClient::new(
                Arc::new(htk_core::UpstreamPool::default()),
                Some(origin_tls),
            )
            .with_max_response_bytes(32 * 1024 * 1024);
        });

        let url = format!("https://127.0.0.1:{}/rpc", origin.port());
        let document = format!(
            r#"{{"method":"POST","url":"{url}","settings":{{"http_version":"h2","timeoutMs":2000}}}}"#
        );
        let messages = vec![
            ApiStreamClientMessage {
                kind: "open".to_string(),
                document,
                data: Vec::new(),
            },
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"request".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "close".to_string(),
                ..Default::default()
            },
        ];
        let mut client = start_local_capture_client(Arc::clone(&daemon)).await;
        let mut stream = client
            .bidi_api_request(authorized(tokio_stream::iter(messages), &token).expect("authorized"))
            .await
            .expect("stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds.first(), Some(&"headers"), "{kinds:?}");
        assert!(kinds.contains(&"data"), "{kinds:?}");
        let error = events
            .iter()
            .find(|event| event.kind == "error")
            .expect("error event");
        assert!(!error.error.is_empty());
        let complete = events.last().expect("complete");
        assert_eq!(complete.kind, "complete");
        assert!(!complete.error.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stream_api_request_follows_redirects_and_reports_loops_as_events() {
        htk_core::init_crypto();
        let dir = test_dir("api-stream-redirect");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let origin = start_h2_redirect_origin(Arc::clone(&ca)).await;

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client = ApiClient::new(
                Arc::new(htk_core::UpstreamPool::default()),
                Some(origin_tls),
            )
            .with_max_response_bytes(32 * 1024 * 1024);
        });

        let start_url = format!("https://127.0.0.1:{}/start", origin.port());
        let final_url = format!("https://127.0.0.1:{}/final", origin.port());
        let document =
            format!(r#"{{"method":"GET","url":"{start_url}","settings":{{"http_version":"h2"}}}}"#);
        let mut stream = daemon
            .stream_api_request(
                authorized(
                    ApiSendRequest {
                        document: document.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();

        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds.first(), Some(&"headers"), "{kinds:?}");
        assert_eq!(kinds.last(), Some(&"complete"), "{kinds:?}");
        assert!(!kinds.contains(&"error"), "{kinds:?}");
        assert_eq!(
            kinds.iter().filter(|kind| **kind == "data").count(),
            2,
            "{kinds:?}"
        );

        let headers = &events[0];
        assert_eq!(headers.status, 200);
        assert_eq!(headers.final_url, final_url);
        assert_eq!(headers.redirect_count, 1);
        assert_eq!(headers.protocol, "h2");
        let complete = events.last().expect("complete");
        assert_eq!(complete.status, 200);
        assert_eq!(complete.final_url, final_url);
        assert_eq!(complete.redirect_count, 1);
        assert!(complete.error.is_empty());

        // A redirect loop is an error event, not a response body stream.
        let loop_url = format!("https://127.0.0.1:{}/loop", origin.port());
        let document =
            format!(r#"{{"method":"GET","url":"{loop_url}","settings":{{"http_version":"h2"}}}}"#);
        let mut stream = daemon
            .stream_api_request(
                authorized(ApiSendRequest { document }, &token).expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();
        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert!(!kinds.contains(&"headers"), "{kinds:?}");
        assert!(!kinds.contains(&"data"), "{kinds:?}");
        let error = events
            .iter()
            .find(|event| event.kind == "error")
            .expect("error event");
        assert!(
            error.error.contains("exceeded 5 redirects"),
            "{}",
            error.error
        );
        let complete = events.last().expect("complete");
        assert_eq!(complete.kind, "complete");
        assert!(complete.error.contains("exceeded 5 redirects"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bidi_api_request_follows_safe_redirects_and_refuses_after_data() {
        htk_core::init_crypto();
        let dir = test_dir("api-bidi-redirect");
        let ca = Arc::new(htk_core::Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let certificates =
            htk_core::ca::load_certificates(&dir.join("ca").join("ca.pem")).expect("roots");
        let origin_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("client tls"),
        );
        let origin = start_h2_redirect_origin(Arc::clone(&ca)).await;

        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.api_client = ApiClient::new(
                Arc::new(htk_core::UpstreamPool::default()),
                Some(origin_tls),
            )
            .with_max_response_bytes(32 * 1024 * 1024);
        });

        // Safe: the origin redirects before the client sends any DATA. Hold the
        // queued DATA/close messages until the redirected response head is
        // observed so the response head deterministically wins the redirect race.
        let redirect_url = format!("https://127.0.0.1:{}/bidi-redirect", origin.port());
        let final_url = format!("https://127.0.0.1:{}/bidi-final", origin.port());
        let document = format!(
            r#"{{"method":"POST","url":"{redirect_url}","headers":{{"content-type":"application/grpc"}},"settings":{{"http_version":"h2"}}}}"#
        );
        let open = ApiStreamClientMessage {
            kind: "open".to_string(),
            document: document.clone(),
            data: Vec::new(),
        };
        let rest = [
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"hello".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "close".to_string(),
                ..Default::default()
            },
        ];
        let (inbound_tx, inbound_rx) = mpsc::channel(4);
        inbound_tx.send(open).await.expect("send open message");
        let mut inbound_tx = Some(inbound_tx);

        let mut client = start_local_capture_client(Arc::clone(&daemon)).await;
        let mut stream = client
            .bidi_api_request(
                authorized(ReceiverStream::new(inbound_rx), &token).expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();
        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            let event = event.expect("event");
            if event.kind == "headers" {
                if let Some(tx) = inbound_tx.take() {
                    for message in rest.iter().cloned() {
                        tx.send(message).await.expect("send bidi message");
                    }
                    drop(tx);
                }
            }
            events.push(event);
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds.first(), Some(&"headers"), "{kinds:?}");
        assert!(!kinds.contains(&"error"), "{kinds:?}");
        let headers = &events[0];
        assert_eq!(headers.status, 200);
        assert_eq!(headers.final_url, final_url);
        assert_eq!(headers.redirect_count, 1);
        let body: Vec<u8> = events
            .iter()
            .filter(|event| event.kind == "data")
            .flat_map(|event| event.data.clone())
            .collect();
        assert_eq!(body, b"hello");
        let complete = events.last().expect("complete");
        assert_eq!(complete.final_url, final_url);
        assert_eq!(complete.redirect_count, 1);

        // Unsafe: the origin only redirects after the first DATA frame, so the
        // driver must emit an error instead of replaying the request.
        let unsafe_url = format!("https://127.0.0.1:{}/bidi-after-data", origin.port());
        let document = format!(
            r#"{{"method":"POST","url":"{unsafe_url}","settings":{{"http_version":"h2"}}}}"#
        );
        let messages = vec![
            ApiStreamClientMessage {
                kind: "open".to_string(),
                document,
                data: Vec::new(),
            },
            ApiStreamClientMessage {
                kind: "data".to_string(),
                data: b"payload".to_vec(),
                ..Default::default()
            },
            ApiStreamClientMessage {
                kind: "close".to_string(),
                ..Default::default()
            },
        ];
        let mut stream = client
            .bidi_api_request(authorized(tokio_stream::iter(messages), &token).expect("authorized"))
            .await
            .expect("stream")
            .into_inner();
        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(event.expect("event"));
        }
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert!(!kinds.contains(&"headers"), "{kinds:?}");
        let error = events
            .iter()
            .find(|event| event.kind == "error")
            .expect("error event");
        assert!(
            error.error.contains("cannot follow redirect")
                && error
                    .error
                    .contains("before the origin's redirect was known"),
            "{}",
            error.error
        );
        let complete = events.last().expect("complete");
        assert_eq!(complete.kind, "complete");
        assert!(complete.error.contains("cannot follow redirect"));

        let _ = std::fs::remove_dir_all(dir);
    }

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "htk-daemon-{name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn test_daemon(name: &str) -> (Arc<Daemon>, Arc<String>, PathBuf) {
        test_daemon_with(name, PairingSessions::new())
    }

    fn test_daemon_with(
        name: &str,
        sessions: PairingSessions,
    ) -> (Arc<Daemon>, Arc<String>, PathBuf) {
        test_daemon_configured(name, sessions, |_| {})
    }

    fn test_daemon_configured(
        name: &str,
        sessions: PairingSessions,
        configure: impl FnOnce(&mut Daemon),
    ) -> (Arc<Daemon>, Arc<String>, PathBuf) {
        let dir = test_dir(name);
        test_daemon_at(dir, sessions, configure)
    }

    fn test_daemon_at(
        dir: PathBuf,
        sessions: PairingSessions,
        configure: impl FnOnce(&mut Daemon),
    ) -> (Arc<Daemon>, Arc<String>, PathBuf) {
        let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
            .expect("capture");
        let store = Arc::new(Store::open(&dir.join("store")).expect("store"));
        let rules = Arc::new(htk_core::RuleStore::open(&dir.join("rules.json")).expect("rules"));
        let settings = Arc::new(SettingsStore::open(&dir.join("config.json")).expect("settings"));
        let pause = Arc::new(htk_core::PauseStore::default());
        let api = Arc::new(ApiStore::open(&dir.join("api")).expect("api store"));
        let api_client = ApiClient::new(Arc::new(htk_core::UpstreamPool::default()), None)
            .with_max_response_bytes(32 * 1024 * 1024)
            .with_cookie_jar(Arc::new(htk_core::CookieJar::open(
                dir.join("api-cookies.json"),
            )));
        let token = Arc::new("test-token".to_string());
        let pairing = PairingState::new(
            dir.join("devices.json"),
            dir.join("remote"),
            "127.0.0.1:0".parse().expect("listen"),
            None,
            sessions,
        )
        .expect("pairing");
        let mut daemon = Daemon {
            capture,
            store,
            rules,
            settings,
            pause,
            api,
            api_client,
            retention: Retention {
                max_sessions: 0,
                max_session_exchanges: 0,
            },
            token: Arc::clone(&token),
            sequence: Arc::new(AtomicU64::new(0)),
            status: DaemonStatus::default(),
            pairing,
            tunnels: Arc::new(TunnelManager::default()),
        };
        configure(&mut daemon);
        let daemon = Arc::new(daemon);
        daemon.pairing.remote.attach_daemon(Arc::downgrade(&daemon));
        (daemon, token, dir)
    }

    /// Bind a real MITM proxy beside the test daemon. The daemon's
    /// `status.proxy_port` points the tunnel at this listener.
    async fn start_tunnel_proxy(ca: Arc<htk_core::Ca>, ca_pem: &Path, dir: &Path) -> SocketAddr {
        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve proxy port");
        let addr = probe.local_addr().expect("proxy addr");
        drop(probe);
        let capture = CaptureBus::open_with_store(
            &dir.join("tunnel-capture.jsonl"),
            &dir.join("tunnel-store"),
        )
        .expect("tunnel proxy capture");
        let certificates = htk_core::ca::load_certificates(ca_pem).expect("upstream roots");
        let upstream_tls = Arc::new(
            htk_core::ca::client_config_with_extra_roots(&certificates)
                .expect("upstream TLS config"),
        );
        tokio::spawn(async move {
            let _ = htk_core::run(ProxyConfig {
                listen: addr,
                ca,
                capture,
                timeout: Duration::from_secs(10),
                max_body_bytes: 0,
                pool: Arc::new(htk_core::UpstreamPool::default()),
                upstream_tls: Some(upstream_tls),
                rules: None,
                pause: None,
            })
            .await;
        });
        for _ in 0..200 {
            if TcpStream::connect(addr).await.is_ok() {
                return addr;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("tunnel proxy did not start");
    }

    /// One-request HTTP/1.1 origin. The response closes the connection.
    async fn start_http_origin(body: &'static str) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("origin bind");
        let addr = listener.local_addr().expect("origin addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buffer = vec![0u8; 4096];
                    let mut head = Vec::new();
                    loop {
                        match stream.read(&mut buffer).await {
                            Ok(0) => return,
                            Ok(bytes) => {
                                head.extend_from_slice(&buffer[..bytes]);
                                if head.windows(4).any(|window| window == b"\r\n\r\n") {
                                    break;
                                }
                            }
                            Err(_) => return,
                        }
                    }
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        addr
    }

    /// One-request HTTP/1.0 origin. It sends a length-framed response and
    /// closes without a `Connection` header, which is exactly how a plain
    /// `python3 -m http.server` behaves. The proxy must not reuse this socket.
    async fn start_http10_origin(body: &'static str) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("origin bind");
        let addr = listener.local_addr().expect("origin addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buffer = vec![0u8; 4096];
                    let mut head = Vec::new();
                    loop {
                        match stream.read(&mut buffer).await {
                            Ok(0) => return,
                            Ok(bytes) => {
                                head.extend_from_slice(&buffer[..bytes]);
                                if head.windows(4).any(|window| window == b"\r\n\r\n") {
                                    break;
                                }
                            }
                            Err(_) => return,
                        }
                    }
                    let response = format!(
                        "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        addr
    }

    /// One-request TLS origin signed by the same test CA. The proxy trusts it
    /// through `upstream_tls`, so a CONNECT tunnel can reach it end to end.
    async fn start_tls_origin(ca: Arc<htk_core::Ca>, body: &'static str) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("TLS origin bind");
        let addr = listener.local_addr().expect("TLS origin addr");
        let acceptor = ca
            .acceptor_for_alpn(Some("127.0.0.1"), &[b"http/1.1"])
            .expect("TLS origin acceptor");
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let mut buffer = vec![0u8; 4096];
                    let mut head = Vec::new();
                    loop {
                        match tls.read(&mut buffer).await {
                            Ok(0) => return,
                            Ok(bytes) => {
                                head.extend_from_slice(&buffer[..bytes]);
                                if head.windows(4).any(|window| window == b"\r\n\r\n") {
                                    break;
                                }
                            }
                            Err(_) => return,
                        }
                    }
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = tls.write_all(response.as_bytes()).await;
                    let _ = tls.shutdown().await;
                });
            }
        });
        addr
    }

    /// A one-request HTTP/2 origin over TLS (ALPN h2). It sends two DATA frames
    /// and gRPC-style trailers so the streaming RPC can be exercised end to end.
    async fn start_h2_tls_origin(ca: Arc<htk_core::Ca>) -> SocketAddr {
        use bytes::Bytes;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("h2 origin bind");
        let addr = listener.local_addr().expect("h2 origin addr");
        let acceptor = ca
            .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
            .expect("h2 origin acceptor");
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let Ok(mut connection) = h2::server::handshake(tls).await else {
                        return;
                    };
                    while let Some(result) = connection.accept().await {
                        let Ok((request, mut respond)) = result else {
                            return;
                        };
                        tokio::spawn(async move {
                            // Drain the request body before answering.
                            let mut body = request.into_body();
                            while let Some(chunk) = body.data().await {
                                let Ok(chunk) = chunk else { return };
                                let _ = body.flow_control().release_capacity(chunk.len());
                            }
                            let response = http::Response::builder()
                                .status(200)
                                .header("content-type", "application/grpc")
                                .body(())
                                .expect("h2 response");
                            let Ok(mut send) = respond.send_response(response, false) else {
                                return;
                            };
                            let _ = send.send_data(Bytes::from_static(b"first"), false);
                            let _ = send.send_data(Bytes::from_static(b"second"), false);
                            let mut trailers = http::HeaderMap::new();
                            trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                            let _ = send.send_trailers(trailers);
                        });
                    }
                });
            }
        });
        addr
    }

    /// An HTTP/2-over-TLS origin that exercises streaming redirects:
    /// `/start` and `/loop` answer with 302 (the latter to itself), `/final`
    /// sends two DATA frames and gRPC trailers, `/bidi-redirect` redirects
    /// before reading DATA, `/bidi-after-data` redirects only after the first
    /// DATA frame, and `/bidi-final` echoes request DATA.
    async fn start_h2_redirect_origin(ca: Arc<htk_core::Ca>) -> SocketAddr {
        use bytes::Bytes;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("redirect origin bind");
        let addr = listener.local_addr().expect("redirect origin addr");
        let acceptor = ca
            .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
            .expect("redirect origin acceptor");
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let Ok(mut connection) = h2::server::handshake(tls).await else {
                        return;
                    };
                    while let Some(result) = connection.accept().await {
                        let Ok((request, mut respond)) = result else {
                            return;
                        };
                        tokio::spawn(async move {
                            let path = request.uri().path().to_string();
                            match path.as_str() {
                                "/start" => {
                                    let response = http::Response::builder()
                                        .status(302)
                                        .header("location", "/final")
                                        .body(())
                                        .expect("redirect");
                                    let _ = respond.send_response(response, true);
                                }
                                "/loop" => {
                                    let response = http::Response::builder()
                                        .status(302)
                                        .header("location", "/loop")
                                        .body(())
                                        .expect("loop redirect");
                                    let _ = respond.send_response(response, true);
                                }
                                "/bidi-redirect" => {
                                    let response = http::Response::builder()
                                        .status(302)
                                        .header("location", "/bidi-final")
                                        .body(())
                                        .expect("bidi redirect");
                                    let _ = respond.send_response(response, true);
                                }
                                "/bidi-after-data" => {
                                    let mut body = request.into_body();
                                    if body.data().await.is_some() {
                                        let response = http::Response::builder()
                                            .status(302)
                                            .header("location", "/bidi-final")
                                            .body(())
                                            .expect("bidi redirect");
                                        let _ = respond.send_response(response, true);
                                    }
                                }
                                "/final" => {
                                    let mut body = request.into_body();
                                    while let Some(chunk) = body.data().await {
                                        let Ok(chunk) = chunk else { return };
                                        let _ = body.flow_control().release_capacity(chunk.len());
                                    }
                                    let response = http::Response::builder()
                                        .status(200)
                                        .header("content-type", "application/grpc")
                                        .body(())
                                        .expect("final response");
                                    let Ok(mut send) = respond.send_response(response, false)
                                    else {
                                        return;
                                    };
                                    let _ = send.send_data(Bytes::from_static(b"first"), false);
                                    let _ = send.send_data(Bytes::from_static(b"second"), false);
                                    let mut trailers = http::HeaderMap::new();
                                    trailers
                                        .insert("grpc-status", http::HeaderValue::from_static("0"));
                                    let _ = send.send_trailers(trailers);
                                }
                                "/bidi-final" => {
                                    let response = http::Response::builder()
                                        .status(200)
                                        .header("content-type", "application/grpc")
                                        .body(())
                                        .expect("bidi final response");
                                    let Ok(mut send) = respond.send_response(response, false)
                                    else {
                                        return;
                                    };
                                    let mut body = request.into_body();
                                    while let Some(chunk) = body.data().await {
                                        let Ok(chunk) = chunk else { break };
                                        let _ = body.flow_control().release_capacity(chunk.len());
                                        if send.send_data(chunk, false).is_err() {
                                            return;
                                        }
                                    }
                                    let mut trailers = http::HeaderMap::new();
                                    trailers
                                        .insert("grpc-status", http::HeaderValue::from_static("0"));
                                    let _ = send.send_trailers(trailers);
                                }
                                _ => {
                                    let response = http::Response::builder()
                                        .status(404)
                                        .body(())
                                        .expect("404");
                                    let _ = respond.send_response(response, true);
                                }
                            }
                        });
                    }
                });
            }
        });
        addr
    }

    #[derive(Clone, Copy)]
    enum H3TestMode {
        Stream,
        Bidi,
    }

    /// A QUIC/h3 test origin. `Stream` returns two DATA chunks and gRPC
    /// trailers after draining the request; `Bidi` answers immediately, echoes
    /// every request DATA chunk and finishes with gRPC trailers.
    async fn start_h3_test_origin(
        ca: Arc<htk_core::Ca>,
        mode: H3TestMode,
    ) -> (u16, Arc<Mutex<Vec<u8>>>) {
        use bytes::Buf as _;

        htk_core::init_crypto();
        let (certificate, key) = ca.issue_leaf("127.0.0.1").expect("leaf");
        let mut tls = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![certificate],
                rustls::pki_types::PrivateKeyDer::Pkcs8(key),
            )
            .expect("h3 origin cert");
        tls.alpn_protocols = vec![b"h3".to_vec()];
        let crypto =
            quinn::crypto::rustls::QuicServerConfig::try_from(tls).expect("QUIC server config");
        let endpoint = quinn::Endpoint::server(
            quinn::ServerConfig::with_crypto(Arc::new(crypto)),
            "127.0.0.1:0".parse().expect("h3 bind"),
        )
        .expect("QUIC endpoint");
        let port = endpoint.local_addr().expect("h3 addr").port();
        let received = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&received);

        tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                let recorded = Arc::clone(&recorded);
                tokio::spawn(async move {
                    let Ok(connection) = incoming.await else {
                        return;
                    };
                    let Ok(mut connection) =
                        h3::server::Connection::new(h3_quinn::Connection::new(connection)).await
                    else {
                        return;
                    };
                    loop {
                        match connection.accept().await {
                            Ok(Some(resolver)) => {
                                let recorded = Arc::clone(&recorded);
                                tokio::spawn(async move {
                                    let Ok((_request, mut stream)) =
                                        resolver.resolve_request().await
                                    else {
                                        return;
                                    };
                                    match mode {
                                        H3TestMode::Stream => {
                                            while let Ok(Some(_)) = stream.recv_data().await {}
                                            let response = http::Response::builder()
                                                .status(200)
                                                .header("content-type", "application/grpc")
                                                .body(())
                                                .expect("h3 response");
                                            if stream.send_response(response).await.is_err() {
                                                return;
                                            }
                                            let _ = stream
                                                .send_data(Bytes::from_static(b"first"))
                                                .await;
                                            let _ = stream
                                                .send_data(Bytes::from_static(b"second"))
                                                .await;
                                            let mut trailers = http::HeaderMap::new();
                                            trailers.insert(
                                                "grpc-status",
                                                http::HeaderValue::from_static("0"),
                                            );
                                            let _ = stream.send_trailers(trailers).await;
                                        }
                                        H3TestMode::Bidi => {
                                            let response = http::Response::builder()
                                                .status(200)
                                                .header("content-type", "application/grpc")
                                                .body(())
                                                .expect("h3 response");
                                            if stream.send_response(response).await.is_err() {
                                                return;
                                            }
                                            while let Ok(Some(mut chunk)) = stream.recv_data().await
                                            {
                                                let length = chunk.remaining();
                                                let data = chunk.copy_to_bytes(length);
                                                if data.is_empty() {
                                                    continue;
                                                }
                                                recorded
                                                    .lock()
                                                    .expect("bidi received")
                                                    .extend_from_slice(&data);
                                                if stream.send_data(data).await.is_err() {
                                                    return;
                                                }
                                            }
                                            let mut trailers = http::HeaderMap::new();
                                            trailers.insert(
                                                "grpc-status",
                                                http::HeaderValue::from_static("0"),
                                            );
                                            let _ = stream.send_trailers(trailers).await;
                                        }
                                    }
                                });
                            }
                            Ok(None) | Err(_) => return,
                        }
                    }
                });
            }
        });

        (port, received)
    }

    fn prime_h3_target(pool: &htk_core::UpstreamPool, quic_port: u16, tcp_port: u16) {
        pool.h3().configure(htk_core::h3_upstream::H3Options {
            svcb: false,
            ..Default::default()
        });
        pool.h3().observe_alt_svc(
            "127.0.0.1",
            tcp_port,
            &[(
                "alt-svc".to_string(),
                format!(r#"h3=":{quic_port}"; ma=60"#),
            )],
        );
    }

    /// An HTTP/2-over-TLS origin for bidi tests: it answers immediately, echoes
    /// every request DATA frame back as response DATA, and finishes with gRPC
    /// trailers once the client half-closes. Returns everything it received.
    async fn start_bidi_echo_origin(ca: Arc<htk_core::Ca>) -> (SocketAddr, Arc<Mutex<Vec<u8>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bidi origin bind");
        let addr = listener.local_addr().expect("bidi origin addr");
        let acceptor = ca
            .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
            .expect("bidi origin acceptor");
        let received = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&received);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                let recorded = Arc::clone(&recorded);
                tokio::spawn(async move {
                    let Ok(tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let Ok(mut connection) = h2::server::handshake(tls).await else {
                        return;
                    };
                    while let Some(result) = connection.accept().await {
                        let Ok((request, mut respond)) = result else {
                            return;
                        };
                        let recorded = Arc::clone(&recorded);
                        tokio::spawn(async move {
                            let response = http::Response::builder()
                                .status(200)
                                .header("content-type", "application/grpc")
                                .body(())
                                .expect("bidi response");
                            let Ok(mut send) = respond.send_response(response, false) else {
                                return;
                            };
                            let mut body = request.into_body();
                            while let Some(chunk) = body.data().await {
                                let Ok(chunk) = chunk else { break };
                                recorded
                                    .lock()
                                    .expect("bidi received")
                                    .extend_from_slice(&chunk);
                                let _ = body.flow_control().release_capacity(chunk.len());
                                if send.send_data(chunk, false).is_err() {
                                    return;
                                }
                            }
                            let mut trailers = http::HeaderMap::new();
                            trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                            let _ = send.send_trailers(trailers);
                        });
                    }
                });
            }
        });
        (addr, received)
    }

    /// An HTTP/2-over-TLS origin that starts a response, sends one DATA frame
    /// and then resets the stream, so the bidi reader sees a mid-stream error.
    async fn start_bidi_reset_origin(ca: Arc<htk_core::Ca>) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("reset origin bind");
        let addr = listener.local_addr().expect("reset origin addr");
        let acceptor = ca
            .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
            .expect("reset origin acceptor");
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let Ok(mut connection) = h2::server::handshake(tls).await else {
                        return;
                    };
                    while let Some(result) = connection.accept().await {
                        let Ok((_request, mut respond)) = result else {
                            return;
                        };
                        tokio::spawn(async move {
                            let response = http::Response::builder()
                                .status(200)
                                .header("content-type", "application/grpc")
                                .body(())
                                .expect("reset response");
                            let Ok(mut send) = respond.send_response(response, false) else {
                                return;
                            };
                            let _ = send.send_data(bytes::Bytes::from_static(b"partial"), false);
                            // Give the client a chance to surface the head and
                            // DATA frame before the reset.
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            send.send_reset(h2::Reason::INTERNAL_ERROR);
                        });
                    }
                });
            }
        });
        addr
    }

    /// Serve the capture service on a loopback TCP port and return a connected
    /// client, so bidi tests exercise the real tonic request stream.
    async fn start_local_capture_client(
        daemon: Arc<Daemon>,
    ) -> CaptureServiceClient<tonic::transport::Channel> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("grpc bind");
        let addr = listener.local_addr().expect("grpc addr");
        let incoming = tokio_stream::wrappers::TcpListenerStream::new(listener);
        tokio::spawn(async move {
            let _ = Server::builder()
                .add_service(CaptureServiceServer::new((*daemon).clone()))
                .serve_with_incoming(incoming)
                .await;
        });

        let endpoint = format!("http://{addr}");
        let mut last = None;
        for _ in 0..100 {
            match tonic::transport::Endpoint::from_shared(endpoint.clone())
                .expect("grpc endpoint")
                .connect()
                .await
            {
                Ok(channel) => return CaptureServiceClient::new(channel),
                Err(error) => last = Some(error),
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("connect local gRPC server: {last:?}");
    }

    /// Start remote access, pair a device over the pinned TLS listener, and
    /// return the channel plus the issued token and device id.
    async fn start_remote_and_pair(
        daemon: &Arc<Daemon>,
        token: &str,
    ) -> (tonic::transport::Channel, String, String) {
        use htk_proto::v1::{pairing_service_client::PairingServiceClient, RemoteAccessRequest};
        use tonic::transport::{Certificate, Channel, ClientTlsConfig};

        let started = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "127.0.0.1:0".to_string(),
                    },
                    token,
                )
                .expect("authorized"),
            )
            .await
            .expect("start remote")
            .into_inner();
        assert!(started.enabled, "{:?}", started.error);
        let port = started
            .listen
            .rsplit(':')
            .next()
            .and_then(|port| port.parse::<u16>().ok())
            .expect("remote port");
        let offer = daemon
            .begin_pairing(
                authorized(
                    BeginPairingRequest {
                        device_name: "Tunnel phone".to_string(),
                        device_kind: "android".to_string(),
                    },
                    token,
                )
                .expect("authorized"),
            )
            .await
            .expect("pairing offer")
            .into_inner();

        let mut last = None;
        let mut channel = None;
        for _ in 0..200 {
            match Channel::from_shared(format!("https://127.0.0.1:{port}"))
                .expect("uri")
                .tls_config(
                    ClientTlsConfig::new()
                        .ca_certificate(Certificate::from_pem(
                            daemon.pairing.remote.identity().ca_pem().as_bytes(),
                        ))
                        .domain_name("localhost"),
                )
                .expect("tls")
                .connect()
                .await
            {
                Ok(value) => {
                    channel = Some(value);
                    break;
                }
                Err(error) => last = Some(error),
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let channel = channel.unwrap_or_else(|| panic!("connect remote listener: {last:?}"));
        let claimed = PairingServiceClient::new(channel.clone())
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id,
                code: offer.code,
                device_public_key: String::new(),
            })
            .await
            .expect("claim over TLS")
            .into_inner();
        (channel, claimed.access_token, claimed.device_id)
    }

    /// Adapt one authenticated gRPC tunnel to an in-memory duplex stream so
    /// tests can speak plain HTTP or run a TLS handshake through it.
    async fn open_remote_tunnel(
        channel: tonic::transport::Channel,
        token: &str,
    ) -> tokio::io::DuplexStream {
        let (request_tx, mut request_rx) = mpsc::channel::<TunnelData>(16);
        let request_stream = async_stream::stream! {
            while let Some(item) = request_rx.recv().await {
                yield item;
            }
        };
        let mut client = CaptureServiceClient::new(channel);
        let mut response = client
            .proxy_tunnel(authorized(request_stream, token).expect("authorized"))
            .await
            .expect("open proxy tunnel")
            .into_inner();

        let (local, remote) = tokio::io::duplex(64 * 1024);
        let (mut remote_read, mut remote_write) = tokio::io::split(remote);
        tokio::spawn(async move {
            let mut buffer = vec![0u8; TUNNEL_READ_BYTES];
            loop {
                match remote_read.read(&mut buffer).await {
                    Ok(0) => break,
                    Ok(bytes) => {
                        if request_tx
                            .send(TunnelData {
                                data: buffer[..bytes].to_vec(),
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        tokio::spawn(async move {
            while let Some(chunk) = response.next().await {
                match chunk {
                    Ok(chunk) => {
                        if remote_write.write_all(&chunk.data).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = remote_write.shutdown().await;
        });
        local
    }

    async fn tunnel_http(
        channel: tonic::transport::Channel,
        token: &str,
        origin: SocketAddr,
        path: &str,
    ) -> String {
        let mut tunnel = open_remote_tunnel(channel, token).await;
        let request = format!(
            "GET http://127.0.0.1:{}{path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            origin.port(),
            origin.port()
        );
        tunnel
            .write_all(request.as_bytes())
            .await
            .expect("tunnel request");
        tunnel.flush().await.expect("tunnel flush");
        let mut response = Vec::new();
        tunnel
            .read_to_end(&mut response)
            .await
            .expect("tunnel response");
        String::from_utf8_lossy(&response).to_string()
    }

    /// Plain absolute-form GET directly through the proxy, one client
    /// connection per call, returning the complete response text.
    async fn proxy_http_get(proxy: SocketAddr, origin: SocketAddr, path: &str) -> String {
        let mut client = TcpStream::connect(proxy).await.expect("proxy connect");
        let request = format!(
            "GET http://127.0.0.1:{}{path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            origin.port(),
            origin.port()
        );
        client
            .write_all(request.as_bytes())
            .await
            .expect("proxy request");
        client.flush().await.expect("proxy flush");
        let mut response = Vec::new();
        client
            .read_to_end(&mut response)
            .await
            .expect("proxy response");
        String::from_utf8_lossy(&response).to_string()
    }

    #[test]
    fn tunnel_limiter_is_per_device_and_releases_permits() {
        let manager = TunnelManager::new(2, Duration::from_secs(1));
        let first = manager.try_acquire("device-a").expect("first");
        let second = manager.try_acquire("device-a").expect("second");
        assert!(
            manager.try_acquire("device-a").is_none(),
            "third concurrent tunnel must be rejected"
        );
        let other = manager.try_acquire("device-b").expect("other device");
        drop(first);
        assert!(manager.try_acquire("device-a").is_some());
        drop(second);
        drop(other);
        assert_eq!(manager.max_per_device(), 2);
    }

    #[tokio::test]
    async fn ca_certificate_serves_the_trust_anchor_only() {
        let dir = test_dir("ca-certificate");
        let ca_dir = dir.join("ca");
        let ca = htk_core::Ca::load_or_create(&ca_dir).expect("ca");
        let ca_path = ca_dir.join("ca.pem");
        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.status.ca_path = ca_path.display().to_string();
        });

        let returned = daemon
            .get_ca_certificate(authorized(Empty {}, &token).expect("authorized"))
            .await
            .expect("CA certificate")
            .into_inner();
        assert_eq!(returned.pem, ca.ca_pem().as_bytes());
        assert_eq!(returned.pem, std::fs::read(&ca_path).expect("ca.pem"));
        assert_eq!(returned.path, ca_path.display().to_string());
        let text = String::from_utf8_lossy(&returned.pem);
        assert!(text.contains("BEGIN CERTIFICATE"));
        assert!(!text.contains("PRIVATE KEY"));
        let _ = std::fs::remove_dir_all(dir);

        let (missing_daemon, token, missing_dir) =
            test_daemon_configured("ca-missing", PairingSessions::new(), |daemon| {
                daemon.status.ca_path = std::env::temp_dir()
                    .join("htk-definitely-missing-ca.pem")
                    .display()
                    .to_string();
            });
        let missing = missing_daemon
            .get_ca_certificate(authorized(Empty {}, &token).expect("authorized"))
            .await
            .expect_err("missing CA");
        assert_eq!(missing.code(), tonic::Code::NotFound);
        let _ = std::fs::remove_dir_all(missing_dir);

        let (unconfigured_daemon, token, unconfigured_dir) =
            test_daemon_configured("ca-unconfigured", PairingSessions::new(), |_| {});
        let unconfigured = unconfigured_daemon
            .get_ca_certificate(authorized(Empty {}, &token).expect("authorized"))
            .await
            .expect_err("unconfigured CA");
        assert_eq!(unconfigured.code(), tonic::Code::FailedPrecondition);
        let _ = std::fs::remove_dir_all(unconfigured_dir);
    }

    #[tokio::test]
    async fn remote_proxy_tunnel_idles_out_and_releases_slot() {
        use htk_proto::v1::RemoteAccessRequest;

        htk_core::init_crypto();
        let dir = test_dir("remote-tunnel-idle");
        let ca_dir = dir.join("ca");
        let ca = Arc::new(htk_core::Ca::load_or_create(&ca_dir).expect("ca"));
        let ca_path = ca_dir.join("ca.pem");
        let proxy_addr = start_tunnel_proxy(Arc::clone(&ca), &ca_path, &dir).await;
        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.status.proxy_port = proxy_addr.port() as u32;
            daemon.status.ca_path = ca_path.display().to_string();
            // One slot, short idle window, so the test cannot hang.
            daemon.tunnels = Arc::new(TunnelManager::new(1, Duration::from_millis(150)));
        });

        let (channel, device_token, _) = start_remote_and_pair(&daemon, &token).await;
        let mut idle = open_remote_tunnel(channel.clone(), &device_token).await;
        let mut probe = [0u8; 64];
        let read = tokio::time::timeout(Duration::from_secs(3), idle.read(&mut probe))
            .await
            .expect("idle tunnel did not close")
            .expect("idle tunnel read");
        assert_eq!(read, 0, "idle tunnel should end its response stream");

        // The idle tunnel's permit is gone: with a one-tunnel limit another
        // stream can still be opened and used.
        let origin = start_http_origin("after idle").await;
        let response = tunnel_http(channel, &device_token, origin, "/after-idle").await;
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.ends_with("after idle"), "{response}");

        let _ = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: false,
                        listen: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn http_10_close_origin_does_not_poison_the_upstream_pool() {
        htk_core::init_crypto();
        let dir = test_dir("http10-pool");
        let ca_dir = dir.join("ca");
        let ca = Arc::new(htk_core::Ca::load_or_create(&ca_dir).expect("ca"));
        let ca_path = ca_dir.join("ca.pem");
        let proxy_addr = start_tunnel_proxy(Arc::clone(&ca), &ca_path, &dir).await;
        // A plain python3 -m http.server sends HTTP/1.0 + Content-Length and
        // closes without advertising `Connection: close`.
        let origin = start_http10_origin("hello http/1.0").await;

        // Two concurrent waves are enough: the first fills the pool with
        // already-closed sockets, the second used to hit a stale socket after
        // a single retry and return 502.
        let semaphore = Arc::new(tokio::sync::Semaphore::new(8));
        let mut tasks = Vec::new();
        for index in 0..48 {
            let semaphore = Arc::clone(&semaphore);
            tasks.push(tokio::spawn(async move {
                let _permit = semaphore.acquire().await.expect("semaphore");
                proxy_http_get(proxy_addr, origin, &format!("/?i={index}")).await
            }));
        }
        for (index, task) in tasks.into_iter().enumerate() {
            let response = task.await.expect("proxy task");
            assert!(
                response.starts_with("HTTP/1.0 200") || response.starts_with("HTTP/1.1 200"),
                "request {index} failed: {}",
                response.chars().take(200).collect::<String>()
            );
            assert!(response.ends_with("hello http/1.0"), "{response}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn remote_proxy_tunnel_streams_http_connect_and_ca() {
        use htk_proto::v1::RemoteAccessRequest;

        htk_core::init_crypto();
        let dir = test_dir("remote-tunnel");
        let ca_dir = dir.join("ca");
        let ca = Arc::new(htk_core::Ca::load_or_create(&ca_dir).expect("ca"));
        let ca_path = ca_dir.join("ca.pem");
        let proxy_addr = start_tunnel_proxy(Arc::clone(&ca), &ca_path, &dir).await;
        let (daemon, token, dir) = test_daemon_at(dir, PairingSessions::new(), |daemon| {
            daemon.status.proxy_port = proxy_addr.port() as u32;
            daemon.status.ca_path = ca_path.display().to_string();
        });

        let (channel, device_token, device_id) = start_remote_and_pair(&daemon, &token).await;
        let mut capture = CaptureServiceClient::new(channel.clone());

        // The remote CA is exactly the local trust anchor used by the proxy.
        let certificate = capture
            .get_ca_certificate(authorized(Empty {}, &device_token).expect("authorized"))
            .await
            .expect("remote CA certificate")
            .into_inner();
        assert_eq!(certificate.pem, ca.ca_pem().as_bytes());
        assert_eq!(certificate.pem, std::fs::read(&ca_path).expect("ca.pem"));
        assert_eq!(certificate.path, ca_path.display().to_string());
        assert!(!String::from_utf8_lossy(&certificate.pem).contains("PRIVATE KEY"));

        // Absolute-form HTTP through the tunnel.
        let origin = start_http_origin("hello through the tunnel").await;
        let response = tunnel_http(channel.clone(), &device_token, origin, "/via-tunnel").await;
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.ends_with("hello through the tunnel"), "{response}");

        // Two streams at once are independent and both complete.
        let origin_a = start_http_origin("concurrent-a").await;
        let origin_b = start_http_origin("concurrent-b").await;
        let (first, second) = tokio::join!(
            tunnel_http(channel.clone(), &device_token, origin_a, "/a"),
            tunnel_http(channel.clone(), &device_token, origin_b, "/b")
        );
        assert!(first.starts_with("HTTP/1.1 200"), "{first}");
        assert!(first.ends_with("concurrent-a"), "{first}");
        assert!(second.starts_with("HTTP/1.1 200"), "{second}");
        assert!(second.ends_with("concurrent-b"), "{second}");

        // CONNECT + TLS through the same raw byte tunnel.
        let tls_origin = start_tls_origin(Arc::clone(&ca), "secure through the tunnel").await;
        let mut tunnel = open_remote_tunnel(channel.clone(), &device_token).await;
        let connect = format!(
            "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
            tls_origin.port(),
            tls_origin.port()
        );
        tunnel
            .write_all(connect.as_bytes())
            .await
            .expect("CONNECT request");
        tunnel.flush().await.expect("CONNECT flush");
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.windows(4).any(|window| window == b"\r\n\r\n") {
            let read = tunnel.read(&mut byte).await.expect("CONNECT response");
            assert!(read > 0, "EOF before CONNECT response completed");
            head.push(byte[0]);
        }
        assert!(
            String::from_utf8_lossy(&head).starts_with("HTTP/1.1 200"),
            "{}",
            String::from_utf8_lossy(&head)
        );

        let certificates = htk_core::ca::load_certificates(&ca_path).expect("roots");
        let mut client_config =
            htk_core::ca::client_config_with_extra_roots(&certificates).expect("TLS client config");
        client_config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let connector = tokio_rustls::TlsConnector::from(Arc::new(client_config));
        let name = tokio_rustls::rustls::pki_types::ServerName::try_from("127.0.0.1")
            .expect("server name");
        let mut tls = connector
            .connect(name, tunnel)
            .await
            .expect("TLS handshake through tunnel");
        tls.write_all(b"GET /secure HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            .await
            .expect("TLS request");
        tls.flush().await.expect("TLS flush");
        let mut secure = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            match tls.read(&mut buffer).await {
                Ok(0) => break,
                Ok(bytes) => {
                    secure.extend_from_slice(&buffer[..bytes]);
                    if secure.ends_with(b"secure through the tunnel") {
                        break;
                    }
                }
                // The MITM proxy closes the TCP tunnel without a TLS
                // close_notify after a `Connection: close` response.
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => panic!("TLS response: {error}"),
            }
        }
        let secure = String::from_utf8_lossy(&secure);
        assert!(secure.starts_with("HTTP/1.1 200"), "{secure}");
        assert!(secure.ends_with("secure through the tunnel"), "{secure}");

        // Missing or invalid credentials never create a tunnel.
        let missing = CaptureServiceClient::new(channel.clone())
            .proxy_tunnel(tokio_stream::empty::<TunnelData>())
            .await
            .expect_err("missing token");
        assert_eq!(missing.code(), tonic::Code::Unauthenticated);
        let invalid = CaptureServiceClient::new(channel.clone())
            .proxy_tunnel(
                authorized(tokio_stream::empty::<TunnelData>(), "not-a-device-token")
                    .expect("authorized"),
            )
            .await
            .expect_err("invalid token");
        assert_eq!(invalid.code(), tonic::Code::Unauthenticated);

        // Revocation applies to an already-open channel and to both new RPCs.
        daemon
            .revoke_device(
                authorized(
                    RevokeDeviceRequest {
                        device_id: device_id.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("revoke");
        let revoked_ca = capture
            .get_ca_certificate(authorized(Empty {}, &device_token).expect("authorized"))
            .await
            .expect_err("revoked CA");
        assert_eq!(revoked_ca.code(), tonic::Code::Unauthenticated);
        let revoked_tunnel = CaptureServiceClient::new(channel.clone())
            .proxy_tunnel(
                authorized(tokio_stream::empty::<TunnelData>(), &device_token).expect("authorized"),
            )
            .await
            .expect_err("revoked tunnel");
        assert_eq!(revoked_tunnel.code(), tonic::Code::Unauthenticated);

        // Close the listener before the proxy task outlives the test.
        let _ = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: false,
                        listen: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn paused_requests_round_trip_over_rpcs() {
        let dir = std::env::temp_dir().join(format!(
            "htk-daemon-pause-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
            .expect("capture");
        let store = Arc::new(Store::open(&dir.join("store")).expect("store"));
        let rules = Arc::new(htk_core::RuleStore::open(&dir.join("rules.json")).expect("rules"));
        let settings = Arc::new(SettingsStore::open(&dir.join("config.json")).expect("settings"));
        let pause = Arc::new(htk_core::PauseStore::default());
        let api = Arc::new(ApiStore::open(&dir.join("api")).expect("api store"));
        let api_client = ApiClient::new(Arc::new(htk_core::UpstreamPool::default()), None)
            .with_max_response_bytes(32 * 1024 * 1024);
        let token = Arc::new("test-token".to_string());
        let pairing = PairingState::new(
            dir.join("devices.json"),
            dir.join("remote"),
            "127.0.0.1:0".parse().expect("listen"),
            None,
            PairingSessions::new(),
        )
        .expect("pairing");
        let daemon = Daemon {
            capture,
            store,
            rules,
            settings,
            pause: Arc::clone(&pause),
            api,
            api_client,
            retention: Retention {
                max_sessions: 0,
                max_session_exchanges: 0,
            },
            token: Arc::clone(&token),
            sequence: Arc::new(AtomicU64::new(0)),
            status: DaemonStatus::default(),
            pairing,
            tunnels: Arc::new(TunnelManager::default()),
        };

        let waiting = Arc::clone(&pause);
        let task = tokio::spawn(async move {
            waiting
                .pause(htk_core::PausedRequest {
                    id: "ex_pause".to_string(),
                    direction: htk_core::PauseDirection::Request,
                    method: "POST".to_string(),
                    url: "https://api.test/items".to_string(),
                    headers: vec![("x-original".to_string(), "1".to_string())],
                    body: b"original".to_vec(),
                    body_len: 8,
                    body_truncated: false,
                    rule_name: "pause".to_string(),
                    paused_at_unix_ms: 1,
                    status: None,
                })
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        let listed = daemon
            .list_paused(authorized(ListPausedRequest {}, &token).expect("authorized"))
            .await
            .expect("list")
            .into_inner();
        assert_eq!(listed.requests.len(), 1);
        assert_eq!(listed.requests[0].method, "POST");
        assert_eq!(listed.requests[0].body, b"original");

        daemon
            .resolve_paused(
                authorized(
                    ResolvePausedRequest {
                        id: "ex_pause".to_string(),
                        action: PauseAction::Continue as i32,
                        override_headers: vec![ProtoHeader {
                            name: "x-edited".to_string(),
                            value: "1".to_string(),
                            sensitive: false,
                        }],
                        override_body: Some(b"edited".to_vec()),
                        override_status: None,
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("resolve");

        match task.await.expect("task") {
            htk_core::PauseOutcome::Continue(decision) => {
                assert_eq!(decision.body.as_deref(), Some(&b"edited"[..]));
                assert_eq!(decision.headers.expect("headers")[0].0, "x-edited");
            }
            other => panic!("unexpected outcome {other:?}"),
        }

        // Response pauses expose their status and accept a status override.
        let waiting = Arc::clone(&pause);
        let task = tokio::spawn(async move {
            waiting
                .pause(htk_core::PausedRequest {
                    id: "ex_response".to_string(),
                    direction: htk_core::PauseDirection::Response,
                    method: "GET".to_string(),
                    url: "https://api.test/items".to_string(),
                    headers: vec![("content-type".to_string(), "image/png".to_string())],
                    body: vec![0x89, b'P', b'N', b'G'],
                    body_len: 4,
                    body_truncated: false,
                    rule_name: "pause-response".to_string(),
                    paused_at_unix_ms: 2,
                    status: Some(200),
                })
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        let listed = daemon
            .list_paused(authorized(ListPausedRequest {}, &token).expect("authorized"))
            .await
            .expect("list")
            .into_inner();
        let response = listed
            .requests
            .iter()
            .find(|request| request.id == "ex_response")
            .expect("response pause listed");
        assert_eq!(response.direction, PauseDirection::Response as i32);
        assert_eq!(response.status, 200);
        assert_eq!(response.body, vec![0x89, b'P', b'N', b'G']);

        daemon
            .resolve_paused(
                authorized(
                    ResolvePausedRequest {
                        id: "ex_response".to_string(),
                        action: PauseAction::Continue as i32,
                        override_headers: Vec::new(),
                        override_body: None,
                        override_status: Some(204),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("resolve response");
        match task.await.expect("task") {
            htk_core::PauseOutcome::Continue(decision) => {
                assert_eq!(decision.status, Some(204));
                assert!(decision.body.is_none());
            }
            other => panic!("unexpected outcome {other:?}"),
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn remote_pairing_claims_over_tls_and_scopes_capture_access() {
        use htk_proto::v1::{pairing_service_client::PairingServiceClient, RemoteAccessRequest};
        use tokio_stream::StreamExt;
        use tonic::transport::{Certificate, Channel, ClientTlsConfig};

        htk_core::init_crypto();
        let (daemon, token, dir) = test_daemon("remote-pairing");
        let started = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "127.0.0.1:0".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("start remote")
            .into_inner();
        assert!(started.enabled, "{:?}", started.error);
        assert!(started.error.is_empty());
        let port = started
            .listen
            .rsplit(':')
            .next()
            .and_then(|port| port.parse::<u16>().ok())
            .expect("ephemeral port");

        let offer = daemon
            .begin_pairing(
                authorized(
                    BeginPairingRequest {
                        device_name: "Pixel".to_string(),
                        device_kind: "android".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("offer")
            .into_inner();
        assert_eq!(offer.port, port as u32);
        assert_eq!(
            offer.host_certificate_fingerprint,
            daemon.pairing.remote.identity().fingerprint()
        );
        assert!(!offer.code.is_empty());
        assert!(offer.expires_at_unix_ms > chrono::Utc::now().timestamp_millis());

        let channel = {
            let mut last = None;
            let mut channel = None;
            for _ in 0..100 {
                let attempt = Channel::from_shared(format!("https://127.0.0.1:{port}"))
                    .expect("uri")
                    .tls_config(
                        ClientTlsConfig::new()
                            .ca_certificate(Certificate::from_pem(
                                daemon.pairing.remote.identity().ca_pem().as_bytes(),
                            ))
                            .domain_name("localhost"),
                    )
                    .expect("tls")
                    .connect()
                    .await;
                match attempt {
                    Ok(value) => {
                        channel = Some(value);
                        break;
                    }
                    Err(error) => last = Some(error),
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            channel.unwrap_or_else(|| panic!("connect remote listener: {last:?}"))
        };
        let mut pairing = PairingServiceClient::new(channel.clone());
        let claimed = pairing
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id.clone(),
                code: offer.code.clone(),
                device_public_key: "not-used-in-v1".to_string(),
            })
            .await
            .expect("claim over TLS")
            .into_inner();
        assert_eq!(claimed.port, port as u32);
        assert_eq!(
            claimed.host_certificate_fingerprint,
            daemon.pairing.remote.identity().fingerprint()
        );
        assert!(!claimed.access_token.is_empty());

        let claim_again = pairing
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id.clone(),
                code: offer.code.clone(),
                device_public_key: String::new(),
            })
            .await
            .expect_err("single use");
        assert_eq!(claim_again.code(), tonic::Code::NotFound);

        let mut capture = CaptureServiceClient::new(channel.clone());
        let status = capture
            .get_status(authorized(Empty {}, &claimed.access_token).expect("authorized"))
            .await
            .expect("remote status");
        assert_eq!(status.into_inner().proxy_port, daemon.status.proxy_port);

        let wrong = capture
            .get_status(authorized(Empty {}, "not-a-device-token").expect("authorized"))
            .await
            .expect_err("wrong token");
        assert_eq!(wrong.code(), tonic::Code::Unauthenticated);

        let missing = capture
            .get_status(Request::new(Empty {}))
            .await
            .expect_err("missing token");
        assert_eq!(missing.code(), tonic::Code::Unauthenticated);

        let session = daemon
            .start_session(
                authorized(
                    StartSessionRequest {
                        name: "remote".to_string(),
                        ..Default::default()
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("start session")
            .into_inner();
        let listed = capture
            .list_sessions(
                authorized(ListSessionsRequest { limit: 10 }, &claimed.access_token)
                    .expect("authorized"),
            )
            .await
            .expect("list sessions")
            .into_inner();
        assert!(listed.sessions.iter().any(|row| row.id == session.id));

        let mut events = capture
            .stream_events(
                authorized(
                    StreamEventsRequest {
                        session_id: session.id.clone(),
                        filter: None,
                        ..Default::default()
                    },
                    &claimed.access_token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();
        daemon
            .capture
            .record(&exchange("GET", "https://remote.test/a", 200));
        let event = tokio::time::timeout(Duration::from_secs(2), events.next())
            .await
            .expect("event timeout")
            .expect("stream ended")
            .expect("event error");
        assert!(matches!(
            event.event,
            Some(capture_event::Event::Started(_))
        ));

        // Companions can search stored exchanges and export a HAR, then fetch
        // the resulting blob over the same authenticated channel.
        daemon.capture.flush().await;
        let searched = capture
            .search_exchanges(
                authorized(
                    SearchExchangesRequest {
                        query: "remote.test".to_string(),
                        session_id: session.id.clone(),
                        ..Default::default()
                    },
                    &claimed.access_token,
                )
                .expect("authorized"),
            )
            .await
            .expect("remote search")
            .into_inner();
        assert!(searched.total >= 1);
        assert!(
            searched
                .exchanges
                .iter()
                .any(|row| row.url.contains("remote.test")),
            "remote search returned {:?}",
            searched.exchanges
        );

        let exported = capture
            .export_session(
                authorized(
                    ExportSessionRequest {
                        session_id: session.id.clone(),
                        format: ExportFormat::Har as i32,
                    },
                    &claimed.access_token,
                )
                .expect("authorized"),
            )
            .await
            .expect("remote export")
            .into_inner();
        assert!(!exported.blob_id.is_empty());
        assert!(exported.size > 0);
        let har = capture
            .get_blob_range(
                authorized(
                    GetBlobRangeRequest {
                        blob_id: exported.blob_id,
                        offset: 0,
                        length: exported.size,
                    },
                    &claimed.access_token,
                )
                .expect("authorized"),
            )
            .await
            .expect("remote HAR blob")
            .into_inner();
        assert!(String::from_utf8_lossy(&har.data).contains("remote.test"));

        // Local-only RPCs stay unavailable over the remote listener.
        let rules = capture
            .get_rules(authorized(GetRulesRequest {}, &claimed.access_token).expect("authorized"))
            .await
            .expect_err("rules are local-only");
        assert_eq!(rules.code(), tonic::Code::Unimplemented);

        tokio::time::sleep(Duration::from_millis(5)).await;
        let _ = capture
            .get_status(authorized(Empty {}, &claimed.access_token).expect("authorized"))
            .await
            .expect("refresh last seen");
        let devices = daemon
            .list_devices(authorized(Empty {}, &token).expect("authorized"))
            .await
            .expect("devices")
            .into_inner();
        assert_eq!(devices.devices.len(), 1);
        assert_eq!(devices.devices[0].name, "Pixel");
        assert_eq!(devices.devices[0].kind, "android");
        assert!(
            devices.devices[0].last_seen_unix_ms > devices.devices[0].created_at_unix_ms,
            "last_seen must advance on authenticated remote calls"
        );
        assert_eq!(devices.devices[0].id, claimed.device_id);

        let device_file = dir.join("devices.json");
        let persisted = std::fs::read_to_string(&device_file).expect("device file");
        assert!(!persisted.contains(&claimed.access_token));
        assert!(persisted.contains("token_sha256"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&device_file)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0, "device mode {mode:o}");
        }

        daemon
            .revoke_device(
                authorized(
                    RevokeDeviceRequest {
                        device_id: claimed.device_id.clone(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("revoke");
        let revoked = capture
            .get_status(authorized(Empty {}, &claimed.access_token).expect("authorized"))
            .await
            .expect_err("revoked token");
        assert_eq!(revoked.code(), tonic::Code::Unauthenticated);

        let stopped = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: false,
                        listen: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stop remote")
            .into_inner();
        assert!(!stopped.enabled);

        let begin_disabled = daemon
            .begin_pairing(
                authorized(
                    BeginPairingRequest {
                        device_name: "Phone".to_string(),
                        device_kind: "ios".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("remote off");
        assert_eq!(begin_disabled.code(), tonic::Code::FailedPrecondition);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn remote_pairing_rejects_wrong_and_exhausted_codes_then_expires() {
        use htk_proto::v1::{pairing_service_client::PairingServiceClient, RemoteAccessRequest};
        use tonic::transport::{Certificate, Channel, ClientTlsConfig};

        htk_core::init_crypto();
        let (daemon, token, dir) = test_daemon_with(
            "remote-limits",
            PairingSessions::with_limits(Duration::from_millis(150), 3),
        );
        let started = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "127.0.0.1:0".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("start")
            .into_inner();
        let port = started
            .listen
            .rsplit(':')
            .next()
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let channel = Channel::from_shared(format!("https://127.0.0.1:{port}"))
            .unwrap()
            .tls_config(
                ClientTlsConfig::new()
                    .ca_certificate(Certificate::from_pem(
                        daemon.pairing.remote.identity().ca_pem().as_bytes(),
                    ))
                    .domain_name("localhost"),
            )
            .unwrap()
            .connect()
            .await
            .expect("connect");
        let mut pairing = PairingServiceClient::new(channel);

        let begin = |name: &'static str| {
            let daemon = Arc::clone(&daemon);
            let token = Arc::clone(&token);
            async move {
                daemon
                    .begin_pairing(
                        authorized(
                            BeginPairingRequest {
                                device_name: name.to_string(),
                                device_kind: "android".to_string(),
                            },
                            &token,
                        )
                        .expect("authorized"),
                    )
                    .await
                    .expect("offer")
                    .into_inner()
            }
        };

        let offer = begin("Phone").await;
        let wrong = pairing
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id.clone(),
                code: "000000".to_string(),
                device_public_key: String::new(),
            })
            .await
            .expect_err("wrong code");
        assert_eq!(wrong.code(), tonic::Code::Unauthenticated);
        let _ = pairing
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id.clone(),
                code: "111111".to_string(),
                device_public_key: String::new(),
            })
            .await;
        let exhausted = pairing
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id.clone(),
                code: "222222".to_string(),
                device_public_key: String::new(),
            })
            .await
            .expect_err("exhausted");
        assert_eq!(exhausted.code(), tonic::Code::ResourceExhausted);
        let correct_after_exhaustion = pairing
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id.clone(),
                code: offer.code.clone(),
                device_public_key: String::new(),
            })
            .await
            .expect_err("session gone");
        assert_eq!(correct_after_exhaustion.code(), tonic::Code::NotFound);

        let expired = begin("Old phone").await;
        tokio::time::sleep(Duration::from_millis(250)).await;
        let expired = pairing
            .claim_pairing(ClaimPairingRequest {
                pairing_id: expired.pairing_id.clone(),
                code: expired.code.clone(),
                device_public_key: String::new(),
            })
            .await
            .expect_err("expired");
        assert_eq!(expired.code(), tonic::Code::DeadlineExceeded);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn remote_listener_reports_bind_errors_and_survives_restarts() {
        use htk_proto::v1::RemoteAccessRequest;

        let (daemon, token, dir) = test_daemon("remote-bind");
        let wildcard = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "0.0.0.0:0".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("start wildcard")
            .into_inner();
        assert!(wildcard.enabled);
        assert!(
            wildcard.listen.starts_with("0.0.0.0:"),
            "{}",
            wildcard.listen
        );
        assert!(wildcard.error.is_empty());

        let invalid = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "not-an-address".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect_err("invalid listen");
        assert_eq!(invalid.code(), tonic::Code::InvalidArgument);

        // Occupied ports report the bind failure in the status document rather
        // than silently claiming the listener is up.
        let occupied = std::net::TcpListener::bind("127.0.0.1:0").expect("occupy");
        let occupied_addr = occupied.local_addr().expect("addr");
        let blocked = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: occupied_addr.to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("bind result")
            .into_inner();
        assert!(!blocked.enabled);
        assert!(blocked.error.contains("bind"), "{}", blocked.error);
        drop(occupied);

        let restarted = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "127.0.0.1:0".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("restart")
            .into_inner();
        assert!(restarted.enabled, "{}", restarted.error);

        let stopped = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: false,
                        listen: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stop")
            .into_inner();
        assert!(!stopped.enabled);

        let status = daemon
            .get_remote_status(authorized(Empty {}, &token).expect("authorized"))
            .await
            .expect("status")
            .into_inner();
        assert!(!status.enabled);
        assert_eq!(
            status.certificate_fingerprint,
            daemon.pairing.remote.identity().fingerprint()
        );
        assert!(!status.certificate.is_empty());

        let saved =
            crate::settings::AppSettings::from_file(&dir.join("config.json")).expect("settings");
        assert_eq!(saved.remote_access, "off");
        assert_eq!(saved.remote_listen, "127.0.0.1:0");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn stopping_remote_access_ends_live_event_streams() {
        use htk_proto::v1::{
            capture_service_client::CaptureServiceClient,
            pairing_service_client::PairingServiceClient, RemoteAccessRequest,
        };
        use tokio_stream::StreamExt;
        use tonic::transport::{Certificate, Channel, ClientTlsConfig};

        htk_core::init_crypto();
        let (daemon, token, dir) = test_daemon("remote-shutdown");
        let started = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "127.0.0.1:0".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("start remote")
            .into_inner();
        let port = started
            .listen
            .rsplit(':')
            .next()
            .and_then(|port| port.parse::<u16>().ok())
            .expect("ephemeral port");
        let channel = Channel::from_shared(format!("https://127.0.0.1:{port}"))
            .expect("uri")
            .tls_config(
                ClientTlsConfig::new()
                    .ca_certificate(Certificate::from_pem(
                        daemon.pairing.remote.identity().ca_pem().as_bytes(),
                    ))
                    .domain_name("localhost"),
            )
            .expect("tls")
            .connect()
            .await
            .expect("connect remote listener");
        let offer = daemon
            .begin_pairing(
                authorized(
                    BeginPairingRequest {
                        device_name: "Stream phone".to_string(),
                        device_kind: "ios".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("offer")
            .into_inner();
        let claimed = PairingServiceClient::new(channel.clone())
            .claim_pairing(ClaimPairingRequest {
                pairing_id: offer.pairing_id,
                code: offer.code,
                device_public_key: String::new(),
            })
            .await
            .expect("claim")
            .into_inner();

        let session = daemon
            .start_session(
                authorized(
                    StartSessionRequest {
                        name: "shutdown".to_string(),
                        ..Default::default()
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("session")
            .into_inner();
        let mut capture = CaptureServiceClient::new(channel);
        let mut events = capture
            .stream_events(
                authorized(
                    StreamEventsRequest {
                        session_id: session.id.clone(),
                        filter: None,
                        ..Default::default()
                    },
                    &claimed.access_token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stream")
            .into_inner();
        // Let the stream register before shutting the listener down.
        tokio::time::sleep(Duration::from_millis(50)).await;

        let stopped = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: false,
                        listen: String::new(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("stop remote")
            .into_inner();
        assert!(!stopped.enabled);

        // Graceful shutdown must not wait for an infinite event stream: the
        // remote wrapper ends it as soon as the listener stops.
        let drained = tokio::time::timeout(Duration::from_secs(2), async {
            while events.next().await.is_some() {}
        })
        .await;
        assert!(drained.is_ok(), "event stream survived the listener stop");

        let restarted = daemon
            .set_remote_access(
                authorized(
                    RemoteAccessRequest {
                        enabled: true,
                        listen: "127.0.0.1:0".to_string(),
                    },
                    &token,
                )
                .expect("authorized"),
            )
            .await
            .expect("restart remote")
            .into_inner();
        assert!(restarted.enabled, "{:?}", restarted.error);
        let restarted_port = restarted
            .listen
            .rsplit(':')
            .next()
            .and_then(|port| port.parse::<u16>().ok())
            .expect("restarted ephemeral port");
        let restarted_channel = Channel::from_shared(format!("https://127.0.0.1:{restarted_port}"))
            .expect("uri")
            .tls_config(
                ClientTlsConfig::new()
                    .ca_certificate(Certificate::from_pem(
                        daemon.pairing.remote.identity().ca_pem().as_bytes(),
                    ))
                    .domain_name("localhost"),
            )
            .expect("tls")
            .connect()
            .await
            .expect("reconnect remote listener");
        let mut restarted_capture = CaptureServiceClient::new(restarted_channel);

        let listed = restarted_capture
            .list_sessions(
                authorized(ListSessionsRequest { limit: 10 }, &claimed.access_token)
                    .expect("authorized"),
            )
            .await
            .expect("token still valid after restart")
            .into_inner();
        assert!(listed.sessions.iter().any(|row| row.id == session.id));

        let _ = std::fs::remove_dir_all(dir);
    }
}
