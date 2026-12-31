//! MITM proxy: HTTP/1.1 on the client side, HTTPS via CONNECT + per-host leaf
//! certificates, keep-alive pooling, WebSocket tunnelling, and HTTP/2 to
//! origins that negotiate it via ALPN (captured traffic still comes back to
//! the client as HTTP/1.1).

use std::{
    collections::VecDeque,
    io::Read,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use bytes::Buf;
use rustls::pki_types::ServerName;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_rustls::TlsConnector;
use tracing::{debug, info, warn};

pub(crate) mod h2_server;

use crate::{
    api_timing::{certificate_der_info, elapsed_ms, ConnectTimings},
    ca::{client_config, Ca},
    capture::{CaptureBus, Exchange, SseCapture},
    h2_upstream, h3_upstream,
    mqtt::MqttObserver,
    rules::{MockWebSocket, Rule, RuleActions},
    sse::{is_event_stream, SseLimits},
    store::BlobRef,
    tls_passthrough::{is_certificate_rejection, read_client_hello, PhoneApp},
    upstream::{FramedReader, Upstream, UpstreamKey, UpstreamPool},
    ws::{CapturedFrame, FrameFlushPolicy, FrameObserver},
};

#[derive(Clone)]
pub struct ProxyConfig {
    pub listen: SocketAddr,
    pub ca: Arc<Ca>,
    pub capture: CaptureBus,
    pub timeout: Duration,
    /// Bodies larger than this are relayed but not stored (0 disables storage).
    pub max_body_bytes: usize,
    /// Idle upstream connections, reused across exchanges.
    pub pool: Arc<UpstreamPool>,
    /// TLS configuration for origin connections. `None` uses the built-in
    /// roots and ALPN preference; tests inject a config that trusts a local CA.
    pub upstream_tls: Option<Arc<rustls::ClientConfig>>,
    /// Interception rules; `None` leaves traffic untouched.
    pub rules: Option<Arc<crate::rules::RuleStore>>,
    /// Request breakpoints; `None` disables `pause_request` rules.
    pub pause: Option<Arc<crate::pause::PauseStore>>,
}

impl ProxyConfig {
    pub(crate) fn origin_tls(&self) -> Result<Arc<rustls::ClientConfig>> {
        match &self.upstream_tls {
            Some(config) => Ok(Arc::clone(config)),
            None => Ok(Arc::new(client_config()?)),
        }
    }
}

pub async fn run(config: ProxyConfig) -> Result<()> {
    let listener = TcpListener::bind(config.listen)
        .await
        .with_context(|| format!("bind proxy on {}", config.listen))?;
    info!(addr = %config.listen, "proxy listening");
    let config = Arc::new(config);

    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(pair) => pair,
            Err(err) => {
                warn!(error = %err, "accept failed");
                continue;
            }
        };
        let config = Arc::clone(&config);
        tokio::spawn(async move {
            if let Err(err) = handle(stream, peer, config).await {
                debug!(%peer, error = %format!("{err:#}"), "connection closed with error");
            }
        });
    }
}

/// How long an idle client connection may wait for its next request.
const IDLE_KEEPALIVE: Duration = Duration::from_secs(60);

/// Opt-in request header used by the desktop WebSocket client to ask the proxy
/// to report the captured exchange id on a successful upgrade. It is removed
/// before rule matching, capture and forwarding, so it never becomes part of
/// the captured or upstream request.
/// Set by the companion on CONNECT: the phone app that opened the tunnel.
const PHONE_APP_HEADER: &str = "x-htk-app";
const RETURN_EXCHANGE_ID_HEADER: &str = "x-htk-return-exchange-id";

/// Response header carrying the captured exchange id for an opted-in upgrade.
const EXCHANGE_ID_HEADER: &str = "x-htk-exchange-id";

/// Opt-in CONNECT header selecting a raw byte relay instead of TLS MITM /
/// HTTP interception. Currently used by the desktop MQTT client for
/// mqtt:// and mqtts:// connections.
const TUNNEL_PROTOCOL_HEADER: &str = "x-htk-tunnel-protocol";

/// True when a CONNECT request asks for the MQTT raw byte relay.
#[cfg(test)]
fn is_raw_mqtt_tunnel(head: &str) -> bool {
    raw_mqtt_tunnel_kind(head).is_some()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RawMqttTunnelKind {
    Plain,
    Tls,
}

impl RawMqttTunnelKind {
    fn protocol(self) -> &'static str {
        match self {
            Self::Plain => "mqtt",
            Self::Tls => "mqtts",
        }
    }

    fn capture_label(self) -> &'static str {
        match self {
            Self::Plain => "packets",
            Self::Tls => "opaque-tls",
        }
    }
}

fn raw_mqtt_tunnel_kind(head: &str) -> Option<RawMqttTunnelKind> {
    let headers = parse_headers(head);
    let value = header(&headers, TUNNEL_PROTOCOL_HEADER)?;
    if value.eq_ignore_ascii_case("mqtt") {
        Some(RawMqttTunnelKind::Plain)
    } else if value.eq_ignore_ascii_case("mqtts") {
        Some(RawMqttTunnelKind::Tls)
    } else {
        None
    }
}

fn raw_mqtt_url(host: &str, port: u16, kind: RawMqttTunnelKind) -> String {
    let scheme = kind.protocol();
    let default_port = match kind {
        RawMqttTunnelKind::Plain => 1883,
        RawMqttTunnelKind::Tls => 8883,
    };
    let authority = host_authority(host, port, default_port);
    format!("{scheme}://{authority}/")
}

#[allow(clippy::too_many_arguments)]
fn raw_mqtt_exchange(
    id: &str,
    started_at: &str,
    started: Instant,
    url: &str,
    kind: RawMqttTunnelKind,
    peer: SocketAddr,
    sent: u64,
    received: u64,
) -> Exchange {
    let capture = kind.capture_label();
    let transport = match kind {
        RawMqttTunnelKind::Plain => "tcp",
        RawMqttTunnelKind::Tls => "tls",
    };
    Exchange {
        id: id.to_string(),
        started_at: started_at.to_string(),
        duration_ms: started.elapsed().as_millis() as u64,
        tls: kind == RawMqttTunnelKind::Tls,
        method: "MQTT".to_string(),
        url: url.to_string(),
        status: 101,
        protocol: kind.protocol().to_string(),
        request_headers: vec![
            ("x-htk-mqtt-transport".to_string(), transport.to_string()),
            ("x-htk-mqtt-capture".to_string(), capture.to_string()),
        ],
        response_headers: vec![
            ("x-htk-mqtt-capture".to_string(), capture.to_string()),
            (
                "x-htk-mqtt-bytes-client-to-server".to_string(),
                sent.to_string(),
            ),
            (
                "x-htk-mqtt-bytes-server-to-client".to_string(),
                received.to_string(),
            ),
        ],
        request_trailers: Vec::new(),
        trailers: Vec::new(),
        request_body_bytes: sent as usize,
        response_body_bytes: received as usize,
        client: peer.to_string(),
        parent_exchange_id: None,
        session_id: None,
        request_body: None,
        response_body: None,
    }
}

async fn pump_mqtt_direction<R, W>(
    mut read: R,
    mut write: W,
    exchange_id: &str,
    config: &ProxyConfig,
    mut parser: crate::mqtt::MqttParser,
    initial_parse: Vec<u8>,
    initial_count: u64,
) -> Result<u64>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let policy = FrameFlushPolicy::default();
    let mut pending: Vec<CapturedFrame> = Vec::new();
    let mut total = initial_count;
    let mut buffer = vec![0u8; 16 * 1024];
    let mut last_flush = tokio::time::Instant::now();
    let flush = |frames: &mut Vec<CapturedFrame>| {
        if !frames.is_empty() {
            config.capture.record_frames(exchange_id, frames);
            frames.clear();
        }
    };
    if !initial_parse.is_empty() {
        parser.push(&initial_parse, &mut pending);
        flush(&mut pending);
    }
    loop {
        let deadline = last_flush + policy.interval();
        match tokio::time::timeout_at(deadline, read.read(&mut buffer)).await {
            Err(_) => {
                flush(&mut pending);
                last_flush = tokio::time::Instant::now();
            }
            Ok(Ok(0)) | Ok(Err(_)) => break,
            Ok(Ok(n)) => {
                write.write_all(&buffer[..n]).await?;
                total += n as u64;
                parser.push(&buffer[..n], &mut pending);
                if policy.should_flush(pending.len(), last_flush.elapsed()) {
                    flush(&mut pending);
                    last_flush = tokio::time::Instant::now();
                }
            }
        }
    }
    parser.flush(&mut pending);
    flush(&mut pending);
    let _ = write.shutdown().await;
    Ok(total)
}

