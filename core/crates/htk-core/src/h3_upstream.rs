//! HTTP/3 upstream client for origins advertised through `Alt-Svc`.
//!
//! The proxy never discovers HTTP/3 on its own: RFC 9110 leaves protocol
//! selection to `Alt-Svc`, and a browser only starts QUIC after an origin
//! advertises it. That matches what we want here — the first request to an
//! origin goes over TCP (h1/h2), and later requests use the advertised h3
//! endpoint while the advertisement is fresh.
//!
//! One QUIC endpoint is shared by every origin (per address family), and one
//! h3 connection is pooled per alternate authority. TLS is 1.3 with ALPN `h3`,
//! reusing the proxy's existing webpki + `--upstream-ca` roots; 0-RTT is
//! disabled so a replayed early-data request can never reach an origin.
//!
//! Request bodies stream: the h1/h2/h3 client paths open the upstream stream
//! after HEADERS and relay DATA as it arrives, teeing a capture-limited copy.
//! The buffered [`H3Pool::send_request`] entry point remains for rule/mock cases
//! that need the whole body in hand. Response bodies stream back to the client
//! as they arrive.
//!
//! WebSocket upgrades use RFC 9220 extended CONNECT: [`H3Pool::open_websocket`]
//! sends `CONNECT` with `:protocol=websocket`, never finishes the send side, and
//! hands the still-open stream back as the client half of the tunnel. The
//! connection advertises `SETTINGS_ENABLE_CONNECT_PROTOCOL` for it.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context, Result};
use bytes::{Buf, Bytes};
use h3::{
    client::{PushedResponse, RequestStream},
    quic::StreamId,
};
use h3_quinn::BidiStream;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request};
use quinn::{Endpoint, TransportConfig, ZeroRttAccepted};
use tokio::{
    io::{AsyncWrite, AsyncWriteExt},
    sync::mpsc,
};

use crate::{
    h3_discovery::{self, CacheLookup, DiscoveryCache, HttpsResolver, SvcTarget},
    upstream::UpstreamKey,
};

/// Headers that must not cross an HTTP/3 boundary. `content-length` is
/// recomputed from the buffered body and `host` becomes `:authority`.
const REQUEST_SKIP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length",
    "expect",
    "te",
    "proxy-authorization",
];

/// RFC 9110 default when `Alt-Svc` omits `ma`: 24 hours.
const DEFAULT_ALT_SVC_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Largest server-push ID the proxy advertises (`MAX_PUSH_ID`). Small on
/// purpose: pushes are captured, not forwarded, and each one is bounded.
pub const H3_MAX_PUSH_ID: u64 = 16;

/// Accepted push streams buffered per connection (and per exchange inbox).
pub const H3_PUSH_QUEUE: usize = 16;
/// Longest time spent on QUIC handshakes before HTTP/3 counts as unavailable.
const MAX_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(3);
/// Shortest useful wait per address when a host resolves to many.
const MIN_HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(500);

/// The h3 request/response stream returned by `SendRequest::send_request`.
pub type H3Stream = RequestStream<BidiStream<Bytes>, Bytes>;

/// The send half of a split h3 request stream.
pub type H3SendStream = RequestStream<h3_quinn::SendStream<Bytes>, Bytes>;

/// The receive half of a split h3 request stream.
pub type H3RecvStream = RequestStream<h3_quinn::RecvStream, Bytes>;

struct PooledConnection {
    sender: h3::client::SendRequest<h3_quinn::OpenStreams, Bytes>,
    connection: quinn::Connection,
    /// Routes accepted pushed responses to the exchange that promised them.
    push: Option<Arc<PushRouter>>,
}

#[derive(Debug, Clone)]
struct AltSvcEntry {
    host: String,
    port: u16,
    expires: Instant,
}

/// Where a selected h3 target came from. Eviction is per source so a failed
/// SVCB endpoint does not also throw away a fresh Alt-Svc advertisement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetSource {
    Svcb,
    AltSvc,
}

/// A resolved alternate service for one origin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct H3Target {
    pub host: String,
    pub port: u16,
    pub max_age: Duration,
    /// `ipv4hint`/`ipv6hint` addresses from SVCB; empty for Alt-Svc.
    pub addresses: Vec<IpAddr>,
    pub source: TargetSource,
}

/// Kept for the existing Alt-Svc API and call sites.
pub type AltSvcTarget = H3Target;

/// HTTP/3 transport options.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct H3Options {
    /// Query HTTPS/SVCB records for fresh origins (default: enabled).
    pub svcb: bool,
    /// Allow 0-RTT for idempotent (GET/HEAD) upstream requests.
    pub zero_rtt: bool,
    /// Advertise `MAX_PUSH_ID` and capture pushed responses (default:
    /// enabled with a small cap).
    pub push: bool,
}

impl Default for H3Options {
    fn default() -> Self {
        Self {
            svcb: true,
            zero_rtt: true,
            push: true,
        }
    }
}

impl H3Options {
    pub fn svcb(enabled: bool) -> Self {
        Self {
            svcb: enabled,
            ..Self::default()
        }
    }

    pub fn zero_rtt(enabled: bool) -> Self {
        Self {
            zero_rtt: enabled,
            ..Self::default()
        }
    }

    pub fn push(enabled: bool) -> Self {
        Self {
            push: enabled,
            ..Self::default()
        }
    }
}

/// Everything needed to send one upstream request over h3.
pub struct H3Request<'a> {
    pub method: &'a str,
    /// Origin authority host (`:authority`, SNI for the default service).
    pub host: &'a str,
    /// Origin authority port; may differ from the alternate service port.
    pub port: u16,
    /// Host the QUIC connection is actually opened to (Alt-Svc authority).
    pub connect_host: &'a str,
    /// UDP port of the alternate service.
    pub connect_port: u16,
    /// SVCB address hints; empty means resolve `connect_host` normally.
    pub connect_addresses: &'a [IpAddr],
    pub path: &'a str,
    pub headers: &'a [(String, String)],
    pub body: &'a [u8],
    pub trailers: &'a [(String, String)],
    pub timeout: Duration,
}

/// Everything needed to open a streaming upstream request over h3.
///
/// The body arrives later through [`StreamingRequest::send_data`]; only the
/// declared length (if the client announced one) is known up front.
pub struct H3StreamRequest<'a> {
    pub method: &'a str,
    pub host: &'a str,
    pub port: u16,
    pub connect_host: &'a str,
    pub connect_port: u16,
    pub connect_addresses: &'a [IpAddr],
    pub path: &'a str,
    pub headers: &'a [(String, String)],
    pub content_length: Option<usize>,
    pub timeout: Duration,
}

