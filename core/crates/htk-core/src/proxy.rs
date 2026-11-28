//! Minimal MITM proxy for the Phase 0 spike (S1).
//!
//! Scope: HTTP/1.1, HTTPS via CONNECT + per-host leaf certificates, capture
//! metadata to JSONL. No keep-alive, no WebSocket, no HTTP/2 — those are
//! Phase 1/3 work.

use std::{
    collections::VecDeque,
    io::{ErrorKind, Read},
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use rustls::pki_types::ServerName;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_rustls::TlsConnector;
use tracing::{debug, info, warn};

use crate::{
    ca::{client_config, Ca},
    capture::{CaptureBus, Exchange},
    store::BlobRef,
};

pub struct ProxyConfig {
    pub listen: SocketAddr,
    pub ca: Arc<Ca>,
    pub capture: CaptureBus,
    pub timeout: Duration,
    /// Bodies larger than this are relayed but not stored (0 disables storage).
    pub max_body_bytes: usize,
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
            if let Err(err) = handle(stream, peer, &config).await {
                debug!(%peer, error = %err, "connection closed with error");
            }
        });
    }
}

async fn handle(mut stream: TcpStream, peer: SocketAddr, config: &ProxyConfig) -> Result<()> {
    let _ = stream.set_nodelay(true);
    let (head, leftover) = read_head(&mut stream).await?;
    let (method, target, _version) = parse_request_line(&head)?;

    if method.eq_ignore_ascii_case("CONNECT") {
        let (host, _port) = split_host_port(&target, 443);
        stream
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        stream.flush().await?;

        let acceptor = config.ca.acceptor()?;
        let mut tls = acceptor
            .accept(stream)
            .await
            .context("TLS handshake with client failed")?;

        let (inner_head, inner_leftover) = read_head(&mut tls).await?;
        let (inner_method, inner_target, _) = parse_request_line(&inner_head)?;
        let (path, host, port) = if inner_target.starts_with('/') {
            (inner_target, host, 443u16)
        } else {
            let parsed = parse_absolute(&inner_target)?;
            (parsed.path, parsed.host, parsed.port)
        };

        proxy_once(
            &mut tls,
            incoming::Request {
                method: inner_method,
                head: inner_head,
                leftover: inner_leftover,
                path,
                host,
                port,
                tls: true,
                peer,
            },
            config,
        )
        .await
    } else {
        let parsed = parse_absolute(&target)?;
        proxy_once(
            &mut stream,
            incoming::Request {
                method,
                head,
                leftover,
                path: parsed.path,
                host: parsed.host,
                port: parsed.port,
                tls: parsed.tls,
                peer,
            },
            config,
        )
        .await
    }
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

async fn proxy_once<S>(
    client: &mut S,
    request: incoming::Request,
    config: &ProxyConfig,
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let incoming::Request {
        method,
        head,
        leftover,
        path,
        host,
        port,
        tls,
        peer,
    } = request;

    let headers = parse_headers(&head);
    let started_at = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string();
    let started = Instant::now();
    let url = format_url(&host, port, tls, &path);

    let chunked = header(&headers, "transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    let content_length = header(&headers, "content-length")
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(0);

    let body = if chunked {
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
        body
    };
    let had_body = chunked || content_length > 0;
    let request_body =
        if body.is_empty() || config.max_body_bytes == 0 || body.len() > config.max_body_bytes {
            None
        } else {
            config.capture.put_body(&body)
        };

    let is_upgrade = header(&headers, "upgrade").is_some()
        && header(&headers, "connection")
            .is_some_and(|value| value.to_ascii_lowercase().contains("upgrade"));

    let upstream_request = build_upstream_request(
        &method,
        &path,
        &headers,
        &host,
        port,
        tls,
        if had_body { Some(body.len()) } else { None },
        is_upgrade,
    );

    let meta = ExchangeMeta {
        started_at,
        started,
        method,
        url,
        tls,
        peer,
        headers,
        request_body,
        request_body_len: body.len(),
        is_upgrade,
    };

    if tls {
        let tcp = match tokio::time::timeout(config.timeout, connect_upstream(&host, port)).await {
            Ok(Ok(tcp)) => tcp,
            Ok(Err(err)) => {
                let _ = write_error(client, 502, &format!("HTK2 upstream error: {err}")).await;
                return Err(err);
            }
            Err(_) => {
                let _ = write_error(client, 504, "HTK2 upstream timeout").await;
                bail!("upstream timeout");
            }
        };
        let _ = tcp.set_nodelay(true);
        let connector = TlsConnector::from(Arc::new(client_config()?));
        let name = ServerName::try_from(host.clone())
            .map_err(|_| anyhow!("invalid TLS server name {host}"))?;
        let upstream =
            match tokio::time::timeout(config.timeout, connector.connect(name, tcp)).await {
                Ok(Ok(upstream)) => upstream,
                Ok(Err(err)) => {
                    let message = format!("TLS connect to {host}: {err}");
                    let _ = write_error(client, 502, &message).await;
                    return Err(err.into());
                }
                Err(_) => {
                    let _ = write_error(client, 504, "HTK2 upstream timeout").await;
                    bail!("upstream timeout");
                }
            };
        run_exchange(upstream, client, &upstream_request, &body, meta, config).await
    } else {
        let tcp = match tokio::time::timeout(config.timeout, connect_upstream(&host, port)).await {
            Ok(Ok(tcp)) => tcp,
            Ok(Err(err)) => {
                let _ = write_error(client, 502, &format!("HTK2 upstream error: {err}")).await;
                return Err(err);
            }
            Err(_) => {
                let _ = write_error(client, 504, "HTK2 upstream timeout").await;
                bail!("upstream timeout");
            }
        };
        let _ = tcp.set_nodelay(true);
        run_exchange(tcp, client, &upstream_request, &body, meta, config).await
    }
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
fn decode_content_encoding(body: Vec<u8>, header: Option<&str>) -> Vec<u8> {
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

struct ExchangeMeta {
    started_at: String,
    started: Instant,
    method: String,
    url: String,
    tls: bool,
    peer: SocketAddr,
    headers: Vec<(String, String)>,
    request_body: Option<BlobRef>,
    request_body_len: usize,
    is_upgrade: bool,
}

async fn run_exchange<U, S>(
    mut upstream: U,
    client: &mut S,
    request: &str,
    body: &[u8],
    meta: ExchangeMeta,
    config: &ProxyConfig,
) -> Result<()>
where
    U: AsyncRead + AsyncWrite + Unpin,
    S: AsyncRead + AsyncWrite + Unpin,
{
    let handshake = async {
        upstream.write_all(request.as_bytes()).await?;
        if !body.is_empty() {
            upstream.write_all(body).await?;
        }
        upstream.flush().await?;

        let (head, leftover) = read_head(&mut upstream).await?;
        let (status, headers) = parse_status_line(&head)?;

        client.write_all(head.as_bytes()).await?;
        client.write_all(b"\r\n\r\n").await?;
        if !leftover.is_empty() {
            client.write_all(&leftover).await?;
        }
        client.flush().await?;
        Ok::<_, anyhow::Error>((status, headers, leftover))
    };

    let (status, response_headers, leftover) =
        match tokio::time::timeout(config.timeout, handshake).await {
            Ok(Ok(value)) => value,
            Ok(Err(err)) => {
                warn!(url = %meta.url, error = %err, "upstream failed");
                let _ = write_error(client, 502, &format!("HTK2 upstream error: {err}")).await;
                return Err(err);
            }
            Err(_) => {
                let _ = write_error(client, 504, "HTK2 upstream timeout").await;
                bail!("upstream timeout");
            }
        };

    if meta.is_upgrade && status == 101 {
        record_exchange(&meta, status, &response_headers, 0, None, config);
        info!(url = %meta.url, "websocket upgraded");
        let (sent, received) = tokio::io::copy_bidirectional(client, &mut upstream)
            .await
            .context("websocket tunnel")?;
        info!(url = %meta.url, sent, received, "websocket closed");
        return Ok(());
    }

    let chunked_response = response_headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("transfer-encoding")
            && value.to_ascii_lowercase().contains("chunked")
    });
    let mut accumulator = CaptureAccumulator::new(config.max_body_bytes, chunked_response);
    accumulator.push(&leftover);
    let mut body_bytes = leftover.len();

    let relay = async {
        let mut buffer = vec![0u8; 16 * 1024];
        loop {
            let read = match upstream.read(&mut buffer).await {
                Ok(read) => read,
                Err(err) if err.kind() == ErrorKind::UnexpectedEof => 0,
                Err(err) => return Err(err),
            };
            if read == 0 {
                break;
            }
            client.write_all(&buffer[..read]).await?;
            body_bytes += read;
            accumulator.push(&buffer[..read]);
        }
        client.flush().await?;
        Ok::<_, std::io::Error>(())
    };

    match tokio::time::timeout(config.timeout, relay).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            warn!(url = %meta.url, error = %err, "response relay failed");
            return Err(err.into());
        }
        Err(_) => bail!("upstream timeout"),
    }

    let captured = accumulator.finish();
    let response_body = if captured.is_empty() {
        None
    } else {
        let decoded = decode_content_encoding(
            captured,
            header(&response_headers, "content-encoding").as_deref(),
        );
        config.capture.put_body(&decoded)
    };

    record_exchange(
        &meta,
        status,
        &response_headers,
        body_bytes,
        response_body,
        config,
    );
    Ok(())
}