/// Relay a raw TCP tunnel for MQTT (mqtt:// / mqtts://). Plaintext `mqtt://`
/// tunnels are parsed into bounded MQTT packet frames; `mqtts://` TLS remains
/// end-to-end between the client and the broker, so only an opaque exchange
/// with directional byte counts is recorded. The exchange id is returned via
/// `X-Htk-Exchange-Id` only when the client opts in with
/// `X-Htk-Return-Exchange-Id`.
#[allow(clippy::too_many_arguments)]
async fn handle_raw_tunnel(
    mut client: TcpStream,
    target: &str,
    config: &ProxyConfig,
    peer: SocketAddr,
    leftover: &[u8],
    kind: RawMqttTunnelKind,
    return_exchange_id: bool,
) -> Result<()> {
    let timeout = config.timeout;
    let (host, port) = split_host_port(
        target,
        match kind {
            RawMqttTunnelKind::Plain => 1883,
            RawMqttTunnelKind::Tls => 8883,
        },
    );
    let upstream =
        match tokio::time::timeout(timeout, TcpStream::connect((host.as_str(), port))).await {
            Ok(Ok(stream)) => stream,
            Ok(Err(error)) => {
                let _ = client
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                    .await;
                let _ = client.flush().await;
                return Err(error).context("raw tunnel upstream connect failed");
            }
            Err(_) => {
                let _ = client
                    .write_all(b"HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\n\r\n")
                    .await;
                let _ = client.flush().await;
                bail!("raw tunnel upstream connect timed out");
            }
        };
    let mut upstream = upstream;
    let _ = upstream.set_nodelay(true);
    let exchange_id = format!(
        "ex_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let started_at = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string();
    let started = Instant::now();
    let url = raw_mqtt_url(&host, port, kind);
    let head = if return_exchange_id {
        format!(
            "HTTP/1.1 200 Connection Established\r\n{EXCHANGE_ID_HEADER}: {exchange_id}\r\n\r\n"
        )
    } else {
        "HTTP/1.1 200 Connection Established\r\n\r\n".to_string()
    };
    client.write_all(head.as_bytes()).await?;
    client.flush().await?;

    let initial_exchange =
        raw_mqtt_exchange(&exchange_id, &started_at, started, &url, kind, peer, 0, 0);
    config.capture.record(&initial_exchange);

    if !leftover.is_empty() {
        upstream.write_all(leftover).await?;
    }

    let (sent, received) = match kind {
        RawMqttTunnelKind::Plain => {
            let observer = MqttObserver::with_limits(config.capture.frame_limits());
            let (client_read, client_write) = tokio::io::split(client);
            let (upstream_read, upstream_write) = tokio::io::split(upstream);
            let to_upstream = pump_mqtt_direction(
                client_read,
                upstream_write,
                &exchange_id,
                config,
                observer.parser(true),
                leftover.to_vec(),
                leftover.len() as u64,
            );
            let to_client = pump_mqtt_direction(
                upstream_read,
                client_write,
                &exchange_id,
                config,
                observer.parser(false),
                Vec::new(),
                0,
            );
            let (sent, received) = tokio::join!(to_upstream, to_client);
            (sent?, received?)
        }
        RawMqttTunnelKind::Tls => {
            let (pumped_client, pumped_received) =
                tokio::io::copy_bidirectional(&mut client, &mut upstream)
                    .await
                    .context("raw tunnel relay")?;
            (pumped_client + leftover.len() as u64, pumped_received)
        }
    };
    let final_exchange = raw_mqtt_exchange(
        &exchange_id,
        &started_at,
        started,
        &url,
        kind,
        peer,
        sent,
        received,
    );
    config.capture.record_update(&final_exchange);
    info!(
        url = %url,
        exchange = %exchange_id,
        sent,
        received,
        kind = kind.protocol(),
        "raw mqtt tunnel closed"
    );
    Ok(())
}

/// CONNECT entry for a phone app whose TLS HTK could not read.
fn undecrypted_exchange(
    host: &str,
    port: u16,
    peer: SocketAddr,
    app: Option<&PhoneApp>,
    status: u16,
) -> Exchange {
    let name = app.map_or("This app", |app| &app.name);
    let outcome = if status == 0 {
        "rejected the HTK certificate. Its next connections pass through unread."
    } else {
        "does not trust the HTK certificate, so its traffic passes through unread."
    };
    let mut request_headers = vec![(
        "x-htk-not-decrypted".to_string(),
        format!("{name} {outcome}"),
    )];
    if let Some(app) = app {
        request_headers.push((PHONE_APP_HEADER.to_string(), app.name.clone()));
    }
    Exchange {
        id: format!(
            "ex_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ),
        started_at: chrono::Local::now()
            .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
            .to_string(),
        duration_ms: 0,
        tls: true,
        method: "CONNECT".to_string(),
        url: format!("https://{}/", host_authority(host, port, 443)),
        status,
        protocol: "tls".to_string(),
        request_headers,
        response_headers: Vec::new(),
        request_trailers: Vec::new(),
        trailers: Vec::new(),
        request_body_bytes: 0,
        response_body_bytes: 0,
        client: peer.to_string(),
        parent_exchange_id: None,
        session_id: None,
        request_body: None,
        response_body: None,
    }
}

/// Relay TLS end to end for an app that refuses the HTK certificate.
async fn relay_undecrypted(
    mut client: TcpStream,
    client_hello: &[u8],
    host: &str,
    port: u16,
    peer: SocketAddr,
    app: Option<&PhoneApp>,
    config: &ProxyConfig,
) -> Result<()> {
    let started = Instant::now();
    let mut exchange = undecrypted_exchange(host, port, peer, app, 200);
    let connected = tokio::time::timeout(config.timeout, TcpStream::connect((host, port))).await;
    let mut upstream = match connected {
        Ok(Ok(stream)) => stream,
        failed => {
            exchange.status = 502;
            exchange.duration_ms = started.elapsed().as_millis() as u64;
            config.capture.record(&exchange);
            bail!("undecrypted relay to {host}:{port} failed: {failed:?}");
        }
    };
    let _ = upstream.set_nodelay(true);
    config.capture.record(&exchange);
    upstream.write_all(client_hello).await?;
    let relayed = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    if let Ok((sent, received)) = &relayed {
        exchange.request_body_bytes = client_hello.len() + *sent as usize;
        exchange.response_body_bytes = *received as usize;
    }
    exchange.duration_ms = started.elapsed().as_millis() as u64;
    config.capture.record_update(&exchange);
    relayed.context("undecrypted relay")?;
    Ok(())
}

mod incoming {
    use super::*;

    pub struct Request {
        pub method: String,
        pub head: String,
        pub leftover: Vec<u8>,
        pub path: String,
        pub host: String,
        pub port: u16,
        pub tls: bool,
        pub peer: SocketAddr,
    }
}

async fn handle(mut stream: TcpStream, peer: SocketAddr, config: Arc<ProxyConfig>) -> Result<()> {
    let _ = stream.set_nodelay(true);
    let (head, leftover) = read_head(&mut stream).await?;
    let (method, target, _version) = parse_request_line(&head)?;

    if method.eq_ignore_ascii_case("CONNECT") {
        if let Some(kind) = raw_mqtt_tunnel_kind(&head) {
            let request_headers = parse_headers(&head);
            let return_exchange_id = header(&request_headers, RETURN_EXCHANGE_ID_HEADER).is_some();
            return handle_raw_tunnel(
                stream,
                &target,
                config.as_ref(),
                peer,
                &leftover,
                kind,
                return_exchange_id,
            )
            .await;
        }
        let (host, port) = split_host_port(&target, 443);
        stream
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        stream.flush().await?;

        let acceptor = config
            .ca
            .acceptor_for_alpn(Some(&host), &[b"h2", b"http/1.1"])?;
        let passthrough = config.capture.tls_passthrough();
        if passthrough.is_phone(&peer) {
            let named = header(&parse_headers(&head), PHONE_APP_HEADER)
                .and_then(|value| PhoneApp::parse(&value));
            let (hello, fingerprint) = read_client_hello(&mut stream, leftover).await?;
            // `None` when the bytes are not TLS.
            let app = fingerprint.map(|print| named.as_ref().map_or(print, |app| app.id));
            if app.is_some_and(|app| passthrough.is_rejected(&host, app)) {
                return relay_undecrypted(
                    stream,
                    &hello,
                    &host,
                    port,
                    peer,
                    named.as_ref(),
                    &config,
                )
                .await;
            }
            let (read, write) = stream.into_split();
            let replayed = tokio::io::join(
                AsyncReadExt::chain(std::io::Cursor::new(hello), read),
                write,
            );
            let tls = match acceptor.accept(replayed).await {
                Ok(tls) => tls,
                Err(error) => {
                    if let Some(app) = app.filter(|_| is_certificate_rejection(&error)) {
                        passthrough.remember(&host, app);
                        config.capture.record(&undecrypted_exchange(
                            &host,
                            port,
                            peer,
                            named.as_ref(),
                            0,
                        ));
                    }
                    return Err(error).context("TLS handshake with client failed");
                }
            };
            return serve_tls(tls, peer, &config, (host, port)).await;
        }
        let tls = acceptor
            .accept(stream)
            .await
            .context("TLS handshake with client failed")?;
        serve_tls(tls, peer, &config, (host, port)).await
    } else {
        serve_connection(&mut stream, head, leftover, peer, &config, None).await
    }
}

/// Serve a decrypted CONNECT tunnel with the protocol the client negotiated.
async fn serve_tls<S>(
    mut tls: tokio_rustls::server::TlsStream<S>,
    peer: SocketAddr,
    config: &Arc<ProxyConfig>,
    (host, port): (String, u16),
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if tls.get_ref().1.alpn_protocol() == Some(b"h2") {
        return h2_server::serve(tls, peer, Arc::clone(config), (host, port)).await;
    }
    let (inner_head, inner_leftover) = read_head(&mut tls).await?;
    serve_connection(
        &mut tls,
        inner_head,
        inner_leftover,
        peer,
        config,
        Some((host, port)),
    )
    .await
}

/// One client connection; HTTP keep-alive means several requests may arrive.
async fn serve_connection<S>(
    client: &mut S,
    mut head: String,
    mut leftover: Vec<u8>,
    peer: SocketAddr,
    config: &ProxyConfig,
    tunnel_host: Option<(String, u16)>,
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    loop {
        let (method, target, _version) = parse_request_line(&head)?;
        let (path, host, port, tls) = match &tunnel_host {
            Some((default_host, default_port)) if target.starts_with('/') => {
                (target.clone(), default_host.clone(), *default_port, true)
            }
            _ => {
                let parsed = parse_absolute(&target)?;
                (parsed.path, parsed.host, parsed.port, parsed.tls)
            }
        };

        let keep_alive = proxy_once(
            client,
            incoming::Request {
                method,
                head,
                leftover,
                path,
                host,
                port,
                tls,
                peer,
            },
            config,
        )
        .await?;

        if !keep_alive {
            return Ok(());
        }

        match tokio::time::timeout(IDLE_KEEPALIVE, read_head(client)).await {
            Ok(Ok((next_head, next_leftover))) => {
                head = next_head;
                leftover = next_leftover;
            }
            _ => return Ok(()),
        }
    }
}

async fn proxy_once<S>(
    client: &mut S,
    request: incoming::Request,
    config: &ProxyConfig,
) -> Result<bool>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let incoming::Request {
        method,
        head,
        leftover,
        mut path,
        mut host,
        mut port,
        mut tls,
        peer,
    } = request;

    let mut headers = parse_headers(&head);
    let return_exchange_id = take_header(&mut headers, RETURN_EXCHANGE_ID_HEADER);
    let started_at = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string();
    let started = Instant::now();
    let exchange_id = format!(
        "ex_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );

    let version = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(2))
        .unwrap_or("HTTP/1.1");
    let connection_header = header(&headers, "connection")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let client_keep_alive = !connection_header.contains("close")
        && (version.eq_ignore_ascii_case("HTTP/1.1") || connection_header.contains("keep-alive"));

    let chunked = header(&headers, "transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    let content_length = header(&headers, "content-length")
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let has_body_framing = chunked || content_length > 0;

    // Interception rules: every match may delay, rewrite headers/target, or
    // answer locally. The first mock short-circuits the rest. Matching happens
    // before the body is read so a rule that needs the whole body can force
    // buffering; otherwise the body starts flowing upstream immediately.
    let websocket_upgrade = websocket_upgrade_requested(&headers);
    let client_websocket_key = header(&headers, "sec-websocket-key");
    let matched = config
        .rules
        .as_ref()
        .map(|store| store.matching_rules(&method, &host, &path))
        .unwrap_or_default();
    let needs_buffer = request_body_needs_buffer(&matched, websocket_upgrade);

    let mut early_actions = None;
    if !needs_buffer && has_body_framing {
        let applied = crate::rules::apply_request_rules_for(
            &matched,
            websocket_upgrade,
            &mut host,
            &mut port,
            &mut tls,
            &mut path,
            &mut headers,
        )?;
        if !applied.delay.is_zero() {
            tokio::time::sleep(applied.delay).await;
        }
        early_actions = Some(applied);
    }
    // A rule can turn the request into an upgrade; those always buffer because
    // the WebSocket tunnel takes over the connection after the handshake.
    //
    // A fresh Alt-Svc entry no longer forces buffering: the streaming path can
    // open an upstream h3 stream and relay request DATA over it.
    let streaming = early_actions.is_some() && !is_upgrade_request(&headers);

    let meta: ExchangeMeta;
    let actions: RuleActions;
    let is_upgrade: bool;
    let key: UpstreamKey;
    let mut upstream: Upstream;
    let response_head: String;
    let response_leftover: Vec<u8>;

    if streaming {
        let applied = early_actions.take().expect("streaming rules");
        is_upgrade = false;
        let framing = if chunked {
            StreamingFraming::chunked()
        } else {
            StreamingFraming::length(content_length)
        };

        // Connect first: the origin sees the request head while the body is
        // still arriving from the client. A fresh SVCB/Alt-Svc target opens an
        // h3 stream instead of h1/h2; a failure before HEADERS falls back once.
        let h3_targets = if tls && !rules_block_h3(&matched) {
            config.pool.h3().targets(&host, port).await
        } else {
            Vec::new()
        };
        let mut sink = match open_streaming(
            config, &method, &host, port, tls, &path, &headers, framing, h3_targets,
        )
        .await
        {
            Ok(sink) => sink,
            Err(error) => return fail_upstream(client, error).await,
        };

        let mut tee = BodyTee::new(config.max_body_bytes);
        let request_trailers = match stream_h1_body(
            client,
            leftover,
            framing,
            &mut sink,
            &mut tee,
            config.timeout,
        )
        .await
        {
            Ok(trailers) => trailers,
            Err(error) => return fail_upstream(client, error).await,
        };
        let request_body_len = tee.total();
        let request_body = capture_streamed_body(tee, config);
        let pending = match sink.finish(&request_trailers, config.timeout).await {
            Ok(pending) => pending,
            Err(error) => return fail_upstream(client, error).await,
        };

        let url = format_url(&host, port, tls, &path);
        key = UpstreamKey {
            tls,
            host: host.clone(),
            port,
        };
        meta = ExchangeMeta {
            id: exchange_id,
            started_at,
            started,
            method,
            url,
            tls,
            peer,
            headers,
            request_body,
            request_body_len,
            request_trailers,
        };
        actions = applied;

        match pending {
            UpstreamResponse::H2(pending) => {
                config
                    .pool
                    .h3()
                    .observe_alt_svc(&host, port, &pending.headers);
                return proxy_h2_response(
                    client,
                    pending,
                    ResponseContext {
                        meta: &meta,
                        matched: &matched,
                        actions: &actions,
                        config,
                        client_keep_alive,
                        return_exchange_id,
                    },
                )
                .await;
            }
            UpstreamResponse::H3(pending) => {
                config
                    .pool
                    .h3()
                    .observe_alt_svc(&host, port, &pending.headers);
                return proxy_h3_response(
                    client,
                    *pending,
                    ResponseContext {
                        meta: &meta,
                        matched: &matched,
                        actions: &actions,
                        config,
                        client_keep_alive,
                        return_exchange_id,
                    },
                )
                .await;
            }
            UpstreamResponse::H1 {
                upstream: h1,
                head,
                leftover,
            } => {
                upstream = h1;
                response_head = head;
                response_leftover = leftover;
            }
        }
    } else {
        let (mut body, mut request_trailers) = if chunked {
            read_chunked_body(client, VecDeque::from(leftover)).await?
        } else {
            let mut body = leftover;
            body.truncate(content_length);
            if body.len() < content_length {
                let mut rest = vec![0u8; content_length - body.len()];
                client
                    .read_exact(&mut rest)
                    .await
                    .context("read request body")?;
                body.extend_from_slice(&rest);
            }
            (body, Vec::new())
        };
        let mut had_body = chunked || content_length > 0;

        let applied = match early_actions.take() {
            Some(applied) => applied,
            None => {
                let applied = crate::rules::apply_request_rules_for(
                    &matched,
                    websocket_upgrade,
                    &mut host,
                    &mut port,
                    &mut tls,
                    &mut path,
                    &mut headers,
                )?;
                if !applied.delay.is_zero() {
                    tokio::time::sleep(applied.delay).await;
                }
                applied
            }
        };
        actions = applied;

        // Request-body rewrites replace the bytes read above, before capture and
        // before anything goes upstream.
        if let Some(replacement) = &actions.request_body_bytes {
            crate::rules::apply_request_body_rewrite(
                &mut headers,
                &mut body,
                &mut request_trailers,
                replacement,
            );
            had_body = !body.is_empty();
        }

        let url = format_url(&host, port, tls, &path);

        // A breakpoint pauses the request before it reaches the upstream. Timeouts
        // continue unchanged; only the client's decision can edit or abort it.
        if let (Some(rule_name), Some(pause)) = (&actions.pause, config.pause.as_ref()) {
            if actions.mock.is_none() && actions.mock_websocket.is_none() {
                // The panel preview follows the configured pause budget, the
                // same as response pauses. Capture storage remains bounded by
                // `max_body_bytes`; Continue without edits forwards the full
                // buffered body, not the truncated preview.
                let limit = pause.body_limit();
                let preview_len = if limit == 0 { 0 } else { body.len().min(limit) };
                let outcome = pause
                    .pause(crate::pause::PausedRequest {
                        id: exchange_id.clone(),
                        direction: crate::pause::PauseDirection::Request,
                        method: method.clone(),
                        url: url.clone(),
                        headers: headers.clone(),
                        body: body[..preview_len].to_vec(),
                        body_len: body.len(),
                        body_truncated: preview_len < body.len(),
                        rule_name: rule_name.clone(),
                        paused_at_unix_ms: chrono::Utc::now().timestamp_millis(),
                        status: None,
                    })
                    .await;
                match outcome {
                    crate::pause::PauseOutcome::Continue(decision) => {
                        if let Some(new_headers) = decision.headers {
                            headers = new_headers;
                        }
                        if let Some(new_body) = decision.body {
                            body = new_body;
                            // The replacement no longer matches the trailer block
                            // that was framed for the original chunked body.
                            request_trailers.clear();
                        }
                        had_body = !body.is_empty();
                    }
                    crate::pause::PauseOutcome::Abort(_) => {
                        let meta = ExchangeMeta {
                            id: exchange_id,
                            started_at,
                            started,
                            method,
                            url,
                            tls,
                            peer,
                            headers,
                            request_body: None,
                            request_body_len: body.len(),
                            request_trailers,
                        };
                        return respond_abort_h1(
                            client,
                            &meta,
                            client_keep_alive,
                            config,
                            403,
                            b"Request aborted by breakpoint\n",
                        )
                        .await;
                    }
                    crate::pause::PauseOutcome::Timeout => {}
                }
            }
        }

        is_upgrade = header(&headers, "upgrade").is_some()
            && header(&headers, "connection")
                .is_some_and(|value| value.to_ascii_lowercase().contains("upgrade"));

        let request_body = if body.is_empty()
            || config.max_body_bytes == 0
            || body.len() > config.max_body_bytes
        {
            None
        } else {
            config.capture.put_body(&body)
        };

        meta = ExchangeMeta {
            id: exchange_id,
            started_at,
            started,
            method,
            url,
            tls,
            peer,
            headers,
            request_body,
            request_body_len: body.len(),
            request_trailers,
        };

        if let Some(mock) = actions.mock.clone() {
            return respond_mock_h1(
                client,
                mock,
                client_keep_alive,
                &meta,
                config,
                return_exchange_id,
            )
            .await;
        }

        // A WebSocket mock answers the handshake itself; an HTTP mock above wins
        // when a single rule carries both.
        if let Some(mock) = actions.mock_websocket.clone() {
            if websocket_upgrade {
                return respond_websocket_mock_h1(
                    client,
                    mock,
                    client_websocket_key.as_deref(),
                    &matched,
                    &actions,
                    &meta,
                    config,
                    return_exchange_id,
                )
                .await;
            }
        }

        let upstream_request = build_upstream_request(
            &meta.method,
            &path,
            &meta.headers,
            &host,
            port,
            tls,
            if had_body { Some(body.len()) } else { None },
            is_upgrade,
            !meta.request_trailers.is_empty(),
        );

        key = UpstreamKey {
            tls,
            host: host.clone(),
            port,
        };

        let origin_tls = config.origin_tls()?;

        // An origin with a fresh SVCB record or Alt-Svc advertisement is
        // reached over QUIC. Rules that need a buffered request/response stay
        // on h1/h2 (as do upgrades), but their Alt-Svc headers were still
        // recorded above.
        let h3_targets = if tls && !is_upgrade && !rules_block_h3(&matched) {
            config.pool.h3().targets(&host, port).await
        } else {
            Vec::new()
        };
        for target in h3_targets {
            match config
                .pool
                .h3()
                .send_request(
                    &origin_tls,
                    h3_upstream::H3Request {
                        method: &meta.method,
                        host: &host,
                        port,
                        connect_host: &target.host,
                        connect_port: target.port,
                        connect_addresses: &target.addresses,
                        path: &path,
                        headers: &meta.headers,
                        body: &body,
                        trailers: &meta.request_trailers,
                        timeout: config.timeout,
                    },
                )
                .await
            {
                Ok(Some(pending)) => {
                    config
                        .pool
                        .h3()
                        .observe_alt_svc(&host, port, &pending.headers);
                    return proxy_h3_response(
                        client,
                        pending,
                        ResponseContext {
                            meta: &meta,
                            matched: &matched,
                            actions: &actions,
                            config,
                            client_keep_alive,
                            return_exchange_id,
                        },
                    )
                    .await;
                }
                // Nothing was sent: forget this target and try the next one
                // (SVCB then Alt-Svc), finally h1/h2.
                Ok(None) => {
                    config.pool.h3().evict_target(&host, port, &target);
                    debug!(url = %meta.url, "h3 target unavailable; trying the next path");
                }
                Err(error) => return fail_upstream(client, error).await,
            }
        }

        // A pooled HTTP/2 connection can carry this request without a handshake.
        // WebSocket upgrades stay on HTTP/1.1.
        if tls && !is_upgrade {
            if let Some(sender) = config.pool.h2(&key) {
                match h2_upstream::send_request(
                    &sender,
                    h2_upstream::H2Request {
                        method: &meta.method,
                        tls: true,
                        host: &host,
                        port,
                        path: &path,
                        headers: &meta.headers,
                        body: &body,
                        trailers: &meta.request_trailers,
                        timeout: config.timeout,
                    },
                )
                .await
                {
                    Ok(Some(pending)) => {
                        config
                            .pool
                            .h3()
                            .observe_alt_svc(&host, port, &pending.headers);
                        return proxy_h2_response(
                            client,
                            pending,
                            ResponseContext {
                                meta: &meta,
                                matched: &matched,
                                actions: &actions,
                                config,
                                client_keep_alive,
                                return_exchange_id,
                            },
                        )
                        .await;
                    }
                    // The pooled connection died while idle and nothing was sent.
                    Ok(None) => config.pool.evict_h2(&key),
                    Err(error) => return fail_upstream(client, error).await,
                }
            }
        }

        // One retry: a pooled connection may have been closed by the origin while
        // it sat idle. Only retry when nothing was sent yet or the request is a
        // bodyless GET/HEAD.
        let mut attempt = 0u8;
        let mut force_h1 = !tls || is_upgrade;
        // After a pooled socket fails, retry on a fresh connection: taking
        // another idle socket can fail the same way and exhaust the retry.
        let mut force_fresh = false;
        (upstream, response_head, response_leftover) = loop {
            let pooled = if force_fresh {
                None
            } else {
                config.pool.take(&key)
            };
            let from_pool = pooled.is_some();
            let negotiated = match pooled {
                Some(upstream) => Negotiated::H1(upstream),
                None => {
                    match tokio::time::timeout(
                        config.timeout,
                        connect_negotiated(&host, port, tls, !force_h1, &origin_tls),
                    )
                    .await
                    {
                        Ok(Ok(negotiated)) => negotiated,
                        Ok(Err(err)) => return fail_upstream(client, err).await,
                        Err(_) => {
                            let _ = write_error(client, 504, "HTK2 upstream timeout").await;
                            bail!("upstream timeout");
                        }
                    }
                }
            };

            let mut upstream = match negotiated {
                Negotiated::H1(upstream) => upstream,
                Negotiated::H2(sender) => {
                    config.pool.put_h2(key.clone(), sender.clone());
                    match h2_upstream::send_request(
                        &sender,
                        h2_upstream::H2Request {
                            method: &meta.method,
                            tls: true,
                            host: &host,
                            port,
                            path: &path,
                            headers: &meta.headers,
                            body: &body,
                            trailers: &meta.request_trailers,
                            timeout: config.timeout,
                        },
                    )
                    .await
                    {
                        Ok(Some(pending)) => {
                            config
                                .pool
                                .h3()
                                .observe_alt_svc(&host, port, &pending.headers);
                            return proxy_h2_response(
                                client,
                                pending,
                                ResponseContext {
                                    meta: &meta,
                                    matched: &matched,
                                    actions: &actions,
                                    config,
                                    client_keep_alive,
                                    return_exchange_id,
                                },
                            )
                            .await;
                        }
                        // The fresh connection cannot take a request: use h1.
                        Ok(None) => {
                            config.pool.evict_h2(&key);
                            force_h1 = true;
                            continue;
                        }
                        Err(err) => return fail_upstream(client, err).await,
                    }
                }
            };

            match write_request(
                &mut upstream,
                upstream_request.as_bytes(),
                &body,
                &meta.request_trailers,
                config.timeout,
            )
            .await
            {
                Ok(()) => {
                    match tokio::time::timeout(config.timeout, read_head(&mut upstream)).await {
                        Ok(Ok((head, leftover))) => break (upstream, head, leftover),
                        Ok(Err(err)) => {
                            if from_pool && attempt == 0 && body.is_empty() {
                                attempt += 1;
                                force_fresh = true;
                                continue;
                            }
                            return fail_upstream(client, err).await;
                        }
                        Err(_) => {
                            let _ = write_error(client, 504, "HTK2 upstream timeout").await;
                            bail!("upstream timeout");
                        }
                    }
                }
                Err(err) => {
                    if from_pool && attempt == 0 {
                        attempt += 1;
                        force_fresh = true;
                        continue;
                    }
                    return fail_upstream(client, err).await;
                }
            }
        };
    }

    let (mut status, mut response_headers) = parse_status_line(&response_head)?;
    if tls {
        config
            .pool
            .h3()
            .observe_alt_svc(&host, port, &response_headers);
    }
    let original_content_type = header(&response_headers, "content-type");
    actions.apply_response_headers(&matched, &mut response_headers);
    let connection_header = header(&response_headers, "connection")
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    // HTTP/1.0 defaults to closing. Only an explicit keep-alive makes that
    // socket reusable; otherwise the next request would write into a socket
    // the origin has already closed.
    let upstream_close = connection_header.contains("close")
        || (response_is_http_1_0(&response_head) && !connection_header.contains("keep-alive"));

    if is_upgrade && status == 101 {
        client.write_all(response_head.as_bytes()).await?;
        if return_exchange_id {
            client
                .write_all(format!("\r\n{EXCHANGE_ID_HEADER}: {}\r\n\r\n", meta.id).as_bytes())
                .await?;
        } else {
            client.write_all(b"\r\n\r\n").await?;
        }
        if !response_leftover.is_empty() {
            client.write_all(&response_leftover).await?;
        }
        client.flush().await?;

        record_exchange(
            &meta,
            RecordedResponse {
                status,
                headers: &response_headers,
                body_bytes: 0,
                body: None,
                trailers: &[],
                protocol: "http/1.1",
            },
            config,
        );
        info!(url = %meta.url, "websocket upgraded");
        let (sent, received) =
            splice_websocket(client, &mut upstream, &meta.id, config, response_leftover)
                .await
                .context("websocket tunnel")?;
        info!(url = %meta.url, sent, received, "websocket closed");
        return Ok(false);
    }

    let framing = response_framing(&meta.method, status, &response_headers);
    let mut keep_alive = client_keep_alive && framing != Framing::UntilClose && !upstream_close;
    let rebuild_head = !matched.is_empty();
    let mut sse = sse_capture(config, &meta.id, &response_headers);

    // A body override or breakpoint must be buffered before the head is
    // written, because the replacement changes Content-Length and drops
    // Content-Encoding. When the origin already declared more than the cap,
    // skip the override/pause entirely and relay as usual.
    let pause_rule = actions
        .pause_response
        .clone()
        .filter(|_| config.pause.is_some());
    let buffering = (actions.has_response_override() || pause_rule.is_some())
        && !matches!(framing, Framing::Length(length) if length > MAX_OVERRIDE_BODY);
    if (actions.has_response_override() || pause_rule.is_some()) && !buffering {
        if actions.has_response_override() {
            warn!(url = %meta.url, "response too large for a rule override; relaying normally");
        }
        if pause_rule.is_some() {
            warn!(url = %meta.url, "response too large for a breakpoint; continuing without pausing");
        }
    }

    let mut replaced_body = false;
    let (body_bytes, captured, trailers) = if buffering {
        let relayed = relay_body_buffered(
            client,
            &mut upstream,
            response_leftover,
            framing,
            &meta,
            &mut status,
            &mut response_headers,
            &actions,
            replace_multipart_content_type(
                original_content_type.as_deref(),
                actions.response_content_type_override,
            ),
            pause_rule.as_deref(),
            client_keep_alive && !upstream_close,
            config,
            return_exchange_id,
            sse.as_mut(),
        )
        .await?;
        if relayed.aborted {
            return Ok(relayed.keep_alive);
        }
        replaced_body = relayed.replaced;
        keep_alive = relayed.keep_alive;
        (relayed.body_bytes, relayed.captured, relayed.trailers)
    } else {
        relay_normal_h1(
            client,
            &mut upstream,
            response_leftover,
            framing,
            &response_head,
            status,
            &response_headers,
            rebuild_head,
            keep_alive,
            config,
            &meta.id,
            return_exchange_id,
            sse.as_mut(),
        )
        .await?
    };

    if let Some(sse) = sse.as_mut() {
        sse.finish();
    }

    if framing != Framing::UntilClose && !upstream_close && !is_upgrade {
        config.pool.put(key, upstream);
    }

    let response_body = if captured.is_empty() {
        None
    } else {
        let decoded = if replaced_body {
            captured
        } else {
            decode_content_encoding(
                captured,
                header(&response_headers, "content-encoding").as_deref(),
            )
        };
        config.capture.put_body(&decoded)
    };

    record_exchange(
        &meta,
        RecordedResponse {
            status,
            headers: &response_headers,
            body_bytes,
            body: response_body,
            trailers: &trailers,
            protocol: "http/1.1",
        },
        config,
    );

    Ok(keep_alive)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Framing {
    Empty,
    Length(usize),
    Chunked,
    UntilClose,
}

pub(crate) fn response_framing(method: &str, status: u16, headers: &[(String, String)]) -> Framing {
    if method.eq_ignore_ascii_case("HEAD")
        || status == 204
        || status == 304
        || (100..200).contains(&status)
    {
        return Framing::Empty;
    }
    if header(headers, "transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"))
    {
        return Framing::Chunked;
    }
    if let Some(length) =
        header(headers, "content-length").and_then(|value| value.trim().parse::<usize>().ok())
    {
        return Framing::Length(length);
    }
    Framing::UntilClose
}

fn build_response_head(status: u16, headers: &[(String, String)], keep_alive: bool) -> String {
    let reason = http::StatusCode::from_u16(status)
        .ok()
        .and_then(|status| status.canonical_reason())
        .unwrap_or("");
    let mut out = format!("HTTP/1.1 {status} {reason}\r\n");
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection" | "keep-alive" | "proxy-connection" | "upgrade"
        ) {
            continue;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    out.push_str(if keep_alive {
        "Connection: keep-alive\r\n"
    } else {
        "Connection: close\r\n"
    });
    out
}

fn rewrite_connection_header(head: &str, keep_alive: bool) -> String {
    let mut out = String::with_capacity(head.len() + 32);
    for (index, line) in head.lines().enumerate() {
        if index > 0
            && line
                .split_once(':')
                .is_some_and(|(name, _)| name.trim().eq_ignore_ascii_case("connection"))
        {
            continue;
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out.push_str(if keep_alive {
        "Connection: keep-alive\r\n"
    } else {
        "Connection: close\r\n"
    });
    out
}

/// Answer a request locally from a rule mock.
async fn respond_mock_h1<S>(
    client: &mut S,
    mock: crate::rules::MockResponse,
    client_keep_alive: bool,
    meta: &ExchangeMeta,
    config: &ProxyConfig,
    return_exchange_id: bool,
) -> Result<bool>
where
    S: AsyncWrite + Unpin,
{
    let status = mock.status;
    let declared_length = mock.body.len();
    let no_body = meta.method.eq_ignore_ascii_case("HEAD")
        || status == 204
        || status == 304
        || (100..200).contains(&status);
    let body = if no_body {
        Vec::new()
    } else {
        mock.body.into_bytes()
    };
    let mut headers: Vec<(String, String)> = mock
        .headers
        .iter()
        .map(|header| (header.name.clone(), header.value.clone()))
        .collect();
    if header(&headers, "content-length").is_none() && status != 204 && status != 304 {
        headers.push(("content-length".to_string(), declared_length.to_string()));
    }

    let response_body =
        if body.is_empty() || config.max_body_bytes == 0 || body.len() > config.max_body_bytes {
            None
        } else {
            config.capture.put_body(&body)
        };

    let reason = http::StatusCode::from_u16(status)
        .ok()
        .and_then(|status| status.canonical_reason())
        .unwrap_or("");
    let mut head = format!("HTTP/1.1 {status} {reason}\r\n");
    for (name, value) in &headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection" | "keep-alive" | "proxy-connection" | "transfer-encoding" | "upgrade"
        ) {
            continue;
        }
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    if return_exchange_id {
        head.push_str(EXCHANGE_ID_HEADER);
        head.push_str(": ");
        head.push_str(&meta.id);
        head.push_str("\r\n");
    }
    head.push_str(if client_keep_alive {
        "Connection: keep-alive\r\n\r\n"
    } else {
        "Connection: close\r\n\r\n"
    });
    client.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        client.write_all(&body).await?;
    }
    client.flush().await?;

    record_exchange(
        meta,
        RecordedResponse {
            status,
            headers: &headers,
            body_bytes: body.len(),
            body: response_body,
            trailers: &[],
            protocol: "mock",
        },
        config,
    );
    Ok(client_keep_alive)
}

/// True when the request asks to upgrade to WebSocket (`Upgrade: websocket`
/// plus a `Connection` token containing `upgrade`).
fn websocket_upgrade_requested(headers: &[(String, String)]) -> bool {
    let upgrade = header(headers, "upgrade").is_some_and(|value| {
        value
            .split(',')
            .any(|token| token.trim().eq_ignore_ascii_case("websocket"))
    });
    let connection = header(headers, "connection").is_some_and(|value| {
        value
            .split(',')
            .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
    });
    upgrade && connection
}

/// A generic protocol upgrade (`Connection: upgrade` plus any `Upgrade`).
fn is_upgrade_request(headers: &[(String, String)]) -> bool {
    header(headers, "upgrade").is_some()
        && header(headers, "connection")
            .is_some_and(|value| value.to_ascii_lowercase().contains("upgrade"))
}

/// Rules that need the whole request body (or that answer it locally) force the
/// buffered path. Everything else relays the body as it arrives.
///
/// Upgrades always buffer too: the WebSocket tunnel takes over the connection
/// after the handshake and has no request body to stream.
pub(crate) fn request_body_needs_buffer(matched: &[Rule], websocket: bool) -> bool {
    websocket
        || matched.iter().any(|rule| {
            rule.request_body.is_some()
                || rule.request_body_base64.is_some()
                || rule.has_http_mock()
                || rule.mock_websocket.is_some()
                || rule.pause_request
        })
}

/// Rules that keep traffic on h1/h2.
///
/// Only local mock responses (HTTP `mock` / `mock_websocket`) do: they never
/// reach an origin, so there is nothing to carry over h3. WebSocket upgrades are
/// excluded by the callers. Buffered request/response work (body rewrites,
/// breakpoints and response overrides) is supported on the h3 path.
pub(crate) fn rules_block_h3(matched: &[Rule]) -> bool {
    matched
        .iter()
        .any(|rule| rule.has_http_mock() || rule.mock_websocket.is_some())
}

pub(crate) fn websocket_handshake(
    path: &str,
    host: &str,
    port: u16,
    tls: bool,
    headers: &[(String, String)],
) -> String {
    let default_port = if tls { 443 } else { 80 };
    let authority = host_authority(host, port, default_port);
    let mut out = format!(
        "GET {path} HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\n         Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: {}\r\n",
        websocket_key()
    );
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "connection"
                | "upgrade"
                | "content-length"
                | "transfer-encoding"
                | "sec-websocket-key"
                | "sec-websocket-version"
                | "sec-websocket-accept"
        ) {
            continue;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    out.push_str("\r\n");
    out
}

fn websocket_key() -> String {
    let mut bytes = [0u8; 16];
    // `getrandom` uses the OS CSPRNG on every desktop platform (BCrypt on
    // Windows, getentropy/urandom on Unix). The timestamp/process fallback is
    // only reachable if the OS RNG itself fails.
    if getrandom::getrandom(&mut bytes).is_err() {
        let now = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
        bytes[..8].copy_from_slice(&now.to_be_bytes());
        let seed = (u64::from(std::process::id()) ^ (now as u64)).rotate_left(17);
        bytes[8..].copy_from_slice(&seed.to_be_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// RFC 6455 accept value: base64(SHA-1(key + GUID)).
fn websocket_accept(key: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut hasher = Sha1::new();
    hasher.update(key.trim().as_bytes());
    hasher.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    base64::engine::general_purpose::STANDARD.encode(hasher.finalize())
}

/// One unmasked server-to-client frame (FIN set).
pub(crate) fn encode_server_websocket_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 10);
    out.push(0x80 | (opcode & 0x0f));
    match payload.len() {
        length @ 0..=125 => out.push(length as u8),
        length @ 126..=65_535 => {
            out.push(126);
            out.extend_from_slice(&(length as u16).to_be_bytes());
        }
        length => {
            out.push(127);
            out.extend_from_slice(&(length as u64).to_be_bytes());
        }
    }
    out.extend_from_slice(payload);
    out
}

pub(crate) fn set_or_replace_header(headers: &mut Vec<(String, String)>, name: &str, value: &str) {
    headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
    headers.push((name.to_string(), value.to_string()));
}

/// Complete a WebSocket handshake locally and play the rule's scripted server.
///
/// The origin is never contacted. Frames are written immediately after the
/// `101`; `close_after` (the default) follows them with a normal 1000 close and
/// half-closes the client, otherwise the connection stays open and client
/// frames are read and discarded until the peer closes.
#[allow(clippy::too_many_arguments)]
async fn respond_websocket_mock_h1<S>(
    client: &mut S,
    mock: MockWebSocket,
    client_key: Option<&str>,
    matched: &[Rule],
    actions: &RuleActions,
    meta: &ExchangeMeta,
    config: &ProxyConfig,
    return_exchange_id: bool,
) -> Result<bool>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let Some(key) = client_key else {
        let body = b"missing Sec-WebSocket-Key\n";
        let _ = write_error(client, 400, "missing Sec-WebSocket-Key").await;
        record_exchange(
            meta,
            RecordedResponse {
                status: 400,
                headers: &[],
                body_bytes: body.len(),
                body: None,
                trailers: &[],
                protocol: "mock",
            },
            config,
        );
        return Ok(false);
    };

    let mut headers = vec![
        ("Upgrade".to_string(), "websocket".to_string()),
        ("Connection".to_string(), "Upgrade".to_string()),
        ("Sec-WebSocket-Accept".to_string(), websocket_accept(key)),
    ];
    if let Some(subprotocol) = &mock.subprotocol {
        headers.push(("Sec-WebSocket-Protocol".to_string(), subprotocol.clone()));
    }
    actions.apply_response_headers(matched, &mut headers);
    // Handshake-critical headers always reflect this client, whatever the
    // rule's response header actions did.
    set_or_replace_header(&mut headers, "Upgrade", "websocket");
    set_or_replace_header(&mut headers, "Connection", "Upgrade");
    set_or_replace_header(&mut headers, "Sec-WebSocket-Accept", &websocket_accept(key));

    let mut wire = Vec::new();
    for frame in &mock.frames {
        if let Some((opcode, payload)) = frame.encode()? {
            wire.extend_from_slice(&encode_server_websocket_frame(opcode, &payload));
        }
    }
    if mock.close_after {
        wire.extend_from_slice(&encode_server_websocket_frame(0x8, &1000u16.to_be_bytes()));
    }

    let mut head = String::from("HTTP/1.1 101 Switching Protocols\r\n");
    for (name, value) in &headers {
        if name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("transfer-encoding")
        {
            continue;
        }
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    if return_exchange_id {
        head.push_str(EXCHANGE_ID_HEADER);
        head.push_str(": ");
        head.push_str(&meta.id);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    client.write_all(head.as_bytes()).await?;
    if !wire.is_empty() {
        client.write_all(&wire).await?;
    }
    client.flush().await?;

    // Reuse the tunnel parser so mock frames are stored exactly like real ones.
    let observer = FrameObserver::with_limits(config.capture.frame_limits());
    let mut parser = observer.parser(false);
    let mut frames: Vec<CapturedFrame> = Vec::new();
    parser.push(&wire, &mut frames);
    record_exchange(
        meta,
        RecordedResponse {
            status: 101,
            headers: &headers,
            body_bytes: 0,
            body: None,
            trailers: &[],
            protocol: "mock",
        },
        config,
    );
    if !frames.is_empty() {
        config.capture.record_frames(&meta.id, &mut frames);
    }

    if mock.close_after {
        let _ = client.shutdown().await;
        return Ok(false);
    }

    // Keep the mock socket open, discarding client frames until it closes.
    let mut buffer = [0u8; 16 * 1024];
    loop {
        match tokio::time::timeout(IDLE_KEEPALIVE, client.read(&mut buffer)).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
            Ok(Ok(_)) => {}
        }
    }
    Ok(false)
}

/// Answer a paused exchange that the client aborted. The exchange is recorded
/// as `protocol=aborted` so it appears in the capture with the error status.
async fn respond_abort_h1<S>(
    client: &mut S,
    meta: &ExchangeMeta,
    client_keep_alive: bool,
    config: &ProxyConfig,
    status: u16,
    body: &[u8],
) -> Result<bool>
where
    S: AsyncWrite + Unpin,
{
    let headers = vec![
        (
            "content-type".to_string(),
            "text/plain; charset=utf-8".to_string(),
        ),
        ("content-length".to_string(), body.len().to_string()),
    ];
    let reason = http::StatusCode::from_u16(status)
        .ok()
        .and_then(|status| status.canonical_reason())
        .unwrap_or("");
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/plain; charset=utf-8\r\n\
         content-length: {}\r\nconnection: {}\r\n\r\n",
        body.len(),
        if client_keep_alive {
            "keep-alive"
        } else {
            "close"
        }
    );
    client.write_all(head.as_bytes()).await?;
    client.write_all(body).await?;
    client.flush().await?;

    let response_body =
        if body.is_empty() || config.max_body_bytes == 0 || body.len() > config.max_body_bytes {
            None
        } else {
            config.capture.put_body(body)
        };
    record_exchange(
        meta,
        RecordedResponse {
            status,
            headers: &headers,
            body_bytes: body.len(),
            body: response_body,
            trailers: &[],
            protocol: "aborted",
        },
        config,
    );
    Ok(client_keep_alive)
}

#[derive(Clone, Copy)]
struct ResponseContext<'a> {
    meta: &'a ExchangeMeta,
    matched: &'a [crate::rules::Rule],
    actions: &'a crate::rules::RuleActions,
    config: &'a ProxyConfig,
    client_keep_alive: bool,
    return_exchange_id: bool,
}

/// Write an h2 response back to the HTTP/1.1 client. DATA frames are relayed
/// as-is when a Content-Length is known, otherwise with chunked framing.
async fn proxy_h2_response<S>(
    client: &mut S,
    pending: h2_upstream::PendingResponse,
    ctx: ResponseContext<'_>,
) -> Result<bool>
where
    S: AsyncWrite + Unpin,
{
    let ResponseContext {
        meta,
        matched,
        actions,
        config,
        client_keep_alive,
        return_exchange_id,
    } = ctx;
    let h2_upstream::PendingResponse {
        mut status,
        headers: mut response_headers,
        mut body,
    } = pending;
    let original_content_type = header(&response_headers, "content-type");
    actions.apply_response_headers(matched, &mut response_headers);

    let framing = match response_framing(&meta.method, status, &response_headers) {
        Framing::Empty => Framing::Empty,
        Framing::Length(length) => Framing::Length(length),
        _ => Framing::Chunked,
    };
    let keep_alive = client_keep_alive;
    let mut replaced_body = false;
    let mut sse = sse_capture(config, &meta.id, &response_headers);

    let pause_rule = actions
        .pause_response
        .clone()
        .filter(|_| config.pause.is_some());
    let buffering = (actions.has_response_override() || pause_rule.is_some())
        && !matches!(framing, Framing::Length(length) if length > MAX_OVERRIDE_BODY);
    if (actions.has_response_override() || pause_rule.is_some()) && !buffering {
        if actions.has_response_override() {
            warn!(url = %meta.url, "response too large for a rule override; relaying normally");
        }
        if pause_rule.is_some() {
            warn!(url = %meta.url, "response too large for a breakpoint; continuing without pausing");
        }
    }

    let (body_bytes, captured, trailers) = if buffering {
        // Read every DATA frame before sending headers: h2 has no way to
        // revise Content-Length once the response head is out.
        let mut buffered = Vec::new();
        while buffered.len() <= MAX_OVERRIDE_BODY {
            let next = tokio::time::timeout(config.timeout, body.data())
                .await
                .map_err(|_| anyhow!("upstream body timed out"))?;
            let Some(chunk) = next.transpose().context("read h2 response body")? else {
                break;
            };
            let length = chunk.len();
            body.flow_control()
                .release_capacity(length)
                .context("release h2 response capacity")?;
            buffered.extend_from_slice(&chunk);
        }

        if buffered.len() > MAX_OVERRIDE_BODY {
            warn!(url = %meta.url, "response body exceeds the override cap; streaming it untouched");
            let head = h2_client_head_with_exchange(
                status,
                &response_headers,
                Framing::Chunked,
                keep_alive,
                return_exchange_id.then_some(meta.id.as_str()),
            );
            client.write_all(head.as_bytes()).await?;
            let mut captured = buffered.clone();
            captured.truncate(config.max_body_bytes);
            let mut body_bytes = buffered.len();
            write_http_chunk(client, &buffered).await?;
            loop {
                let next = tokio::time::timeout(config.timeout, body.data())
                    .await
                    .map_err(|_| anyhow!("upstream body timed out"))?;
                let Some(chunk) = next.transpose().context("read h2 response body")? else {
                    break;
                };
                let length = chunk.len();
                body.flow_control()
                    .release_capacity(length)
                    .context("release h2 response capacity")?;
                body_bytes += length;
                write_http_chunk(client, &chunk).await?;
            }
            let trailers = h2_upstream::read_trailers(&mut body).await?;
            client.write_all(b"0\r\n").await?;
            for (name, value) in &trailers {
                client.write_all(name.as_bytes()).await?;
                client.write_all(b": ").await?;
                client.write_all(value.as_bytes()).await?;
                client.write_all(b"\r\n").await?;
            }
            client.write_all(b"\r\n").await?;
            client.flush().await?;
            (body_bytes, captured, trailers)
        } else {
            let RewrittenBody {
                body: mut new_body,
                replaced,
            } = rewrite_response_for_rules(
                &mut status,
                &mut response_headers,
                buffered,
                actions,
                replace_multipart_content_type(
                    original_content_type.as_deref(),
                    actions.response_content_type_override,
                ),
            );
            replaced_body = replaced;
            // Drain any trailers before deciding: the whole body is in hand.
            let trailers = h2_upstream::read_trailers(&mut body).await?;

            if let (Some(rule_name), Some(pause)) = (pause_rule.as_deref(), config.pause.as_ref()) {
                let outcome =
                    pause_response(pause, rule_name, meta, status, &response_headers, &new_body)
                        .await;
                match outcome {
                    crate::pause::PauseOutcome::Continue(decision) => {
                        let replace =
                            is_multipart(header(&response_headers, "content-type").as_deref())
                                && decision.headers.as_ref().is_none_or(|headers| {
                                    header(headers, "content-type").is_none()
                                });
                        apply_response_decision(
                            decision,
                            &mut status,
                            &mut response_headers,
                            &mut new_body,
                            &mut replaced_body,
                            replace,
                        );
                    }
                    crate::pause::PauseOutcome::Abort(_) => {
                        let keep_alive = respond_abort_h1(
                            client,
                            meta,
                            keep_alive,
                            config,
                            502,
                            b"Response aborted by breakpoint\n",
                        )
                        .await?;
                        return Ok(keep_alive);
                    }
                    crate::pause::PauseOutcome::Timeout => {}
                }
            }

            let no_body_status = status == 204 || status == 304 || (100..200).contains(&status);
            let head_only = meta.method.eq_ignore_ascii_case("HEAD");
            let head = h2_client_head_with_exchange(
                status,
                &response_headers,
                Framing::Length(new_body.len()),
                keep_alive,
                return_exchange_id.then_some(meta.id.as_str()),
            );
            client.write_all(head.as_bytes()).await?;
            if !head_only && !no_body_status && !new_body.is_empty() {
                client.write_all(&new_body).await?;
            }
            client.flush().await?;
            let body_bytes = new_body.len();
            let captured = if head_only || no_body_status {
                Vec::new()
            } else {
                new_body
            };
            (body_bytes, captured, trailers)
        }
    } else {
        if let Some(new_status) = actions.response_status {
            status = new_status;
        }
        // `h2_client_head` already ends with the blank line.
        let head = h2_client_head_with_exchange(
            status,
            &response_headers,
            framing,
            keep_alive,
            return_exchange_id.then_some(meta.id.as_str()),
        );
        client.write_all(head.as_bytes()).await?;

        if framing == Framing::Empty {
            client.flush().await?;
            (0usize, Vec::new(), Vec::new())
        } else {
            let relayed = h2_upstream::relay_body(
                client,
                body,
                framing == Framing::Chunked,
                config.max_body_bytes,
                config.timeout,
                sse.as_mut(),
            )
            .await?;
            if framing == Framing::Chunked {
                // Close the h1 body, carrying any h2 trailers as chunked trailers.
                client.write_all(b"0\r\n").await?;
                for (name, value) in &relayed.2 {
                    client.write_all(name.as_bytes()).await?;
                    client.write_all(b": ").await?;
                    client.write_all(value.as_bytes()).await?;
                    client.write_all(b"\r\n").await?;
                }
                client.write_all(b"\r\n").await?;
                client.flush().await?;
            } else if !relayed.2.is_empty() {
                // A Content-Length response cannot carry h1 trailers; keep the
                // metadata in the capture instead.
                debug!(
                    trailers = relayed.2.len(),
                    "dropped trailers for length-framed h1 client"
                );
            }
            relayed
        }
    };

    let keep_alive = if buffering {
        // The replacement was framed with an exact Content-Length (or a closed
        // chunked stream), so the client connection is safe to reuse.
        keep_alive
    } else {
        match framing {
            // A short body would corrupt the next response on a reused connection.
            Framing::Length(length) => keep_alive && body_bytes == length,
            _ => keep_alive,
        }
    };

    if buffering {
        if let Some(sse) = sse.as_mut() {
            sse.push(&captured);
        }
    }
    if let Some(sse) = sse.as_mut() {
        sse.finish();
    }

    let response_body = if captured.is_empty() {
        None
    } else {
        let decoded = if replaced_body {
            captured
        } else {
            decode_content_encoding(
                captured,
                header(&response_headers, "content-encoding").as_deref(),
            )
        };
        config.capture.put_body(&decoded)
    };
    record_exchange(
        meta,
        RecordedResponse {
            status,
            headers: &response_headers,
            body_bytes,
            body: response_body,
            trailers: &trailers,
            protocol: "h2",
        },
        config,
    );

    Ok(keep_alive)
}

/// Write an h3 response back to the HTTP/1.1 client.
///
/// Response bodies stream: DATA is relayed as-is when the response carries a
/// Content-Length, otherwise with chunked framing, and trailers become chunked
/// trailers. Rule overrides and response breakpoints buffer up to
/// [`MAX_OVERRIDE_BODY`] first so the head can be rewritten.
async fn proxy_h3_response<S>(
    client: &mut S,
    pending: h3_upstream::PendingResponse,
    ctx: ResponseContext<'_>,
) -> Result<bool>
where
    S: AsyncWrite + Unpin,
{
    let ResponseContext {
        meta,
        matched,
        actions,
        config,
        client_keep_alive,
        return_exchange_id,
    } = ctx;
    let h3_upstream::PendingResponse {
        mut status,
        headers: mut response_headers,
        mut body,
        push,
    } = pending;
    let original_content_type = header(&response_headers, "content-type");
    actions.apply_response_headers(matched, &mut response_headers);

    let framing = match response_framing(&meta.method, status, &response_headers) {
        Framing::Empty => Framing::Empty,
        Framing::Length(length) => Framing::Length(length),
        _ => Framing::Chunked,
    };
    let keep_alive = client_keep_alive;
    let mut replaced_body = false;
    let mut sse = sse_capture(config, &meta.id, &response_headers);

    let pause_rule = actions
        .pause_response
        .clone()
        .filter(|_| config.pause.is_some());
    let buffering = (actions.has_response_override() || pause_rule.is_some())
        && !matches!(framing, Framing::Length(length) if length > MAX_OVERRIDE_BODY);
    if (actions.has_response_override() || pause_rule.is_some()) && !buffering {
        if actions.has_response_override() {
            warn!(url = %meta.url, "response too large for a rule override; relaying normally");
        }
        if pause_rule.is_some() {
            warn!(url = %meta.url, "response too large for a breakpoint; continuing without pausing");
        }
    }

    let (body_bytes, captured, trailers) = if buffering {
        // Read every DATA frame before sending headers: h3 has no way to
        // revise Content-Length once the response head is out.
        let mut buffered = Vec::new();
        while buffered.len() <= MAX_OVERRIDE_BODY {
            let chunk = tokio::time::timeout(config.timeout, body.recv_data())
                .await
                .map_err(|_| anyhow!("upstream body timed out"))?
                .context("read h3 response body")?;
            let Some(mut chunk) = chunk else {
                break;
            };
            let length = chunk.remaining();
            buffered.extend_from_slice(&chunk.copy_to_bytes(length));
        }

        if buffered.len() > MAX_OVERRIDE_BODY {
            warn!(url = %meta.url, "response body exceeds the override cap; streaming it untouched");
            let head = h2_client_head_with_exchange(
                status,
                &response_headers,
                Framing::Chunked,
                keep_alive,
                return_exchange_id.then_some(meta.id.as_str()),
            );
            client.write_all(head.as_bytes()).await?;
            let mut captured = buffered.clone();
            captured.truncate(config.max_body_bytes);
            let mut body_bytes = buffered.len();
            write_http_chunk(client, &buffered).await?;
            loop {
                let chunk = tokio::time::timeout(config.timeout, body.recv_data())
                    .await
                    .map_err(|_| anyhow!("upstream body timed out"))?
                    .context("read h3 response body")?;
                let Some(mut chunk) = chunk else {
                    break;
                };
                let length = chunk.remaining();
                body_bytes += length;
                write_http_chunk(client, &chunk.copy_to_bytes(length)).await?;
            }
            let trailers = h3_upstream::read_trailers(&mut body).await?;
            client.write_all(b"0\r\n").await?;
            for (name, value) in &trailers {
                client.write_all(name.as_bytes()).await?;
                client.write_all(b": ").await?;
                client.write_all(value.as_bytes()).await?;
                client.write_all(b"\r\n").await?;
            }
            client.write_all(b"\r\n").await?;
            client.flush().await?;
            (body_bytes, captured, trailers)
        } else {
            let RewrittenBody {
                body: mut new_body,
                replaced,
            } = rewrite_response_for_rules(
                &mut status,
                &mut response_headers,
                buffered,
                actions,
                replace_multipart_content_type(
                    original_content_type.as_deref(),
                    actions.response_content_type_override,
                ),
            );
            replaced_body = replaced;
            // Drain any trailers before deciding: the whole body is in hand.
            let trailers = h3_upstream::read_trailers(&mut body).await?;

            if let (Some(rule_name), Some(pause)) = (pause_rule.as_deref(), config.pause.as_ref()) {
                let outcome =
                    pause_response(pause, rule_name, meta, status, &response_headers, &new_body)
                        .await;
                match outcome {
                    crate::pause::PauseOutcome::Continue(decision) => {
                        let replace =
                            is_multipart(header(&response_headers, "content-type").as_deref())
                                && decision.headers.as_ref().is_none_or(|headers| {
                                    header(headers, "content-type").is_none()
                                });
                        apply_response_decision(
                            decision,
                            &mut status,
                            &mut response_headers,
                            &mut new_body,
                            &mut replaced_body,
                            replace,
                        );
                    }
                    crate::pause::PauseOutcome::Abort(_) => {
                        let keep_alive = respond_abort_h1(
                            client,
                            meta,
                            keep_alive,
                            config,
                            502,
                            b"Response aborted by breakpoint\n",
                        )
                        .await?;
                        return Ok(keep_alive);
                    }
                    crate::pause::PauseOutcome::Timeout => {}
                }
            }

            let no_body_status = status == 204 || status == 304 || (100..200).contains(&status);
            let head_only = meta.method.eq_ignore_ascii_case("HEAD");
            let head = h2_client_head_with_exchange(
                status,
                &response_headers,
                Framing::Length(new_body.len()),
                keep_alive,
                return_exchange_id.then_some(meta.id.as_str()),
            );
            client.write_all(head.as_bytes()).await?;
            if !head_only && !no_body_status && !new_body.is_empty() {
                client.write_all(&new_body).await?;
            }
            client.flush().await?;
            let body_bytes = new_body.len();
            let captured = if head_only || no_body_status {
                Vec::new()
            } else {
                new_body
            };
            (body_bytes, captured, trailers)
        }
    } else {
        if let Some(new_status) = actions.response_status {
            status = new_status;
        }
        let head = h2_client_head_with_exchange(
            status,
            &response_headers,
            framing,
            keep_alive,
            return_exchange_id.then_some(meta.id.as_str()),
        );
        client.write_all(head.as_bytes()).await?;

        if framing == Framing::Empty {
            client.flush().await?;
            (0usize, Vec::new(), Vec::new())
        } else {
            let relayed = h3_upstream::relay_body(
                client,
                &mut body,
                framing == Framing::Chunked,
                config.max_body_bytes,
                config.timeout,
                sse.as_mut(),
            )
            .await?;
            if framing == Framing::Chunked {
                // Close the h1 body, carrying h3 trailers as chunked trailers.
                client.write_all(b"0\r\n").await?;
                for (name, value) in &relayed.2 {
                    client.write_all(name.as_bytes()).await?;
                    client.write_all(b": ").await?;
                    client.write_all(value.as_bytes()).await?;
                    client.write_all(b"\r\n").await?;
                }
                client.write_all(b"\r\n").await?;
                client.flush().await?;
            } else if !relayed.2.is_empty() {
                // A Content-Length response cannot carry h1 trailers; keep the
                // metadata in the capture instead.
                debug!(
                    trailers = relayed.2.len(),
                    "dropped trailers for length-framed h1 client"
                );
            }
            relayed
        }
    };

    let keep_alive = if buffering {
        keep_alive
    } else {
        match framing {
            Framing::Length(length) => keep_alive && body_bytes == length,
            _ => keep_alive,
        }
    };

    if buffering {
        if let Some(sse) = sse.as_mut() {
            sse.push(&captured);
        }
    }
    if let Some(sse) = sse.as_mut() {
        sse.finish();
    }

    let response_body = if captured.is_empty() {
        None
    } else {
        let decoded = if replaced_body {
            captured
        } else {
            decode_content_encoding(
                captured,
                header(&response_headers, "content-encoding").as_deref(),
            )
        };
        config.capture.put_body(&decoded)
    };
    record_exchange(
        meta,
        RecordedResponse {
            status,
            headers: &response_headers,
            body_bytes,
            body: response_body,
            trailers: &trailers,
            protocol: "h3",
        },
        config,
    );

    // Pushed responses are captured, never forwarded to the proxy's client.
    // They run in the background so a slow push cannot delay the main
    // exchange or keep the downstream connection open.
    if let Some(push) = push {
        if body.push_promise_count() > 0 {
            tokio::spawn(capture_pushed_responses(
                push,
                meta.id.clone(),
                meta.url.clone(),
                config.capture.clone(),
                config.max_body_bytes,
                config.timeout,
            ));
        }
    }

    Ok(keep_alive)
}

/// How long a pushed response may take to appear after its parent exchange
/// finished before capture gives up on it.
const PUSH_CAPTURE_WAIT: Duration = Duration::from_secs(3);

static PUSH_EXCHANGE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Record each response pushed for one h3 request as a child exchange.
///
/// Push bodies are read to the end (so the origin is never blocked) but only
/// the first `max_body_bytes` are stored, matching ordinary body capture. At
/// most [`h3_upstream::H3_MAX_PUSH_ID`] pushes are recorded; the h3 layer also
/// bounds its own queue.
async fn capture_pushed_responses(
    mut inbox: h3_upstream::PushInbox,
    parent_exchange_id: String,
    parent_url: String,
    capture: CaptureBus,
    max_body_bytes: usize,
    timeout: Duration,
) {
    for _ in 0..h3_upstream::H3_MAX_PUSH_ID {
        let mut pushed = match tokio::time::timeout(PUSH_CAPTURE_WAIT, inbox.recv()).await {
            Ok(Some(pushed)) => pushed,
            _ => return,
        };
        let started_at = chrono::Local::now()
            .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
            .to_string();
        let started = Instant::now();

        let method = pushed.promise().method().as_str().to_string();
        let mut url = pushed.promise().uri().to_string();
        if !url.contains("://") {
            // A promise without :scheme/:authority: resolve it against the
            // parent request so the child still has a usable URL.
            url = resolve_push_url(&parent_url, &url);
        }
        let tls = url.starts_with("https://");
        let request_headers: Vec<(String, String)> = pushed
            .promise()
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect();
        let promised_push_id = pushed.push_id();

        let response = match tokio::time::timeout(timeout, pushed.recv_response()).await {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                debug!(push_id = promised_push_id, %error, "pushed response headers failed");
                continue;
            }
            Err(_) => {
                debug!(
                    push_id = promised_push_id,
                    "pushed response headers timed out"
                );
                continue;
            }
        };
        let status = response.status().as_u16();
        let response_headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect();

        let mut captured = Vec::new();
        let mut overflow = false;
        let mut body_bytes = 0usize;
        loop {
            let mut chunk = match tokio::time::timeout(timeout, pushed.recv_data()).await {
                Ok(Ok(Some(chunk))) => chunk,
                Ok(Ok(None)) => break,
                Ok(Err(error)) => {
                    debug!(push_id = promised_push_id, %error, "pushed response body failed");
                    break;
                }
                Err(_) => {
                    debug!(push_id = promised_push_id, "pushed response body timed out");
                    break;
                }
            };
            let length = chunk.remaining();
            let data = chunk.copy_to_bytes(length);
            body_bytes += length;
            if max_body_bytes > 0 && !overflow {
                if captured.len() + length <= max_body_bytes {
                    captured.extend_from_slice(&data);
                } else {
                    overflow = true;
                    captured.clear();
                }
            }
        }
        let trailers = match tokio::time::timeout(timeout, pushed.recv_trailers()).await {
            Ok(Ok(Some(headers))) => headers
                .iter()
                .map(|(name, value)| {
                    (
                        name.as_str().to_string(),
                        String::from_utf8_lossy(value.as_bytes()).into_owned(),
                    )
                })
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        };

        let response_body = if captured.is_empty() {
            None
        } else {
            let decoded = decode_content_encoding(
                captured,
                header(&response_headers, "content-encoding").as_deref(),
            );
            capture.put_body(&decoded)
        };
        let exchange_id = format!(
            "ex_push_{}_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
            PUSH_EXCHANGE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        info!(
            method = %method,
            url = %url,
            status,
            push_id = promised_push_id,
            parent = %parent_exchange_id,
            "captured pushed response"
        );
        capture.record(&Exchange {
            id: exchange_id,
            started_at,
            duration_ms: started.elapsed().as_millis() as u64,
            tls,
            method,
            url,
            status,
            protocol: "h3".to_string(),
            request_headers: redact(&request_headers),
            response_headers: redact(&response_headers),
            trailers: redact(&trailers),
            request_trailers: Vec::new(),
            request_body_bytes: 0,
            response_body_bytes: body_bytes,
            client: "h3-push".to_string(),
            parent_exchange_id: Some(parent_exchange_id.clone()),
            session_id: None,
            request_body: None,
            response_body,
        });
    }
}

/// Resolve a relative promise target against the parent exchange's origin.
fn resolve_push_url(parent_url: &str, target: &str) -> String {
    let Some(scheme_end) = parent_url.find("://") else {
        return target.to_string();
    };
    let after_scheme = &parent_url[scheme_end + 3..];
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    if target.starts_with('/') {
        format!(
            "{}{}",
            &parent_url[..scheme_end + 3 + authority_end],
            target
        )
    } else {
        format!(
            "{}/{}",
            &parent_url[..scheme_end + 3 + authority_end],
            target
        )
    }
}

#[cfg(test)]
fn h2_client_head(
    status: u16,
    headers: &[(String, String)],
    framing: Framing,
    keep_alive: bool,
) -> String {
    h2_client_head_with_exchange(status, headers, framing, keep_alive, None)
}

fn h2_client_head_with_exchange(
    status: u16,
    headers: &[(String, String)],
    framing: Framing,
    keep_alive: bool,
    exchange_id: Option<&str>,
) -> String {
    let reason = http::StatusCode::from_u16(status)
        .ok()
        .and_then(|status| status.canonical_reason())
        .unwrap_or("");
    let mut out = format!("HTTP/1.1 {status} {reason}\r\n");
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection" | "keep-alive" | "proxy-connection" | "transfer-encoding" | "upgrade"
        ) {
            continue;
        }
        if framing == Framing::Chunked && lower == "content-length" {
            continue;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    if framing == Framing::Chunked {
        out.push_str("Transfer-Encoding: chunked\r\n");
    }
    if let Some(id) = exchange_id {
        out.push_str(EXCHANGE_ID_HEADER);
        out.push_str(": ");
        out.push_str(id);
        out.push_str("\r\n");
    }
    out.push_str(if keep_alive {
        "Connection: keep-alive\r\n\r\n"
    } else {
        "Connection: close\r\n\r\n"
    });
    out
}

async fn relay_body<S, U>(
    client: &mut S,
    upstream: &mut U,
    leftover: Vec<u8>,
    framing: Framing,
    capture_limit: usize,
    mut sse: Option<&mut SseCapture>,
) -> Result<(usize, Vec<u8>, Vec<(String, String)>)>
where
    S: AsyncWrite + Unpin,
    U: AsyncRead + Unpin,
{
    let mut reader = FramedReader::new(upstream, leftover);
    let chunked = framing == Framing::Chunked;
    let mut capture = CaptureAccumulator::new(capture_limit, chunked);
    let mut body_bytes = 0usize;
    let mut trailers = Vec::new();

    match framing {
        Framing::Empty => {}
        Framing::Length(length) => {
            let mut remaining = length;
            while remaining > 0 {
                let chunk = reader.read_upto(remaining.min(16 * 1024)).await?;
                if chunk.is_empty() {
                    break;
                }
                feed_sse(&mut sse, &chunk);
                client.write_all(&chunk).await?;
                body_bytes += chunk.len();
                remaining -= chunk.len();
                capture.push(&chunk);
            }
        }
        Framing::Chunked => loop {
            let line = reader.read_line().await?;
            client.write_all(&line).await?;
            body_bytes += line.len();
            capture.push(&line);

            let size_text = String::from_utf8_lossy(&line)
                .trim()
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            let size = usize::from_str_radix(&size_text, 16).unwrap_or(0);
            if size == 0 {
                loop {
                    let trailer = reader.read_line().await?;
                    client.write_all(&trailer).await?;
                    body_bytes += trailer.len();
                    if trailer == b"\r\n" {
                        break;
                    }
                    if let Some((name, value)) = String::from_utf8_lossy(&trailer).split_once(':') {
                        trailers.push((name.trim().to_string(), value.trim().to_string()));
                    }
                }
                break;
            }

            let data = reader.read_exact_vec(size + 2).await?;
            feed_sse(&mut sse, &data[..size]);
            client.write_all(&data).await?;
            body_bytes += data.len();
            capture.push(&data);
        },
        Framing::UntilClose => loop {
            let chunk = reader.read_upto(16 * 1024).await?;
            if chunk.is_empty() {
                break;
            }
            feed_sse(&mut sse, &chunk);
            client.write_all(&chunk).await?;
            body_bytes += chunk.len();
            capture.push(&chunk);
        },
    }

    client.flush().await?;
    Ok((body_bytes, capture.finish(), trailers))
}

/// Feed a relayed response chunk to the SSE parser, when this response is an
/// event stream. The parser is otherwise absent and this is one branch check.
fn feed_sse(sse: &mut Option<&mut SseCapture>, bytes: &[u8]) {
    if let Some(sse) = sse.as_mut() {
        sse.push(bytes);
    }
}

/// Upper bound on an upstream body buffered for a rule override. Larger
/// bodies relay untouched so a rule cannot exhaust memory.
pub(crate) const MAX_OVERRIDE_BODY: usize = 10 * 1024 * 1024;

struct OverrideRelay {
    body_bytes: usize,
    captured: Vec<u8>,
    trailers: Vec<(String, String)>,
    /// `captured` is the replacement body and must not be content-decoded.
    replaced: bool,
    keep_alive: bool,
    /// The client aborted the paused response; the exchange is already recorded.
    aborted: bool,
}

/// A body after rule/pause rewriting, ready to send.
pub(crate) struct RewrittenBody {
    pub(crate) body: Vec<u8>,
    /// The body no longer matches the upstream Content-Encoding.
    pub(crate) replaced: bool,
}

pub(crate) fn is_multipart(content_type: Option<&str>) -> bool {
    content_type.is_some_and(|value| {
        value
            .trim_start()
            .to_ascii_lowercase()
            .starts_with("multipart/")
    })
}

/// Whether replacing the body should also retag a multipart payload. The
/// original `content-type` decides, unless a rule/decision sets one explicitly.
pub(crate) fn replace_multipart_content_type(original: Option<&str>, explicit: bool) -> bool {
    is_multipart(original) && !explicit
}

/// Drop framing headers and set an exact Content-Length for a re-framed body.
fn finish_rewritten_headers(
    status: u16,
    headers: &mut Vec<(String, String)>,
    body: &[u8],
    replaced: bool,
    replace_content_type: bool,
) {
    headers.retain(|(name, _)| {
        let lower = name.to_ascii_lowercase();
        lower != "content-length"
            && lower != "transfer-encoding"
            && (!replaced || lower != "content-encoding")
    });
    if replaced && replace_content_type {
        headers.retain(|(name, _)| !name.eq_ignore_ascii_case("content-type"));
        headers.push((
            "content-type".to_string(),
            "application/octet-stream".to_string(),
        ));
    }
    let no_body_status = status == 204 || status == 304 || (100..200).contains(&status);
    if !no_body_status {
        headers.push(("content-length".to_string(), body.len().to_string()));
    }
}

/// Apply the accumulated rule response actions to a fully buffered body.
pub(crate) fn rewrite_response_for_rules(
    status: &mut u16,
    headers: &mut Vec<(String, String)>,
    payload: Vec<u8>,
    actions: &crate::rules::RuleActions,
    replace_content_type: bool,
) -> RewrittenBody {
    let replaced = actions.response_body_bytes.is_some();
    let mut body = actions.response_body_bytes.clone().unwrap_or(payload);
    if let Some(new_status) = actions.response_status {
        *status = new_status;
    }
    let no_body_status = *status == 204 || *status == 304 || (100..200).contains(status);
    if no_body_status {
        body.clear();
    }
    finish_rewritten_headers(*status, headers, &body, replaced, replace_content_type);
    RewrittenBody { body, replaced }
}

/// Apply a pause decision to an already rule-rewritten response.
pub(crate) fn apply_response_decision(
    decision: crate::pause::PauseDecision,
    status: &mut u16,
    headers: &mut Vec<(String, String)>,
    body: &mut Vec<u8>,
    replaced: &mut bool,
    replace_content_type: bool,
) {
    let mut changed = false;
    if let Some(new_status) = decision.status {
        *status = new_status;
        changed = true;
    }
    if let Some(new_headers) = decision.headers {
        *headers = new_headers;
        changed = true;
    }
    if let Some(new_body) = decision.body {
        *body = new_body;
        *replaced = true;
        changed = true;
    }
    if changed {
        let no_body_status = *status == 204 || *status == 304 || (100..200).contains(status);
        if no_body_status {
            body.clear();
        }
        finish_rewritten_headers(*status, headers, body, *replaced, replace_content_type);
    }
}

/// Pause a buffered response and report whether the client aborted it.
pub(crate) async fn pause_response(
    pause: &crate::pause::PauseStore,
    rule_name: &str,
    meta: &ExchangeMeta,
    status: u16,
    headers: &[(String, String)],
    body: &[u8],
) -> crate::pause::PauseOutcome {
    let limit = pause.body_limit();
    let preview_len = if limit == 0 { 0 } else { body.len().min(limit) };
    pause
        .pause(crate::pause::PausedRequest {
            id: meta.id.clone(),
            direction: crate::pause::PauseDirection::Response,
            method: meta.method.clone(),
            url: meta.url.clone(),
            headers: headers.to_vec(),
            body: body[..preview_len].to_vec(),
            body_len: body.len(),
            body_truncated: preview_len < body.len(),
            rule_name: rule_name.to_string(),
            paused_at_unix_ms: chrono::Utc::now().timestamp_millis(),
            status: Some(status),
        })
        .await
}

async fn write_http_chunk<S>(client: &mut S, data: &[u8]) -> Result<()>
where
    S: AsyncWrite + Unpin,
{
    if data.is_empty() {
        return Ok(());
    }
    client
        .write_all(format!("{:x}\r\n", data.len()).as_bytes())
        .await?;
    client.write_all(data).await?;
    client.write_all(b"\r\n").await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn relay_normal_h1<S, U>(
    client: &mut S,
    upstream: &mut U,
    leftover: Vec<u8>,
    framing: Framing,
    original_head: &str,
    status: u16,
    response_headers: &[(String, String)],
    rebuilt: bool,
    keep_alive: bool,
    config: &ProxyConfig,
    meta_id: &str,
    return_exchange_id: bool,
    sse: Option<&mut SseCapture>,
) -> Result<(usize, Vec<u8>, Vec<(String, String)>)>
where
    S: AsyncWrite + Unpin,
    U: AsyncRead + Unpin,
{
    let mut head = if rebuilt {
        // Rebuild so rule header edits reach the wire, not just the capture.
        build_response_head(status, response_headers, keep_alive)
    } else {
        rewrite_connection_header(original_head, keep_alive)
    };
    if return_exchange_id {
        head.push_str(EXCHANGE_ID_HEADER);
        head.push_str(": ");
        head.push_str(meta_id);
        head.push_str("\r\n");
    }
    client.write_all(head.as_bytes()).await?;
    // Both builders finish after the last CRLF, so one more closes the head.
    client.write_all(b"\r\n").await?;

    let relay = relay_body(
        client,
        upstream,
        leftover,
        framing,
        config.max_body_bytes,
        sse,
    );
    match tokio::time::timeout(config.timeout, relay).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(err)) => {
            warn!(error = %err, "response relay failed");
            Err(err)
        }
        Err(_) => bail!("upstream timeout while relaying body"),
    }
}

