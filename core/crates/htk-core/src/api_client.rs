//! Generic API request execution for the API testing client.
//!
//! The desktop client owns a JSON `RequestSpec` document; this module parses it
//! into a typed request, sends it **directly to the origin** (never through the
//! MITM proxy) over HTTP/1.1, HTTP/2 or HTTP/3, follows redirects, decodes
//! `Content-Encoding` and returns the complete response.
//!
//! The engine reuses the proxy's upstream pool (`UpstreamPool`), `h2_upstream`
//! and `h3_upstream`, and the replay URI resolution helpers, so redirect and
//! protocol behaviour cannot drift from the capture paths.
//!
//! API-client traffic is deliberately **not** recorded in the capture store:
//! this is a direct client, like `replay`. (An optional through-proxy capture
//! toggle is future work.)

use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use bytes::{Buf, Bytes};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, ServerName, UnixTime},
    DigitallySignedStruct, SignatureScheme,
};
use serde::Deserialize;
use tokio::io::{AsyncRead, AsyncWriteExt};

use crate::{
    ca, h2_upstream, h3_upstream,
    proxy::{self, Negotiated},
    replay,
    upstream::{FramedReader, Upstream, UpstreamKey, UpstreamPool},
};

/// Hard ceiling on a response body returned to the API client.
pub const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
/// Default per-request timeout (`settings.timeout_ms`).
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
/// Longest `timeout_ms` accepted from a spec.
pub const MAX_TIMEOUT_MS: u64 = 10 * 60 * 1000;
/// Redirects followed before the request fails.
pub const MAX_REDIRECTS: usize = 5;

/// Headers that describe a single hop or are recomputed from the URL/body.
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "proxy-connection",
    "keep-alive",
    "te",
    "upgrade",
    "transfer-encoding",
    "content-length",
    "host",
];

/// Runtime configuration for [`ApiClient`].
#[derive(Clone)]
pub struct ApiClient {
    pool: Arc<UpstreamPool>,
    /// Upstream trust configuration (extra roots). `None` uses the built-in
    /// webpki roots. `verify_tls=false` overrides this per request.
    origin_tls: Option<Arc<rustls::ClientConfig>>,
    max_response_bytes: usize,
}

impl ApiClient {
    pub fn new(pool: Arc<UpstreamPool>, origin_tls: Option<Arc<rustls::ClientConfig>>) -> Self {
        Self {
            pool,
            origin_tls,
            max_response_bytes: MAX_RESPONSE_BYTES,
        }
    }

    /// Replace the response-body cap. Values above [`MAX_RESPONSE_BYTES`] are
    /// clamped; `0` means the hard ceiling.
    pub fn with_max_response_bytes(mut self, bytes: usize) -> Self {
        self.max_response_bytes = if bytes == 0 {
            MAX_RESPONSE_BYTES
        } else {
            bytes.min(MAX_RESPONSE_BYTES)
        };
        self
    }

    pub fn max_response_bytes(&self) -> usize {
        self.max_response_bytes
    }

    /// Execute one parsed request.
    ///
    /// Malformed specs are rejected by [`RequestSpec::parse`]; failures here
    /// (connect/TLS/timeout/redirect loop) are returned in [`ApiResponse::error`]
    /// with status 0 instead of as an error, so the client can render them
    /// inline.
    pub async fn send(&self, spec: &RequestSpec) -> ApiResponse {
        let started = Instant::now();
        let deadline = started + spec.settings.timeout();
        let mut hop = Hop::from_spec(spec);
        let mut redirects = 0u32;

        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return self.failure(
                    hop.url,
                    redirects,
                    started,
                    anyhow!("request timed out after {} ms", spec.settings.timeout_ms),
                );
            }
            let sent = match tokio::time::timeout(
                remaining,
                self.send_once(
                    &hop,
                    spec.settings.timeout(),
                    &spec.settings.http_version,
                    spec.settings.verify_tls,
                ),
            )
            .await
            {
                Ok(Ok(sent)) => sent,
                Ok(Err(error)) => {
                    return self.failure(hop.url, redirects, started, error);
                }
                Err(_) => {
                    return self.failure(
                        hop.url,
                        redirects,
                        started,
                        anyhow!("request timed out after {} ms", spec.settings.timeout_ms),
                    );
                }
            };