/// A response whose headers have arrived; the body still needs relaying.
pub struct PendingResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: H3Stream,
    /// Pushed responses promised by this exchange, if push was advertised.
    pub push: Option<PushInbox>,
}

/// Response body of one h3 streaming exchange.
///
/// Server streaming keeps the whole request stream; bidirectional streaming
/// splits it and hands back only the receive half.
pub enum H3ResponseBody {
    Full(Box<H3Stream>),
    Recv(Box<H3RecvStream>),
}

impl H3ResponseBody {
    /// Read the next response DATA chunk, if any.
    pub async fn recv_data(&mut self) -> Result<Option<Bytes>> {
        match self {
            Self::Full(stream) => recv_data(stream.as_mut()).await,
            Self::Recv(stream) => recv_data(stream.as_mut()).await,
        }
    }

    /// Read the response trailer HEADERS block, if any.
    pub async fn recv_trailers(&mut self) -> Result<Vec<(String, String)>> {
        match self {
            Self::Full(stream) => read_trailers(stream.as_mut()).await,
            Self::Recv(stream) => read_trailers(stream.as_mut()).await,
        }
    }
}

/// Everything needed to open one RFC 9220 WebSocket extended CONNECT.
///
/// The client-facing request stream carries WebSocket bytes, so unlike
/// [`H3Request`] there is no body or trailer: HEADERS go out and the stream
/// stays open for DATA in both directions.
pub struct H3WebSocketRequest<'a> {
    pub host: &'a str,
    pub port: u16,
    pub connect_host: &'a str,
    pub connect_port: u16,
    pub connect_addresses: &'a [IpAddr],
    pub path: &'a str,
    pub headers: &'a [(String, String)],
    pub timeout: Duration,
}

/// An extended CONNECT response. `status == 200` means the origin accepted the
/// upgrade and `stream` carries WebSocket DATA; any other status is a refusal
/// whose body (if any) is still on the stream.
pub struct H3WebSocketResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub stream: H3Stream,
}

/// QUIC endpoints, h3 connections and Alt-Svc advertisements.
///
/// Lives inside [`crate::upstream::UpstreamPool`] so every proxy connection
/// shares the same QUIC state and Alt-Svc cache.
#[derive(Default)]
pub struct H3Pool {
    connections: Mutex<HashMap<UpstreamKey, PooledConnection>>,
    endpoints: Mutex<HashMap<bool, Endpoint>>,
    alt_svc: Mutex<HashMap<(String, u16), AltSvcEntry>>,
    svcb: DiscoveryCache,
    resolver: Mutex<Option<Arc<dyn HttpsResolver>>>,
    options: Mutex<H3Options>,
    zero_rtt_attempts: AtomicUsize,
    zero_rtt_accepted: AtomicUsize,
}

impl H3Pool {
    /// Replace the transport options. Safe to call through a shared `Arc`
    /// before traffic starts.
    pub fn configure(&self, options: H3Options) {
        *self.options.lock().expect("h3 options mutex") = options;
    }

    pub fn options(&self) -> H3Options {
        *self.options.lock().expect("h3 options mutex")
    }

    /// Inject a resolver (tests, or a custom enterprise resolver).
    pub fn set_resolver(&self, resolver: Arc<dyn HttpsResolver>) {
        *self.resolver.lock().expect("h3 resolver mutex") = Some(resolver);
    }

    /// `(attempts, accepted)` for 0-RTT requests that actually opened streams
    /// before the handshake completed.
    pub fn zero_rtt_stats(&self) -> (usize, usize) {
        (
            self.zero_rtt_attempts.load(Ordering::Relaxed),
            self.zero_rtt_accepted.load(Ordering::Relaxed),
        )
    }

    /// Candidate h3 targets for a fresh origin, in preference order: a cached
    /// or DNS-discovered SVCB/HTTPS target first, then a fresh Alt-Svc entry.
    pub async fn targets(&self, host: &str, port: u16) -> Vec<H3Target> {
        let mut targets = Vec::new();
        if self.options().svcb {
            if let Some(target) = self.discover(host, port).await {
                targets.push(target);
            }
        }
        if let Some(target) = self.fresh_target(host, port) {
            if !targets.iter().any(|existing| {
                existing.host.eq_ignore_ascii_case(&target.host) && existing.port == target.port
            }) {
                targets.push(target);
            }
        }
        targets
    }

    /// DNS discovery through HTTPS/SVCB, with the per-origin TTL cache.
    async fn discover(&self, host: &str, port: u16) -> Option<H3Target> {
        match self.svcb.lookup(host, port) {
            CacheLookup::Hit(target) => return Some(to_h3_target(target, TargetSource::Svcb)),
            CacheLookup::Negative => return None,
            CacheLookup::Miss => {}
        }

        let resolver = self.resolver()?;
        let target = h3_discovery::discover_h3(resolver.as_ref(), &self.svcb, host, port).await?;
        Some(to_h3_target(target, TargetSource::Svcb))
    }

    fn resolver(&self) -> Option<Arc<dyn HttpsResolver>> {
        let mut slot = self.resolver.lock().expect("h3 resolver mutex");
        if let Some(resolver) = slot.as_ref() {
            return Some(Arc::clone(resolver));
        }
        match h3_discovery::HickoryResolver::system() {
            Ok(resolver) => {
                let resolver: Arc<dyn HttpsResolver> = Arc::new(resolver);
                *slot = Some(Arc::clone(&resolver));
                Some(resolver)
            }
            Err(error) => {
                tracing::warn!(%error, "system DNS resolver unavailable; SVCB discovery disabled");
                None
            }
        }
    }

    /// The fresh h3 target for an origin, if an unexpired `Alt-Svc` entry
    /// exists. Expired entries are dropped on inspection.
    pub fn fresh_target(&self, host: &str, port: u16) -> Option<H3Target> {
        let key = (host.to_ascii_lowercase(), port);
        let mut entries = self.alt_svc.lock().expect("alt-svc mutex");
        let entry = entries.get(&key)?;
        if entry.expires <= Instant::now() {
            entries.remove(&key);
            return None;
        }
        Some(H3Target {
            host: entry.host.clone(),
            port: entry.port,
            max_age: entry.expires.saturating_duration_since(Instant::now()),
            addresses: Vec::new(),
            source: TargetSource::AltSvc,
        })
    }