/// Buffer an upstream body so a rule can replace its status/body, or so a
/// response breakpoint can show and edit it.
///
/// Bodies larger than [`MAX_OVERRIDE_BODY`] stream through with chunked framing
/// instead: the override/pause is skipped, but the connection stays usable.
#[allow(clippy::too_many_arguments)]
async fn relay_body_buffered<S, U>(
    client: &mut S,
    upstream: &mut U,
    leftover: Vec<u8>,
    framing: Framing,
    meta: &ExchangeMeta,
    status: &mut u16,
    headers: &mut Vec<(String, String)>,
    actions: &crate::rules::RuleActions,
    replace_content_type: bool,
    pause_rule: Option<&str>,
    keep_alive: bool,
    config: &ProxyConfig,
    return_exchange_id: bool,
    mut sse: Option<&mut SseCapture>,
) -> Result<OverrideRelay>
where
    S: AsyncWrite + Unpin,
    U: AsyncRead + Unpin,
{
    let mut reader = FramedReader::new(upstream, leftover);
    let mut payload = Vec::new();
    let mut trailers = Vec::new();
    let mut total = 0usize;
    let mut overflow = false;

    match framing {
        Framing::Empty => {}
        Framing::Length(length) => {
            let mut remaining = length;
            while remaining > 0 {
                let chunk = reader.read_upto(remaining.min(16 * 1024)).await?;
                if chunk.is_empty() {
                    break;
                }
                remaining -= chunk.len();
                total += chunk.len();
                payload.extend_from_slice(&chunk);
            }
        }
        Framing::Chunked => loop {
            let line = reader.read_line().await?;
            let size_text = String::from_utf8_lossy(&line)
                .trim()
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            let size = usize::from_str_radix(&size_text, 16)
                .with_context(|| format!("invalid chunk size {size_text:?}"))?;
            if size == 0 {
                loop {
                    let line = reader.read_line().await?;
                    if line == b"\r\n" {
                        break;
                    }
                    if let Some((name, value)) = String::from_utf8_lossy(&line).split_once(':') {
                        trailers.push((name.trim().to_string(), value.trim().to_string()));
                    }
                }
                break;
            }
            let mut data = reader.read_exact_vec(size + 2).await?;
            data.truncate(size);
            total += data.len();
            if !overflow && payload.len() + data.len() > MAX_OVERRIDE_BODY {
                overflow = true;
                warn!("response body exceeds the override cap; streaming it untouched");
                let head = h2_client_head_with_exchange(
                    *status,
                    headers,
                    Framing::Chunked,
                    keep_alive,
                    return_exchange_id.then_some(meta.id.as_str()),
                );
                client.write_all(head.as_bytes()).await?;
                // The buffered prefix is relayed now; feed it so events already
                // complete in the prefix are not lost.
                feed_sse(&mut sse, &payload);
            }
            if overflow {
                // The response continues now, so streamed events can be emitted.
                feed_sse(&mut sse, &data);
                write_http_chunk(client, &data).await?;
            } else {
                payload.extend_from_slice(&data);
            }
        },
        Framing::UntilClose => loop {
            let chunk = reader.read_upto(16 * 1024).await?;
            if chunk.is_empty() {
                break;
            }
            total += chunk.len();
            if !overflow && payload.len() + chunk.len() > MAX_OVERRIDE_BODY {
                overflow = true;
                warn!("response body exceeds the override cap; streaming it untouched");
                let head = h2_client_head_with_exchange(
                    *status,
                    headers,
                    Framing::Chunked,
                    keep_alive,
                    return_exchange_id.then_some(meta.id.as_str()),
                );
                client.write_all(head.as_bytes()).await?;
                feed_sse(&mut sse, &payload);
            }
            if overflow {
                feed_sse(&mut sse, &chunk);
                write_http_chunk(client, &chunk).await?;
            } else {
                payload.extend_from_slice(&chunk);
            }
        },
    }

    if overflow {
        client.write_all(b"0\r\n").await?;
        for (name, value) in &trailers {
            client.write_all(name.as_bytes()).await?;
            client.write_all(b": ").await?;
            client.write_all(value.as_bytes()).await?;
            client.write_all(b"\r\n").await?;
        }
        client.write_all(b"\r\n").await?;
        client.flush().await?;
        return Ok(OverrideRelay {
            body_bytes: total,
            captured: payload,
            trailers,
            replaced: false,
            keep_alive,
            aborted: false,
        });
    }

    // The whole body fits: rewrite it, then optionally pause the result.
    let RewrittenBody {
        mut body,
        mut replaced,
    } = rewrite_response_for_rules(status, headers, payload, actions, replace_content_type);

    if let (Some(rule_name), Some(pause)) = (pause_rule, config.pause.as_ref()) {
        let outcome = pause_response(pause, rule_name, meta, *status, headers, &body).await;
        match outcome {
            crate::pause::PauseOutcome::Continue(decision) => {
                let replace = is_multipart(header(headers, "content-type").as_deref())
                    && decision
                        .headers
                        .as_ref()
                        .is_none_or(|headers| header(headers, "content-type").is_none());
                apply_response_decision(
                    decision,
                    status,
                    headers,
                    &mut body,
                    &mut replaced,
                    replace,
                );
            }
            crate::pause::PauseOutcome::Abort(_) => {
                let keep_alive = respond_abort_h1(
                    client,
                    meta,
                    keep_alive,
                    config,
                    502,
                    b"Response aborted by breakpoint\n",
                )
                .await?;
                return Ok(OverrideRelay {
                    body_bytes: 0,
                    captured: Vec::new(),
                    trailers,
                    replaced: false,
                    keep_alive,
                    aborted: true,
                });
            }
            crate::pause::PauseOutcome::Timeout => {}
        }
    }

    // Re-frame the body with an exact Content-Length.
    let no_body_status = *status == 204 || *status == 304 || (100..200).contains(status);
    let head_only = meta.method.eq_ignore_ascii_case("HEAD");
    let mut head = build_response_head(*status, headers, keep_alive);
    if return_exchange_id {
        head.push_str(EXCHANGE_ID_HEADER);
        head.push_str(": ");
        head.push_str(&meta.id);
        head.push_str("\r\n");
    }
    client.write_all(head.as_bytes()).await?;
    client.write_all(b"\r\n").await?;
    if !head_only && !no_body_status && !body.is_empty() {
        client.write_all(&body).await?;
    }
    client.flush().await?;

    // The body was buffered for an override or breakpoint, so buffered SSE
    // events are not live while the pause is open. Now that the response
    // continues, relay the final body through the parser once so every event
    // is emitted (and stored) before the stream closes.
    if !head_only && !no_body_status {
        feed_sse(&mut sse, &body);
    }

    let body_bytes = body.len();
    let captured = if head_only || no_body_status {
        Vec::new()
    } else {
        body
    };
    Ok(OverrideRelay {
        body_bytes,
        captured,
        trailers,
        replaced,
        keep_alive,
        aborted: false,
    })
}

