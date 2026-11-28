//! Replay a stored exchange directly against its origin.
//!
//! Replays deliberately bypass the proxy: plain TCP for `http`, rustls (via
//! [`crate::ca::client_config`]) for `https`. The request is rebuilt from the
//! stored metadata and body blob, HTTP/1.1 only, with `Connection: close`, and
//! the response is read to EOF before it is returned.

use std::{
    io::ErrorKind,
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use rustls::pki_types::ServerName;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
};
use tokio_rustls::TlsConnector;

use crate::{ca::client_config, capture::Exchange, proxy::read_head, store::Store};

/// Headers that describe a single hop and must never be replayed verbatim.
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "proxy-connection",
    "keep-alive",
    "te",
    "upgrade",
    "transfer-encoding",
    "content-length",
    // Recomputed from the URL and body.
    "host",
];

/// Optional edits applied to the stored request before it is sent.
#[derive(Debug, Clone, Default)]
pub struct ReplayOverrides {
    /// Replaces a header with the same (case-insensitive) name, else appends.
    pub headers: Vec<(String, String)>,
    /// Drops stored headers with these (case-insensitive) names before
    /// `headers` is applied.
    pub remove_headers: Vec<String>,
    /// Replaces the stored request body when present.
    pub body: Option<Vec<u8>>,
}

/// A replay that reached the origin and read the complete response.
#[derive(Debug, Clone)]
pub struct ReplayOutcome {
    /// Metadata of the original exchange.
    pub exchange: Exchange,
    /// Request body that was actually sent.
    pub request_body: Vec<u8>,
    /// Request headers that were actually sent (hop-by-hop removed,
    /// overrides applied).
    pub request_headers: Vec<(String, String)>,
    /// Status, headers and (de-chunked) body returned by the origin.
    pub response: ReplayResponse,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub duration_ms: u64,
}

/// Replay exchange `exchange_id`. Returns `Ok(None)` when the store has no
/// such exchange.
pub async fn replay(
    store: &Store,
    exchange_id: &str,
    overrides: &ReplayOverrides,
    timeout: Duration,
) -> Result<Option<ReplayOutcome>> {
    let Some(exchange) = store.exchange(exchange_id)? else {
        return Ok(None);
    };

    let request_body = match &overrides.body {
        Some(body) => body.clone(),
        None => match &exchange.request_body {
            Some(blob) => store
                .get_blob(&blob.id)?
                .with_context(|| format!("stored request body {} is missing", blob.id))?,
            None => Vec::new(),
        },
    };

    let spec = ReplaySpec::build(&exchange, overrides, request_body.clone())?;
    let request_headers = spec.headers.clone();
    let response = spec.send(timeout).await?;
    Ok(Some(ReplayOutcome {
        exchange,
        request_body,
        request_headers,
        response,
    }))
}

struct ReplaySpec {
    method: String,
    host: String,
    port: u16,
    tls: bool,
    /// Origin-form target, e.g. `/a?b=1`.
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl ReplaySpec {
    fn build(exchange: &Exchange, overrides: &ReplayOverrides, body: Vec<u8>) -> Result<Self> {
        let (tls, host, port, path) = split_url(&exchange.url)?;

        let mut headers = exchange.request_headers.clone();
        for name in &overrides.remove_headers {
            headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
        }
        for (name, value) in &overrides.headers {
            headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
            headers.push((name.clone(), value.clone()));
        }
        headers.retain(|(name, _)| !HOP_BY_HOP.iter().any(|hop| name.eq_ignore_ascii_case(hop)));

        Ok(Self {
            method: exchange.method.clone(),
            host,
            port,
            tls,
            path,
            headers,
            body,
        })
    }

    async fn send(self, timeout: Duration) -> Result<ReplayResponse> {
        tokio::time::timeout(timeout, async {
            let tcp = connect(&self.host, self.port).await?;
            let _ = tcp.set_nodelay(true);

            if self.tls {
                // Replay writes HTTP/1.1 by hand, so never negotiate h2 here.
                let mut tls_config = client_config()?;
                tls_config.alpn_protocols = vec![b"http/1.1".to_vec()];
                let connector = TlsConnector::from(Arc::new(tls_config));
                let name = ServerName::try_from(self.host.clone())
                    .map_err(|_| anyhow!("invalid TLS server name {}", self.host))?;
                let mut stream = connector
                    .connect(name, tcp)
                    .await
                    .with_context(|| format!("TLS connect to {}", self.host))?;
                send_over(&mut stream, &self).await
            } else {
                let mut stream = tcp;
                send_over(&mut stream, &self).await
            }
        })
        .await
        .map_err(|_| anyhow!("replay timed out after {}s", timeout.as_secs()))?
    }
}

async fn send_over<S>(stream: &mut S, spec: &ReplaySpec) -> Result<ReplayResponse>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let started = Instant::now();