    /// Record `Alt-Svc` advertisements from an h1/h2/h3 response.
    ///
    /// `clear` is deliberately ignored (the proxy keeps using a known service
    /// until it expires); other protocols such as `h2="..."` are ignored too.
    pub fn observe_alt_svc(&self, host: &str, port: u16, headers: &[(String, String)]) {
        let Some((target, max_age)) = parse_alt_svc(host, headers) else {
            return;
        };
        let key = (host.to_ascii_lowercase(), port);
        let mut entries = self.alt_svc.lock().expect("alt-svc mutex");
        if max_age.is_zero() {
            // `ma=0` means "do not cache"; it must not select h3.
            entries.remove(&key);
            return;
        }
        entries.insert(
            key,
            AltSvcEntry {
                host: target.host,
                port: target.port,
                expires: Instant::now() + max_age,
            },
        );
    }

    /// Forget every h3 target for an origin after an h3 attempt failed.
    pub fn evict_origin(&self, host: &str, port: u16) {
        self.alt_svc
            .lock()
            .expect("alt-svc mutex")
            .remove(&(host.to_ascii_lowercase(), port));
        self.svcb.evict(host, port);
    }

    /// Forget the target that failed, leaving other discovery sources intact.
    /// A failed SVCB endpoint is briefly negative-cached so a broken DNS
    /// advertisement does not force a query + QUIC attempt on every request.
    pub fn evict_target(&self, origin_host: &str, origin_port: u16, target: &H3Target) {
        match target.source {
            TargetSource::Svcb => self.svcb.mark_failed(origin_host, origin_port),
            TargetSource::AltSvc => {
                self.alt_svc
                    .lock()
                    .expect("alt-svc mutex")
                    .remove(&(origin_host.to_ascii_lowercase(), origin_port));
            }
        }
    }

    fn evict_connection(&self, key: &UpstreamKey) {
        self.connections.lock().expect("h3 pool mutex").remove(key);
    }

    /// Send one request over a pooled (or freshly opened) h3 connection.
    ///
    /// `Ok(None)` means the connection could not be used before the request
    /// HEADERS went out. The caller may retry over h1/h2 and should drop the
    /// target. Errors after the request was sent are returned as `Err` so a
    /// POST is never replayed.
    pub async fn send_request(
        &self,
        origin_tls: &rustls::ClientConfig,
        request: H3Request<'_>,
    ) -> Result<Option<PendingResponse>> {
        let H3Request {
            method,
            host,
            port,
            connect_host,
            connect_port,
            connect_addresses,
            path,
            headers,
            body,
            trailers,
            timeout,
        } = request;
        let content_length = (!body.is_empty()).then_some(body.len());
        // 0-RTT is only safe for idempotent, bodyless requests: a replayed
        // POST could be executed twice if the server accepts early data after
        // a client-side retry.
        let mut allow_0rtt =
            self.options().zero_rtt && is_idempotent(method) && content_length.is_none();

        let (mut stream, push) = loop {
            let request = build_request(method, host, port, path, headers, content_length)?;
            match self
                .open_stream(
                    origin_tls,
                    connect_host,
                    connect_port,
                    connect_addresses,
                    allow_0rtt,
                    timeout,
                    request,
                )
                .await?
            {
                OpenStream::Sent(sent) => break sent.into_parts(),
                OpenStream::Unavailable => return Ok(None),
                OpenStream::ZeroRttRejected => {
                    // The server discarded the early-data request, so nothing
                    // was processed: retry exactly once at 1-RTT.
                    tracing::debug!(host = %connect_host, "0-RTT rejected; retrying at 1-RTT");
                    allow_0rtt = false;
                }
            }
        };

        let push = push.map(|router| router.register(stream.id()));

        if !body.is_empty() {
            tokio::time::timeout(timeout, stream.send_data(Bytes::copy_from_slice(body)))
                .await
                .map_err(|_| anyhow!("h3 request body timed out"))?
                .context("send h3 request body")?;
        }
        if trailers.is_empty() {
            tokio::time::timeout(timeout, stream.finish())
                .await
                .map_err(|_| anyhow!("h3 request finish timed out"))?
                .context("finish h3 request stream")?;
        } else {
            tokio::time::timeout(timeout, stream.send_trailers(trailer_map(trailers)))
                .await
                .map_err(|_| anyhow!("h3 request trailers timed out"))?
                .context("send h3 request trailers")?;
            // Trailers end the DATA phase but do not FIN the QUIC stream.
            tokio::time::timeout(timeout, stream.finish())
                .await
                .map_err(|_| anyhow!("h3 request finish timed out"))?
                .context("finish h3 request stream")?;
        }

        let response = tokio::time::timeout(timeout, stream.recv_response())
            .await
            .map_err(|_| anyhow!("h3 response timed out"))?
            .map_err(|error| anyhow!("read h3 response headers: {error}"))?;
        Ok(Some(pending_response(response, stream, push)))
    }

    /// Open the request HEADERS and hand back the stream for streamed DATA.
    ///
    /// Mirrors [`Self::send_request`]'s connection handling: `Ok(None)` means
    /// nothing was sent and the caller may retry over h1/h2.
    pub async fn send_request_streaming(
        &self,
        origin_tls: &rustls::ClientConfig,
        request: H3StreamRequest<'_>,
    ) -> Result<Option<StreamingRequest>> {
        let H3StreamRequest {
            method,
            host,
            port,
            connect_host,
            connect_port,
            connect_addresses,
            path,
            headers,
            content_length,
            timeout,
        } = request;
        let mut allow_0rtt =
            self.options().zero_rtt && is_idempotent(method) && content_length.unwrap_or(0) == 0;

        let (stream, push) = loop {
            let request = build_request(method, host, port, path, headers, content_length)?;
            match self
                .open_stream(
                    origin_tls,
                    connect_host,
                    connect_port,
                    connect_addresses,
                    allow_0rtt,
                    timeout,
                    request,
                )
                .await?
            {
                OpenStream::Sent(sent) => break sent.into_parts(),
                OpenStream::Unavailable => return Ok(None),
                OpenStream::ZeroRttRejected => {
                    tracing::debug!(host = %connect_host, "0-RTT rejected; retrying at 1-RTT");
                    allow_0rtt = false;
                }
            }
        };
        let push = push.map(|router| router.register(stream.id()));
        Ok(Some(StreamingRequest {
            stream,
            push,
            data_sent: false,
        }))
    }