/// Relay the tunnel in both directions while observing frames. Frames flush to
/// the store on a short idle interval ([`WS_FRAME_FLUSH_INTERVAL`]) or at the
/// 200-frame cap, so the UI sees live frames within ~150 ms.
async fn splice_websocket<S, U>(
    client: &mut S,
    upstream: &mut U,
    exchange_id: &str,
    config: &ProxyConfig,
    initial_server_bytes: Vec<u8>,
) -> Result<(u64, u64)>
where
    S: AsyncRead + AsyncWrite + Unpin,
    U: AsyncRead + AsyncWrite + Unpin,
{
    let (client_read, client_write) = tokio::io::split(client);
    let (upstream_read, upstream_write) = tokio::io::split(upstream);
    // One sequence and one payload allowance per exchange, shared by both
    // directions.
    let observer = FrameObserver::with_limits(config.capture.frame_limits());
    // The client faces the proxy over a raw socket, so frames written to the
    // origin must be masked (RFC 6455 §5.3).
    let (_tunnel, to_upstream_rx, to_client_rx) =
        config.capture.ws_tunnels().register(exchange_id, true);

    let to_upstream = pump_websocket(
        client_read,
        upstream_write,
        true,
        exchange_id,
        config,
        Vec::new(),
        &observer,
        to_upstream_rx,
    );
    let to_client = pump_websocket(
        upstream_read,
        client_write,
        false,
        exchange_id,
        config,
        initial_server_bytes,
        &observer,
        to_client_rx,
    );

    let (sent, received) = tokio::join!(to_upstream, to_client);
    Ok((sent?, received?))
}

