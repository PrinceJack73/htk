//! Replay a stored exchange directly against its origin.
//!
//! Replays deliberately bypass the proxy: plain TCP for `http`, rustls (via
//! [`crate::ca::client_config`]) for `https`. The request is rebuilt from the
//! stored metadata and body blob, HTTP/1.1 only, with `Connection: close`, and
//! the response is read to EOF before it is returned.
//!
//! Redirects (301/302/303/307/308) are followed up to [`MAX_REDIRECTS`] hops.
//! Relative `Location` values are resolved against the current URL. 303 (and
//! 301/302 for POST) switches the method to GET and drops the body plus every
//! entity header; 307/308 preserve method, body and trailers. Cross-origin
//! redirects are **allowed**: the stored headers (including any captured
//! `Authorization`/`Cookie`) are sent to the new origin, which is the same
//! trust model as a browser following a capture through a proxy. A redirect
//! that resolves to an unusable or non-HTTP URL stops and is returned as the
//! final response.
//!
//! Stored request trailers are replayed by default. HTTP/1.1 cannot carry
//! trailers with `Content-Length`, so a request with trailers is framed as
//! `Transfer-Encoding: chunked` with a trailer block. Response trailers from a
//! chunked origin (for example `grpc-status`) are parsed and returned on
//! [`ReplayResponse::trailers`] and the recorded exchange. HTTP/2 is not used
//! by replay (the TLS connector offers only `http/1.1`).

use std::{
    io::ErrorKind,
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
    /// Replaces the stored request method when present.
    pub method: Option<String>,
    /// Replaces the stored request URL when present.
    pub url: Option<String>,
    /// Replaces a header with the same (case-insensitive) name, else appends.
    pub headers: Vec<(String, String)>,
    /// Drops stored headers with these (case-insensitive) names before
    /// `headers` is applied.
    pub remove_headers: Vec<String>,
    /// Replaces the stored request body when present.
    pub body: Option<Vec<u8>>,
}

/// How many redirect hops a replay will follow before giving up.
pub const MAX_REDIRECTS: usize = 5;

/// One followed redirect, for callers that want to explain where the replay
/// went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayRedirect {
    pub status: u16,
    pub from: String,
    pub to: String,
}

/// A replay that reached the origin and read the complete response.
#[derive(Debug, Clone)]
pub struct ReplayOutcome {
    /// Metadata of the original exchange.
    pub exchange: Exchange,
    /// Request method of the final hop (303 can turn POST into GET).
    pub request_method: String,
    /// URL of the final hop, after any redirects.
    pub request_url: String,
    /// Request body that was actually sent in the final hop.
    pub request_body: Vec<u8>,
    /// Request headers that were actually sent in the final hop (hop-by-hop
    /// removed, overrides applied).
    pub request_headers: Vec<(String, String)>,
    /// Request trailers sent after the final hop's body.
    pub request_trailers: Vec<(String, String)>,
    /// Status, headers and (de-chunked) body returned by the origin.
    pub response: ReplayResponse,
    /// Redirects followed, in order.
    pub redirects: Vec<ReplayRedirect>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Trailers received after a chunked response body (gRPC status etc.).
    pub trailers: Vec<(String, String)>,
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

    let state = ReplayState::build(&exchange, overrides, request_body)?;
    let started = Instant::now();
    let (response, redirects, state) = tokio::time::timeout(timeout, follow_redirects(state))
        .await
        .map_err(|_| anyhow!("replay timed out after {}s", timeout.as_secs()))??;

    let mut response = response;
    response.duration_ms = started.elapsed().as_millis() as u64;

    Ok(Some(ReplayOutcome {
        exchange,
        request_method: state.method,
        request_url: state.url,
        request_body: state.body,
        request_headers: state.headers,
        request_trailers: state.trailers,
        response,
        redirects,
    }))
}

/// The evolving request across redirects: method, URL, headers, body and
/// trailers. Hop-by-hop headers are stripped once when the state is built.
struct ReplayState {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    trailers: Vec<(String, String)>,
}