    /// Open an RFC 9220 WebSocket extended CONNECT to an h3 origin.
    ///
    /// `Ok(None)` means the pooled connection could not be used or opened and
    /// nothing was sent, so the caller may fall back to an h1 upgrade. Anything
    /// after the request HEADERS is an error (a tunnel is never replayed).
    pub async fn open_websocket(
        &self,
        origin_tls: &rustls::ClientConfig,
        request: H3WebSocketRequest<'_>,
    ) -> Result<Option<H3WebSocketResponse>> {
        let H3WebSocketRequest {
            host,
            port,
            connect_host,
            connect_port,
            connect_addresses,
            path,
            headers,
            timeout,
        } = request;

        // RFC 8441/9220: the GET upgrade headers and the RFC 6455 key are not
        // used; `origin`, `sec-websocket-version`, `sec-websocket-protocol` and
        // `sec-websocket-extensions` do carry over.
        let filtered: Vec<(String, String)> = headers
            .iter()
            .filter(|(name, _)| {
                !matches!(
                    name.to_ascii_lowercase().as_str(),
                    "sec-websocket-key" | "sec-websocket-accept"
                )
            })
            .cloned()
            .collect();
        let mut request = build_request("CONNECT", host, port, path, &filtered, None)?;
        request
            .extensions_mut()
            .insert(h3::ext::Protocol::WEBSOCKET);

        // A CONNECT tunnel is never idempotent, so it never uses 0-RTT.
        let mut stream = match self
            .open_stream(
                origin_tls,
                connect_host,
                connect_port,
                connect_addresses,
                false,
                timeout,
                request,
            )
            .await?
        {
            OpenStream::Sent(sent) => *sent.stream,
            OpenStream::Unavailable | OpenStream::ZeroRttRejected => return Ok(None),
        };

        // The send side stays open: RFC 9220 uses it for the WebSocket handshake
        // data, so `finish()` is deliberately not called here.
        let response = tokio::time::timeout(timeout, stream.recv_response())
            .await
            .map_err(|_| anyhow!("h3 websocket response timed out"))?
            .context("read h3 websocket response headers")?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect();
        Ok(Some(H3WebSocketResponse {
            status,
            headers,
            stream,
        }))
    }