/// Write one injected frame into `write`, then capture it with the direction's
/// parser. The reply always fires so the control plane never waits forever.
pub(crate) async fn deliver_injection<W>(
    write: &mut W,
    request: crate::ws_tunnel::Injection,
    parser: &mut crate::ws::FrameParser,
    exchange_id: &str,
    config: &ProxyConfig,
    pending: &mut Vec<CapturedFrame>,
) -> Result<()>
where
    W: AsyncWrite + Unpin,
{
    use crate::ws_tunnel::InjectionReply;
    if let Err(error) = write.write_all(&request.wire).await {
        let _ = request.reply.send(InjectionReply::Failed);
        return Err(error.into());
    }
    let frames = crate::ws_tunnel::record_injection_frames(
        parser,
        &request.wire,
        &config.capture,
        exchange_id,
        pending,
    );
    let reply = if request.is_message() {
        InjectionReply::CapturedMessage(frames)
    } else {
        InjectionReply::Captured(frames.into_iter().last())
    };
    let _ = request.reply.send(reply);
    Ok(())
}

#[allow(clippy::too_many_arguments)] // relay + observer + capture + injection plumbing
async fn pump_websocket<R, W>(
    mut read: R,
    mut write: W,
    client_to_server: bool,
    exchange_id: &str,
    config: &ProxyConfig,
    initial: Vec<u8>,
    observer: &FrameObserver,
    mut injections: tokio::sync::mpsc::Receiver<crate::ws_tunnel::Injection>,
) -> Result<u64>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut parser = observer.parser(client_to_server);
    let policy = FrameFlushPolicy::default();
    let mut pending: Vec<CapturedFrame> = Vec::new();
    let mut buffer = vec![0u8; 16 * 1024];
    let mut total = 0u64;
    // The flush policy needs only the time since the last flush; reads are
    // bounded by the same deadline so a steady trickle still flushes on time.
    let mut last_flush = tokio::time::Instant::now();
    let mut injections_open = true;

    // Bytes that arrived in the same read as the 101 head were already sent to
    // the peer; they only need to be parsed here.
    if !initial.is_empty() {
        parser.push(&initial, &mut pending);
    }

    let flush = |frames: &mut Vec<CapturedFrame>| {
        if !frames.is_empty() {
            config.capture.record_frames(exchange_id, frames);
            frames.clear();
        }
    };

    loop {
        let deadline = last_flush + policy.interval();
        tokio::select! {
            biased;
            // While a relayed frame is half-written an injection would corrupt
            // the stream, so the branch stays disabled and the bounded queue
            // applies backpressure instead of buffering frames here.
            request = injections.recv(), if injections_open && !parser.is_mid_frame() => {
                match request {
                    Some(request) => {
                        deliver_injection(
                            &mut write,
                            request,
                            &mut parser,
                            exchange_id,
                            config,
                            &mut pending,
                        )
                        .await?;
                    }
                    None => injections_open = false,
                }
            }
            result = tokio::time::timeout_at(deadline, read.read(&mut buffer)) => {
                match result {
                    Err(_) => {
                        flush(&mut pending);
                        last_flush = tokio::time::Instant::now();
                    }
                    Ok(Ok(0)) | Ok(Err(_)) => break,
                    Ok(Ok(n)) => {
                        write.write_all(&buffer[..n]).await?;
                        total += n as u64;
                        parser.push(&buffer[..n], &mut pending);
                        if policy.should_flush(pending.len(), last_flush.elapsed()) {
                            flush(&mut pending);
                            last_flush = tokio::time::Instant::now();
                        }
                    }
                }
            }
        }
    }

    // Connection closed: finalize any partial fragmented message, then flush.
    parser.flush(&mut pending);
    flush(&mut pending);
    let _ = write.shutdown().await;
    Ok(total)
}

pub(crate) async fn write_request<U>(
    upstream: &mut U,
    request: &[u8],
    body: &[u8],
    trailers: &[(String, String)],
    timeout: Duration,
) -> Result<()>
where
    U: AsyncWrite + Unpin,
{
    tokio::time::timeout(timeout, async {
        upstream.write_all(request).await?;
        if trailers.is_empty() {
            if !body.is_empty() {
                upstream.write_all(body).await?;
            }
        } else {
            // The request head announced chunked encoding.
            if !body.is_empty() {
                upstream
                    .write_all(format!("{:x}\r\n", body.len()).as_bytes())
                    .await?;
                upstream.write_all(body).await?;
                upstream.write_all(b"\r\n").await?;
            }
            upstream.write_all(b"0\r\n").await?;
            for (name, value) in trailers {
                upstream
                    .write_all(format!("{name}: {value}\r\n").as_bytes())
                    .await?;
            }
            upstream.write_all(b"\r\n").await?;
        }
        upstream.flush().await?;
        Ok::<_, std::io::Error>(())
    })
    .await
    .map_err(|_| anyhow!("upstream write timed out"))??;
    Ok(())
}

/// How the client framed the request body that is being streamed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StreamingFraming {
    /// Body length the client declared, when it announced one. Kept for h2
    /// upstreams even when the h1 upstream is re-framed as chunked.
    length: Option<usize>,
    /// The h1 upstream must use `Transfer-Encoding: chunked`: the client sent
    /// chunked, or trailers may follow an h2 `Content-Length` body (h2 can
    /// express both, h1 cannot).
    h1_chunked: bool,
}

impl StreamingFraming {
    /// `Content-Length` known and no trailers possible.
    pub(crate) const fn length(length: usize) -> Self {
        Self {
            length: Some(length),
            h1_chunked: false,
        }
    }

    /// Length unknown/chunked.
    pub(crate) const fn chunked() -> Self {
        Self {
            length: None,
            h1_chunked: true,
        }
    }

    /// `Content-Length` known, but an h2 client may still append trailers:
    /// h1 gets chunked framing so they can be forwarded.
    pub(crate) const fn length_with_trailers(length: usize) -> Self {
        Self {
            length: Some(length),
            h1_chunked: true,
        }
    }
}

/// Keeps a bounded copy of a streamed body for capture. Once the cap is
/// exceeded the bytes are dropped, but the stream itself continues untouched.
pub(crate) struct BodyTee {
    limit: usize,
    total: usize,
    buffer: Vec<u8>,
    overflow: bool,
}

impl BodyTee {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            limit,
            total: 0,
            buffer: Vec::new(),
            overflow: false,
        }
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) {
        self.total += bytes.len();
        if self.limit == 0 || self.overflow {
            return;
        }
        if self.buffer.len() + bytes.len() <= self.limit {
            self.buffer.extend_from_slice(bytes);
        } else {
            self.overflow = true;
            self.buffer.clear();
        }
    }

    pub(crate) fn total(&self) -> usize {
        self.total
    }

    /// The captured payload, or `None` when it was empty or over the cap.
    fn finish(self) -> Option<Vec<u8>> {
        if self.overflow || self.buffer.is_empty() {
            None
        } else {
            Some(self.buffer)
        }
    }
}

pub(crate) fn capture_streamed_body(tee: BodyTee, config: &ProxyConfig) -> Option<BlobRef> {
    tee.finish().and_then(|body| config.capture.put_body(&body))
}

/// Start live SSE capture for a response, or `None` for everything else.
///
/// Detection uses the final (rule-edited) response `content-type`; parameters
/// such as `charset` are allowed. A non-identity `content-encoding` disables
/// the parser because the relayed bytes are compressed, and splitting them
/// without a streaming decompressor would produce garbage.
pub(crate) fn sse_capture(
    config: &ProxyConfig,
    exchange_id: &str,
    headers: &[(String, String)],
) -> Option<SseCapture> {
    if !is_event_stream(header(headers, "content-type").as_deref()) {
        return None;
    }
    if let Some(encoding) = header(headers, "content-encoding") {
        let encoding = encoding.trim();
        if !encoding.is_empty() && !encoding.eq_ignore_ascii_case("identity") {
            debug!(
                encoding,
                "event stream is content-encoded; skipping live SSE parsing"
            );
            return None;
        }
    }
    Some(SseCapture::new(
        config.capture.clone(),
        exchange_id,
        SseLimits::for_body_cap(config.max_body_bytes),
    ))
}

/// The upstream request as it is being written; the response is read once the
/// body (and any trailers) has been sent.
pub(crate) enum StreamingBody {
    H1 {
        upstream: Upstream,
        /// The request head announced `Transfer-Encoding: chunked`.
        chunked: bool,
    },
    H2(h2_upstream::StreamingRequest),
    H3(Box<h3_upstream::StreamingRequest>),
}

/// A response whose headers are available, over either upstream protocol.
pub(crate) enum UpstreamResponse {
    H1 {
        upstream: Upstream,
        head: String,
        leftover: Vec<u8>,
    },
    H2(h2_upstream::PendingResponse),
    H3(Box<h3_upstream::PendingResponse>),
}

impl StreamingBody {
    pub(crate) async fn send(&mut self, chunk: &[u8], timeout: Duration) -> Result<()> {
        if chunk.is_empty() {
            return Ok(());
        }
        match self {
            StreamingBody::H1 { upstream, chunked } => {
                tokio::time::timeout(timeout, async {
                    if *chunked {
                        write_http_chunk(upstream, chunk).await
                    } else {
                        upstream.write_all(chunk).await.map_err(Into::into)
                    }
                })
                .await
                .map_err(|_| anyhow!("upstream write timed out"))??;
            }
            StreamingBody::H2(request) => {
                tokio::time::timeout(
                    timeout,
                    request.send_data(bytes::Bytes::copy_from_slice(chunk)),
                )
                .await
                .map_err(|_| anyhow!("upstream write timed out"))??;
            }
            StreamingBody::H3(request) => {
                request
                    .send_data(bytes::Bytes::copy_from_slice(chunk), timeout)
                    .await?;
            }
        }
        Ok(())
    }