impl ReplayState {
    fn build(exchange: &Exchange, overrides: &ReplayOverrides, body: Vec<u8>) -> Result<Self> {
        let method = match overrides
            .method
            .as_deref()
            .map(str::trim)
            .filter(|method| !method.is_empty())
        {
            Some(method) => {
                if !method.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric()
                        || b"!#$%&'*+-.^_`|~".contains(&byte)
                }) {
                    bail!("invalid HTTP method {method:?}");
                }
                method.to_ascii_uppercase()
            }
            None => exchange.method.clone(),
        };
        let url = overrides
            .url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .unwrap_or(&exchange.url)
            .to_string();
        // Validate the URL before any network work.
        split_url(&url)?;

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
            method,
            url,
            headers,
            body,
            trailers: exchange.request_trailers.clone(),
        })
    }

    /// Apply one redirect response: resolve the location, then rewrite the
    /// method/body for the standard browser rules. Returns `None` when the
    /// target cannot be used, in which case the redirect response is final.
    fn follow(&mut self, status: u16, location: &str) -> Option<ReplayRedirect> {
        let next = resolve_location(&self.url, location)?;
        // Only http(s) can be replayed.
        split_url(&next).ok()?;

        let method = self.method.to_ascii_uppercase();
        let switch_to_get = (status == 303 && method != "HEAD")
            || (matches!(status, 301 | 302) && method == "POST");
        if switch_to_get {
            self.method = "GET".to_string();
            self.body.clear();
            self.trailers.clear();
            // Entity headers describe a body that is no longer sent.
            self.headers.retain(|(name, _)| {
                let name = name.to_ascii_lowercase();
                !name.starts_with("content-") && name != "trailer" && name != "expect"
            });
        }

        let redirect = ReplayRedirect {
            status,
            from: self.url.clone(),
            to: next.clone(),
        };
        self.url = next;
        Some(redirect)
    }

    fn spec(&self) -> Result<ReplaySpec> {
        let (tls, host, port, path) = split_url(&self.url)?;
        Ok(ReplaySpec {
            method: self.method.clone(),
            host,
            port,
            tls,
            path,
            headers: self.headers.clone(),
            body: self.body.clone(),
            trailers: self.trailers.clone(),
        })
    }
}

/// Send `state` and follow redirects until the cap or a non-redirect
/// response. The returned state is the final hop (URL/method/body/headers
/// actually sent).
async fn follow_redirects(
    mut state: ReplayState,
) -> Result<(ReplayResponse, Vec<ReplayRedirect>, ReplayState)> {
    let mut redirects = Vec::new();
    loop {
        let response = state.spec()?.send().await?;

        let Some(location) = redirect_location(&response) else {
            return Ok((response, redirects, state));
        };
        if redirects.len() >= MAX_REDIRECTS {
            bail!(
                "replay exceeded {MAX_REDIRECTS} redirects (last {} -> {})",
                state.url,
                location
            );
        }
        let Some(redirect) = state.follow(response.status, location) else {
            // Unresolvable or non-HTTP target: surface the redirect as-is.
            return Ok((response, redirects, state));
        };
        redirects.push(redirect);
    }
}

fn redirect_location(response: &ReplayResponse) -> Option<&str> {
    matches!(response.status, 301 | 302 | 303 | 307 | 308)
        .then(|| header(&response.headers, "location"))
        .flatten()
        .map(str::trim)
        .filter(|location| !location.is_empty())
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
    trailers: Vec<(String, String)>,
}