    /// Pool lookup/connect then send the request HEADERS.
    #[allow(clippy::too_many_arguments)]
    async fn open_stream(
        &self,
        origin_tls: &rustls::ClientConfig,
        connect_host: &str,
        connect_port: u16,
        connect_addresses: &[IpAddr],
        allow_0rtt: bool,
        timeout: Duration,
        request: Request<()>,
    ) -> Result<OpenStream> {
        let key = UpstreamKey {
            tls: true,
            host: connect_host.to_ascii_lowercase(),
            port: connect_port,
        };
        let mut pooled = self
            .connections
            .lock()
            .expect("h3 pool mutex")
            .get(&key)
            .map(|connection| {
                (
                    connection.sender.clone(),
                    connection.connection.clone(),
                    connection.push.clone(),
                )
            });
        if pooled
            .as_ref()
            .is_some_and(|(_, connection, _)| connection.close_reason().is_some())
        {
            self.evict_connection(&key);
            pooled = None;
        }

        let (sender, zero_rtt, push) = match pooled {
            Some((sender, _connection, push)) => (sender, None, push),
            None => {
                let client_config = quic_client_config(origin_tls)?;
                let (connection, zero_rtt) = match self
                    .connect(
                        &client_config,
                        connect_host,
                        connect_port,
                        connect_addresses,
                        allow_0rtt,
                        handshake_budget(timeout),
                    )
                    .await
                {
                    Ok(connection) => connection,
                    Err(error) => {
                        tracing::debug!(%error, host = %connect_host, port = connect_port,
                            "h3 connection unavailable");
                        return Ok(OpenStream::Unavailable);
                    }
                };
                self.connections
                    .lock()
                    .expect("h3 pool mutex")
                    .entry(key.clone())
                    .or_insert(connection);
                let pooled = self.connections.lock().expect("h3 pool mutex");
                let Some(connection) = pooled.get(&key) else {
                    return Ok(OpenStream::Unavailable);
                };
                (connection.sender.clone(), zero_rtt, connection.push.clone())
            }
        };

        let mut sender = sender;
        let sent = tokio::time::timeout(timeout, sender.send_request(request)).await;
        match sent {
            Ok(Ok(stream)) => {
                if let Some(accepted) = zero_rtt {
                    self.zero_rtt_attempts.fetch_add(1, Ordering::Relaxed);
                    match tokio::time::timeout(handshake_budget(timeout), accepted).await {
                        Ok(true) => {
                            self.zero_rtt_accepted.fetch_add(1, Ordering::Relaxed);
                            Ok(OpenStream::Sent(SentStream {
                                stream: Box::new(stream),
                                push,
                            }))
                        }
                        Ok(false) | Err(_) => {
                            self.evict_connection(&key);
                            Ok(OpenStream::ZeroRttRejected)
                        }
                    }
                } else {
                    Ok(OpenStream::Sent(SentStream {
                        stream: Box::new(stream),
                        push,
                    }))
                }
            }
            Ok(Err(error)) => {
                tracing::debug!(%error, "h3 request could not be sent");
                let rejected = match zero_rtt {
                    Some(accepted) => {
                        !matches!(tokio::time::timeout(timeout, accepted).await, Ok(true))
                    }
                    None => false,
                };
                self.evict_connection(&key);
                if rejected {
                    Ok(OpenStream::ZeroRttRejected)
                } else {
                    Ok(OpenStream::Unavailable)
                }
            }
            Err(_) => {
                self.evict_connection(&key);
                Ok(OpenStream::Unavailable)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn connect(
        &self,
        client_config: &quinn::ClientConfig,
        host: &str,
        port: u16,
        addresses: &[IpAddr],
        allow_0rtt: bool,
        timeout: Duration,
    ) -> Result<(PooledConnection, Option<ZeroRttAccepted>)> {
        let addresses: Vec<SocketAddr> = if addresses.is_empty() {
            tokio::net::lookup_host((host, port))
                .await
                .with_context(|| format!("resolve h3 origin {host}:{port}"))?
                .collect()
        } else {
            addresses
                .iter()
                .map(|address| SocketAddr::new(*address, port))
                .collect()
        };
        if addresses.is_empty() {
            return Err(anyhow!("no addresses for h3 origin {host}:{port}"));
        }

        // Share the budget so one dead address cannot use up all of it.
        let timeout = (timeout / addresses.len() as u32).max(MIN_HANDSHAKE_TIMEOUT.min(timeout));
        let mut last_error = None;
        for address in addresses {
            let endpoint = self.endpoint_for(address)?;
            let connecting =
                match endpoint.connect_with(client_config.clone(), address, server_name(host)) {
                    Ok(connecting) => connecting,
                    Err(error) => {
                        last_error = Some(anyhow!("open QUIC connection to {address}: {error}"));
                        continue;
                    }
                };
            let (connection, zero_rtt) = if allow_0rtt {
                match connecting.into_0rtt() {
                    Ok((connection, accepted)) => (connection, Some(accepted)),
                    Err(connecting) => match tokio::time::timeout(timeout, connecting).await {
                        Ok(Ok(connection)) => (connection, None),
                        Ok(Err(error)) => {
                            last_error =
                                Some(anyhow!("QUIC handshake with {host}:{port}: {error}"));
                            continue;
                        }
                        Err(_) => {
                            last_error =
                                Some(anyhow!("QUIC handshake with {host}:{port} timed out"));
                            continue;
                        }
                    },
                }
            } else {
                match tokio::time::timeout(timeout, connecting).await {
                    Ok(Ok(connection)) => (connection, None),
                    Ok(Err(error)) => {
                        last_error = Some(anyhow!("QUIC handshake with {host}:{port}: {error}"));
                        continue;
                    }
                    Err(_) => {
                        last_error = Some(anyhow!("QUIC handshake with {host}:{port} timed out"));
                        continue;
                    }
                }
            };

            let push_enabled = self.options().push;
            let (mut driver, sender) = {
                let mut builder = h3::client::builder();
                // RFC 9220 needs the extended CONNECT setting on the connection.
                builder.enable_extended_connect(true);
                if push_enabled {
                    builder
                        .enable_push(H3_MAX_PUSH_ID)
                        .push_queue_capacity(H3_PUSH_QUEUE);
                }
                builder
                    .build(h3_quinn::Connection::new(connection.clone()))
                    .await
                    .context("h3 client handshake")?
            };
            // Push streams are accepted by the driver; route each one to the
            // exchange that promised it.
            let push = if push_enabled {
                driver.push_receiver().map(|mut receiver| {
                    let router = Arc::new(PushRouter::new());
                    let task_router = Arc::clone(&router);
                    tokio::spawn(async move {
                        while let Some(pushed) = receiver.recv().await {
                            task_router.route(pushed);
                        }
                        task_router.close();
                    });
                    router
                })
            } else {
                None
            };
            // The h3 driver maintains control streams and QPACK state; it must
            // be polled for the lifetime of the connection.
            tokio::spawn(async move {
                let _ = driver.wait_idle().await;
            });
            return Ok((
                PooledConnection {
                    sender,
                    connection,
                    push,
                },
                zero_rtt,
            ));
        }

        Err(last_error.unwrap_or_else(|| anyhow!("no QUIC endpoint for {host}:{port}")))
    }

    /// One QUIC endpoint per address family, created on first use.
    fn endpoint_for(&self, address: SocketAddr) -> Result<Endpoint> {
        let family = address.is_ipv6();
        let mut endpoints = self.endpoints.lock().expect("endpoint mutex");
        if let Some(endpoint) = endpoints.get(&family) {
            return Ok(endpoint.clone());
        }
        let bind: SocketAddr = if family {
            "[::]:0".parse().expect("ipv6 wildcard")
        } else {
            "0.0.0.0:0".parse().expect("ipv4 wildcard")
        };
        let endpoint = Endpoint::client(bind).context("bind QUIC client endpoint")?;
        endpoints.insert(family, endpoint.clone());
        Ok(endpoint)
    }
}

/// A request whose HEADERS have gone out; DATA and trailers follow as the
/// client body arrives.
pub struct StreamingRequest {
    stream: H3Stream,
    push: Option<PushInbox>,
    /// Set once non-empty DATA has been sent. Redirect retries are only safe
    /// while this stays false.
    data_sent: bool,
}

/// A request stream that was successfully opened, plus the connection's push
/// router when push is enabled.
struct SentStream {
    stream: Box<H3Stream>,
    push: Option<Arc<PushRouter>>,
}

impl SentStream {
    fn into_parts(self) -> (H3Stream, Option<Arc<PushRouter>>) {
        (*self.stream, self.push)
    }
}

enum OpenStream {
    Sent(SentStream),
    Unavailable,
    /// The server rejected the 0-RTT attempt; no request bytes were processed.
    ZeroRttRejected,
}

/// Routes pushed responses from one h3 connection to the exchange that sent
/// the parent request.
struct PushRouter {
    state: Mutex<RouterState>,
}

struct RouterState {
    routes: HashMap<StreamId, mpsc::Sender<PushedResponse<h3_quinn::RecvStream, Bytes>>>,
    /// Pushes that arrived before the parent exchange registered its inbox.
    pending: Vec<PushedResponse<h3_quinn::RecvStream, Bytes>>,
    closed: bool,
}

impl PushRouter {
    fn new() -> Self {
        Self {
            state: Mutex::new(RouterState {
                routes: HashMap::new(),
                pending: Vec::new(),
                closed: false,
            }),
        }
    }

    /// Register the inbox for a parent request stream and hand back a receiver
    /// for any push that arrived before registration.
    fn register(self: &Arc<Self>, parent: StreamId) -> PushInbox {
        let (tx, rx) = mpsc::channel(H3_PUSH_QUEUE);
        let mut state = self.state.lock().expect("h3 push router mutex");
        if !state.closed {
            state.routes.insert(parent, tx.clone());
            let mut index = 0;
            while index < state.pending.len() {
                if state.pending[index].parent_stream_id() == parent {
                    let pushed = state.pending.remove(index);
                    if tx.try_send(pushed).is_err() {
                        // Dropped, which resets the push stream.
                    }
                } else {
                    index += 1;
                }
            }
        }
        PushInbox {
            rx,
            router: Arc::clone(self),
            parent,
        }
    }

    fn unregister(&self, parent: StreamId) {
        self.state
            .lock()
            .expect("h3 push router mutex")
            .routes
            .remove(&parent);
    }

    fn route(&self, pushed: PushedResponse<h3_quinn::RecvStream, Bytes>) {
        let mut state = self.state.lock().expect("h3 push router mutex");
        if state.closed {
            return;
        }
        if let Some(sender) = state.routes.get(&pushed.parent_stream_id()) {
            if sender.try_send(pushed).is_err() {
                // Full or receiver gone: dropping resets the push stream.
            }
            return;
        }
        if state.pending.len() < H3_PUSH_QUEUE {
            state.pending.push(pushed);
        }
        // Over the cap the push is dropped (and reset) rather than queued.
    }

    fn close(&self) {
        let mut state = self.state.lock().expect("h3 push router mutex");
        state.closed = true;
        state.pending.clear();
        state.routes.clear();
    }
}

/// Pushed responses promised by one upstream request.
///
/// Dropping the inbox unregisters it from the connection router; unread push
/// streams are reset.
pub struct PushInbox {
    rx: mpsc::Receiver<PushedResponse<h3_quinn::RecvStream, Bytes>>,
    router: Arc<PushRouter>,
    parent: StreamId,
}

impl PushInbox {
    /// Next pushed response for this parent, or `None` once the connection is
    /// gone and no push is queued.
    pub async fn recv(&mut self) -> Option<PushedResponse<h3_quinn::RecvStream, Bytes>> {
        self.rx.recv().await
    }
}

impl Drop for PushInbox {
    fn drop(&mut self) {
        self.router.unregister(self.parent);
    }
}

fn is_idempotent(method: &str) -> bool {
    method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD")
}

fn to_h3_target(target: SvcTarget, source: TargetSource) -> H3Target {
    H3Target {
        host: target.host,
        port: target.port,
        max_age: target.ttl,
        addresses: target.addresses,
        source,
    }
}

impl StreamingRequest {
    /// Send one body chunk, waiting for QUIC flow control.
    pub async fn send_data(&mut self, data: Bytes, timeout: Duration) -> Result<()> {
        if !data.is_empty() {
            self.data_sent = true;
        }
        send_data_chunk(&mut self.stream, data, timeout).await
    }

    /// Close the request stream (trailers when present) and read the response.
    pub async fn finish(
        mut self,
        trailers: &[(String, String)],
        timeout: Duration,
    ) -> Result<PendingResponse> {
        finish_send(&mut self.stream, trailers, timeout).await?;
        let response = tokio::time::timeout(timeout, self.stream.recv_response())
            .await
            .map_err(|_| anyhow!("h3 response timed out"))?
            .context("read h3 response headers")?;
        Ok(pending_response(response, self.stream, self.push))
    }

    /// Split the request into its send and response halves.
    ///
    /// The caller owns both: it may write DATA while waiting for the response
    /// head, then close with [`H3StreamingSender::finish`].
    pub fn split(self) -> (H3StreamingSender, H3PendingResponseFuture) {
        let (send, recv) = self.stream.split();
        (
            H3StreamingSender {
                stream: send,
                data_sent: self.data_sent,
            },
            H3PendingResponseFuture {
                stream: recv,
                _push: self.push,
            },
        )
    }
}

/// Send half of a split h3 streaming request.
///
/// A bidirectional client keeps writing DATA while another task waits for the
/// response head and body.
pub struct H3StreamingSender {
    stream: H3SendStream,
    /// Set once non-empty DATA has been sent. Redirect retries are only safe
    /// while this stays false.
    data_sent: bool,
}

impl H3StreamingSender {
    /// Whether non-empty request DATA has been sent on this stream.
    pub fn has_sent_data(&self) -> bool {
        self.data_sent
    }

    /// Send one body chunk, waiting for QUIC flow control.
    pub async fn send_data(&mut self, data: Bytes, timeout: Duration) -> Result<()> {
        if !data.is_empty() {
            self.data_sent = true;
        }
        send_data_chunk(&mut self.stream, data, timeout).await
    }

    /// Close the request stream, sending trailers when present.
    pub async fn finish(&mut self, trailers: &[(String, String)], timeout: Duration) -> Result<()> {
        finish_send(&mut self.stream, trailers, timeout).await
    }
}

/// Response half of a split h3 streaming request: waits for (and owns) the
/// response head once the origin answers.
pub struct H3PendingResponseFuture {
    stream: H3RecvStream,
    /// Kept until the response head so pushed responses stay routed.
    _push: Option<PushInbox>,
}

/// A bidirectional response whose headers have arrived; the body is the
/// receive half of the split request stream.
pub struct H3BidiResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: H3RecvStream,
}

impl H3PendingResponseFuture {
    /// Wait for the response HEADERS, bounded by `timeout`.
    pub async fn head(mut self, timeout: Duration) -> Result<H3BidiResponse> {
        let response = tokio::time::timeout(timeout, self.stream.recv_response())
            .await
            .map_err(|_| anyhow!("h3 response timed out"))?
            .context("read h3 response headers")?;
        Ok(H3BidiResponse {
            status: response.status().as_u16(),
            headers: headers_to_vec(response.headers()),
            body: self.stream,
        })
    }
}

async fn send_data_chunk<S>(
    stream: &mut RequestStream<S, Bytes>,
    data: Bytes,
    timeout: Duration,
) -> Result<()>
where
    S: h3::quic::SendStream<Bytes>,
{
    if data.is_empty() {
        return Ok(());
    }
    tokio::time::timeout(timeout, stream.send_data(data))
        .await
        .map_err(|_| anyhow!("h3 request body timed out"))?
        .context("send h3 request body")
}

async fn finish_send<S>(
    stream: &mut RequestStream<S, Bytes>,
    trailers: &[(String, String)],
    timeout: Duration,
) -> Result<()>
where
    S: h3::quic::SendStream<Bytes>,
{
    if trailers.is_empty() {
        tokio::time::timeout(timeout, stream.finish())
            .await
            .map_err(|_| anyhow!("h3 request finish timed out"))?
            .context("finish h3 request stream")
    } else {
        tokio::time::timeout(timeout, stream.send_trailers(trailer_map(trailers)))
            .await
            .map_err(|_| anyhow!("h3 request trailers timed out"))?
            .context("send h3 request trailers")?;
        tokio::time::timeout(timeout, stream.finish())
            .await
            .map_err(|_| anyhow!("h3 request finish timed out"))?
            .context("finish h3 request stream")
    }
}

async fn recv_data<S>(stream: &mut RequestStream<S, Bytes>) -> Result<Option<Bytes>>
where
    S: h3::quic::RecvStream,
{
    let chunk = stream.recv_data().await.context("read h3 response body")?;
    Ok(chunk.map(|mut chunk| {
        let length = chunk.remaining();
        chunk.copy_to_bytes(length)
    }))
}

fn headers_to_vec(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect()
}

fn pending_response(
    response: http::Response<()>,
    stream: H3Stream,
    push: Option<PushInbox>,
) -> PendingResponse {
    PendingResponse {
        status: response.status().as_u16(),
        headers: headers_to_vec(response.headers()),
        body: stream,
        push,
    }
}

fn trailer_map(trailers: &[(String, String)]) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (name, value) in trailers {
        let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) else {
            continue;
        };
        map.append(name, value);
    }
    map
}