    /// Close the request body, forwarding trailers, then read the response head.
    pub(crate) async fn finish(
        self,
        trailers: &[(String, String)],
        timeout: Duration,
    ) -> Result<UpstreamResponse> {
        match self {
            StreamingBody::H1 {
                mut upstream,
                chunked,
            } => {
                if chunked {
                    tokio::time::timeout(timeout, async {
                        upstream.write_all(b"0\r\n").await?;
                        for (name, value) in trailers {
                            upstream
                                .write_all(format!("{name}: {value}\r\n").as_bytes())
                                .await?;
                        }
                        upstream.write_all(b"\r\n").await?;
                        upstream.flush().await?;
                        Ok::<_, std::io::Error>(())
                    })
                    .await
                    .map_err(|_| anyhow!("upstream write timed out"))??;
                } else {
                    if !trailers.is_empty() {
                        // Defensive: a length-framed request cannot carry h1
                        // trailers. The h2 client path selects chunked framing
                        // whenever trailers may follow a Content-Length body.
                        debug!(
                            trailers = trailers.len(),
                            "dropped request trailers for length-framed h1 upstream"
                        );
                    }
                    tokio::time::timeout(timeout, upstream.flush())
                        .await
                        .map_err(|_| anyhow!("upstream write timed out"))??;
                }
                let (head, leftover) = tokio::time::timeout(timeout, read_head(&mut upstream))
                    .await
                    .map_err(|_| anyhow!("upstream timed out"))??;
                Ok(UpstreamResponse::H1 {
                    upstream,
                    head,
                    leftover,
                })
            }
            StreamingBody::H2(request) => Ok(UpstreamResponse::H2(
                request.finish(trailers, timeout).await?,
            )),
            StreamingBody::H3(request) => Ok(UpstreamResponse::H3(Box::new(
                request.finish(trailers, timeout).await?,
            ))),
        }
    }
}

/// Connect to the origin and write the request head, ready for streamed body
/// chunks. Fresh SVCB/Alt-Svc targets win (h3, in priority order), then HTTP/2
/// is preferred for TLS origins, as on the buffered path.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn open_streaming(
    config: &ProxyConfig,
    method: &str,
    host: &str,
    port: u16,
    tls: bool,
    path: &str,
    headers: &[(String, String)],
    framing: StreamingFraming,
    h3_targets: Vec<h3_upstream::H3Target>,
) -> Result<StreamingBody> {
    let key = UpstreamKey {
        tls,
        host: host.to_string(),
        port,
    };
    let origin_tls = config.origin_tls()?;
    let body_length = framing.length;
    let h1_chunked = framing.h1_chunked;

    for target in h3_targets {
        match config
            .pool
            .h3()
            .send_request_streaming(
                &origin_tls,
                h3_upstream::H3StreamRequest {
                    method,
                    host,
                    port,
                    connect_host: &target.host,
                    connect_port: target.port,
                    connect_addresses: &target.addresses,
                    path,
                    headers,
                    content_length: body_length,
                    timeout: config.timeout,
                },
            )
            .await
        {
            Ok(Some(request)) => return Ok(StreamingBody::H3(Box::new(request))),
            // Nothing was sent: forget this target and try the next one.
            Ok(None) => {
                config.pool.h3().evict_target(host, port, &target);
                debug!(host, port, "h3 target unavailable; trying the next path");
            }
            Err(error) => return Err(error),
        }
    }

    if tls {
        if let Some(sender) = config.pool.h2(&key) {
            match h2_upstream::send_request_streaming(
                &sender,
                method,
                true,
                host,
                port,
                path,
                headers,
                body_length,
                config.timeout,
            )
            .await
            {
                Ok(Some(request)) => return Ok(StreamingBody::H2(request)),
                // The pooled connection died while idle and nothing was sent.
                Ok(None) => config.pool.evict_h2(&key),
                Err(error) => return Err(error),
            }
        }
    }

    let mut attempt = 0u8;
    let mut force_h1 = !tls;
    let mut force_fresh = false;
    loop {
        let pooled = if force_fresh {
            None
        } else {
            config.pool.take(&key)
        };
        let from_pool = pooled.is_some();
        let negotiated = match pooled {
            Some(upstream) => Negotiated::H1(upstream),
            None => match tokio::time::timeout(
                config.timeout,
                connect_negotiated(host, port, tls, !force_h1, &origin_tls),
            )
            .await
            {
                Ok(Ok(negotiated)) => negotiated,
                Ok(Err(error)) => return Err(error),
                Err(_) => return Err(anyhow!("upstream connect timed out")),
            },
        };

        match negotiated {
            Negotiated::H2(sender) => {
                config.pool.put_h2(key.clone(), sender.clone());
                match h2_upstream::send_request_streaming(
                    &sender,
                    method,
                    true,
                    host,
                    port,
                    path,
                    headers,
                    body_length,
                    config.timeout,
                )
                .await
                {
                    Ok(Some(request)) => return Ok(StreamingBody::H2(request)),
                    Ok(None) => {
                        config.pool.evict_h2(&key);
                        force_h1 = true;
                        continue;
                    }
                    Err(error) => return Err(error),
                }
            }
            Negotiated::H1(mut upstream) => {
                let head = build_upstream_request(
                    method,
                    path,
                    headers,
                    host,
                    port,
                    tls,
                    body_length,
                    false,
                    h1_chunked,
                );
                match tokio::time::timeout(config.timeout, upstream.write_all(head.as_bytes()))
                    .await
                {
                    Ok(Ok(())) => {
                        return Ok(StreamingBody::H1 {
                            upstream,
                            chunked: h1_chunked,
                        })
                    }
                    Ok(Err(error)) => {
                        // Only a pooled connection can be retried: a fresh one
                        // just failed at the transport level.
                        if from_pool && attempt == 0 {
                            attempt += 1;
                            force_fresh = true;
                            continue;
                        }
                        return Err(error.into());
                    }
                    Err(_) => return Err(anyhow!("upstream write timed out")),
                }
            }
        }
    }
}

/// Read one piece of the client's request body, preferring bytes already in
/// hand from the request head read.
async fn read_body_upto<S>(
    client: &mut S,
    buffered: &mut VecDeque<u8>,
    want: usize,
) -> Result<Vec<u8>>
where
    S: AsyncRead + Unpin,
{
    let mut out = Vec::with_capacity(want.min(16 * 1024));
    while out.len() < want {
        if let Some(byte) = buffered.pop_front() {
            out.push(byte);
            continue;
        }
        let mut chunk = vec![0u8; (want - out.len()).min(16 * 1024)];
        let read = client.read(&mut chunk).await.context("read request body")?;
        if read == 0 {
            break;
        }
        out.extend_from_slice(&chunk[..read]);
    }
    Ok(out)
}

/// Relay an HTTP/1.1 client request body upstream in bounded chunks, teeing a
/// copy for capture and decoding chunked framing. Returns any request trailers.
async fn stream_h1_body<S>(
    client: &mut S,
    leftover: Vec<u8>,
    framing: StreamingFraming,
    sink: &mut StreamingBody,
    tee: &mut BodyTee,
    timeout: Duration,
) -> Result<Vec<(String, String)>>
where
    S: AsyncRead + Unpin,
{
    let mut buffered = VecDeque::from(leftover);
    if !framing.h1_chunked {
        let mut remaining = framing.length.unwrap_or(0);
        while remaining > 0 {
            let want = remaining.min(16 * 1024);
            let chunk = read_body_upto(client, &mut buffered, want).await?;
            if chunk.is_empty() {
                bail!("client closed before the request body completed");
            }
            sink.send(&chunk, timeout).await?;
            tee.push(&chunk);
            remaining -= chunk.len();
        }
        Ok(Vec::new())
    } else {
        let mut trailers = Vec::new();
        loop {
            let line = read_crlf_line(client, &mut buffered).await?;
            let size_text = line.trim().split(';').next().unwrap_or("").trim();
            let size = usize::from_str_radix(size_text, 16)
                .with_context(|| format!("invalid chunk size {size_text:?}"))?;
            if size == 0 {
                loop {
                    let trailer = read_crlf_line(client, &mut buffered).await?;
                    if trailer.trim().is_empty() {
                        break;
                    }
                    if let Some((name, value)) = trailer.split_once(':') {
                        trailers.push((name.trim().to_string(), value.trim().to_string()));
                    }
                }
                break;
            }

            let mut remaining = size;
            while remaining > 0 {
                let want = remaining.min(16 * 1024);
                let chunk = read_body_upto(client, &mut buffered, want).await?;
                if chunk.is_empty() {
                    bail!("client closed inside a chunked request body");
                }
                sink.send(&chunk, timeout).await?;
                tee.push(&chunk);
                remaining -= chunk.len();
            }

            let terminator = read_crlf_line(client, &mut buffered).await?;
            if !terminator.trim().is_empty() {
                bail!("malformed chunk terminator");
            }
        }
        Ok(trailers)
    }
}

/// A newly created upstream connection, after ALPN negotiation.
pub(crate) enum Negotiated {
    H1(Upstream),
    H2(h2::client::SendRequest<bytes::Bytes>),
}

/// Connect, offering h2 when allowed. Origins that decline ALPN (or upgrades,
/// which need HTTP/1.1) return an [`Upstream`] instead.
pub(crate) async fn connect_negotiated(
    host: &str,
    port: u16,
    tls: bool,
    allow_h2: bool,
    origin_tls: &Arc<rustls::ClientConfig>,
) -> Result<Negotiated> {
    connect_negotiated_timed(host, port, tls, allow_h2, origin_tls)
        .await
        .map(|(negotiated, _)| negotiated)
}

/// Timed variant of [`connect_negotiated`] used by the API client so response
/// timing tooltips reflect real DNS/TCP/TLS phases and certificate metadata.
pub(crate) async fn connect_negotiated_timed(
    host: &str,
    port: u16,
    tls: bool,
    allow_h2: bool,
    origin_tls: &Arc<rustls::ClientConfig>,
) -> Result<(Negotiated, ConnectTimings)> {
    if !tls || !allow_h2 {
        let (upstream, timings) = connect_stream_timed(host, port, tls, origin_tls).await?;
        return Ok((Negotiated::H1(upstream), timings));
    }

    let (tcp, mut timings) = connect_upstream_timed(host, port).await?;
    let _ = tcp.set_nodelay(true);
    let connector = TlsConnector::from(Arc::clone(origin_tls));
    let name = ServerName::try_from(host.to_string())
        .map_err(|_| anyhow!("invalid TLS server name {host}"))?;
    let tls_started = Instant::now();
    let stream = connector
        .connect(name, tcp)
        .await
        .with_context(|| format!("TLS connect to {host}"))?;
    timings.tls_ms = elapsed_ms(tls_started);
    if let Some(der) = stream
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|chain| chain.first())
    {
        timings.add(&certificate_der_info(der.as_ref()));
    }

    if stream.get_ref().1.alpn_protocol() != Some(b"h2") {
        return Ok((Negotiated::H1(Upstream::Tls(Box::new(stream))), timings));
    }

    let mut builder = h2::client::Builder::new();
    // Browsers removed server push; do not advertise support we do not surface.
    builder.enable_push(false);
    // Uploads are fully buffered locally; larger windows avoid stalling on
    // frame-by-frame flow control.
    builder.initial_window_size(1024 * 1024);
    builder.initial_connection_window_size(4 * 1024 * 1024);
    let h2_started = Instant::now();
    let (sender, connection) = builder
        .handshake(stream)
        .await
        .context("h2 upstream handshake")?;
    timings.socket_ms += elapsed_ms(h2_started);
    tokio::spawn(async move {
        if let Err(error) = connection.await {
            debug!(%error, "h2 upstream connection closed");
        }
    });
    Ok((Negotiated::H2(sender), timings))
}

/// Open a plaintext h2c (HTTP/2 prior-knowledge) connection without ALPN.
/// Used by the API client for explicit h2c / plaintext gRPC targets; ordinary
/// proxy traffic still negotiates HTTP/1.1 when `tls` is false.
pub(crate) async fn connect_h2c_timed(
    host: &str,
    port: u16,
) -> Result<(h2::client::SendRequest<bytes::Bytes>, ConnectTimings)> {
    let (tcp, mut timings) = connect_upstream_timed(host, port).await?;
    let _ = tcp.set_nodelay(true);
    let mut builder = h2::client::Builder::new();
    builder.enable_push(false);
    builder.initial_window_size(1024 * 1024);
    builder.initial_connection_window_size(4 * 1024 * 1024);
    let h2_started = Instant::now();
    let (sender, connection) = builder
        .handshake(tcp)
        .await
        .context("h2c upstream handshake")?;
    timings.socket_ms += elapsed_ms(h2_started);
    tokio::spawn(async move {
        if let Err(error) = connection.await {
            debug!(%error, "h2c upstream connection closed");
        }
    });
    Ok((sender, timings))
}

async fn connect_stream_timed(
    host: &str,
    port: u16,
    tls: bool,
    origin_tls: &Arc<rustls::ClientConfig>,
) -> Result<(Upstream, ConnectTimings)> {
    let (tcp, mut timings) = connect_upstream_timed(host, port).await?;
    let _ = tcp.set_nodelay(true);
    if tls {
        let mut config = (**origin_tls).clone();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let connector = TlsConnector::from(Arc::new(config));
        let name = ServerName::try_from(host.to_string())
            .map_err(|_| anyhow!("invalid TLS server name {host}"))?;
        let tls_started = Instant::now();
        let upstream = connector
            .connect(name, tcp)
            .await
            .with_context(|| format!("TLS connect to {host}"))?;
        timings.tls_ms = elapsed_ms(tls_started);
        if let Some(der) = upstream
            .get_ref()
            .1
            .peer_certificates()
            .and_then(|chain| chain.first())
        {
            timings.add(&certificate_der_info(der.as_ref()));
        }
        Ok((Upstream::Tls(Box::new(upstream)), timings))
    } else {
        Ok((Upstream::Plain(tcp), timings))
    }
}

async fn fail_upstream<S, T>(client: &mut S, error: anyhow::Error) -> Result<T>
where
    S: AsyncWrite + Unpin,
{
    let _ = write_error(client, 502, &format!("HTK2 upstream error: {error}")).await;
    Err(error)
}

/// Accumulates the response payload for storage. Chunked framing is removed;
/// `Content-Encoding` is left alone (decoded at the UI/blob layer).
struct CaptureAccumulator {
    limit: usize,
    chunked: bool,
    raw: Vec<u8>,
    pending: Vec<u8>,
    payload: Vec<u8>,
    done: bool,
    overflow: bool,
}

impl CaptureAccumulator {
    fn new(limit: usize, chunked: bool) -> Self {
        Self {
            limit,
            chunked,
            raw: Vec::new(),
            pending: Vec::new(),
            payload: Vec::new(),
            done: false,
            overflow: false,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        if self.limit == 0 || self.overflow || self.done {
            return;
        }

        if !self.chunked {
            if self.raw.len() + bytes.len() <= self.limit {
                self.raw.extend_from_slice(bytes);
            } else {
                self.overflow = true;
                self.raw.clear();
            }
            return;
        }

        self.pending.extend_from_slice(bytes);
        loop {
            let Some(line_end) = find(&self.pending, b"\r\n") else {
                return;
            };
            let line = String::from_utf8_lossy(&self.pending[..line_end]).to_string();
            let size_text = line.split(';').next().unwrap_or("").trim();
            let Ok(size) = usize::from_str_radix(size_text, 16) else {
                self.overflow = true;
                self.payload.clear();
                return;
            };

            if size == 0 {
                self.done = true;
                self.pending.clear();
                return;
            }

            let chunk_start = line_end + 2;
            if self.pending.len() < chunk_start + size + 2 {
                return;
            }

            if self.payload.len() + size <= self.limit {
                self.payload
                    .extend_from_slice(&self.pending[chunk_start..chunk_start + size]);
            } else {
                self.overflow = true;
                self.payload.clear();
                return;
            }
            self.pending.drain(..chunk_start + size + 2);
        }
    }

    fn finish(self) -> Vec<u8> {
        if self.overflow {
            return Vec::new();
        }
        if self.chunked {
            self.payload
        } else {
            self.raw
        }
    }
}

/// Decoded bodies are capped so a compressed bomb cannot exhaust memory.
const MAX_DECODED_BODY: usize = 4 * 1024 * 1024;

/// Apply `Content-Encoding` in reverse order (gzip, br, …). Returns the input
/// unchanged when any step is unsupported or fails, so capture never loses the
/// bytes the origin actually sent.
pub(crate) fn decode_content_encoding(body: Vec<u8>, header: Option<&str>) -> Vec<u8> {
    let Some(value) = header else {
        return body;
    };

    let encodings: Vec<&str> = value
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty() && !part.eq_ignore_ascii_case("identity"))
        .collect();
    if encodings.is_empty() {
        return body;
    }

    let original = body.clone();
    let mut current = body;
    for encoding in encodings.iter().rev() {
        match decode_one(current, encoding) {
            Some(decoded) => current = decoded,
            None => return original,
        }
    }
    current
}

fn decode_one(body: Vec<u8>, encoding: &str) -> Option<Vec<u8>> {
    if body.len() > MAX_DECODED_BODY {
        return None;
    }
    match encoding.to_ascii_lowercase().as_str() {
        "gzip" | "x-gzip" => read_limited(flate2::read::GzDecoder::new(body.as_slice())),
        "deflate" => read_limited(flate2::read::ZlibDecoder::new(body.as_slice()))
            .or_else(|| read_limited(flate2::read::DeflateDecoder::new(body.as_slice()))),
        "br" => read_limited(brotli_decompressor::Decompressor::new(
            body.as_slice(),
            4096,
        )),
        "zstd" => zstd::stream::decode_all(body.as_slice())
            .ok()
            .filter(|decoded| decoded.len() <= MAX_DECODED_BODY),
        _ => None,
    }
}

fn read_limited<R: Read>(mut reader: R) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let read = reader.read(&mut buffer).ok()?;
        if read == 0 {
            return Some(out);
        }
        if out.len() + read > MAX_DECODED_BODY {
            return None;
        }
        out.extend_from_slice(&buffer[..read]);
    }
}

pub(crate) struct ExchangeMeta {
    pub(crate) id: String,
    pub(crate) started_at: String,
    pub(crate) started: Instant,
    pub(crate) method: String,
    pub(crate) url: String,
    pub(crate) tls: bool,
    pub(crate) peer: SocketAddr,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) request_body: Option<BlobRef>,
    pub(crate) request_body_len: usize,
    pub(crate) request_trailers: Vec<(String, String)>,
}

pub(crate) struct RecordedResponse<'a> {
    pub(crate) status: u16,
    pub(crate) headers: &'a [(String, String)],
    pub(crate) body_bytes: usize,
    pub(crate) body: Option<BlobRef>,
    pub(crate) trailers: &'a [(String, String)],
    pub(crate) protocol: &'static str,
}

pub(crate) fn record_exchange(
    meta: &ExchangeMeta,
    response: RecordedResponse<'_>,
    config: &ProxyConfig,
) {
    let RecordedResponse {
        status,
        headers: response_headers,
        body_bytes: response_body_bytes,
        body: response_body,
        trailers,
        protocol,
    } = response;
    let duration_ms = meta.started.elapsed().as_millis() as u64;
    info!(
        method = %meta.method,
        url = %meta.url,
        status,
        protocol,
        duration_ms,
        "captured"
    );
    config.capture.record(&Exchange {
        id: meta.id.clone(),
        started_at: meta.started_at.clone(),
        duration_ms,
        tls: meta.tls,
        method: meta.method.clone(),
        url: meta.url.clone(),
        status,
        protocol: protocol.to_string(),
        request_headers: redact(&meta.headers),
        response_headers: redact(response_headers),
        request_trailers: redact(&meta.request_trailers),
        trailers: redact(trailers),
        request_body_bytes: meta.request_body_len,
        response_body_bytes,
        client: meta.peer.to_string(),
        parent_exchange_id: None,
        session_id: None,
        request_body: meta.request_body.clone(),
        response_body,
    });
}