    stream
        .write_all(build_request(spec).as_bytes())
        .await
        .context("write replay request")?;
    if !spec.body.is_empty() {
        stream
            .write_all(&spec.body)
            .await
            .context("write replay body")?;
    }
    stream.flush().await?;

    let (head, leftover) = read_head(stream).await?;
    let (status, headers) = parse_head(&head)?;

    let mut raw = leftover;
    let mut chunk = vec![0u8; 16 * 1024];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&chunk[..n]),
            // Many TLS origins close without close_notify; that is EOF here.
            Err(error) if error.kind() == ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error).context("read replay response"),
        }
    }

    let body = response_body(&headers, raw, spec.method.eq_ignore_ascii_case("HEAD"))?;
    Ok(ReplayResponse {
        status,
        headers,
        body,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

fn build_request(spec: &ReplaySpec) -> String {
    let default_port = if spec.tls { 443 } else { 80 };
    let mut out = format!("{} {} HTTP/1.1\r\n", spec.method, spec.path);
    if spec.port == default_port {
        out.push_str(&format!("Host: {}\r\n", spec.host));
    } else {
        out.push_str(&format!("Host: {}:{}\r\n", spec.host, spec.port));
    }
    for (name, value) in &spec.headers {
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    let body_method = matches!(
        spec.method.to_ascii_uppercase().as_str(),
        "POST" | "PUT" | "PATCH"
    );
    if !spec.body.is_empty() || body_method {
        out.push_str(&format!("Content-Length: {}\r\n", spec.body.len()));
    }
    out.push_str("Connection: close\r\n\r\n");
    out
}

fn split_url(url: &str) -> Result<(bool, String, u16, String)> {
    let (tls, rest) = if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else {
        bail!("cannot replay unsupported URL {url:?} (expected http or https)");
    };

    let (authority, path) = match rest.find(['/', '?']) {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let (host, port) = split_host_port(authority, if tls { 443 } else { 80 });
    if host.is_empty() {
        bail!("cannot replay URL without a host: {url:?}");
    }
    let path = if path.starts_with('?') {
        format!("/{path}")
    } else {
        path.to_string()
    };
    Ok((tls, host, port, path))
}

fn split_host_port(authority: &str, default_port: u16) -> (String, u16) {
    if let Some((host, port)) = authority.rsplit_once(':') {
        if let Ok(port) = port.parse::<u16>() {
            return (host.trim_matches(['[', ']']).to_string(), port);
        }
    }
    (authority.trim_matches(['[', ']']).to_string(), default_port)
}

fn parse_head(head: &str) -> Result<(u16, Vec<(String, String)>)> {
    let status_line = head
        .lines()
        .next()
        .ok_or_else(|| anyhow!("empty replay response"))?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| anyhow!("malformed status line {status_line:?}"))?
        .parse::<u16>()
        .with_context(|| format!("malformed status code in {status_line:?}"))?;
    let headers = head
        .lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .collect();
    Ok((status, headers))
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

fn response_body(headers: &[(String, String)], raw: Vec<u8>, head_only: bool) -> Result<Vec<u8>> {
    if head_only {
        return Ok(Vec::new());
    }
    let chunked = header(headers, "transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    if chunked {
        return decode_chunked(&raw);
    }
    if let Some(length) = header(headers, "content-length").and_then(|value| value.parse().ok()) {
        let mut raw = raw;
        raw.truncate(length);
        return Ok(raw);
    }
    Ok(raw)
}

/// Join the payload chunks of a chunked response; trailers are ignored.
fn decode_chunked(raw: &[u8]) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    let mut cursor = 0usize;
    loop {
        let line_end = raw[cursor..]
            .windows(2)
            .position(|window| window == b"\r\n")
            .ok_or_else(|| anyhow!("chunked replay response: missing size line"))?
            + cursor;
        let size_text =
            std::str::from_utf8(&raw[cursor..line_end]).context("chunk size is not utf-8")?;
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)
            .with_context(|| format!("invalid chunk size {size_text:?}"))?;
        cursor = line_end + 2;
        if size == 0 {
            return Ok(body);
        }
        let end = cursor
            .checked_add(size)
            .filter(|end| *end <= raw.len())
            .ok_or_else(|| anyhow!("chunked replay response: truncated chunk"))?;
        body.extend_from_slice(&raw[cursor..end]);
        cursor = end + 2;
    }
}

/// Resolve and connect, preferring IPv4 so a broken IPv6 route cannot stall
/// the whole replay.
async fn connect(host: &str, port: u16) -> Result<TcpStream> {
    let mut addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .with_context(|| format!("resolve {host}"))?
        .collect();
    addrs.sort_by_key(|addr| !addr.is_ipv4());
    if addrs.is_empty() {
        bail!("no addresses for {host}");
    }

    let mut last: Option<anyhow::Error> = None;
    for addr in addrs {
        match tokio::time::timeout(Duration::from_secs(3), TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(error)) => last = Some(error.into()),
            Err(_) => last = Some(anyhow!("connect to {addr} timed out")),
        }
    }
    Err(last.unwrap_or_else(|| anyhow!("could not connect to {host}:{port}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::Exchange;
    use crate::store::BlobRef;
    use tokio::net::TcpListener;

    fn temp_store(name: &str) -> Store {
        let dir = std::env::temp_dir().join(format!(
            "htk-replay-{}-{name}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        Store::open(&dir).expect("store")
    }

    fn exchange(url: &str) -> Exchange {
        Exchange {
            id: "ex_replay".to_string(),
            started_at: "2026-01-01T00:00:00.000+00:00".to_string(),
            duration_ms: 12,
            tls: url.starts_with("https"),
            method: "POST".to_string(),
            url: url.to_string(),
            status: 200,
            protocol: "http/1.1".to_string(),
            trailers: Vec::new(),
            request_trailers: Vec::new(),
            request_headers: vec![
                ("Host".to_string(), "stale.example".to_string()),
                ("Connection".to_string(), "keep-alive".to_string()),
                ("Accept".to_string(), "*/*".to_string()),
                ("X-Seed".to_string(), "original".to_string()),
                ("Content-Length".to_string(), "999".to_string()),
            ],
            response_headers: vec![("Content-Type".to_string(), "text/plain".to_string())],
            request_body_bytes: 4,
            response_body_bytes: 0,
            client: "127.0.0.1:5000".to_string(),
            session_id: None,
            request_body: None,
            response_body: None,
        }
    }

    #[tokio::test]
    async fn replays_a_stored_exchange_against_a_local_origin() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        let origin = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let (head, leftover) = read_head(&mut stream).await.expect("head");
            let length = header(
                &head
                    .lines()
                    .skip(1)
                    .filter_map(|line| line.split_once(':'))
                    .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
                    .collect::<Vec<_>>(),
                "content-length",
            )
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(0);
            let mut body = leftover;
            while body.len() < length {
                let mut rest = vec![0u8; length - body.len()];
                stream.read_exact(&mut rest).await.expect("body");
                body.extend_from_slice(&rest);
            }

            stream
                .write_all(
                    b"HTTP/1.1 201 Created\r\nContent-Type: text/plain\r\n\
                      Content-Length: 5\r\nConnection: close\r\n\r\nhello",
                )
                .await
                .expect("response");
            stream.shutdown().await.expect("shutdown");
            (head, String::from_utf8_lossy(&body).into_owned())
        });

        let store = temp_store("local");
        let seed = store.put_blob(b"seed").expect("seed blob");
        let mut ex = exchange(&format!("http://{addr}/hello?x=1"));
        ex.request_body = Some(BlobRef {
            id: seed.id,
            size: seed.size,
            compression: seed.compression,
        });
        store.insert(&ex).expect("insert");

        let overrides = ReplayOverrides {
            headers: vec![("X-Seed".to_string(), "overridden".to_string())],
            remove_headers: vec!["Accept".to_string()],
            body: Some(b"replay".to_vec()),
        };
        let outcome = replay(&store, "ex_replay", &overrides, Duration::from_secs(5))
            .await
            .expect("replay")
            .expect("exchange exists");

        assert_eq!(outcome.response.status, 201);
        assert_eq!(outcome.response.body, b"hello");
        assert_eq!(outcome.request_body, b"replay");

        let (head, sent_body) = origin.await.expect("origin");
        let lower = head.to_ascii_lowercase();
        assert!(lower.starts_with("post /hello?x=1 http/1.1\r\n"));
        assert!(lower.contains(&format!("host: {addr}\r\n")));
        assert!(!lower.contains("stale.example"));
        assert!(lower.contains("x-seed: overridden"));
        assert_eq!(lower.matches("x-seed:").count(), 1);
        assert!(!lower.contains("accept:"));
        assert!(outcome
            .request_headers
            .iter()
            .any(|(name, value)| name == "X-Seed" && value == "overridden"));
        assert!(lower.contains("content-length: 6"));
        assert!(lower.contains("connection: close"));
        assert_eq!(sent_body, "replay");
    }

    #[tokio::test]
    async fn unknown_exchange_is_not_found() {
        let store = temp_store("missing");
        let outcome = replay(
            &store,
            "ex_missing",
            &ReplayOverrides::default(),
            Duration::from_secs(1),
        )
        .await
        .expect("replay");
        assert!(outcome.is_none());
    }
}