impl ReplaySpec {
    async fn send(self) -> Result<ReplayResponse> {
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
    write_body(stream, spec).await?;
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

    let (body, trailers) = response_body(&headers, raw, spec.method.eq_ignore_ascii_case("HEAD"))?;
    Ok(ReplayResponse {
        status,
        headers,
        body,
        trailers,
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
    if spec.trailers.is_empty() {
        let body_method = matches!(
            spec.method.to_ascii_uppercase().as_str(),
            "POST" | "PUT" | "PATCH"
        );
        if !spec.body.is_empty() || body_method {
            out.push_str(&format!("Content-Length: {}\r\n", spec.body.len()));
        }
    } else {
        // Trailers need chunked framing; Content-Length is removed above as a
        // hop-by-hop header, so one is never sent alongside this.
        out.push_str("Transfer-Encoding: chunked\r\n");
    }
    out.push_str("Connection: close\r\n\r\n");
    out
}

/// Write the body, then (when present) HTTP/1.1 chunked trailers.
async fn write_body<S>(stream: &mut S, spec: &ReplaySpec) -> Result<()>
where
    S: AsyncWrite + Unpin,
{
    if spec.trailers.is_empty() {
        if !spec.body.is_empty() {
            stream
                .write_all(&spec.body)
                .await
                .context("write replay body")?;
        }
        return Ok(());
    }

    if !spec.body.is_empty() {
        stream
            .write_all(format!("{:x}\r\n", spec.body.len()).as_bytes())
            .await
            .context("write replay chunk size")?;
        stream
            .write_all(&spec.body)
            .await
            .context("write replay body")?;
        stream
            .write_all(b"\r\n")
            .await
            .context("write replay chunk terminator")?;
    }
    stream
        .write_all(b"0\r\n")
        .await
        .context("write replay last chunk")?;
    for (name, value) in &spec.trailers {
        // A trailer value cannot contain a newline; stored values come from a
        // parsed HTTP message, but guard anyway.
        if name.is_empty() || name.contains(['\r', '\n']) || value.contains(['\r', '\n']) {
            continue;
        }
        stream
            .write_all(format!("{name}: {value}\r\n").as_bytes())
            .await
            .context("write replay trailer")?;
    }
    stream
        .write_all(b"\r\n")
        .await
        .context("write replay trailer terminator")?;
    Ok(())
}

/// Resolve a `Location` value against the URL that produced it.
///
/// Handles absolute URLs, scheme-relative (`//host/x`), absolute paths,
/// query-only references and relative paths with `.`/`..` segments. Returns
/// `None` for an empty reference; a non-HTTP absolute URL is returned as-is
/// and rejected by [`split_url`] when the caller tries to use it.
pub(crate) fn resolve_location(base: &str, location: &str) -> Option<String> {
    let base = base.split('#').next().unwrap_or(base);
    let location = location.trim();
    if location.is_empty() {
        return None;
    }
    let location = location.split('#').next().unwrap_or(location);
    if location.is_empty() {
        return None;
    }

    let (scheme, rest) = base.split_once("://")?;
    if location.starts_with("//") {
        return Some(format!("{scheme}:{location}"));
    }
    if has_scheme(location) {
        return Some(location.to_string());
    }

    let origin_end = rest.find(['/', '?']).unwrap_or(rest.len());
    let origin = &rest[..origin_end];
    if location.starts_with('/') {
        return Some(format!("{scheme}://{origin}{location}"));
    }
    if location.starts_with('?') {
        let path = rest[origin_end..].split('?').next().unwrap_or("");
        let path = if path.is_empty() { "/" } else { path };
        return Some(format!("{scheme}://{origin}{path}{location}"));
    }

    let base_path = rest[origin_end..].split('?').next().unwrap_or("");
    let base_path = if base_path.is_empty() { "/" } else { base_path };
    let directory = base_path
        .rfind('/')
        .map_or("/", |index| &base_path[..=index]);
    Some(format!(
        "{scheme}://{origin}{}",
        normalize_path(&format!("{directory}{location}"))
    ))
}

/// True when `value` starts with a URI scheme (`https:`, `mailto:`), which
/// must not be treated as a relative path.
fn has_scheme(value: &str) -> bool {
    let Some((scheme, _)) = value.split_once(':') else {
        return false;
    };
    !scheme.is_empty()
        && scheme
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "+-.".contains(character))
        && scheme
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_alphabetic())
}

/// Remove `.` and `..` segments from a path, preserving a trailing slash and
/// any query string.
fn normalize_path(path: &str) -> String {
    let (path, query) = match path.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (path, None),
    };

    let trailing_slash =
        path.ends_with('/') || path.ends_with("/.") || path.ends_with("/..") || path.is_empty();
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            segment => segments.push(segment),
        }
    }

    let mut out = String::from("/");
    out.push_str(&segments.join("/"));
    if trailing_slash && !out.ends_with('/') {
        out.push('/');
    }
    if let Some(query) = query {
        out.push('?');
        out.push_str(query);
    }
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
    // Fragments are client-side only and must never reach the request target.
    let rest = rest.split('#').next().unwrap_or(rest);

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