async fn write_error<S>(client: &mut S, status: u16, message: &str) -> Result<()>
where
    S: AsyncWrite + Unpin,
{
    let body = format!("{message}\n");
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len(),
        reason = if status == 400 { "Bad Request" } else if status == 501 { "Not Implemented" } else if status == 504 { "Gateway Timeout" } else { "Bad Gateway" }
    );
    client.write_all(response.as_bytes()).await?;
    client.flush().await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_upstream_request(
    method: &str,
    path: &str,
    headers: &[(String, String)],
    host: &str,
    port: u16,
    tls: bool,
    body_length: Option<usize>,
    upgrade: bool,
    chunked_trailers: bool,
) -> String {
    let mut out = format!("{method} {path} HTTP/1.1\r\n");
    let mut has_host = false;
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "proxy-connection"
                | "connection"
                | "keep-alive"
                | "te"
                | "transfer-encoding"
                | "content-length"
        ) || (!upgrade && lower == "upgrade")
        {
            continue;
        }
        if lower == "host" {
            has_host = true;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    if !has_host {
        let default_port = if tls { 443 } else { 80 };
        out.push_str(&format!(
            "Host: {}\r\n",
            host_authority(host, port, default_port)
        ));
    }
    if chunked_trailers {
        out.push_str("Transfer-Encoding: chunked\r\n");
    } else if let Some(length) = body_length {
        out.push_str(&format!("Content-Length: {length}\r\n"));
    }
    out.push_str(if upgrade {
        "Connection: Upgrade\r\n\r\n"
    } else {
        "Connection: keep-alive\r\n\r\n"
    });
    out
}

const SENSITIVE_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "api-key",
    "x-amz-security-token",
    "x-goog-api-key",
];

/// Secrets never reach the capture store. `HTK_CAPTURE_SECRETS=1` disables
/// redaction for local debugging only.
fn redact(headers: &[(String, String)]) -> Vec<(String, String)> {
    let capture_secrets = std::env::var("HTK_CAPTURE_SECRETS").is_ok_and(|value| value == "1");
    headers
        .iter()
        .map(|(name, value)| {
            if !capture_secrets
                && SENSITIVE_HEADERS
                    .iter()
                    .any(|sensitive| name.eq_ignore_ascii_case(sensitive))
            {
                (name.clone(), format!("<redacted: {} bytes>", value.len()))
            } else {
                (name.clone(), value.clone())
            }
        })
        .collect()
}

async fn read_chunked_body<S>(
    client: &mut S,
    mut buffered: VecDeque<u8>,
) -> Result<(Vec<u8>, Vec<(String, String)>)>
where
    S: AsyncRead + Unpin,
{
    let mut body = Vec::new();
    let mut trailers = Vec::new();
    loop {
        let line = read_crlf_line(client, &mut buffered).await?;
        let size_text = line.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .with_context(|| format!("invalid chunk size {size_text:?}"))?;

        if size == 0 {
            // Request trailers (rare): keep them so they can go upstream.
            loop {
                let trailer = read_crlf_line(client, &mut buffered).await?;
                if trailer.trim().is_empty() {
                    break;
                }
                if let Some((name, value)) = trailer.split_once(':') {
                    trailers.push((name.trim().to_string(), value.trim().to_string()));
                }
            }
            break;
        }

        let mut remaining = size;
        while remaining > 0 {
            match buffered.pop_front() {
                Some(byte) => {
                    body.push(byte);
                    remaining -= 1;
                }
                None => {
                    let mut chunk = vec![0u8; remaining];
                    client.read_exact(&mut chunk).await.context("read chunk")?;
                    body.extend_from_slice(&chunk);
                    remaining = 0;
                }
            }
        }

        let terminator = read_crlf_line(client, &mut buffered).await?;
        if !terminator.trim().is_empty() {
            bail!("malformed chunk terminator");
        }
    }
    Ok((body, trailers))
}

async fn read_crlf_line<S>(client: &mut S, buffered: &mut VecDeque<u8>) -> Result<String>
where
    S: AsyncRead + Unpin,
{
    let mut line = Vec::new();
    loop {
        let byte = match buffered.pop_front() {
            Some(byte) => byte,
            None => {
                let mut one = [0u8; 1];
                let read = client.read(&mut one).await.context("read chunked line")?;
                if read == 0 {
                    bail!("unexpected EOF in chunked body");
                }
                one[0]
            }
        };
        line.push(byte);
        if line.ends_with(b"\r\n") {
            break;
        }
        if line.len() > 8 * 1024 {
            bail!("chunked line too long");
        }
    }
    Ok(String::from_utf8_lossy(&line).into_owned())
}

struct AbsoluteUrl {
    tls: bool,
    host: String,
    port: u16,
    path: String,
}

fn parse_absolute(target: &str) -> Result<AbsoluteUrl> {
    let (tls, rest) = if let Some(rest) = target.strip_prefix("http://") {
        (false, rest)
    } else if let Some(rest) = target.strip_prefix("https://") {
        (true, rest)
    } else {
        bail!("expected an absolute-form request target, got {target:?}");
    };

    let (authority, path) = match rest.find(['/', '?']) {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let (host, port) = split_host_port(authority, if tls { 443 } else { 80 });
    if host.is_empty() {
        bail!("missing host in {target:?}");
    }
    Ok(AbsoluteUrl {
        tls,
        host,
        port,
        path: path.to_string(),
    })
}

pub(crate) fn split_host_port(authority: &str, default_port: u16) -> (String, u16) {
    if let Some((host, port)) = authority.rsplit_once(':') {
        if let Ok(port) = port.parse::<u16>() {
            return (host.trim_matches(['[', ']']).to_string(), port);
        }
    }
    (authority.trim_matches(['[', ']']).to_string(), default_port)
}

pub(crate) fn format_url(host: &str, port: u16, tls: bool, path: &str) -> String {
    let scheme = if tls { "https" } else { "http" };
    let default_port = if tls { 443 } else { 80 };
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    if port == default_port {
        format!("{scheme}://{host}{path}")
    } else {
        format!("{scheme}://{host}:{port}{path}")
    }
}

/// `host:port` for a Host header/URI authority, bracketing IPv6 literals and
/// omitting the scheme's default port.
pub(crate) fn host_authority(host: &str, port: u16, default_port: u16) -> String {
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    if port == default_port {
        host
    } else {
        format!("{host}:{port}")
    }
}

/// An Android emulator's name for the computer it runs on.
const EMULATOR_HOST: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 2);

/// Addresses to try for `host`, in order.
pub(crate) async fn resolve_addresses(host: &str, port: u16) -> Result<Vec<SocketAddr>> {
    let mut addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .with_context(|| format!("resolve {host}"))?
        .collect();
    // Prefer IPv4: broken IPv6 routes are common and each failed attempt
    // costs a full connect timeout.
    addrs.sort_by_key(|addr| !addr.is_ipv4());
    if addrs.is_empty() {
        bail!("no addresses for {host}");
    }
    if addrs[0].ip() == EMULATOR_HOST {
        let here = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        // On a 10.x network the address may belong to a real machine.
        let position = usize::from(on_ten_network());
        addrs.insert(position, here);
    }
    Ok(addrs)
}

/// Whether this computer would reach `EMULATOR_HOST` from a 10.x address.
/// Connecting a UDP socket only picks a route; nothing is sent.
fn on_ten_network() -> bool {
    std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .and_then(|socket| {
            socket.connect((EMULATOR_HOST, 9))?;
            socket.local_addr()
        })
        .is_ok_and(|addr| matches!(addr.ip(), IpAddr::V4(ip) if ip.octets()[0] == 10))
}

/// Connect with per-address timeouts so a black-holed IPv6 route cannot stall
/// the whole exchange. Returns measured DNS and TCP durations.
async fn connect_upstream_timed(host: &str, port: u16) -> Result<(TcpStream, ConnectTimings)> {
    let dns_started = Instant::now();
    let addrs = resolve_addresses(host, port).await?;
    let dns_ms = elapsed_ms(dns_started);
    let tcp_started = Instant::now();
    let mut last: Option<anyhow::Error> = None;
    for addr in addrs {
        match tokio::time::timeout(Duration::from_secs(3), TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                return Ok((
                    stream,
                    ConnectTimings {
                        dns_ms,
                        tcp_ms: elapsed_ms(tcp_started),
                        ..Default::default()
                    },
                ))
            }
            Ok(Err(err)) => last = Some(err.into()),
            Err(_) => last = Some(anyhow!("connect to {addr} timed out")),
        }
    }
    Err(last.unwrap_or_else(|| anyhow!("could not connect to {host}:{port}")))
}

pub(crate) fn header(headers: &[(String, String)], name: &str) -> Option<String> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.clone())
}

fn parse_request_line(head: &str) -> Result<(String, String, String)> {
    let line = head
        .lines()
        .next()
        .ok_or_else(|| anyhow!("empty request"))?;
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or_else(|| anyhow!("missing method"))?;
    let target = parts.next().ok_or_else(|| anyhow!("missing target"))?;
    let version = parts.next().unwrap_or("HTTP/1.1");
    Ok((method.to_string(), target.to_string(), version.to_string()))
}

fn response_is_http_1_0(head: &str) -> bool {
    head.lines()
        .next()
        .and_then(|line| line.split_whitespace().next())
        .is_some_and(|version| version.eq_ignore_ascii_case("HTTP/1.0"))
}

pub(crate) fn parse_status_line(head: &str) -> Result<(u16, Vec<(String, String)>)> {
    let line = head
        .lines()
        .next()
        .ok_or_else(|| anyhow!("empty response"))?;
    let status = line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| anyhow!("malformed status line {line:?}"))?
        .parse::<u16>()
        .with_context(|| format!("malformed status code in {line:?}"))?;
    Ok((status, parse_headers(head)))
}

fn parse_headers(head: &str) -> Vec<(String, String)> {
    head.lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .collect()
}

/// Remove an internal-only request header before matching/capture/forwarding.
/// Returns whether it was present.
fn take_header(headers: &mut Vec<(String, String)>, name: &str) -> bool {
    let before = headers.len();
    headers.retain(|(key, _)| !key.eq_ignore_ascii_case(name));
    headers.len() != before
}