/// Read the response trailer HEADERS block, if any.
pub async fn read_trailers<S>(stream: &mut RequestStream<S, Bytes>) -> Result<Vec<(String, String)>>
where
    S: h3::quic::RecvStream,
{
    let Some(headers) = stream.recv_trailers().await.context("read h3 trailers")? else {
        return Ok(Vec::new());
    };
    Ok(headers
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect())
}

/// Translate the proxy's origin TLS config into a QUIC config: ALPN `h3`,
/// TLS 1.3 only, no 0-RTT, same roots and verifier.
/// Networks that drop UDP never answer a QUIC handshake. Give up well before the
/// request's own timeout so there is time left to fall back to TCP.
fn handshake_budget(timeout: Duration) -> Duration {
    (timeout / 2).min(MAX_HANDSHAKE_TIMEOUT)
}

fn quic_client_config(origin: &rustls::ClientConfig) -> Result<quinn::ClientConfig> {
    crate::init_crypto();
    let mut config = origin.clone();
    config.alpn_protocols = vec![b"h3".to_vec()];
    // TLS 1.3 early data. The rustls resumption store is shared through the
    // cloned `Arc`, so a ticket from an earlier connection can be reused by
    // `into_0rtt()`. Only idempotent, bodyless requests opt in at the call
    // site; everything else waits for the 1-RTT handshake.
    config.enable_early_data = true;
    let crypto = quinn::crypto::rustls::QuicClientConfig::try_from(config)
        .map_err(|error| anyhow!("build QUIC TLS config: {error}"))?;
    let mut client = quinn::ClientConfig::new(Arc::new(crypto));
    let mut transport = TransportConfig::default();
    // Idle connections are cheap to reopen; a modest keep-alive keeps a pooled
    // connection alive across browser think-time without pinning it forever.
    transport.keep_alive_interval(Some(Duration::from_secs(10)));
    client.transport_config(Arc::new(transport));
    Ok(client)
}