/// A de-chunked body plus the trailers that followed the final chunk.
type DecodedBody = (Vec<u8>, Vec<(String, String)>);

fn response_body(
    headers: &[(String, String)],
    raw: Vec<u8>,
    head_only: bool,
) -> Result<DecodedBody> {
    if head_only {
        return Ok((Vec::new(), Vec::new()));
    }
    let chunked = header(headers, "transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    if chunked {
        return decode_chunked(&raw);
    }
    if let Some(length) = header(headers, "content-length").and_then(|value| value.parse().ok()) {
        let mut raw = raw;
        raw.truncate(length);
        return Ok((raw, Vec::new()));
    }
    Ok((raw, Vec::new()))
}

/// Join the payload chunks of a chunked response and parse the trailer block
/// after the last chunk.
fn decode_chunked(raw: &[u8]) -> Result<DecodedBody> {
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
            return Ok((body, parse_trailers(raw, cursor)));
        }
        let end = cursor
            .checked_add(size)
            .filter(|end| *end <= raw.len())
            .ok_or_else(|| anyhow!("chunked replay response: truncated chunk"))?;
        body.extend_from_slice(&raw[cursor..end]);
        cursor = end + 2;
    }
}

/// Read `name: value` lines up to the blank line that ends the trailer block.
/// A truncated or malformed block yields whatever parsed cleanly.
fn parse_trailers(raw: &[u8], mut cursor: usize) -> Vec<(String, String)> {
    let mut trailers = Vec::new();
    while cursor < raw.len() {
        let line_end = raw[cursor..]
            .windows(2)
            .position(|window| window == b"\r\n")
            .map(|position| position + cursor);
        let Some(line_end) = line_end else {
            break;
        };
        let line = String::from_utf8_lossy(&raw[cursor..line_end]);
        cursor = line_end + 2;
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            trailers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }
    trailers
}