/// Read until the end of headers, returning the head (without the trailing
/// blank line) and any bytes already read past it.
pub async fn read_head<R>(reader: &mut R) -> Result<(String, Vec<u8>)>
where
    R: AsyncRead + Unpin,
{
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    loop {
        let n = reader.read(&mut chunk).await.context("read headers")?;
        if n == 0 {
            bail!("connection closed before headers completed");
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(index) = find(&buf, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..index]).to_string();
            let rest = buf[index + 4..].to_vec();
            return Ok((head, rest));
        }
        if buf.len() > 64 * 1024 {
            bail!("headers larger than 64 KiB");
        }
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    #[tokio::test]
    async fn the_emulators_name_for_this_computer_reaches_it() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let (stream, _) = connect_upstream_timed("10.0.2.2", port)
            .await
            .expect("connect");
        assert!(stream.peer_addr().expect("peer").ip().is_loopback());
        assert_eq!(resolve_addresses("10.0.2.3", port).await.unwrap().len(), 1);
    }

    #[test]
    fn redacts_only_sensitive_headers() {
        if std::env::var("HTK_CAPTURE_SECRETS").is_ok() {
            return;
        }
        let headers = vec![
            ("Authorization".to_string(), "Bearer abc".to_string()),
            ("Cookie".to_string(), "a=b".to_string()),
            ("Accept".to_string(), "text/html".to_string()),
        ];
        let redacted = redact(&headers);
        assert_eq!(redacted[0].1, "<redacted: 10 bytes>");
        assert_eq!(redacted[1].1, "<redacted: 3 bytes>");
        assert_eq!(redacted[2].1, "text/html");
    }

    #[tokio::test]
    async fn relays_chunked_trailers_and_captures_them() {
        let mut input: &[u8] = b"2\r\nhi\r\n0\r\ngrpc-status: 0\r\n\r\n";
        let mut output = Vec::new();
        let (_, captured, trailers) = relay_body(
            &mut output,
            &mut input,
            Vec::new(),
            Framing::Chunked,
            1024,
            None,
        )
        .await
        .expect("relay");
        assert_eq!(captured, b"hi");
        assert_eq!(trailers, [("grpc-status".to_string(), "0".to_string())]);
        assert_eq!(output, b"2\r\nhi\r\n0\r\ngrpc-status: 0\r\n\r\n");
    }

    #[test]
    fn body_tee_stops_retaining_at_the_cap() {
        let mut tee = BodyTee::new(8);
        tee.push(b"0123");
        tee.push(b"4567");
        assert_eq!(tee.total(), 8);
        assert_eq!(tee.finish(), Some(b"01234567".to_vec()));

        let mut tee = BodyTee::new(8);
        tee.push(b"0123456789");
        assert_eq!(tee.total(), 10, "the full length is always tracked");
        assert_eq!(tee.finish(), None, "a body over the cap captures nothing");

        let mut tee = BodyTee::new(0);
        tee.push(b"data");
        assert_eq!(tee.total(), 4);
        assert_eq!(tee.finish(), None, "0 disables body storage");
    }

    #[tokio::test]
    async fn decodes_chunked_body_with_extension() {
        let mut input: &[u8] = b"4;ext=1\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n";
        let (body, trailers) = read_chunked_body(&mut input, VecDeque::new())
            .await
            .unwrap();
        assert_eq!(body, b"Wikipedia");
        assert!(trailers.is_empty());
    }

    #[tokio::test]
    async fn decodes_chunked_body_with_trailers() {
        let mut input: &[u8] = b"5\r\nhello\r\n0\r\nX-Checksum: abc\r\n\r\n";
        let (body, trailers) = read_chunked_body(&mut input, VecDeque::new())
            .await
            .unwrap();
        assert_eq!(body, b"hello");
        assert_eq!(trailers, [("X-Checksum".to_string(), "abc".to_string())]);
    }

    #[tokio::test]
    async fn decodes_chunked_body_split_across_reads() {
        let mut input: &[u8] = b"l\r\n2\r\nlo\r\n0\r\n\r\n";
        let buffered = VecDeque::from(b"3\r\nhe".to_vec());
        let (body, _) = read_chunked_body(&mut input, buffered).await.unwrap();
        assert_eq!(body, b"hello");
    }

    #[tokio::test]
    async fn writes_chunked_request_with_trailers() {
        let mut output = Vec::new();
        write_request(
            &mut output,
            b"POST /rpc HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"hi",
            &[("grpc-timeout".to_string(), "1S".to_string())],
            Duration::from_secs(1),
        )
        .await
        .expect("write");
        assert_eq!(
            output,
            b"POST /rpc HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n\
              2\r\nhi\r\n0\r\ngrpc-timeout: 1S\r\n\r\n"
        );
    }

    #[test]
    fn h2_client_head_frames_the_response_once() {
        let chunked = h2_client_head(
            200,
            &[
                ("content-type".to_string(), "text/html".to_string()),
                ("content-length".to_string(), "99".to_string()),
            ],
            Framing::Chunked,
            true,
        );
        assert!(chunked.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(chunked.contains("content-type: text/html\r\n"));
        assert!(chunked.contains("Transfer-Encoding: chunked\r\n"));
        // The length is replaced by chunked framing.
        assert!(!chunked.to_ascii_lowercase().contains("content-length"));
        assert!(chunked.ends_with("Connection: keep-alive\r\n\r\n"));

        let empty = h2_client_head(
            204,
            &[("content-length".to_string(), "0".to_string())],
            Framing::Empty,
            false,
        );
        assert!(empty.starts_with("HTTP/1.1 204 No Content\r\n"));
        assert!(empty.contains("content-length: 0\r\n"));
        assert!(empty.ends_with("Connection: close\r\n\r\n"));
    }

    #[test]
    fn capture_passes_raw_bodies_through() {
        let mut capture = CaptureAccumulator::new(1024, false);
        capture.push(b"hello ");
        capture.push(b"world");
        assert_eq!(capture.finish(), b"hello world");
    }

    #[test]
    fn capture_removes_chunked_framing() {
        let mut capture = CaptureAccumulator::new(1024, true);
        capture.push(b"f\r\n<!doctype html>");
        capture.push(b"\r\nd\r\n<html></html>\r\n0\r\n\r\n");
        assert_eq!(capture.finish(), b"<!doctype html><html></html>");
    }

    #[test]
    fn capture_handles_split_chunk_headers() {
        let mut capture = CaptureAccumulator::new(1024, true);
        capture.push(b"4");
        capture.push(b";ext=1\r\nWi");
        capture.push(b"ki\r\n0\r\n\r\n");
        assert_eq!(capture.finish(), b"Wiki");
    }

    #[test]
    fn capture_drops_bodies_over_the_limit() {
        let mut capture = CaptureAccumulator::new(8, false);
        capture.push(b"0123456789");
        assert!(capture.finish().is_empty());
    }

    fn gzip(data: &[u8]) -> Vec<u8> {
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data).expect("write");
        encoder.finish().expect("finish")
    }

    #[test]
    fn decodes_gzip_bodies() {
        let encoded = gzip(b"hello gzip");
        assert_eq!(
            decode_content_encoding(encoded, Some("gzip")),
            b"hello gzip"
        );
    }

    #[test]
    fn decodes_zlib_deflate_bodies() {
        use flate2::{write::ZlibEncoder, Compression};
        use std::io::Write;
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(b"hello deflate").expect("write");
        let encoded = encoder.finish().expect("finish");
        assert_eq!(
            decode_content_encoding(encoded, Some("deflate")),
            b"hello deflate"
        );
    }

    #[test]
    fn decodes_stacked_encodings_in_reverse() {
        let encoded = gzip(&gzip(b"stacked"));
        assert_eq!(
            decode_content_encoding(encoded, Some("gzip, gzip")),
            b"stacked"
        );
    }

    #[test]
    fn leaves_unknown_and_corrupt_bodies_untouched() {
        let body = b"raw bytes".to_vec();
        assert_eq!(decode_content_encoding(body.clone(), Some("snappy")), body);
        let corrupt = vec![0x1f, 0x8b, 0x00];
        assert_eq!(
            decode_content_encoding(corrupt.clone(), Some("gzip")),
            corrupt
        );
        assert_eq!(decode_content_encoding(body.clone(), None), body);
    }

    #[tokio::test]
    async fn rejects_malformed_chunk_size() {
        let mut input: &[u8] = b"ZZ\r\nnope\r\n";
        assert!(read_chunked_body(&mut input, VecDeque::new())
            .await
            .is_err());
    }
    fn mqtt_test_packet(first: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![first];
        let mut len = body.len();
        loop {
            let mut digit = (len % 128) as u8;
            len /= 128;
            if len > 0 {
                digit |= 0x80;
            }
            out.push(digit);
            if len == 0 {
                break;
            }
        }
        out.extend_from_slice(body);
        out
    }

    fn mqtt_test_config(
        name: &str,
        limits: crate::ws::FrameLimits,
    ) -> (
        Arc<ProxyConfig>,
        CaptureBus,
        std::path::PathBuf,
        std::path::PathBuf,
    ) {
        let dir = std::env::temp_dir().join(format!(
            "htk-mqtt-proxy-{name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("ca"));
        let store_dir = dir.join("store");
        let capture =
            CaptureBus::open_with_store_and_limits(&dir.join("capture.jsonl"), &store_dir, limits)
                .expect("capture");
        let config = ProxyConfig {
            listen: "127.0.0.1:0".parse().expect("listen"),
            ca,
            capture: capture.clone(),
            timeout: Duration::from_secs(2),
            max_body_bytes: 1024 * 1024,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: None,
            rules: None,
            pause: None,
        };
        (Arc::new(config), capture, dir, store_dir)
    }

    fn response_exchange_id(head: &str) -> Option<String> {
        head.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim()
                .eq_ignore_ascii_case(EXCHANGE_ID_HEADER)
                .then(|| value.trim().to_string())
        })
    }

    #[tokio::test]
    async fn raw_mqtt_tunnel_captures_plaintext_packets_exchange_and_session_totals() {
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("origin bind");
        let origin_addr = origin.local_addr().expect("origin addr");
        let connect = mqtt_test_packet(0x10, b"\x00\x04MQTT\x05\x02\x00\x3c\x00\x00client-a");
        let connack = mqtt_test_packet(0x20, b"\x00\x00\x00");
        let publish = mqtt_test_packet(0x32, b"\x00\x03a/b\x00\x07hello!");
        let server_publish = mqtt_test_packet(0x30, b"\x00\x03s/t\x00\x05world");
        let connect_expected = connect.clone();
        let publish_expected = publish.clone();
        let connack_expected = connack.clone();
        let server_publish_expected = server_publish.clone();
        let origin_task = tokio::spawn(async move {
            let (mut socket, _) = origin.accept().await.expect("origin accept");
            let mut got_connect = vec![0u8; connect_expected.len()];
            socket
                .read_exact(&mut got_connect)
                .await
                .expect("origin read connect");
            assert_eq!(got_connect, connect_expected);
            socket
                .write_all(&connack_expected)
                .await
                .expect("origin connack");
            let mut got_publish = vec![0u8; publish_expected.len()];
            socket
                .read_exact(&mut got_publish)
                .await
                .expect("origin read publish");
            assert_eq!(got_publish, publish_expected);
            socket
                .write_all(&server_publish_expected)
                .await
                .expect("origin publish");
            let _ = socket.read(&mut [0u8; 1]).await;
        });

        let (config, capture, dir, store_dir) =
            mqtt_test_config("plain", crate::ws::FrameLimits::default());
        let session = capture.start_session("raw mqtt").expect("session");
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("proxy bind");
        let proxy_addr = proxy.local_addr().expect("proxy addr");
        let proxy_config = Arc::clone(&config);
        let proxy_task = tokio::spawn(async move {
            let (mut client, peer) = proxy.accept().await.expect("proxy accept");
            let (head, leftover) = read_head(&mut client).await.expect("proxy head");
            assert!(is_raw_mqtt_tunnel(&head));
            assert_eq!(raw_mqtt_tunnel_kind(&head), Some(RawMqttTunnelKind::Plain));
            let (method, target, _) = parse_request_line(&head).expect("request line");
            assert!(method.eq_ignore_ascii_case("CONNECT"));
            handle_raw_tunnel(
                client,
                &target,
                proxy_config.as_ref(),
                peer,
                &leftover,
                RawMqttTunnelKind::Plain,
                true,
            )
            .await
            .expect("raw tunnel");
        });

        let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
        let request = format!(
            "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Htk-Return-Exchange-Id: 1\r\nX-Htk-Tunnel-Protocol: mqtt\r\n\r\n",
            origin_addr.port(),
            origin_addr.port()
        );
        let mut wire = request.into_bytes();
        wire.extend_from_slice(&connect);
        client
            .write_all(&wire)
            .await
            .expect("write CONNECT + packet");

        let (response_head, extra) = read_head(&mut client).await.expect("read 200");
        assert!(response_head.starts_with("HTTP/1.1 200"), "{response_head}");
        assert!(extra.is_empty());
        let exchange_id = response_exchange_id(&response_head).expect("exchange id header");
        assert!(exchange_id.starts_with("ex_"));

        let mut got_connack = vec![0u8; connack.len()];
        client
            .read_exact(&mut got_connack)
            .await
            .expect("read connack");
        assert_eq!(got_connack, connack);
        client.write_all(&publish).await.expect("write publish");
        let mut got_server_publish = vec![0u8; server_publish.len()];
        client
            .read_exact(&mut got_server_publish)
            .await
            .expect("read server publish");
        assert_eq!(got_server_publish, server_publish);
        drop(client);

        proxy_task.await.expect("proxy task");
        origin_task.await.expect("origin task");
        capture.flush().await;

        let store = Store::open(&store_dir).expect("store");
        let exchange = store
            .exchange(&exchange_id)
            .expect("exchange")
            .expect("recorded");
        let expected_url = format!("mqtt://127.0.0.1:{}/", origin_addr.port());
        assert_eq!(exchange.url, expected_url);
        assert_eq!(exchange.method, "MQTT");
        assert_eq!(exchange.status, 101);
        assert_eq!(exchange.protocol, "mqtt");
        assert!(!exchange.tls);
        let sent = connect.len() + publish.len();
        let received = connack.len() + server_publish.len();
        assert_eq!(exchange.request_body_bytes, sent);
        assert_eq!(exchange.response_body_bytes, received);
        assert!(exchange
            .request_headers
            .iter()
            .any(|(name, value)| name == "x-htk-mqtt-capture" && value == "packets"));
        assert!(!exchange.request_headers.iter().any(|(name, _)| name
            .eq_ignore_ascii_case(RETURN_EXCHANGE_ID_HEADER)
            || name.eq_ignore_ascii_case(TUNNEL_PROTOCOL_HEADER)));
        assert!(exchange
            .response_headers
            .iter()
            .any(|(name, value)| name == "x-htk-mqtt-bytes-client-to-server"
                && value == &sent.to_string()));

        let frames = store.ws_frames(&exchange_id, 20).expect("frames");
        assert_eq!(frames.len(), 4);
        let expected_payloads = [
            (true, connect.clone()),
            (false, connack.clone()),
            (true, publish.clone()),
            (false, server_publish.clone()),
        ];
        for (index, (frame, (direction, payload))) in
            frames.iter().zip(expected_payloads.iter()).enumerate()
        {
            assert_eq!(frame.sequence, index as u64);
            assert_eq!(frame.client_to_server, *direction);
            assert_eq!(frame.opcode, 2);
            assert_eq!(frame.length, payload.len() as u64);
            assert_eq!(frame.preview, payload.clone());
            assert!(!frame.payload_truncated);
            assert!(!frame.truncated);
            assert_eq!(frame.payload_size, payload.len() as u64);
            let blob = frame.payload_blob.as_deref().expect("frame payload blob");
            assert_eq!(
                store.get_blob(blob).expect("read blob"),
                Some(payload.clone())
            );
        }

        let stored_session = store.session(&session.id).expect("session").expect("row");
        assert_eq!(stored_session.request_count, 1);
        assert_eq!(stored_session.bytes_captured, (sent + received) as u64);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn raw_mqtt_tunnel_opt_in_controls_exchange_id_and_never_forwards_markers() {
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("origin bind");
        let origin_addr = origin.local_addr().expect("origin addr");
        let payload = mqtt_test_packet(0x10, b"small-connect");
        let expected = payload.clone();
        let origin_task = tokio::spawn(async move {
            let (mut socket, _) = origin.accept().await.expect("origin accept");
            let mut got = vec![0u8; expected.len()];
            socket.read_exact(&mut got).await.expect("origin read");
            assert_eq!(
                got, expected,
                "HTTP CONNECT head/markers must not reach broker"
            );
            socket.write_all(b"ok").await.expect("origin write");
            let _ = socket.read(&mut [0u8; 1]).await;
        });
        let (config, capture, dir, store_dir) =
            mqtt_test_config("opt-in", crate::ws::FrameLimits::default());
        let _session = capture.start_session("no opt-in").expect("session");
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("proxy bind");
        let proxy_addr = proxy.local_addr().expect("proxy addr");
        let proxy_config = Arc::clone(&config);
        let proxy_task = tokio::spawn(async move {
            let (mut client, peer) = proxy.accept().await.expect("proxy accept");
            let (head, leftover) = read_head(&mut client).await.expect("proxy head");
            let (_method, target, _) = parse_request_line(&head).expect("request line");
            handle_raw_tunnel(
                client,
                &target,
                proxy_config.as_ref(),
                peer,
                &leftover,
                RawMqttTunnelKind::Plain,
                false,
            )
            .await
            .expect("raw tunnel");
        });
        let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
        let request = format!(
            "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Htk-Tunnel-Protocol: mqtt\r\n\r\n",
            origin_addr.port(),
            origin_addr.port()
        );
        let mut wire = request.into_bytes();
        wire.extend_from_slice(&payload);
        client.write_all(&wire).await.expect("write");
        let (response_head, extra) = read_head(&mut client).await.expect("read 200");
        assert!(response_head.starts_with("HTTP/1.1 200"));
        assert!(extra.is_empty());
        assert!(
            response_exchange_id(&response_head).is_none(),
            "exchange id must not be returned without opt-in:\n{response_head}"
        );
        let mut ok = [0u8; 2];
        client.read_exact(&mut ok).await.expect("echo");
        assert_eq!(&ok, b"ok");
        drop(client);
        proxy_task.await.expect("proxy task");
        origin_task.await.expect("origin task");
        capture.flush().await;
        let store = Store::open(&store_dir).expect("store");
        let exchange = store.recent(1).expect("recent").remove(0);
        assert_eq!(exchange.protocol, "mqtt");
        assert_eq!(exchange.request_body_bytes, payload.len());
        assert_eq!(exchange.response_body_bytes, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn raw_mqtts_tunnel_records_opaque_exchange_and_byte_counts_without_frames() {
        let raw_client: Vec<u8> = vec![0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0xfc];
        let raw_server: Vec<u8> = vec![0x16, 0x03, 0x03, 0x00, 0x04, 0xde, 0xad, 0xbe, 0xef];
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("origin bind");
        let origin_addr = origin.local_addr().expect("origin addr");
        let client_expected = raw_client.clone();
        let server_reply = raw_server.clone();
        let origin_task = tokio::spawn(async move {
            let (mut socket, _) = origin.accept().await.expect("origin accept");
            let mut got = vec![0u8; client_expected.len()];
            socket.read_exact(&mut got).await.expect("origin read");
            assert_eq!(got, client_expected);
            socket.write_all(&server_reply).await.expect("origin write");
            let mut tail = Vec::new();
            socket.read_to_end(&mut tail).await.expect("origin tail");
            assert!(tail.is_empty(), "unexpected extra bytes after TLS payload");
        });
        let (config, capture, dir, store_dir) =
            mqtt_test_config("tls", crate::ws::FrameLimits::default());
        let session = capture.start_session("raw mqtts").expect("session");
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("proxy bind");
        let proxy_addr = proxy.local_addr().expect("proxy addr");
        let proxy_config = Arc::clone(&config);
        let proxy_task = tokio::spawn(async move {
            let (mut client, peer) = proxy.accept().await.expect("proxy accept");
            let (head, leftover) = read_head(&mut client).await.expect("proxy head");
            assert_eq!(raw_mqtt_tunnel_kind(&head), Some(RawMqttTunnelKind::Tls));
            let (_method, target, _) = parse_request_line(&head).expect("request line");
            handle_raw_tunnel(
                client,
                &target,
                proxy_config.as_ref(),
                peer,
                &leftover,
                RawMqttTunnelKind::Tls,
                true,
            )
            .await
            .expect("raw mqtts tunnel");
        });
        let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
        let request = format!(
            "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Htk-Return-Exchange-Id: 1\r\nX-Htk-Tunnel-Protocol: mqtts\r\n\r\n",
            origin_addr.port(),
            origin_addr.port()
        );
        let mut wire = request.into_bytes();
        wire.extend_from_slice(&raw_client);
        client.write_all(&wire).await.expect("write CONNECT + tls");
        let (response_head, extra) = read_head(&mut client).await.expect("read 200");
        assert!(response_head.starts_with("HTTP/1.1 200"));
        assert!(extra.is_empty());
        let exchange_id = response_exchange_id(&response_head).expect("exchange id");
        let mut got = vec![0u8; raw_server.len()];
        client.read_exact(&mut got).await.expect("read tls reply");
        assert_eq!(got, raw_server);
        drop(client);
        proxy_task.await.expect("proxy task");
        origin_task.await.expect("origin task");
        capture.flush().await;

        let store = Store::open(&store_dir).expect("store");
        let exchange = store
            .exchange(&exchange_id)
            .expect("exchange")
            .expect("row");
        assert_eq!(exchange.protocol, "mqtts");
        assert!(exchange.tls);
        assert_eq!(exchange.method, "MQTT");
        assert_eq!(exchange.status, 101);
        assert_eq!(
            exchange.url,
            format!("mqtts://127.0.0.1:{}/", origin_addr.port())
        );
        assert_eq!(exchange.request_body_bytes, raw_client.len());
        assert_eq!(exchange.response_body_bytes, raw_server.len());
        assert!(exchange
            .request_headers
            .iter()
            .any(|(name, value)| name == "x-htk-mqtt-capture" && value == "opaque-tls"));
        assert!(store
            .ws_frames(&exchange_id, 10)
            .expect("frames")
            .is_empty());
        let stored_session = store.session(&session.id).expect("session").expect("row");
        assert_eq!(stored_session.request_count, 1);
        assert_eq!(
            stored_session.bytes_captured,
            (raw_client.len() + raw_server.len()) as u64
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn raw_mqtt_tunnel_applies_frame_and_exchange_payload_limits() {
        let client_payload = vec![0xab; 300];
        let client_packet = mqtt_test_packet(0x30, &client_payload);
        let server_packet = mqtt_test_packet(0x20, &[0xcd; 90]);
        let client_expected = client_packet.clone();
        let server_reply = server_packet.clone();
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("origin bind");
        let origin_addr = origin.local_addr().expect("origin addr");
        let origin_task = tokio::spawn(async move {
            let (mut socket, _) = origin.accept().await.expect("origin accept");
            let mut got = vec![0u8; client_expected.len()];
            socket.read_exact(&mut got).await.expect("origin read");
            assert_eq!(got, client_expected);
            socket.write_all(&server_reply).await.expect("origin write");
            let _ = socket.read(&mut [0u8; 1]).await;
        });
        let (config, capture, dir, store_dir) =
            mqtt_test_config("limits", crate::ws::FrameLimits::new(8, 12));
        let _session = capture.start_session("limits").expect("session");
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("proxy bind");
        let proxy_addr = proxy.local_addr().expect("proxy addr");
        let proxy_config = Arc::clone(&config);
        let proxy_task = tokio::spawn(async move {
            let (mut client, peer) = proxy.accept().await.expect("proxy accept");
            let (head, leftover) = read_head(&mut client).await.expect("proxy head");
            let (_method, target, _) = parse_request_line(&head).expect("request line");
            handle_raw_tunnel(
                client,
                &target,
                proxy_config.as_ref(),
                peer,
                &leftover,
                RawMqttTunnelKind::Plain,
                true,
            )
            .await
            .expect("raw tunnel");
        });
        let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
        let request = format!(
            "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Htk-Return-Exchange-Id: 1\r\nX-Htk-Tunnel-Protocol: mqtt\r\n\r\n",
            origin_addr.port(),
            origin_addr.port()
        );
        let mut wire = request.into_bytes();
        wire.extend_from_slice(&client_packet);
        client.write_all(&wire).await.expect("write");
        let (response_head, extra) = read_head(&mut client).await.expect("read 200");
        assert!(extra.is_empty());
        let exchange_id = response_exchange_id(&response_head).expect("exchange id");
        let mut got = vec![0u8; server_packet.len()];
        client.read_exact(&mut got).await.expect("read server");
        assert_eq!(got, server_packet);
        drop(client);
        proxy_task.await.expect("proxy task");
        origin_task.await.expect("origin task");
        capture.flush().await;

        let store = Store::open(&store_dir).expect("store");
        let exchange = store
            .exchange(&exchange_id)
            .expect("exchange")
            .expect("row");
        assert_eq!(exchange.request_body_bytes, client_packet.len());
        assert_eq!(exchange.response_body_bytes, server_packet.len());
        let frames = store.ws_frames(&exchange_id, 10).expect("frames");
        assert_eq!(frames.len(), 2, "limits must not drop packet metadata");
        let first = &frames[0];
        assert_eq!(first.length, client_packet.len() as u64);
        assert_eq!(first.preview.len(), 256);
        assert!(first.truncated, "preview exceeds 256 bytes");
        assert!(first.payload_truncated);
        assert_eq!(first.payload_size, 8);
        assert!(first.payload_blob.is_some());
        let second = &frames[1];
        assert_eq!(second.length, server_packet.len() as u64);
        assert!(!second.truncated);
        assert!(second.payload_truncated);
        assert_eq!(second.payload_size, 4, "remaining exchange payload budget");
        assert!(second.payload_blob.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A broken connection used to be polled forever, at full CPU.
    #[test]
    fn a_failed_h2_client_connection_ends() {
        crate::init_crypto();
        let (config, _capture, _dir, _store_dir) =
            mqtt_test_config("h2-failed", crate::ws::FrameLimits::default());
        let (done, ended) = std::sync::mpsc::channel();
        // Its own thread, so that a regression fails instead of hanging.
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("runtime");
            runtime.block_on(async move {
                let (mut client, server) = tokio::io::duplex(64 * 1024);
                client
                    .write_all(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
                    .await
                    .expect("preface");
                // Valid SETTINGS, then one whose length is not a multiple of 6.
                client
                    .write_all(&[0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 1, 4, 0, 0, 0, 0, 0, 0])
                    .await
                    .expect("frames");
                let peer = "127.0.0.1:1".parse().expect("peer");
                let _ = h2_server::serve(server, peer, config, ("h2.test".into(), 443)).await;
                let _ = done.send(());
            });
        });
        ended
            .recv_timeout(Duration::from_secs(10))
            .expect("the connection must end after a fatal error");
    }

    /// A phone app that ignores user CAs keeps working, and one that trusts
    /// HTK on the same phone and host is still decrypted.
    #[tokio::test]
    async fn phone_apps_that_reject_the_ca_are_relayed_unread() {
        crate::init_crypto();
        let (config, capture, dir, store_dir) =
            mqtt_test_config("passthrough", crate::ws::FrameLimits::default());
        let origin_dir = dir.join("origin-ca");
        let origin_ca = Arc::new(Ca::load_or_create(&origin_dir).expect("origin CA"));
        let proxy_ca_file = dir.join("proxy-ca.pem");
        std::fs::write(&proxy_ca_file, config.ca.ca_pem()).expect("proxy CA file");
        capture.start_session("phone").expect("session");

        let origin = TcpListener::bind("127.0.0.1:0").await.expect("origin bind");
        let origin_port = origin.local_addr().expect("origin address").port();
        let acceptor = origin_ca
            .acceptor_for_alpn(Some("127.0.0.1"), &[])
            .expect("acceptor");
        tokio::spawn(async move {
            while let Ok((socket, _)) = origin.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut tls) = acceptor.accept(socket).await {
                        let _ = tls.write_all(b"from the real server").await;
                        let _ = tls.shutdown().await;
                    }
                });
            }
        });
        let proxy = TcpListener::bind("127.0.0.1:0").await.expect("proxy bind");
        let proxy_addr = proxy.local_addr().expect("proxy address");
        tokio::spawn(async move {
            while let Ok((socket, peer)) = proxy.accept().await {
                let config = Arc::clone(&config);
                tokio::spawn(async move { handle(socket, peer, config).await });
            }
        });

        let connect_as = |app: &str, roots: std::path::PathBuf, alpn: Vec<Vec<u8>>, phone: bool| {
            let capture = capture.clone();
            let app = app.to_string();
            async move {
                let mut socket = TcpStream::connect(proxy_addr).await.expect("connect");
                let guard = phone.then(|| {
                    let address = socket.local_addr().expect("client address");
                    capture.tls_passthrough().register_phone(address)
                });
                let request = format!("CONNECT 127.0.0.1:{origin_port} HTTP/1.1\r\n{app}\r\n");
                socket.write_all(request.as_bytes()).await.expect("CONNECT");
                read_head(&mut socket).await.expect("CONNECT reply");
                let roots = crate::ca::load_certificates(&roots).expect("roots");
                let mut tls = crate::ca::client_config_with_extra_roots(&roots).expect("client");
                tls.alpn_protocols = alpn;
                let name = ServerName::try_from("127.0.0.1").expect("name");
                let result = TlsConnector::from(Arc::new(tls))
                    .connect(name, socket)
                    .await;
                // Let the proxy see the alert before the tunnel is forgotten.
                tokio::time::sleep(Duration::from_millis(100)).await;
                result.map(|stream| (stream, guard))
            }
        };
        let connect = |roots, alpn, phone| connect_as("", roots, alpn, phone);
        let own_ca = origin_dir.join("ca.pem");

        // Traffic that is not from a phone is never passed through.
        for _ in 0..2 {
            assert!(connect(own_ca.clone(), vec![], false).await.is_err());
        }
        // The first phone connection is rejected, the next reaches the server.
        assert!(connect(own_ca.clone(), vec![], true).await.is_err());
        let (mut tls, _guard) = connect(own_ca.clone(), vec![], true)
            .await
            .expect("relayed");
        let mut body = Vec::new();
        tls.read_to_end(&mut body).await.expect("relayed body");
        assert_eq!(body, b"from the real server");
        drop(tls);

        // Another app on the same phone trusts HTK and is still decrypted.
        let browser = vec![b"http/1.1".to_vec()];
        assert!(connect(proxy_ca_file.clone(), browser, true).await.is_ok());
        // After the certificate may have been installed, decryption is retried.
        assert!(connect(proxy_ca_file.clone(), vec![], true).await.is_err());
        capture.tls_passthrough().forget_rejections();
        assert!(connect(proxy_ca_file.clone(), vec![], true).await.is_ok());

        // Same TLS stack, different apps: Google's apps look like Chrome.
        let search = "x-htk-app: com.google.search Caf%C3%A9\r\n";
        let chrome = "x-htk-app: com.android.chrome Chrome\r\n";
        assert!(connect_as(search, own_ca, vec![], true).await.is_err());
        assert!(connect_as(chrome, proxy_ca_file, vec![], true)
            .await
            .is_ok());

        tokio::time::sleep(Duration::from_millis(100)).await;
        capture.flush().await;
        let store = Store::open(&store_dir).expect("store");
        let session = store.list_sessions(1).expect("sessions").remove(0);
        let rows = store.session_exchanges(&session.id).expect("rows");
        let mut statuses: Vec<_> = rows
            .iter()
            .filter(|row| row.protocol == "tls")
            .map(|row| row.status)
            .collect();
        statuses.sort_unstable();
        assert_eq!(statuses, [0, 0, 200, 200], "two rejections, two relays");
        let named = rows.iter().any(|row| {
            row.request_headers
                .contains(&(PHONE_APP_HEADER.to_string(), "Café".to_string()))
        });
        assert!(named, "the row says which app refused");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