/// Build the HEADERS request for one upstream exchange.
fn build_request(
    method: &str,
    host: &str,
    port: u16,
    path: &str,
    headers: &[(String, String)],
    content_length: Option<usize>,
) -> Result<Request<()>> {
    let uri = format!("https://{}{path}", authority(host, port))
        .parse::<http::Uri>()
        .with_context(|| format!("build h3 URI for {host}{path}"))?;
    let method = Method::from_bytes(method.as_bytes()).context("invalid request method")?;

    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .body(())
        .context("build h3 request")?;
    {
        let map = request.headers_mut();
        for (name, value) in headers {
            if REQUEST_SKIP.contains(&name.to_ascii_lowercase().as_str()) {
                continue;
            }
            let Ok(name) = HeaderName::from_bytes(name.as_bytes()) else {
                continue;
            };
            let Ok(value) = HeaderValue::from_str(value) else {
                continue;
            };
            map.append(name, value);
        }
        if let Some(length) = content_length.filter(|length| *length > 0) {
            map.insert("content-length", HeaderValue::from(length as u64));
        }
    }
    Ok(request)
}

/// Relay the response DATA (and trailers) to the HTTP/1.1 client, optionally
/// wrapped in chunked framing. Returns the payload size, the capture-limited
/// copy, and any trailers.
pub async fn relay_body<S>(
    client: &mut S,
    body: &mut H3Stream,
    chunked: bool,
    capture_limit: usize,
    timeout: Duration,
    mut sse: Option<&mut crate::capture::SseCapture>,
) -> Result<(usize, Vec<u8>, Vec<(String, String)>)>
where
    S: AsyncWrite + Unpin,
{
    let mut captured = Vec::new();
    let mut overflow = false;
    let mut body_bytes = 0usize;

    loop {
        let chunk = tokio::time::timeout(timeout, body.recv_data())
            .await
            .map_err(|_| anyhow!("h3 response body timed out"))?
            .context("read h3 response body")?;
        let Some(mut chunk) = chunk else {
            break;
        };
        let length = chunk.remaining();
        if length == 0 {
            continue;
        }
        let data = chunk.copy_to_bytes(length);
        if let Some(sse) = sse.as_mut() {
            sse.push(&data);
        }

        body_bytes += length;
        if chunked {
            client
                .write_all(format!("{length:x}\r\n").as_bytes())
                .await?;
            client.write_all(&data).await?;
            client.write_all(b"\r\n").await?;
        } else {
            client.write_all(&data).await?;
        }

        if capture_limit > 0 && !overflow {
            if captured.len() + length <= capture_limit {
                captured.extend_from_slice(&data);
            } else {
                overflow = true;
                captured.clear();
            }
        }
    }

    let trailers = match tokio::time::timeout(timeout, body.recv_trailers()).await {
        Ok(Ok(Some(headers))) => headers
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect(),
        Ok(Ok(None)) => Vec::new(),
        Ok(Err(error)) => return Err(error).context("read h3 response trailers"),
        Err(_) => return Err(anyhow!("h3 response trailers timed out")),
    };

    client.flush().await?;
    Ok((body_bytes, captured, trailers))
}

/// Parse the h3 alternative out of every `Alt-Svc` header line.
///
/// Returns the origin-resolved target (`:port` means "same host") and its
/// max-age. `clear` and non-h3 protocols are ignored; the last h3 alternative
/// with a usable authority wins.
fn parse_alt_svc(
    origin_host: &str,
    headers: &[(String, String)],
) -> Option<(AltSvcTarget, Duration)> {
    let mut found = None;
    for (name, value) in headers {
        if !name.eq_ignore_ascii_case("alt-svc") {
            continue;
        }
        for alternative in value.split(',') {
            let alternative = alternative.trim();
            if alternative.is_empty() || alternative.eq_ignore_ascii_case("clear") {
                continue;
            }
            let mut parts = alternative.split(';');
            let Some((protocol, authority)) = parts.next().and_then(|part| part.split_once('='))
            else {
                continue;
            };
            if !protocol.trim().eq_ignore_ascii_case("h3") {
                continue;
            }
            let authority = authority.trim().trim_matches('"').trim();
            let Some((host, port)) = parse_authority(origin_host, authority) else {
                continue;
            };

            let mut max_age = DEFAULT_ALT_SVC_MAX_AGE;
            for parameter in parts {
                let Some((key, value)) = parameter.split_once('=') else {
                    continue;
                };
                if key.trim().eq_ignore_ascii_case("ma") {
                    if let Ok(seconds) = value.trim().trim_matches('"').parse::<u64>() {
                        max_age = Duration::from_secs(seconds);
                    }
                }
            }
            found = Some((
                H3Target {
                    host,
                    port,
                    max_age,
                    addresses: Vec::new(),
                    source: TargetSource::AltSvc,
                },
                max_age,
            ));
        }
    }
    found
}

