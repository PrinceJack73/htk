//! Minimal MITM proxy for the Phase 0 spike (S1).
//!
//! Scope: HTTP/1.1, HTTPS via CONNECT + per-host leaf certificates, capture
//! metadata to JSONL. No keep-alive, no WebSocket, no HTTP/2 — those are
//! Phase 1/3 work.

use std::{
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
    capture::{CaptureSink, Exchange},
};

pub struct ProxyConfig {
    pub listen: SocketAddr,
    pub ca: Arc<Ca>,
    pub capture: CaptureSink,
    pub timeout: Duration,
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

    if header(&headers, "transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
    {
        return write_error(
            client,
            501,
            "chunked request bodies are not supported by this spike",
        )
        .await;
    }

    let content_length = header(&headers, "content-length")
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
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

    let upstream_request = build_upstream_request(&method, &path, &headers, &host, port, tls);

    let outcome = tokio::time::timeout(config.timeout, async {
        let tcp = connect_upstream(&host, port).await?;
        let _ = tcp.set_nodelay(true);

        if tls {
            let connector = TlsConnector::from(Arc::new(client_config()?));
            let name = ServerName::try_from(host.clone())
                .map_err(|_| anyhow!("invalid TLS server name {host}"))?;
            let mut upstream = connector
                .connect(name, tcp)
                .await
                .with_context(|| format!("TLS connect to {host}"))?;
            exchange(&mut upstream, upstream_request.as_bytes(), &body, client).await
        } else {
            let mut upstream = tcp;
            exchange(&mut upstream, upstream_request.as_bytes(), &body, client).await
        }
    })
    .await;

    let (status, response_headers, response_body_bytes) = match outcome {
        Ok(Ok(result)) => result,
        Ok(Err(err)) => {
            warn!(%url, error = %err, "upstream failed");
            let _ = write_error(client, 502, &format!("HTK2 upstream error: {err}")).await;
            return Err(err);
        }
        Err(_) => {
            let _ = write_error(client, 504, "HTK2 upstream timeout").await;
            bail!("upstream timeout");
        }
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    info!(%method, %url, status, duration_ms, "captured");

    config.capture.record(&Exchange {
        id: format!("ex_{duration_ms:x}_{}", started.elapsed().as_nanos()),
        started_at,
        duration_ms,
        tls,
        method,
        url,
        status,
        request_headers: headers,
        response_headers,
        request_body_bytes: body.len(),
        response_body_bytes,
        client: peer.to_string(),
    });

    Ok(())
}

async fn exchange<U, S>(
    upstream: &mut U,
    request: &[u8],
    body: &[u8],
    client: &mut S,
) -> Result<(u16, Vec<(String, String)>, usize)>
where
    U: AsyncRead + AsyncWrite + Unpin,
    S: AsyncRead + AsyncWrite + Unpin,
{
    upstream.write_all(request).await?;
    if !body.is_empty() {
        upstream.write_all(body).await?;
    }
    upstream.flush().await?;

    let (head, leftover) = read_head(upstream).await?;
    let (status, headers) = parse_status_line(&head)?;

    client.write_all(head.as_bytes()).await?;
    client.write_all(b"\r\n\r\n").await?;
    let mut body_bytes = 0usize;
    if !leftover.is_empty() {
        client.write_all(&leftover).await?;
        body_bytes += leftover.len();
    }

    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let n = upstream.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        client.write_all(&buf[..n]).await?;
        body_bytes += n;
    }
    client.flush().await?;

    Ok((status, headers, body_bytes))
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

fn build_upstream_request(
    method: &str,
    path: &str,
    headers: &[(String, String)],
    host: &str,
    port: u16,
    tls: bool,
) -> String {
    let mut out = format!("{method} {path} HTTP/1.1\r\n");
    let mut has_host = false;
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "proxy-connection" | "connection" | "keep-alive" | "te" | "upgrade"
        ) {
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
    out.push_str("Connection: close\r\n\r\n");
    out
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