fn record_exchange(
    meta: &ExchangeMeta,
    status: u16,
    response_headers: &[(String, String)],
    response_body_bytes: usize,
    response_body: Option<BlobRef>,
    config: &ProxyConfig,
) {
    let duration_ms = meta.started.elapsed().as_millis() as u64;
    info!(
        method = %meta.method,
        url = %meta.url,
        status,
        duration_ms,
        "captured"
    );
    config.capture.record(&Exchange {
        id: format!("ex_{duration_ms:x}_{}", meta.started.elapsed().as_nanos()),
        started_at: meta.started_at.clone(),
        duration_ms,
        tls: meta.tls,
        method: meta.method.clone(),
        url: meta.url.clone(),
        status,
        request_headers: redact(&meta.headers),
        response_headers: redact(response_headers),
        request_body_bytes: meta.request_body_len,
        response_body_bytes,
        client: meta.peer.to_string(),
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
        reason = if status == 501 { "Not Implemented" } else if status == 504 { "Gateway Timeout" } else { "Bad Gateway" }
    );
    client.write_all(response.as_bytes()).await?;
    client.flush().await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn build_upstream_request(
    method: &str,
    path: &str,
    headers: &[(String, String)],
    host: &str,
    port: u16,
    tls: bool,
    body_length: Option<usize>,
    upgrade: bool,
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
        if port == default_port {
            out.push_str(&format!("Host: {host}\r\n"));
        } else {
            out.push_str(&format!("Host: {host}:{port}\r\n"));
        }
    }
    if let Some(length) = body_length {
        out.push_str(&format!("Content-Length: {length}\r\n"));
    }
    out.push_str(if upgrade {
        "Connection: Upgrade\r\n\r\n"
    } else {
        "Connection: close\r\n\r\n"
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

async fn read_chunked_body<S>(client: &mut S, mut buffered: VecDeque<u8>) -> Result<Vec<u8>>
where
    S: AsyncRead + Unpin,
{
    let mut body = Vec::new();
    loop {
        let line = read_crlf_line(client, &mut buffered).await?;
        let size_text = line.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .with_context(|| format!("invalid chunk size {size_text:?}"))?;

        if size == 0 {
            // Consume trailers up to the final blank line.
            loop {
                let trailer = read_crlf_line(client, &mut buffered).await?;
                if trailer.trim().is_empty() {
                    break;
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
    Ok(body)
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

fn split_host_port(authority: &str, default_port: u16) -> (String, u16) {
    if let Some((host, port)) = authority.rsplit_once(':') {
        if let Ok(port) = port.parse::<u16>() {
            return (host.trim_matches(['[', ']']).to_string(), port);
        }
    }
    (authority.trim_matches(['[', ']']).to_string(), default_port)
}

fn format_url(host: &str, port: u16, tls: bool, path: &str) -> String {
    let scheme = if tls { "https" } else { "http" };
    let default_port = if tls { 443 } else { 80 };
    if port == default_port {
        format!("{scheme}://{host}{path}")
    } else {
        format!("{scheme}://{host}:{port}{path}")
    }
}

/// Connect with per-address timeouts so a black-holed IPv6 route cannot stall
/// the whole exchange.
async fn connect_upstream(host: &str, port: u16) -> Result<TcpStream> {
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
    let mut last: Option<anyhow::Error> = None;
    for addr in addrs {
        match tokio::time::timeout(Duration::from_secs(3), TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(err)) => last = Some(err.into()),
            Err(_) => last = Some(anyhow!("connect to {addr} timed out")),
        }
    }
    Err(last.unwrap_or_else(|| anyhow!("could not connect to {host}:{port}")))
}

fn header(headers: &[(String, String)], name: &str) -> Option<String> {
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

fn parse_status_line(head: &str) -> Result<(u16, Vec<(String, String)>)> {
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
    async fn decodes_chunked_body_with_extension() {
        let mut input: &[u8] = b"4;ext=1\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n";
        let body = read_chunked_body(&mut input, VecDeque::new())
            .await
            .unwrap();
        assert_eq!(body, b"Wikipedia");
    }

    #[tokio::test]
    async fn decodes_chunked_body_with_trailers() {
        let mut input: &[u8] = b"5\r\nhello\r\n0\r\nX-Checksum: abc\r\n\r\n";
        let body = read_chunked_body(&mut input, VecDeque::new())
            .await
            .unwrap();
        assert_eq!(body, b"hello");
    }

    #[tokio::test]
    async fn decodes_chunked_body_split_across_reads() {
        let mut input: &[u8] = b"l\r\n2\r\nlo\r\n0\r\n\r\n";
        let buffered = VecDeque::from(b"3\r\nhe".to_vec());
        let body = read_chunked_body(&mut input, buffered).await.unwrap();
        assert_eq!(body, b"hello");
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
}