/// `:PORT` (same host) or `HOST:PORT`, including bracketed IPv6 literals
/// (`[::1]:443`). The returned host is unbracketed so it can be used directly
/// for DNS resolution, `:authority`/SNI and URI construction (which re-adds the
/// brackets).
fn parse_authority(origin_host: &str, authority: &str) -> Option<(String, u16)> {
    if let Some(port) = authority.strip_prefix(':') {
        return Some((origin_host.to_string(), port.parse().ok()?));
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, rest) = rest.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        let port = rest.strip_prefix(':')?.parse().ok()?;
        return Some((host.to_string(), port));
    }
    let (host, port) = authority.rsplit_once(':')?;
    if host.is_empty() {
        return None;
    }
    Some((host.to_string(), port.parse().ok()?))
}

/// Build an authority value for a URI, bracketing IPv6 literals.
fn authority(host: &str, port: u16) -> String {
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    if port == 443 {
        host
    } else {
        format!("{host}:{port}")
    }
}

/// SNI/server-name value for an origin host; IPv6 literals are unbracketed.
fn server_name(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(value: &str) -> Vec<(String, String)> {
        vec![("alt-svc".to_string(), value.to_string())]
    }

    #[test]
    fn parses_same_host_alt_svc_with_max_age() {
        let (target, max_age) =
            parse_alt_svc("example.test", &headers(r#"h3=":443"; ma=120"#)).expect("parsed");
        assert_eq!(target.host, "example.test");
        assert_eq!(target.port, 443);
        assert_eq!(max_age, Duration::from_secs(120));
    }

    #[test]
    fn parses_alternate_host_and_defaults_to_a_day() {
        let (target, max_age) =
            parse_alt_svc("example.test", &headers(r#"h3="alt.example.test:8443""#))
                .expect("parsed");
        assert_eq!(target.host, "alt.example.test");
        assert_eq!(target.port, 8443);
        assert_eq!(max_age, DEFAULT_ALT_SVC_MAX_AGE);
    }

    #[test]
    fn ignores_clear_other_protocols_and_bad_ports() {
        assert!(parse_alt_svc("example.test", &headers("clear")).is_none());
        assert!(parse_alt_svc("example.test", &headers(r#"h2=":443""#)).is_none());
        assert!(parse_alt_svc("example.test", &headers(r#"h3=":nope""#)).is_none());
        let (target, _) = parse_alt_svc(
            "example.test",
            &headers(r#"h2=":443", h3=":8443"; ma=30, h3=":9443""#),
        )
        .expect("parsed");
        assert_eq!(target.port, 9443);
    }

    #[test]
    fn drops_entries_whose_max_age_has_passed() {
        let pool = H3Pool::default();
        pool.alt_svc.lock().expect("alt-svc mutex").insert(
            ("example.test".to_string(), 443),
            AltSvcEntry {
                host: "example.test".to_string(),
                port: 8443,
                expires: Instant::now() - Duration::from_secs(1),
            },
        );
        assert!(pool.fresh_target("example.test", 443).is_none());
        assert!(
            !pool
                .alt_svc
                .lock()
                .expect("alt-svc mutex")
                .contains_key(&("example.test".to_string(), 443)),
            "expired entries are dropped on inspection"
        );
    }

    #[test]
    fn parses_ipv6_alt_svc_authorities() {
        let (target, max_age) =
            parse_alt_svc("example.test", &headers(r#"h3="[::1]:443"; ma=30"#)).expect("parsed");
        assert_eq!(target.host, "::1");
        assert_eq!(target.port, 443);
        assert_eq!(max_age, Duration::from_secs(30));

        // The target host resolves, formats as a URI authority and is used as
        // SNI without its brackets.
        assert_eq!(authority(&target.host, target.port), "[::1]");
        assert_eq!(authority(&target.host, 8443), "[::1]:8443");
        assert_eq!(server_name("[::1]"), "::1");
        assert_eq!(server_name("::1"), "::1");

        // A same-host `:port` alternative keeps the (possibly IPv6) origin host.
        let (target, _) = parse_alt_svc("::1", &headers(r#"h3=":8443""#)).expect("parsed");
        assert_eq!(target.host, "::1");
        assert_eq!(target.port, 8443);
    }

    #[test]
    fn skips_invalid_ipv6_alt_svc_authorities() {
        for value in [
            r#"h3="[::1]""#,
            r#"h3="[::1]:"#,
            r#"h3="[]:443""#,
            r#"h3="[::1]:nope""#,
            r#"h3="::1:443""#,
        ] {
            assert!(
                parse_alt_svc("example.test", &headers(value)).is_none(),
                "{value} must not select h3"
            );
        }
    }

    #[test]
    fn caches_and_expires_ipv6_alternates() {
        let pool = H3Pool::default();
        pool.observe_alt_svc("example.test", 443, &headers(r#"h3="[::1]:8443"; ma=60"#));
        let target = pool.fresh_target("example.test", 443).expect("target");
        assert_eq!(target.host, "::1");
        assert_eq!(target.port, 8443);

        // Force the entry stale: inspection drops it.
        pool.alt_svc
            .lock()
            .expect("alt-svc mutex")
            .get_mut(&("example.test".to_string(), 443))
            .expect("entry")
            .expires = Instant::now() - Duration::from_secs(1);
        assert!(pool.fresh_target("example.test", 443).is_none());
    }

    #[test]
    fn only_caches_unexpired_advertisements() {
        let pool = H3Pool::default();
        assert!(pool.fresh_target("example.test", 443).is_none());

        pool.observe_alt_svc("example.test", 443, &headers(r#"h3=":8443"; ma=60"#));
        let target = pool.fresh_target("example.test", 443).expect("target");
        assert_eq!(target.port, 8443);
        // Ports are part of the origin key.
        assert!(pool.fresh_target("example.test", 80).is_none());

        // `ma=0` is not cacheable and removes any previous entry.
        pool.observe_alt_svc("example.test", 443, &headers(r#"h3=":8443"; ma=0"#));
        assert!(pool.fresh_target("example.test", 443).is_none());

        // `clear` is ignored, so a fresh entry survives it.
        pool.observe_alt_svc("example.test", 443, &headers(r#"h3=":8443"; ma=60"#));
        pool.observe_alt_svc("example.test", 443, &headers("clear"));
        assert!(pool.fresh_target("example.test", 443).is_some());
    }
}