            let Some(location) = redirect_location(&sent) else {
                return self.success(sent, hop.url, redirects, started);
            };
            if !spec.settings.follow_redirects {
                return self.success(sent, hop.url, redirects, started);
            }
            if redirects as usize >= spec.settings.max_redirects {
                let current = hop.url.clone();
                return self.failure(
                    current.clone(),
                    redirects,
                    started,
                    anyhow!(
                        "exceeded {} redirects (last {} -> {})",
                        spec.settings.max_redirects,
                        current,
                        location
                    ),
                );
            }
            if hop.follow(sent.status, &location).is_none() {
                // Unresolvable or non-HTTP target: surface the redirect as the
                // final response, like replay.
                return self.success(sent, hop.url, redirects, started);
            }
            redirects += 1;
        }
    }

    fn success(
        &self,
        sent: SentResponse,
        final_url: String,
        redirects: u32,
        started: Instant,
    ) -> ApiResponse {
        let error = sent.truncated.then(|| {
            format!(
                "response body exceeded the {} byte limit and was truncated",
                self.max_response_bytes
            )
        });
        ApiResponse {
            status: sent.status,
            headers: sent.headers,
            trailers: sent.trailers,
            body: sent.body,
            duration_ms: started.elapsed().as_millis() as u64,
            final_url,
            redirect_count: redirects,
            protocol: sent.protocol.to_string(),
            error,
        }
    }

    fn failure(
        &self,
        final_url: String,
        redirects: u32,
        started: Instant,
        error: anyhow::Error,
    ) -> ApiResponse {
        ApiResponse {
            status: 0,
            headers: Vec::new(),
            trailers: Vec::new(),
            body: Vec::new(),
            duration_ms: started.elapsed().as_millis() as u64,
            final_url,
            redirect_count: redirects,
            protocol: String::new(),
            error: Some(format!("{error:#}")),
        }
    }

    async fn send_once(
        &self,
        hop: &Hop,
        timeout: Duration,
        http_version: &str,
        verify_tls: bool,
    ) -> Result<SentResponse> {
        let target = split_target(&hop.url)?;
        if !target.tls && matches!(http_version, "h2" | "h3") {
            bail!("{http_version} requires an https:// URL");
        }

        match http_version {
            "h1" => {
                self.send_tcp(hop, &target, timeout, TimeoutTarget::H1, verify_tls)
                    .await
            }
            "h2" => {
                self.send_tcp(hop, &target, timeout, TimeoutTarget::H2, verify_tls)
                    .await
            }
            "h3" => {
                let Some(response) = self.try_h3(hop, &target, timeout, verify_tls).await? else {
                    bail!(
                        "no HTTP/3 target available for {}:{} (no SVCB/Alt-Svc advertisement)",
                        target.host,
                        target.port
                    );
                };
                Ok(response)
            }
            _ => {
                if target.tls {
                    if let Some(response) = self.try_h3(hop, &target, timeout, verify_tls).await? {
                        return Ok(response);
                    }
                }
                self.send_tcp(hop, &target, timeout, TimeoutTarget::Auto, verify_tls)
                    .await
            }
        }
    }

    /// HTTP/1.1 or HTTP/2 over TCP. `mode` selects the negotiation rules.
    async fn send_tcp(
        &self,
        hop: &Hop,
        target: &Target,
        timeout: Duration,
        mode: TimeoutTarget,
        verify_tls: bool,
    ) -> Result<SentResponse> {
        let key = UpstreamKey {
            tls: target.tls,
            host: target.host.clone(),
            port: target.port,
        };
        let allow_h2 = matches!(mode, TimeoutTarget::Auto | TimeoutTarget::H2);
        let alpn: &[&[u8]] = if allow_h2 {
            &[b"h2", b"http/1.1"]
        } else {
            &[b"http/1.1"]
        };
        let tls_config = Arc::new(self.tls_config(alpn, verify_tls)?);

        if target.tls && allow_h2 {
            if let Some(sender) = self.pool.h2(&key) {
                match self.send_h2(&sender, hop, target, timeout).await? {
                    Some(response) => return Ok(response),
                    // Nothing was sent; the pooled connection died while idle.
                    None => self.pool.evict_h2(&key),
                }
            }
        }

        let negotiated = tokio::time::timeout(
            timeout,
            proxy::connect_negotiated(&target.host, target.port, target.tls, allow_h2, &tls_config),
        )
        .await
        .map_err(|_| anyhow!("upstream connect timed out"))??;

        match negotiated {
            Negotiated::H2(sender) => {
                self.pool.put_h2(key, sender.clone());
                self.send_h2(&sender, hop, target, timeout)
                    .await?
                    .ok_or_else(|| anyhow!("h2 connection unavailable"))
            }
            Negotiated::H1(upstream) => {
                if matches!(mode, TimeoutTarget::H2) {
                    bail!(
                        "origin {}:{} did not negotiate HTTP/2",
                        target.host,
                        target.port
                    );
                }
                self.send_h1(upstream, hop, target, timeout).await
            }
        }
    }

    async fn send_h2(
        &self,
        sender: &h2::client::SendRequest<Bytes>,
        hop: &Hop,
        target: &Target,
        timeout: Duration,
    ) -> Result<Option<SentResponse>> {
        let pending = h2_upstream::send_request(
            sender,
            h2_upstream::H2Request {
                method: &hop.method,
                host: &target.host,
                port: target.port,
                path: &target.path,
                headers: &hop.headers,
                body: &hop.body,
                trailers: &[],
                timeout,
            },
        )
        .await?;
        let Some(pending) = pending else {
            return Ok(None);
        };
        Ok(Some(self.read_h2_response(pending, timeout).await?))
    }

    async fn send_h1(
        &self,
        upstream: Upstream,
        hop: &Hop,
        target: &Target,
        timeout: Duration,
    ) -> Result<SentResponse> {
        let head = build_h1_head(hop, target);
        let mut stream = upstream;
        tokio::time::timeout(timeout, async {
            stream.write_all(head.as_bytes()).await?;
            if !hop.body.is_empty() {
                stream.write_all(&hop.body).await?;
            }
            stream.flush().await
        })
        .await
        .map_err(|_| anyhow!("upstream write timed out"))?
        .context("write upstream request")?;

        let mut reader = FramedReader::new(stream, Vec::new());
        tokio::time::timeout(
            timeout,
            read_h1_response(&mut reader, &hop.method, self.max_response_bytes),
        )
        .await
        .map_err(|_| anyhow!("upstream response timed out"))?
    }

    /// Try every discovered h3 target, returning `None` when none is available
    /// (nothing was sent) so the caller can fall back to h1/h2.
    async fn try_h3(
        &self,
        hop: &Hop,
        target: &Target,
        timeout: Duration,
        verify_tls: bool,
    ) -> Result<Option<SentResponse>> {
        if !target.tls {
            return Ok(None);
        }
        let targets = self.pool.h3().targets(&target.host, target.port).await;
        if targets.is_empty() {
            return Ok(None);
        }
        // The QUIC config replaces ALPN with h3 itself; the base config only
        // supplies trust roots and the dangerous verifier when requested.
        let tls_config = self.tls_config(&[b"h3"], verify_tls)?;

        for candidate in targets {
            let pending = self
                .pool
                .h3()
                .send_request(
                    &tls_config,
                    h3_upstream::H3Request {
                        method: &hop.method,
                        host: &target.host,
                        port: target.port,
                        connect_host: &candidate.host,
                        connect_port: candidate.port,
                        connect_addresses: &candidate.addresses,
                        path: &target.path,
                        headers: &hop.headers,
                        body: &hop.body,
                        trailers: &[],
                        timeout,
                    },
                )
                .await;
            match pending {
                Ok(Some(pending)) => {
                    return Ok(Some(self.read_h3_response(pending, timeout).await?));
                }
                Ok(None) => {
                    self.pool
                        .h3()
                        .evict_target(&target.host, target.port, &candidate);
                }
                Err(error) => return Err(error),
            }
        }
        Ok(None)
    }

    async fn read_h2_response(
        &self,
        pending: h2_upstream::PendingResponse,
        timeout: Duration,
    ) -> Result<SentResponse> {
        let status = pending.status;
        let headers = pending.headers;
        let mut stream = pending.body;
        let mut body = Vec::new();
        let mut truncated = false;

        loop {
            let frame = tokio::time::timeout(timeout, stream.data())
                .await
                .map_err(|_| anyhow!("h2 response body timed out"))?;
            let Some(data) = frame else {
                break;
            };
            let data = data.context("read h2 response body")?;
            let length = data.len();
            if length > 0 {
                if body.len() < self.max_response_bytes {
                    let take = (self.max_response_bytes - body.len()).min(length);
                    body.extend_from_slice(&data[..take]);
                    if take < length {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            stream
                .flow_control()
                .release_capacity(length)
                .context("release h2 flow control")?;
            if truncated {
                break;
            }
        }

        let trailers = if truncated {
            Vec::new()
        } else {
            h2_upstream::read_trailers(&mut stream).await?
        };
        let (body, decoded_truncated) = decode_body(body, &headers, self.max_response_bytes);
        truncated |= decoded_truncated;
        Ok(SentResponse {
            status,
            headers,
            trailers,
            body,
            protocol: "h2",
            truncated,
        })
    }

    async fn read_h3_response(
        &self,
        pending: h3_upstream::PendingResponse,
        timeout: Duration,
    ) -> Result<SentResponse> {
        let status = pending.status;
        let headers = pending.headers;
        let mut stream = pending.body;
        let mut body = Vec::new();
        let mut truncated = false;

        loop {
            let chunk = tokio::time::timeout(timeout, stream.recv_data())
                .await
                .map_err(|_| anyhow!("h3 response body timed out"))?;
            let Some(mut chunk) = chunk.context("read h3 response body")? else {
                break;
            };
            let length = chunk.remaining();
            if length > 0 {
                let data = chunk.copy_to_bytes(length);
                if body.len() < self.max_response_bytes {
                    let take = (self.max_response_bytes - body.len()).min(length);
                    body.extend_from_slice(&data[..take]);
                    if take < length {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            if truncated {
                break;
            }
        }

        let trailers = if truncated {
            Vec::new()
        } else {
            h3_upstream::read_trailers(&mut stream).await?
        };
        let (body, decoded_truncated) = decode_body(body, &headers, self.max_response_bytes);
        truncated |= decoded_truncated;
        Ok(SentResponse {
            status,
            headers,
            trailers,
            body,
            protocol: "h3",
            truncated,
        })
    }

    fn tls_config(&self, alpn: &[&[u8]], verify_tls: bool) -> Result<rustls::ClientConfig> {
        let mut config = if verify_tls {
            match &self.origin_tls {
                Some(config) => (**config).clone(),
                None => ca::client_config()?,
            }
        } else {
            dangerous_tls_config()?
        };
        config.alpn_protocols = alpn.iter().map(|protocol| protocol.to_vec()).collect();
        Ok(config)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TimeoutTarget {
    /// Offer h2 and fall back to h1.
    Auto,
    /// Require h1.
    H1,
    /// Require h2.
    H2,
}

/// A parsed and validated API request.
#[derive(Debug, Clone)]
pub struct RequestSpec {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// Request body bytes after `raw`/`json`/`base64` decoding.
    pub body: Vec<u8>,
    pub settings: RequestSettings,
}

/// Per-request execution settings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestSettings {
    pub timeout_ms: u64,
    pub follow_redirects: bool,
    pub max_redirects: usize,
    /// `auto`, `h1`, `h2` or `h3`.
    pub http_version: String,
    pub verify_tls: bool,
}

impl Default for RequestSettings {
    fn default() -> Self {
        Self {
            timeout_ms: DEFAULT_TIMEOUT_MS,
            follow_redirects: true,
            max_redirects: MAX_REDIRECTS,
            http_version: "auto".to_string(),
            verify_tls: true,
        }
    }
}

impl RequestSettings {
    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms.max(1))
    }
}

#[derive(Debug, Clone)]
pub struct ApiResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub trailers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub duration_ms: u64,
    pub final_url: String,
    pub redirect_count: u32,
    pub protocol: String,
    /// Transport/redirect/timeout/truncation note; empty on a clean response.
    pub error: Option<String>,
}

impl ApiResponse {
    pub fn is_success(&self) -> bool {
        self.error.is_none()
    }
}

#[derive(Debug, Deserialize)]
struct RawSpec {
    method: String,
    url: String,
    #[serde(default)]
    headers: Option<HeaderRepr>,
    #[serde(default)]
    body: Option<RawBody>,
    #[serde(default)]
    settings: Option<RawSettings>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum HeaderRepr {
    List(Vec<HeaderEntry>),
    Map(BTreeMap<String, String>),
}

#[derive(Debug, Deserialize)]
struct HeaderEntry {
    name: String,
    value: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawBody {
    mode: String,
    text: String,
    base64: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawSettings {
    #[serde(alias = "timeoutMs")]
    timeout_ms: u64,
    #[serde(alias = "followRedirects")]
    follow_redirects: Option<bool>,
    #[serde(alias = "maxRedirects")]
    max_redirects: Option<usize>,
    #[serde(alias = "httpVersion")]
    http_version: Option<String>,
    #[serde(alias = "verifyTls")]
    verify_tls: Option<bool>,
}

impl RequestSpec {
    /// Parse a JSON RequestSpec. Every malformed field is reported as a clear
    /// error so the daemon can answer `INVALID_ARGUMENT`.
    pub fn parse(json: &str) -> Result<Self> {
        let raw: RawSpec = serde_json::from_str(json).context("parse request spec JSON")?;
        Self::from_raw(raw)
    }

    fn from_raw(raw: RawSpec) -> Result<Self> {
        let method = raw.method.trim();
        if method.is_empty() {
            bail!("request method is required");
        }
        let method = http::Method::from_bytes(method.as_bytes())
            .with_context(|| format!("invalid request method {:?}", raw.method))?;
        // `http::Method` rejects whitespace/control characters, but preserves
        // the caller's casing for custom methods. Normalise the common verbs so
        // redirect method-rewrite rules match.
        let method = method.as_str().to_string();

        let url = raw.url.trim();
        if url.is_empty() {
            bail!("request url is required");
        }
        split_target(url).context("invalid request URL")?;

        let mut headers = Vec::new();
        match raw.headers.unwrap_or(HeaderRepr::List(Vec::new())) {
            HeaderRepr::List(entries) => {
                for entry in entries {
                    headers.push(validate_header(&entry.name, &entry.value)?);
                }
            }
            HeaderRepr::Map(map) => {
                for (name, value) in map {
                    headers.push(validate_header(&name, &value)?);
                }
            }
        }
        headers.retain(|(name, _)| !HOP_BY_HOP.iter().any(|hop| name.eq_ignore_ascii_case(hop)));

        let body = raw.body.unwrap_or_default();
        let mode = body.mode.trim().to_ascii_lowercase();
        let body_bytes = match mode.as_str() {
            "" | "none" => Vec::new(),
            "raw" | "json" => {
                if mode == "json"
                    && !headers
                        .iter()
                        .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
                {
                    headers.push(("content-type".to_string(), "application/json".to_string()));
                }
                body.text.into_bytes()
            }
            "base64" => decode_base64(&body.base64)?,
            other => bail!("unsupported body mode {other:?} (expected none, raw, json or base64)"),
        };

        let settings = raw.settings.unwrap_or_default();
        let mut timeout_ms = settings.timeout_ms;
        if timeout_ms == 0 {
            timeout_ms = DEFAULT_TIMEOUT_MS;
        }
        if timeout_ms > MAX_TIMEOUT_MS {
            bail!("timeout_ms must be <= {MAX_TIMEOUT_MS}");
        }
        let http_version = settings
            .http_version
            .unwrap_or_else(|| "auto".to_string())
            .trim()
            .to_ascii_lowercase();
        if !matches!(http_version.as_str(), "auto" | "h1" | "h2" | "h3") {
            bail!("http_version must be auto, h1, h2 or h3 (got {http_version:?})");
        }
        Ok(Self {
            method,
            url: url.to_string(),
            headers,
            body: body_bytes,
            settings: RequestSettings {
                timeout_ms,
                follow_redirects: settings.follow_redirects.unwrap_or(true),
                max_redirects: settings
                    .max_redirects
                    .unwrap_or(MAX_REDIRECTS)
                    .min(MAX_REDIRECTS),
                http_version,
                verify_tls: settings.verify_tls.unwrap_or(true),
            },
        })
    }
}

fn validate_header(name: &str, value: &str) -> Result<(String, String)> {
    let name = name.trim();
    if name.is_empty() {
        bail!("header name must not be empty");
    }
    let parsed = http::header::HeaderName::from_bytes(name.as_bytes())
        .with_context(|| format!("invalid header name {name:?}"))?;
    http::header::HeaderValue::from_str(value)
        .with_context(|| format!("invalid value for header {name:?}"))?;
    Ok((parsed.as_str().to_string(), value.to_string()))
}

fn decode_base64(encoded: &str) -> Result<Vec<u8>> {
    let encoded = encoded.trim();
    if encoded.is_empty() {
        return Ok(Vec::new());
    }
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(encoded))
        .context("body.base64 is not valid base64")
}

#[derive(Debug, Clone)]
struct Target {
    tls: bool,
    host: String,
    port: u16,
    /// Origin-form target including the query, e.g. `/a?b=1`.
    path: String,
}

/// Split an `http(s)://` URL into connection parameters and request target.
fn split_target(url: &str) -> Result<Target> {
    let (tls, rest) = if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else {
        bail!("unsupported URL {url:?} (expected http or https)");
    };
    let rest = rest.split('#').next().unwrap_or(rest);
    let (authority, path) = match rest.find(['/', '?']) {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.contains('@') {
        bail!("URL userinfo is not supported");
    }
    let (host, port) = proxy::split_host_port(authority, if tls { 443 } else { 80 });
    if host.is_empty() {
        bail!("URL {url:?} has no host");
    }
    let path = if path.is_empty() {
        "/".to_string()
    } else if path.starts_with('?') {
        format!("/{path}")
    } else {
        path.to_string()
    };
    Ok(Target {
        tls,
        host,
        port,
        path,
    })
}

/// The evolving request across redirects.
struct Hop {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Hop {
    fn from_spec(spec: &RequestSpec) -> Self {
        Self {
            method: spec.method.clone(),
            url: spec.url.clone(),
            headers: spec.headers.clone(),
            body: spec.body.clone(),
        }
    }

    /// Apply one redirect response. Returns `None` when the target is not a
    /// usable HTTP URL, in which case the redirect response is final.
    fn follow(&mut self, status: u16, location: &str) -> Option<()> {
        let next = replay::resolve_location(&self.url, location)?;
        split_target(&next).ok()?;

        let method = self.method.to_ascii_uppercase();
        let switch_to_get = (status == 303 && method != "HEAD")
            || (matches!(status, 301 | 302) && method == "POST");
        if switch_to_get {
            self.method = "GET".to_string();
            self.body.clear();
            self.headers.retain(|(name, _)| {
                let name = name.to_ascii_lowercase();
                !name.starts_with("content-") && name != "trailer" && name != "expect"
            });
        }
        self.url = next;
        Some(())
    }
}

struct SentResponse {
    status: u16,
    headers: Vec<(String, String)>,
    trailers: Vec<(String, String)>,
    body: Vec<u8>,
    protocol: &'static str,
    truncated: bool,
}

fn redirect_location(response: &SentResponse) -> Option<String> {
    if !matches!(response.status, 301 | 302 | 303 | 307 | 308) {
        return None;
    }
    proxy::header(&response.headers, "location")
        .map(|location| location.trim().to_string())
        .filter(|location| !location.is_empty())
}

fn build_h1_head(hop: &Hop, target: &Target) -> String {
    let default_port = if target.tls { 443 } else { 80 };
    let host = if target.host.contains(':') && !target.host.starts_with('[') {
        format!("[{}]", target.host)
    } else {
        target.host.clone()
    };
    let mut out = format!("{} {} HTTP/1.1\r\n", hop.method, target.path);
    if target.port == default_port {
        out.push_str(&format!("Host: {host}\r\n"));
    } else {
        out.push_str(&format!("Host: {host}:{}\r\n", target.port));
    }
    for (name, value) in &hop.headers {
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    let body_method = matches!(
        hop.method.to_ascii_uppercase().as_str(),
        "POST" | "PUT" | "PATCH"
    );
    if !hop.body.is_empty() || body_method {
        out.push_str(&format!("Content-Length: {}\r\n", hop.body.len()));
    }
    out.push_str("Connection: close\r\n\r\n");
    out
}

async fn read_h1_response<U: AsyncRead + Unpin>(
    reader: &mut FramedReader<U>,
    method: &str,
    cap: usize,
) -> Result<SentResponse> {
    let (status, headers) = loop {
        let mut lines = Vec::new();
        loop {
            let line = reader
                .read_line()
                .await
                .context("read upstream response head")?;
            let text = String::from_utf8_lossy(&line);
            let text = text.trim_end_matches(['\r', '\n']);
            if text.is_empty() {
                break;
            }
            lines.push(text.to_string());
        }
        let Some(status_line) = lines.first() else {
            bail!("empty upstream response");
        };
        let status = status_line
            .split_whitespace()
            .nth(1)
            .ok_or_else(|| anyhow!("malformed status line {status_line:?}"))?
            .parse::<u16>()
            .with_context(|| format!("malformed status code in {status_line:?}"))?;
        if (100..200).contains(&status) && status != 101 {
            // Interim response (100 Continue): read the real one.
            continue;
        }
        let headers: Vec<(String, String)> = lines
            .iter()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
            .collect();
        break (status, headers);
    };

    let no_body = method.eq_ignore_ascii_case("HEAD")
        || (100..200).contains(&status)
        || status == 204
        || status == 304;
    let mut body = Vec::new();
    let mut trailers = Vec::new();
    let mut truncated = false;

    if !no_body {
        let chunked = proxy::header(&headers, "transfer-encoding")
            .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
        if chunked {
            loop {
                let line = reader
                    .read_line()
                    .await
                    .context("read chunked response size")?;
                let line = String::from_utf8_lossy(&line);
                let size_text = line.trim().split(';').next().unwrap_or("").trim();
                let size = usize::from_str_radix(size_text, 16)
                    .with_context(|| format!("invalid chunk size {size_text:?}"))?;
                if size == 0 {
                    trailers = read_h1_trailers(reader).await?;
                    break;
                }
                let mut remaining = size;
                while remaining > 0 {
                    let take = remaining.min(16 * 1024);
                    let chunk = reader
                        .read_exact_vec(take)
                        .await
                        .context("read chunked response body")?;
                    if body.len() < cap {
                        let copy = (cap - body.len()).min(chunk.len());
                        body.extend_from_slice(&chunk[..copy]);
                        if copy < chunk.len() {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                    remaining -= take;
                    if truncated {
                        break;
                    }
                }
                if truncated {
                    break;
                }
                let terminator = reader
                    .read_exact_vec(2)
                    .await
                    .context("read chunk terminator")?;
                if terminator != b"\r\n" {
                    bail!("malformed chunk terminator");
                }
            }
        } else if let Some(length) =
            proxy::header(&headers, "content-length").and_then(|value| value.parse::<usize>().ok())
        {
            let mut remaining = length;
            while remaining > 0 {
                let take = remaining.min(16 * 1024);
                let chunk = reader
                    .read_exact_vec(take)
                    .await
                    .context("read response body")?;
                if body.len() < cap {
                    let copy = (cap - body.len()).min(chunk.len());
                    body.extend_from_slice(&chunk[..copy]);
                    if copy < chunk.len() {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
                remaining -= take;
                if truncated {
                    break;
                }
            }
        } else {
            loop {
                let chunk = reader.read_upto(16 * 1024).await?;
                if chunk.is_empty() {
                    break;
                }
                if body.len() < cap {
                    let copy = (cap - body.len()).min(chunk.len());
                    body.extend_from_slice(&chunk[..copy]);
                    if copy < chunk.len() {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
                if truncated {
                    break;
                }
            }
        }
    }

    let (body, decoded_truncated) = decode_body(body, &headers, cap);
    truncated |= decoded_truncated;
    Ok(SentResponse {
        status,
        headers,
        trailers,
        body,
        protocol: "http/1.1",
        truncated,
    })
}

async fn read_h1_trailers<U: AsyncRead + Unpin>(
    reader: &mut FramedReader<U>,
) -> Result<Vec<(String, String)>> {
    let mut trailers = Vec::new();
    loop {
        let line = reader.read_line().await?;
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return Ok(trailers);
        }
        if let Some((name, value)) = line.split_once(':') {
            trailers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }
}

/// Decode `Content-Encoding` (gzip/deflate/br/zstd, stacked) and clamp the
/// result to the response cap. Decoding is best-effort: unsupported or corrupt
/// encodings leave the wire bytes intact, like capture. Returns the body plus
/// whether the decoded result had to be truncated.
fn decode_body(body: Vec<u8>, headers: &[(String, String)], cap: usize) -> (Vec<u8>, bool) {
    let encoding = proxy::header(headers, "content-encoding");
    let mut decoded = proxy::decode_content_encoding(body, encoding.as_deref());
    let truncated = decoded.len() > cap;
    if truncated {
        decoded.truncate(cap);
    }
    (decoded, truncated)
}

/// A rustls verifier that accepts every server certificate. Only used when a
/// request explicitly sets `"verify_tls": false`.
#[derive(Debug)]
struct NoCertificateVerification {
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Build a TLS client config that skips certificate verification.
fn dangerous_tls_config() -> Result<rustls::ClientConfig> {
    crate::init_crypto();
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = rustls::ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .context("build TLS config")?;
    Ok(builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(NoCertificateVerification { provider }))
        .with_no_client_auth())
}