/// Resolve and connect, preferring IPv4 so a broken IPv6 route cannot stall
/// the whole replay.
async fn connect(host: &str, port: u16) -> Result<TcpStream> {
    let addrs = crate::proxy::resolve_addresses(host, port).await?;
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
            parent_exchange_id: None,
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
            ..ReplayOverrides::default()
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
    async fn overrides_method_and_url() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let (head, _) = read_head(&mut stream).await.expect("head");
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                )
                .await
                .expect("response");
            head
        });

        let store = temp_store("override-method-url");
        let ex = exchange("http://127.0.0.1:1/old");
        store.insert(&ex).expect("insert");
        let overrides = ReplayOverrides {
            method: Some("get".to_string()),
            url: Some(format!("http://{addr}/new?q=1")),
            ..ReplayOverrides::default()
        };
        let outcome = replay(&store, "ex_replay", &overrides, Duration::from_secs(5))
            .await
            .expect("replay")
            .expect("exchange exists");
        assert_eq!(outcome.request_method, "GET");
        assert_eq!(outcome.request_url, format!("http://{addr}/new?q=1"));
        assert_eq!(outcome.response.status, 200);

        let head = origin.await.expect("origin");
        let lower = head.to_ascii_lowercase();
        assert!(lower.starts_with("get /new?q=1 http/1.1\r\n"));
        assert!(lower.contains(&format!("host: {addr}\r\n")));
        assert!(!lower.contains("stale.example"));
    }

    #[derive(Debug)]
    struct OriginRequest {
        head: String,
        body: Vec<u8>,
        trailers: Vec<(String, String)>,
    }

    impl OriginRequest {
        fn method(&self) -> &str {
            self.head.split_whitespace().next().unwrap_or_default()
        }

        fn path(&self) -> &str {
            self.head.split_whitespace().nth(1).unwrap_or_default()
        }

        fn header(&self, name: &str) -> Option<&str> {
            self.head
                .lines()
                .skip(1)
                .filter_map(|line| line.split_once(':'))
                .find(|(key, _)| key.trim().eq_ignore_ascii_case(name))
                .map(|(_, value)| value.trim())
        }
    }

    async fn read_some(stream: &mut TcpStream, buffer: &mut Vec<u8>) {
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await.expect("read request body");
        assert!(read > 0, "origin saw EOF mid-request");
        buffer.extend_from_slice(&chunk[..read]);
    }

    async fn read_line(stream: &mut TcpStream, buffer: &mut Vec<u8>, cursor: &mut usize) -> String {
        loop {
            if let Some(position) = buffer[*cursor..]
                .windows(2)
                .position(|window| window == b"\r\n")
            {
                let line =
                    String::from_utf8_lossy(&buffer[*cursor..*cursor + position]).into_owned();
                *cursor += position + 2;
                return line;
            }
            read_some(stream, buffer).await;
        }
    }

    async fn take_bytes(
        stream: &mut TcpStream,
        buffer: &mut Vec<u8>,
        cursor: &mut usize,
        length: usize,
    ) -> Vec<u8> {
        while buffer.len() < *cursor + length {
            read_some(stream, buffer).await;
        }
        let bytes = buffer[*cursor..*cursor + length].to_vec();
        *cursor += length;
        bytes
    }

    async fn read_chunked(
        stream: &mut TcpStream,
        buffer: &mut Vec<u8>,
    ) -> (Vec<u8>, Vec<(String, String)>) {
        let mut cursor = 0usize;
        let mut body = Vec::new();
        loop {
            let line = read_line(stream, buffer, &mut cursor).await;
            let size_text = line.split(';').next().unwrap_or("").trim();
            let size = usize::from_str_radix(size_text, 16).expect("chunk size");
            if size == 0 {
                let mut trailers = Vec::new();
                loop {
                    let line = read_line(stream, buffer, &mut cursor).await;
                    if line.is_empty() {
                        return (body, trailers);
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        trailers.push((name.trim().to_string(), value.trim().to_string()));
                    }
                }
            }
            let mut chunk = take_bytes(stream, buffer, &mut cursor, size + 2).await;
            chunk.truncate(size);
            body.extend_from_slice(&chunk);
        }
    }

    async fn read_request(stream: &mut TcpStream) -> OriginRequest {
        let (head, leftover) = read_head(stream).await.expect("request head");
        let headers: Vec<(String, String)> = head
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
            .collect();
        let chunked = header(&headers, "transfer-encoding")
            .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
        let mut buffer = leftover;
        if chunked {
            let (body, trailers) = read_chunked(stream, &mut buffer).await;
            OriginRequest {
                head,
                body,
                trailers,
            }
        } else {
            let length = header(&headers, "content-length")
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(0);
            while buffer.len() < length {
                read_some(stream, &mut buffer).await;
            }
            buffer.truncate(length);
            OriginRequest {
                head,
                body: buffer,
                trailers: Vec::new(),
            }
        }
    }

    async fn serve_origin<F>(listener: TcpListener, count: usize, handler: F) -> Vec<OriginRequest>
    where
        F: Fn(&OriginRequest) -> String,
    {
        let mut seen = Vec::with_capacity(count);
        for _ in 0..count {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let request = read_request(&mut stream).await;
            let response = handler(&request);
            stream
                .write_all(response.as_bytes())
                .await
                .expect("write response");
            stream.shutdown().await.ok();
            seen.push(request);
        }
        seen
    }

    fn response(status: &str, headers: &[(&str, &str)], body: &str) -> String {
        let mut out = format!("HTTP/1.1 {status}\r\n");
        for (name, value) in headers {
            out.push_str(&format!("{name}: {value}\r\n"));
        }
        out.push_str(&format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ));
        out
    }

    async fn await_origin(
        origin: tokio::task::JoinHandle<Vec<OriginRequest>>,
    ) -> Vec<OriginRequest> {
        tokio::time::timeout(Duration::from_secs(5), origin)
            .await
            .expect("origin finished")
            .expect("origin task")
    }

    fn store_body(store: &Store, exchange: &mut Exchange, body: &[u8]) -> BlobRef {
        let blob = store.put_blob(body).expect("blob");
        exchange.request_body = Some(blob.clone());
        exchange.request_body_bytes = body.len();
        blob
    }

    #[tokio::test]
    async fn follows_relative_and_absolute_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = tokio::spawn(serve_origin(listener, 3, move |request| {
            let absolute = format!("http://{addr}/end");
            match request.path() {
                "/start" => response("302 Found", &[("Location", "/mid")], ""),
                "/mid" => response(
                    "301 Moved Permanently",
                    &[("Location", absolute.as_str())],
                    "",
                ),
                _ => response("200 OK", &[], "done"),
            }
        }));

        let store = temp_store("redirects");
        let ex = exchange(&format!("http://{addr}/start"));
        store.insert(&ex).expect("insert");

        let outcome = replay(
            &store,
            "ex_replay",
            &ReplayOverrides::default(),
            Duration::from_secs(5),
        )
        .await
        .expect("replay")
        .expect("exists");

        assert_eq!(outcome.response.status, 200);
        assert_eq!(outcome.response.body, b"done");
        assert_eq!(outcome.redirects.len(), 2);
        assert_eq!(outcome.redirects[0].status, 302);
        assert_eq!(outcome.redirects[0].to, format!("http://{addr}/mid"));
        assert_eq!(outcome.request_url, format!("http://{addr}/end"));

        let seen = await_origin(origin).await;
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[1].path(), "/mid");
        assert_eq!(seen[2].path(), "/end");
    }

    #[tokio::test]
    async fn see_other_switches_post_to_get_and_drops_the_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = tokio::spawn(serve_origin(listener, 2, |request| match request.path() {
            "/submit" => response("303 See Other", &[("Location", "/result")], ""),
            _ => response("200 OK", &[], "done"),
        }));

        let store = temp_store("redirect-303");
        let mut ex = exchange(&format!("http://{addr}/submit"));
        ex.request_headers
            .push(("Content-Type".to_string(), "text/plain".to_string()));
        store_body(&store, &mut ex, b"payload");
        store.insert(&ex).expect("insert");

        let outcome = replay(
            &store,
            "ex_replay",
            &ReplayOverrides {
                headers: vec![
                    ("X-Trace".to_string(), "one".to_string()),
                    ("Content-Type".to_string(), "application/x-test".to_string()),
                ],
                ..ReplayOverrides::default()
            },
            Duration::from_secs(5),
        )
        .await
        .expect("replay")
        .expect("exists");

        assert_eq!(outcome.response.status, 200);
        assert_eq!(outcome.request_method, "GET");
        assert!(outcome.request_body.is_empty());
        assert_eq!(outcome.request_url, format!("http://{addr}/result"));

        let seen = await_origin(origin).await;
        assert_eq!(seen[0].method(), "POST");
        assert_eq!(seen[0].body, b"payload");
        assert_eq!(seen[0].header("x-trace"), Some("one"));
        assert_eq!(seen[1].method(), "GET");
        assert!(seen[1].body.is_empty());
        assert!(seen[1].header("content-type").is_none());
        assert!(seen[1].header("content-length").is_none());
        // Non-entity overrides survive every hop.
        assert_eq!(seen[1].header("x-trace"), Some("one"));
    }

    #[tokio::test]
    async fn temporary_redirect_preserves_post_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = tokio::spawn(serve_origin(listener, 2, |request| match request.path() {
            "/submit" => response("307 Temporary Redirect", &[("Location", "/again")], ""),
            _ => response("201 Created", &[], "kept"),
        }));

        let store = temp_store("redirect-307");
        let mut ex = exchange(&format!("http://{addr}/submit"));
        ex.request_headers
            .push(("Content-Type".to_string(), "text/plain".to_string()));
        store_body(&store, &mut ex, b"payload");
        store.insert(&ex).expect("insert");

        let outcome = replay(
            &store,
            "ex_replay",
            &ReplayOverrides {
                headers: vec![("X-Trace".to_string(), "two".to_string())],
                ..ReplayOverrides::default()
            },
            Duration::from_secs(5),
        )
        .await
        .expect("replay")
        .expect("exists");

        assert_eq!(outcome.response.status, 201);
        assert_eq!(outcome.request_method, "POST");
        assert_eq!(outcome.request_body, b"payload");

        let seen = await_origin(origin).await;
        for request in &seen {
            assert_eq!(request.method(), "POST");
            assert_eq!(request.body, b"payload");
            assert_eq!(request.header("content-type"), Some("text/plain"));
            assert_eq!(request.header("content-length"), Some("7"));
            assert_eq!(request.header("x-trace"), Some("two"));
        }
    }

    #[tokio::test]
    async fn redirect_loop_stops_after_five_hops() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = tokio::spawn(serve_origin(listener, 6, |_| {
            response("302 Found", &[("Location", "/loop")], "")
        }));

        let store = temp_store("redirect-loop");
        let ex = exchange(&format!("http://{addr}/loop"));
        store.insert(&ex).expect("insert");

        let error = replay(
            &store,
            "ex_replay",
            &ReplayOverrides::default(),
            Duration::from_secs(5),
        )
        .await
        .expect_err("redirect loop");
        assert!(
            format!("{error:#}").contains("exceeded 5 redirects"),
            "{error:#}"
        );
        assert_eq!(await_origin(origin).await.len(), 6);
    }

    #[tokio::test]
    async fn replays_request_trailers_with_chunked_framing() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = tokio::spawn(serve_origin(listener, 1, |_| response("200 OK", &[], "ok")));

        let store = temp_store("trailers");
        let mut ex = exchange(&format!("http://{addr}/trailers"));
        ex.request_trailers = vec![("x-checksum".to_string(), "abc".to_string())];
        store_body(&store, &mut ex, b"seed");
        store.insert(&ex).expect("insert");

        let outcome = replay(
            &store,
            "ex_replay",
            &ReplayOverrides::default(),
            Duration::from_secs(5),
        )
        .await
        .expect("replay")
        .expect("exists");

        assert_eq!(outcome.response.status, 200);
        assert_eq!(
            outcome.request_trailers,
            [("x-checksum".to_string(), "abc".to_string())]
        );

        let seen = await_origin(origin).await;
        assert_eq!(seen[0].body, b"seed");
        assert_eq!(
            seen[0].trailers,
            [("x-checksum".to_string(), "abc".to_string())]
        );
        assert_eq!(
            seen[0]
                .header("transfer-encoding")
                .map(str::to_ascii_lowercase),
            Some("chunked".to_string())
        );
        assert!(seen[0].header("content-length").is_none());
    }

    #[tokio::test]
    async fn reads_response_trailers_from_a_chunked_origin() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = tokio::spawn(serve_origin(listener, 1, |_| {
            "HTTP/1.1 200 OK\r\nContent-Type: application/grpc\r\n\
             Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n\
             5\r\nhello\r\n0\r\ngrpc-status: 0\r\ngrpc-message: OK\r\n\r\n"
                .to_string()
        }));

        let store = temp_store("response-trailers");
        let ex = exchange(&format!("http://{addr}/grpc"));
        store.insert(&ex).expect("insert");

        let outcome = replay(
            &store,
            "ex_replay",
            &ReplayOverrides::default(),
            Duration::from_secs(5),
        )
        .await
        .expect("replay")
        .expect("exists");

        assert_eq!(outcome.response.body, b"hello");
        assert_eq!(
            outcome.response.trailers,
            [
                ("grpc-status".to_string(), "0".to_string()),
                ("grpc-message".to_string(), "OK".to_string())
            ]
        );
        // The module header promises the trailers are on the response; keep
        // the origin honest too.
        assert_eq!(await_origin(origin).await.len(), 1);
    }

    #[test]
    fn resolves_redirect_locations() {
        let base = "https://a.test/x/y?q=1";
        assert_eq!(
            resolve_location(base, "/z"),
            Some("https://a.test/z".to_string())
        );
        assert_eq!(
            resolve_location(base, "next"),
            Some("https://a.test/x/next".to_string())
        );
        assert_eq!(
            resolve_location(base, "../z?q=1"),
            Some("https://a.test/z?q=1".to_string())
        );
        assert_eq!(
            resolve_location(base, "?q=2"),
            Some("https://a.test/x/y?q=2".to_string())
        );
        assert_eq!(
            resolve_location(base, "//b.test/p#frag"),
            Some("https://b.test/p".to_string())
        );
        assert_eq!(
            resolve_location(base, "http://b.test/p"),
            Some("http://b.test/p".to_string())
        );
        assert_eq!(
            resolve_location(base, "mailto:x@y.test"),
            Some("mailto:x@y.test".to_string())
        );
        assert_eq!(resolve_location(base, ""), None);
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
