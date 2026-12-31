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
    collections::{BTreeMap, HashMap, VecDeque},
    io::Read as _,
    sync::{Arc, Mutex},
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
    api_cookie::CookieJar,
    api_digest, api_ntlm,
    api_store::is_sensitive_name,
    api_timing::{elapsed_ms, ConnectTimings},
    ca, h2_upstream, h3_upstream,
    proxy::{self, Negotiated},
    replay,
    upstream::{FramedReader, Upstream, UpstreamKey, UpstreamPool},
};

/// Hard ceiling on a response body returned to the API client.
pub const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
/// Largest single file accepted by a multipart body.
pub const MAX_MULTIPART_FILE_BYTES: usize = 32 * 1024 * 1024;
/// Largest assembled multipart body (further clamped by the daemon's
/// `max_body_bytes`).
pub const MAX_MULTIPART_BODY_BYTES: usize = 64 * 1024 * 1024;
/// Default per-request timeout (`settings.timeout_ms`).
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
/// Longest `timeout_ms` accepted from a spec.
pub const MAX_TIMEOUT_MS: u64 = 10 * 60 * 1000;
/// Redirects followed before the request fails.
pub const MAX_REDIRECTS: usize = 5;
/// Highest redirect count a request may ask for (the desktop offers 0-50).
pub const MAX_REDIRECT_LIMIT: usize = 50;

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

/// Decides whether a request may go to `host:port`.
pub type HostPolicy = Arc<dyn Fn(&str, u16) -> std::result::Result<(), String> + Send + Sync>;

/// Runtime configuration for [`ApiClient`].
#[derive(Clone)]
pub struct ApiClient {
    pool: Arc<UpstreamPool>,
    /// Connections opened with `verify_tls: false`. Kept apart from `pool` so
    /// an unverified connection is never reused by a verifying request (or by
    /// the capture proxy, which shares `pool`).
    unverified_pool: Arc<UpstreamPool>,
    /// Upstream trust configuration (extra roots). `None` uses the built-in
    /// webpki roots. `verify_tls=false` overrides this per request.
    origin_tls: Option<Arc<rustls::ClientConfig>>,
    max_response_bytes: usize,
    /// Largest multipart body accepted while parsing a spec.
    max_body_bytes: usize,
    /// Persistent per-context cookie jar; `None` disables cookie handling.
    cookie_jar: Option<Arc<CookieJar>>,
    /// Last observed TLS certificate metadata per upstream pool key.
    cert_cache: Arc<Mutex<HashMap<UpstreamKey, ConnectTimings>>>,
    /// Checked for every hop, redirects and token requests included.
    host_policy: Option<HostPolicy>,
}

impl ApiClient {
    pub fn new(pool: Arc<UpstreamPool>, origin_tls: Option<Arc<rustls::ClientConfig>>) -> Self {
        Self {
            pool,
            unverified_pool: Arc::new(UpstreamPool::default()),
            origin_tls,
            max_response_bytes: MAX_RESPONSE_BYTES,
            max_body_bytes: MAX_MULTIPART_BODY_BYTES,
            cookie_jar: None,
            cert_cache: Arc::new(Mutex::new(HashMap::new())),
            host_policy: None,
        }
    }

    /// Refuse destinations the policy rejects. `None` (the default) allows all.
    pub fn with_host_policy(mut self, policy: HostPolicy) -> Self {
        self.host_policy = Some(policy);
        self
    }

    fn check_host(&self, url: &str) -> Result<()> {
        if let Some(policy) = &self.host_policy {
            let target = split_target(url)?;
            policy(&target.host, target.port).map_err(|reason| anyhow!(reason))?;
        }
        Ok(())
    }

    /// The connection pool for a request's trust level. Alt-Svc/SVCB discovery
    /// is not trust-sensitive and always stays on the shared `pool`.
    fn connections(&self, verify_tls: bool) -> &UpstreamPool {
        if verify_tls {
            return &self.pool;
        }
        self.unverified_pool
            .h3()
            .configure(self.pool.h3().options());
        &self.unverified_pool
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

    /// Replace the multipart request-body cap. `0` means
    /// [`MAX_MULTIPART_BODY_BYTES`]; values above it are clamped.
    pub fn with_max_body_bytes(mut self, bytes: usize) -> Self {
        self.max_body_bytes = if bytes == 0 {
            MAX_MULTIPART_BODY_BYTES
        } else {
            bytes.min(MAX_MULTIPART_BODY_BYTES)
        };
        self
    }

    pub fn max_body_bytes(&self) -> usize {
        self.max_body_bytes
    }

    /// Attach the persistent cookie jar used for `settings.cookies: true`.
    pub fn with_cookie_jar(mut self, jar: impl Into<Arc<CookieJar>>) -> Self {
        self.cookie_jar = Some(jar.into());
        self
    }

    /// Execute one parsed request.
    ///
    /// Malformed specs are rejected by [`RequestSpec::parse`]; failures here
    /// (connect/TLS/timeout/redirect loop) are returned in [`ApiResponse::error`]
    /// with status 0 instead of as an error, so the client can render them
    /// inline.
    /// Follow redirects, returning the raw `Set-Cookie` headers from every
    /// intermediate hop so response-cookie detection can see login redirects.
    pub async fn send(&self, spec: &RequestSpec) -> ApiResponse {
        let started = Instant::now();
        let deadline = started + spec.settings.timeout();
        let mut hop = Hop::from_spec(spec);
        let mut redirects = 0u32;
        let mut digest_header: Option<String> = None;
        let mut digest_retried = false;
        let mut redirect_set_cookies: Vec<(String, String)> = Vec::new();
        let mut timings = ApiTimings::default();

        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return self.failure(
                    hop.url,
                    redirects,
                    started,
                    redirect_set_cookies,
                    timings,
                    anyhow!("request timed out after {} ms", spec.settings.timeout_ms),
                );
            }
            let prepare_started = Instant::now();
            if let Err(error) = self.check_host(&hop.url) {
                return self.failure(
                    hop.url,
                    redirects,
                    started,
                    redirect_set_cookies,
                    timings,
                    error,
                );
            }

            // Headers are recomputed for every hop: the cookie jar is
            // re-evaluated for the (possibly redirected) origin, and a Digest
            // Authorization header only exists after a challenge.
            let mut headers = hop.headers.clone();
            if let Some(authorization) = &digest_header {
                set_header(&mut headers, "authorization", authorization.clone());
            }
            if spec.settings.cookies && spec.settings.send_cookies {
                if let Some(jar) = &self.cookie_jar {
                    if let Some(cookie) = jar.cookie_header(&spec.context_id, &hop.url) {
                        merge_cookie_header(&mut headers, &cookie);
                    }
                }
            }
            timings.prepare_ms += elapsed_ms(prepare_started);

            // Never answer another origin's challenge with the user's password.
            let hop_auth = if hop.accepts_credentials() {
                &spec.auth
            } else {
                &RequestAuth::None
            };
            let sent = if let RequestAuth::Ntlm {
                username,
                password,
                domain,
                workstation,
            } = hop_auth
            {
                let credentials = api_ntlm::NtlmCredentials {
                    username: username.clone(),
                    password: password.clone(),
                    domain: domain.clone(),
                    workstation: workstation.clone(),
                };
                match tokio::time::timeout(
                    remaining,
                    self.send_ntlm_hop(
                        &hop,
                        &headers,
                        &credentials,
                        spec.settings.timeout(),
                        spec.settings.verify_tls,
                        &mut timings,
                    ),
                )
                .await
                {
                    Ok(Ok(sent)) => sent,
                    Ok(Err(error)) => {
                        return self.failure(
                            hop.url,
                            redirects,
                            started,
                            redirect_set_cookies,
                            timings,
                            anyhow!("NTLM authentication failed: {error}"),
                        );
                    }
                    Err(_) => {
                        return self.failure(
                            hop.url,
                            redirects,
                            started,
                            redirect_set_cookies,
                            timings,
                            anyhow!(
                                "NTLM request timed out after {} ms",
                                spec.settings.timeout_ms
                            ),
                        );
                    }
                }
            } else {
                let effective_version = if spec.settings.grpc_protocol.is_grpc_web() {
                    "h1"
                } else {
                    spec.settings.http_version.as_str()
                };
                match tokio::time::timeout(
                    remaining,
                    self.send_once(
                        &hop,
                        &headers,
                        spec.settings.timeout(),
                        effective_version,
                        spec.settings.verify_tls,
                        &mut timings,
                    ),
                )
                .await
                {
                    Ok(Ok(sent)) => match decode_grpc_web_sent(sent, spec.settings.grpc_protocol) {
                        Ok(decoded) => decoded,
                        Err(error) => {
                            return self.failure(
                                hop.url,
                                redirects,
                                started,
                                redirect_set_cookies,
                                timings,
                                error,
                            );
                        }
                    },
                    Ok(Err(error)) => {
                        return self.failure(
                            hop.url,
                            redirects,
                            started,
                            redirect_set_cookies,
                            timings,
                            error,
                        );
                    }
                    Err(_) => {
                        return self.failure(
                            hop.url,
                            redirects,
                            started,
                            redirect_set_cookies,
                            timings,
                            anyhow!("request timed out after {} ms", spec.settings.timeout_ms),
                        );
                    }
                }
            };

            // Record cookies from every response, including redirects and
            // failed authentication challenges.
            if spec.settings.cookies {
                if let Some(jar) = &self.cookie_jar {
                    jar.store_response(&spec.context_id, &hop.url, &sent.headers);
                }
            }

            if sent.status == 401 {
                if let RequestAuth::Digest {
                    username,
                    password,
                    algorithm,
                    qop,
                    disable_retry,
                } = hop_auth
                {
                    if !*disable_retry {
                        if digest_retried {
                            let mut response = self.success(
                                sent,
                                hop.url,
                                redirects,
                                started,
                                redirect_set_cookies,
                                timings.clone(),
                            );
                            response.error = Some(
                                "digest authentication failed: the origin returned 401 after the \
                                 authenticated retry; check the username and password"
                                    .to_string(),
                            );
                            return response;
                        }
                        match digest_retry_header(
                            &hop,
                            &sent.headers,
                            username,
                            password,
                            algorithm,
                            qop,
                        ) {
                            Ok(Some(authorization)) => {
                                digest_header = Some(authorization);
                                digest_retried = true;
                                continue;
                            }
                            // No Digest challenge: leave the 401 as the final
                            // response without retrying.
                            Ok(None) => {}
                            Err(error) => {
                                let mut response = self.success(
                                    sent,
                                    hop.url,
                                    redirects,
                                    started,
                                    redirect_set_cookies,
                                    timings.clone(),
                                );
                                response.error =
                                    Some(format!("digest authentication failed: {error}"));
                                return response;
                            }
                        }
                    }
                }
            }

            let Some(location) = redirect_location_for(sent.status, &sent.headers) else {
                return self.success(
                    sent,
                    hop.url,
                    redirects,
                    started,
                    redirect_set_cookies,
                    timings.clone(),
                );
            };
            if !spec.settings.follow_redirects {
                return self.success(
                    sent,
                    hop.url,
                    redirects,
                    started,
                    redirect_set_cookies,
                    timings.clone(),
                );
            }
            if redirects as usize >= spec.settings.max_redirects {
                let current = hop.url.clone();
                return self.failure(
                    current.clone(),
                    redirects,
                    started,
                    redirect_set_cookies,
                    timings,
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
                return self.success(
                    sent,
                    hop.url,
                    redirects,
                    started,
                    redirect_set_cookies,
                    timings.clone(),
                );
            }
            // The hop's Set-Cookie values are kept separately from the final
            // response headers so cookie-token detection sees redirect logins.
            redirect_set_cookies.extend(set_cookie_headers(&sent.headers));
            // A new origin needs its own challenge/response.
            digest_header = None;
            digest_retried = false;
            redirects += 1;
        }
    }

    fn success(
        &self,
        sent: SentResponse,
        final_url: String,
        redirects: u32,
        started: Instant,
        redirect_set_cookies: Vec<(String, String)>,
        mut timings: ApiTimings,
    ) -> ApiResponse {
        let process_started = Instant::now();
        let error = sent.truncated.then(|| {
            format!(
                "response body exceeded the {} byte limit and was truncated",
                self.max_response_bytes
            )
        });
        timings.process_ms += elapsed_ms(process_started);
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
            redirect_set_cookies,
            timings,
        }
    }

    fn failure(
        &self,
        final_url: String,
        redirects: u32,
        started: Instant,
        redirect_set_cookies: Vec<(String, String)>,
        mut timings: ApiTimings,
        error: anyhow::Error,
    ) -> ApiResponse {
        let process_started = Instant::now();
        let message = format!("{error:#}");
        timings.process_ms += elapsed_ms(process_started);
        ApiResponse {
            status: 0,
            headers: Vec::new(),
            trailers: Vec::new(),
            body: Vec::new(),
            duration_ms: started.elapsed().as_millis() as u64,
            final_url,
            redirect_count: redirects,
            protocol: String::new(),
            error: Some(message),
            redirect_set_cookies,
            timings,
        }
    }

    fn cached_certificate(&self, key: &UpstreamKey) -> ConnectTimings {
        let cache = self.cert_cache.lock().expect("cert cache mutex");
        cache
            .get(key)
            .map(|entry| ConnectTimings {
                certificate_cn: entry.certificate_cn.clone(),
                certificate_issuer_cn: entry.certificate_issuer_cn.clone(),
                certificate_valid_until: entry.certificate_valid_until.clone(),
                ..Default::default()
            })
            .unwrap_or_default()
    }

    fn remember_certificate(&self, key: &UpstreamKey, timing: &ConnectTimings) {
        if timing.certificate_cn.is_none()
            && timing.certificate_issuer_cn.is_none()
            && timing.certificate_valid_until.is_none()
        {
            return;
        }
        let mut cache = self.cert_cache.lock().expect("cert cache mutex");
        cache.insert(
            key.clone(),
            ConnectTimings {
                certificate_cn: timing.certificate_cn.clone(),
                certificate_issuer_cn: timing.certificate_issuer_cn.clone(),
                certificate_valid_until: timing.certificate_valid_until.clone(),
                ..Default::default()
            },
        );
    }

    /// Drop the API cookie jar context for a collection/environment id.
    pub fn clear_cookie_context(&self, context: &str) {
        if let Some(jar) = &self.cookie_jar {
            jar.clear_context(context);
        }
    }

    /// Open a server-streaming response over HTTP/2 or HTTP/3.
    ///
    /// The request body is buffered like the unary path; only the response is
    /// streamed. Redirects are followed with the same method/body rewrite rules
    /// as [`Self::send`], bounded by the request deadline and
    /// `settings.max_redirects`. Redirect responses are never exposed as body
    /// events: their body is discarded and only the final response head is
    /// returned. `http_version: "auto"` prefers a discovered/advertised h3
    /// target for every hop and falls back to h2 when none is available.
    /// HTTP/1.1, insecure URLs and Digest retries are rejected.
    pub async fn send_streaming(&self, spec: &RequestSpec) -> Result<ApiStreamHead> {
        let target = split_target(&spec.url)?;
        let mode = streaming_preconditions(spec, &target, "streaming responses")?;

        let started = Instant::now();
        let deadline = started + spec.settings.timeout();
        let mut hop = Hop::from_spec(spec);
        let mut redirects = 0u32;

        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                bail!("request timed out after {} ms", spec.settings.timeout_ms);
            }

            let target = split_target(&hop.url)?;
            let headers = self.hop_headers(spec, &hop);
            let mut pending = self
                .open_stream_hop(
                    &hop,
                    &headers,
                    &target,
                    remaining,
                    spec.settings.verify_tls,
                    mode,
                )
                .await?;
            if spec.settings.grpc_protocol.is_grpc_web()
                && redirect_location_for(pending.status, &pending.headers).is_none()
            {
                let response_text = proxy::header(&pending.headers, "content-type")
                    .is_some_and(|value| value.to_ascii_lowercase().contains("grpc-web-text"));
                let text =
                    spec.settings.grpc_protocol == GrpcProtocol::GrpcWebText || response_text;
                pending.body =
                    ApiStreamBody::GrpcWeb(Box::new(GrpcWebBody::new(pending.body, text)));
            }

            // Record cookies from every response head, including redirects, so
            // the next hop sees the new origin's cookie scope.
            if spec.settings.cookies {
                if let Some(jar) = &self.cookie_jar {
                    jar.store_response(&spec.context_id, &hop.url, &pending.headers);
                }
            }

            let Some(location) = redirect_location_for(pending.status, &pending.headers) else {
                return Ok(ApiStreamHead {
                    status: pending.status,
                    headers: pending.headers,
                    body: pending.body,
                    final_url: hop.url,
                    redirect_count: redirects,
                    protocol: pending.protocol,
                });
            };
            if !spec.settings.follow_redirects {
                return Ok(ApiStreamHead {
                    status: pending.status,
                    headers: pending.headers,
                    body: pending.body,
                    final_url: hop.url,
                    redirect_count: redirects,
                    protocol: pending.protocol,
                });
            }
            if redirects as usize >= spec.settings.max_redirects {
                let current = hop.url.clone();
                bail!(
                    "exceeded {} redirects (last {} -> {})",
                    spec.settings.max_redirects,
                    current,
                    location
                );
            }
            if hop.follow(pending.status, &location).is_none() {
                // Unresolvable or non-HTTP target: the redirect is final.
                return Ok(ApiStreamHead {
                    status: pending.status,
                    headers: pending.headers,
                    body: pending.body,
                    final_url: hop.url,
                    redirect_count: redirects,
                    protocol: pending.protocol,
                });
            }
            redirects += 1;
            // Dropping the response body resets the redirect stream. No DATA
            // events have been emitted for it.
            drop(pending);
        }
    }

    /// Open a bidirectional-streaming request over HTTP/2 or HTTP/3.
    ///
    /// Sends the request HEADERS without END_STREAM and returns the request
    /// sender plus a pending response. The caller writes DATA as its client
    /// messages arrive, closes the request with [`ApiBidiSender::finish`], and
    /// streams the response body from [`ApiBidiResponse::head`].
    ///
    /// `http_version: "auto"` prefers a discovered/advertised h3 target and
    /// falls back to h2 when none is available. HTTP/1.1, insecure URLs and
    /// Digest retries are rejected. `Content-Encoding` is passed through as
    /// received rather than decoded. Request cookies, headers and an initial
    /// `RequestSpec` body are supported; response `Set-Cookie` headers are
    /// applied through [`Self::store_response_cookies`] once the head arrives.
    ///
    /// Redirects cannot be followed here in general: this method has already
    /// returned the request half to the caller before the response head is
    /// known. A caller that receives a redirect head may call
    /// [`Self::follow_bidi_redirect`], which only replays when
    /// [`ApiBidiHead::request_data_sent`] is false.
    pub async fn send_bidi(&self, spec: &RequestSpec) -> Result<ApiBidiHead> {
        if spec.settings.grpc_protocol.is_grpc_web() {
            bail!(
                "gRPC-Web supports unary and server-streaming calls over HTTP/1.1; \
                 client-streaming and bidirectional calls require native gRPC"
            );
        }
        let target = split_target(&spec.url)?;
        let mode = streaming_preconditions(spec, &target, "bidirectional streaming requests")?;
        self.open_bidi_hop(spec, Hop::from_spec(spec), 0, mode)
            .await
    }

    /// Follow a redirect discovered in an [`ApiBidiHead`] response.
    ///
    /// Safe only while no request DATA has been sent. The caller must have
    /// observed the redirect response head before invoking this method; the
    /// old request stream is reset and the exchange replayed against the new
    /// origin. Returns a clear error instead of duplicating side effects when
    /// request DATA may already have reached the origin.
    pub async fn follow_bidi_redirect(
        &self,
        spec: &RequestSpec,
        head: ApiBidiHead,
        status: u16,
        location: &str,
    ) -> Result<ApiBidiHead> {
        if !spec.settings.follow_redirects {
            bail!("redirect following is disabled");
        }
        if !matches!(status, 301 | 302 | 303 | 307 | 308) {
            bail!("response status {status} is not a redirect");
        }
        if head.request_data_sent() {
            bail!(
                "cannot follow redirect from {}: request DATA was already sent, so replaying \
                 could duplicate side effects",
                head.final_url
            );
        }
        if head.redirect_count as usize >= spec.settings.max_redirects {
            bail!(
                "exceeded {} redirects (last {} -> {})",
                spec.settings.max_redirects,
                head.final_url,
                location
            );
        }

        let ApiBidiHead {
            mut hop,
            redirect_count,
            sender,
            response,
            ..
        } = head;
        // Reset the old request stream before opening the next one.
        drop(sender);
        drop(response);

        let current = hop.url.clone();
        if hop.follow(status, location).is_none() {
            bail!("cannot follow redirect to {location:?} from {current}: not a usable HTTP URL");
        }
        let target = split_target(&hop.url)?;
        let mode = streaming_mode(spec, &target)?;
        let next = self
            .open_bidi_hop(spec, hop, redirect_count.saturating_add(1), mode)
            .await?;
        Ok(next)
    }

    /// Record response cookies from a streaming response head.
    ///
    /// Bidirectional streaming learns response headers after [`Self::send_bidi`]
    /// returns, so the request path cannot store them up front. `url` is the
    /// address the response actually came from (after any redirects).
    pub fn store_response_cookies(
        &self,
        spec: &RequestSpec,
        url: &str,
        headers: &[(String, String)],
    ) {
        if spec.settings.cookies {
            if let Some(jar) = &self.cookie_jar {
                jar.store_response(&spec.context_id, url, headers);
            }
        }
    }

    /// Build the per-hop request headers, reapplying cookies for the current
    /// (possibly redirected) URL.
    fn hop_headers(&self, spec: &RequestSpec, hop: &Hop) -> Vec<(String, String)> {
        let mut headers = hop.headers.clone();
        if spec.settings.cookies && spec.settings.send_cookies {
            if let Some(jar) = &self.cookie_jar {
                if let Some(cookie) = jar.cookie_header(&spec.context_id, &hop.url) {
                    merge_cookie_header(&mut headers, &cookie);
                }
            }
        }
        headers
    }

    /// Send one server-streaming request hop on the selected transport.
    async fn open_stream_hop(
        &self,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
        verify_tls: bool,
        mode: StreamingMode,
    ) -> Result<ApiStreamResponseHead> {
        self.check_host(&hop.url)?;
        match mode {
            StreamingMode::H1 => {
                self.open_h1_stream_hop(hop, headers, target, timeout, verify_tls)
                    .await
            }
            StreamingMode::H2 => {
                self.open_h2_stream_hop(hop, headers, target, timeout, verify_tls)
                    .await
            }
            StreamingMode::H3 => self
                .open_h3_stream_hop(hop, headers, target, timeout, verify_tls)
                .await?
                .ok_or_else(|| {
                    anyhow!(
                        "no HTTP/3 target available for {}:{} (no SVCB/Alt-Svc advertisement \
                         or the QUIC connection was unavailable)",
                        target.host,
                        target.port
                    )
                }),
            StreamingMode::Auto => {
                match self
                    .open_h3_stream_hop(hop, headers, target, timeout, verify_tls)
                    .await?
                {
                    Some(head) => Ok(head),
                    None => {
                        self.open_h2_stream_hop(hop, headers, target, timeout, verify_tls)
                            .await
                    }
                }
            }
        }
    }

    /// Send one server-streaming request hop over a pooled or fresh h2
    /// connection.
    async fn open_h2_stream_hop(
        &self,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
        verify_tls: bool,
    ) -> Result<ApiStreamResponseHead> {
        let key = UpstreamKey {
            tls: target.tls,
            host: target.host.clone(),
            port: target.port,
        };
        let tls_config = Arc::new(self.tls_config(&[b"h2"], verify_tls)?);

        let mut pending = None;
        if let Some(sender) = self.connections(verify_tls).h2(&key) {
            match self
                .send_h2_pending(&sender, hop, headers, target, timeout)
                .await?
            {
                Some(response) => pending = Some(response),
                // Nothing was sent; the pooled connection died while idle.
                None => self.connections(verify_tls).evict_h2(&key),
            }
        }
        let pending = match pending {
            Some(response) => response,
            None => {
                let negotiated = if target.tls {
                    tokio::time::timeout(
                        timeout,
                        proxy::connect_negotiated(
                            &target.host,
                            target.port,
                            target.tls,
                            true,
                            &tls_config,
                        ),
                    )
                    .await
                    .map_err(|_| anyhow!("upstream connect timed out"))??
                } else {
                    let (sender, _timings) = tokio::time::timeout(
                        timeout,
                        proxy::connect_h2c_timed(&target.host, target.port),
                    )
                    .await
                    .map_err(|_| anyhow!("upstream connect timed out"))??;
                    Negotiated::H2(sender)
                };
                match negotiated {
                    Negotiated::H2(sender) => {
                        self.connections(verify_tls).put_h2(key, sender.clone());
                        self.send_h2_pending(&sender, hop, headers, target, timeout)
                            .await?
                            .ok_or_else(|| anyhow!("h2 connection unavailable"))?
                    }
                    Negotiated::H1(_) => bail!(
                        "origin {}:{} did not negotiate HTTP/2",
                        target.host,
                        target.port
                    ),
                }
            }
        };

        Ok(ApiStreamResponseHead {
            status: pending.status,
            headers: pending.headers,
            body: ApiStreamBody::H2(Box::new(pending.body)),
            protocol: StreamProtocol::H2,
        })
    }

    /// Send one server-streaming request hop over a discovered h3 target.
    ///
    /// `Ok(None)` means no h3 target was available or the QUIC connection
    /// could not be used before the request was sent, so `auto` may fall back
    /// to h2. Errors after the request went out are returned as `Err` so a
    /// streaming request is never replayed.
    async fn open_h3_stream_hop(
        &self,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
        verify_tls: bool,
    ) -> Result<Option<ApiStreamResponseHead>> {
        let candidates = self.pool.h3().targets(&target.host, target.port).await;
        if candidates.is_empty() {
            return Ok(None);
        }
        let tls_config = self.tls_config(&[b"h3"], verify_tls)?;

        for candidate in candidates {
            let opened = self
                .connections(verify_tls)
                .h3()
                .send_request_streaming(
                    &tls_config,
                    h3_upstream::H3StreamRequest {
                        method: &hop.method,
                        host: &target.host,
                        port: target.port,
                        connect_host: &candidate.host,
                        connect_port: candidate.port,
                        connect_addresses: &candidate.addresses,
                        path: &target.path,
                        headers,
                        content_length: (!hop.body.is_empty()).then_some(hop.body.len()),
                        timeout,
                    },
                )
                .await;
            match opened {
                Ok(Some(mut streaming)) => {
                    if !hop.body.is_empty() {
                        streaming
                            .send_data(Bytes::from(hop.body.clone()), timeout)
                            .await?;
                    }
                    let pending = streaming.finish(&[], timeout).await?;
                    return Ok(Some(ApiStreamResponseHead {
                        status: pending.status,
                        headers: pending.headers,
                        body: ApiStreamBody::H3(Box::new(h3_upstream::H3ResponseBody::Full(
                            Box::new(pending.body),
                        ))),
                        protocol: StreamProtocol::H3,
                    }));
                }
                Ok(None) => self
                    .pool
                    .h3()
                    .evict_target(&target.host, target.port, &candidate),
                Err(error) => return Err(error),
            }
        }
        Ok(None)
    }

    /// Open one server-streaming request hop over HTTP/1.1 (gRPC-Web).
    async fn open_h1_stream_hop(
        &self,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
        verify_tls: bool,
    ) -> Result<ApiStreamResponseHead> {
        let tls_config = Arc::new(self.tls_config(&[b"http/1.1"], verify_tls)?);
        let (negotiated, _timings) = tokio::time::timeout(
            timeout,
            proxy::connect_negotiated_timed(
                &target.host,
                target.port,
                target.tls,
                false,
                &tls_config,
            ),
        )
        .await
        .map_err(|_| anyhow!("upstream connect timed out"))??;
        let Negotiated::H1(mut upstream) = negotiated else {
            bail!(
                "origin {}:{} did not negotiate HTTP/1.1",
                target.host,
                target.port
            );
        };
        let head = build_h1_head(hop, headers, target);
        tokio::time::timeout(timeout, async {
            upstream.write_all(head.as_bytes()).await?;
            if !hop.body.is_empty() {
                upstream.write_all(&hop.body).await?;
            }
            upstream.flush().await
        })
        .await
        .map_err(|_| anyhow!("upstream write timed out"))?
        .context("write upstream request")?;

        let mut reader = FramedReader::new(upstream, Vec::new());
        let (status, response_headers) = tokio::time::timeout(timeout, read_h1_head(&mut reader))
            .await
            .map_err(|_| anyhow!("upstream response timed out"))??;
        let body = H1Body::new(reader, &hop.method, status, &response_headers);
        Ok(ApiStreamResponseHead {
            status,
            headers: response_headers,
            body: ApiStreamBody::H1(Box::new(body)),
            protocol: StreamProtocol::H1,
        })
    }

    /// Open one bidi request hop on the selected transport.
    async fn open_bidi_hop(
        &self,
        spec: &RequestSpec,
        hop: Hop,
        redirect_count: u32,
        mode: StreamingMode,
    ) -> Result<ApiBidiHead> {
        self.check_host(&hop.url)?;
        let target = split_target(&hop.url)?;
        match mode {
            StreamingMode::H2 => self.open_h2_bidi_hop(spec, &hop, redirect_count).await,
            StreamingMode::H3 => self
                .open_h3_bidi_hop(spec, &hop, redirect_count)
                .await?
                .ok_or_else(|| {
                    anyhow!(
                        "no HTTP/3 target available for {}:{} (no SVCB/Alt-Svc advertisement \
                         or the QUIC connection was unavailable)",
                        target.host,
                        target.port
                    )
                }),
            StreamingMode::Auto => match self.open_h3_bidi_hop(spec, &hop, redirect_count).await? {
                Some(head) => Ok(head),
                None => self.open_h2_bidi_hop(spec, &hop, redirect_count).await,
            },
            StreamingMode::H1 => bail!("bidirectional streaming requires HTTP/2 or HTTP/3"),
        }
    }

    /// Open one bidi request hop over a pooled or fresh h2 connection, sending
    /// any buffered initial body.
    async fn open_h2_bidi_hop(
        &self,
        spec: &RequestSpec,
        hop: &Hop,
        redirect_count: u32,
    ) -> Result<ApiBidiHead> {
        let target = split_target(&hop.url)?;
        let timeout = spec.settings.timeout();
        let headers = self.hop_headers(spec, hop);
        let tls_config = Arc::new(self.tls_config(&[b"h2"], spec.settings.verify_tls)?);

        let key = UpstreamKey {
            tls: target.tls,
            host: target.host.clone(),
            port: target.port,
        };
        let mut request = None;
        if let Some(sender) = self.connections(spec.settings.verify_tls).h2(&key) {
            match self
                .send_bidi_request(&sender, hop, &headers, &target, timeout)
                .await?
            {
                Some(sent) => request = Some(sent),
                // Nothing was sent; the pooled connection died while idle.
                None => self.connections(spec.settings.verify_tls).evict_h2(&key),
            }
        }
        let mut request = match request {
            Some(request) => request,
            None => {
                let negotiated = if target.tls {
                    tokio::time::timeout(
                        timeout,
                        proxy::connect_negotiated(
                            &target.host,
                            target.port,
                            target.tls,
                            true,
                            &tls_config,
                        ),
                    )
                    .await
                    .map_err(|_| anyhow!("upstream connect timed out"))??
                } else {
                    let (sender, _timings) = tokio::time::timeout(
                        timeout,
                        proxy::connect_h2c_timed(&target.host, target.port),
                    )
                    .await
                    .map_err(|_| anyhow!("upstream connect timed out"))??;
                    Negotiated::H2(sender)
                };
                match negotiated {
                    Negotiated::H2(sender) => {
                        self.connections(spec.settings.verify_tls)
                            .put_h2(key, sender.clone());
                        self.send_bidi_request(&sender, hop, &headers, &target, timeout)
                            .await?
                            .ok_or_else(|| anyhow!("h2 connection unavailable"))?
                    }
                    Negotiated::H1(_) => bail!(
                        "origin {}:{} did not negotiate HTTP/2",
                        target.host,
                        target.port
                    ),
                }
            }
        };

        // A RequestSpec body is sent ahead of the streamed DATA messages. It is
        // already bounded by the spec parser's multipart/body limits.
        if !hop.body.is_empty() {
            tokio::time::timeout(timeout, request.send_data(Bytes::from(hop.body.clone())))
                .await
                .map_err(|_| anyhow!("upstream request body timed out"))?
                .context("send initial h2 request body")?;
        }

        let initial_body_bytes = hop.body.len();
        let (sender, response) = request.split();
        Ok(ApiBidiHead {
            final_url: hop.url.clone(),
            redirect_count,
            initial_body_bytes,
            sender: ApiBidiSender::H2(Box::new(sender)),
            response: Some(ApiBidiResponse::H2(response)),
            hop: hop.clone(),
        })
    }

    /// Open one bidi request hop over a discovered h3 target, sending any
    /// buffered initial body.
    async fn open_h3_bidi_hop(
        &self,
        spec: &RequestSpec,
        hop: &Hop,
        redirect_count: u32,
    ) -> Result<Option<ApiBidiHead>> {
        let target = split_target(&hop.url)?;
        let timeout = spec.settings.timeout();
        let headers = self.hop_headers(spec, hop);
        let candidates = self.pool.h3().targets(&target.host, target.port).await;
        if candidates.is_empty() {
            return Ok(None);
        }
        let tls_config = self.tls_config(&[b"h3"], spec.settings.verify_tls)?;

        for candidate in candidates {
            let opened = self
                .connections(spec.settings.verify_tls)
                .h3()
                .send_request_streaming(
                    &tls_config,
                    h3_upstream::H3StreamRequest {
                        method: &hop.method,
                        host: &target.host,
                        port: target.port,
                        connect_host: &candidate.host,
                        connect_port: candidate.port,
                        connect_addresses: &candidate.addresses,
                        path: &target.path,
                        headers: &headers,
                        // More DATA arrives through the client stream.
                        content_length: None,
                        timeout,
                    },
                )
                .await;
            match opened {
                Ok(Some(mut streaming)) => {
                    if !hop.body.is_empty() {
                        streaming
                            .send_data(Bytes::from(hop.body.clone()), timeout)
                            .await?;
                    }
                    let initial_body_bytes = hop.body.len();
                    let (sender, response) = streaming.split();
                    return Ok(Some(ApiBidiHead {
                        final_url: hop.url.clone(),
                        redirect_count,
                        initial_body_bytes,
                        sender: ApiBidiSender::H3(Box::new(sender)),
                        response: Some(ApiBidiResponse::H3(response)),
                        hop: hop.clone(),
                    }));
                }
                Ok(None) => self
                    .pool
                    .h3()
                    .evict_target(&target.host, target.port, &candidate),
                Err(error) => return Err(error),
            }
        }
        Ok(None)
    }

    async fn send_bidi_request(
        &self,
        sender: &h2::client::SendRequest<Bytes>,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
    ) -> Result<Option<h2_upstream::StreamingRequest>> {
        // The body arrives as DATA frames, so no content-length is announced.
        h2_upstream::send_request_streaming(
            sender,
            &hop.method,
            target.tls,
            &target.host,
            target.port,
            &target.path,
            headers,
            None,
            timeout,
        )
        .await
    }

    async fn send_once(
        &self,
        hop: &Hop,
        headers: &[(String, String)],
        timeout: Duration,
        http_version: &str,
        verify_tls: bool,
        timings: &mut ApiTimings,
    ) -> Result<SentResponse> {
        let target = split_target(&hop.url)?;

        match http_version {
            "h1" => {
                self.send_tcp(
                    TcpRequest {
                        hop,
                        headers,
                        target: &target,
                        timeout,
                        mode: TimeoutTarget::H1,
                        verify_tls,
                    },
                    timings,
                )
                .await
            }
            "h2" => {
                // HTTPS negotiates h2 via ALPN; plaintext uses prior-knowledge h2c.
                self.send_tcp(
                    TcpRequest {
                        hop,
                        headers,
                        target: &target,
                        timeout,
                        mode: TimeoutTarget::H2,
                        verify_tls,
                    },
                    timings,
                )
                .await
            }
            "h2c" => {
                if target.tls {
                    bail!("http_version \"h2c\" requires an http:// URL");
                }
                self.send_tcp(
                    TcpRequest {
                        hop,
                        headers,
                        target: &target,
                        timeout,
                        mode: TimeoutTarget::H2,
                        verify_tls,
                    },
                    timings,
                )
                .await
            }
            "h3" => {
                if !target.tls {
                    bail!("http_version \"h3\" requires an https:// URL");
                }
                let Some(response) = self
                    .try_h3(hop, headers, &target, timeout, verify_tls, timings)
                    .await?
                else {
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
                    let h3_probe_started = Instant::now();
                    if let Some(response) = self
                        .try_h3(hop, headers, &target, timeout, verify_tls, timings)
                        .await?
                    {
                        return Ok(response);
                    }
                    timings.socket_ms += elapsed_ms(h3_probe_started);
                }
                self.send_tcp(
                    TcpRequest {
                        hop,
                        headers,
                        target: &target,
                        timeout,
                        mode: TimeoutTarget::Auto,
                        verify_tls,
                    },
                    timings,
                )
                .await
            }
        }
    }

    /// HTTP/1.1 or HTTP/2 over TCP. `mode` selects the negotiation rules.
    async fn send_tcp(
        &self,
        request: TcpRequest<'_>,
        timings: &mut ApiTimings,
    ) -> Result<SentResponse> {
        let TcpRequest {
            hop,
            headers,
            target,
            timeout,
            mode,
            verify_tls,
        } = request;
        let key = UpstreamKey {
            tls: target.tls,
            host: target.host.clone(),
            port: target.port,
        };
        // Plaintext HTTP only uses h2 for explicit h2/h2c; `auto` keeps h1
        // unless TLS ALPN offers h2. HTTPS negotiates h2 via ALPN.
        let allow_h2 = match mode {
            TimeoutTarget::H1 => false,
            TimeoutTarget::H2 => true,
            TimeoutTarget::Auto => target.tls,
        };
        let alpn: &[&[u8]] = if allow_h2 {
            &[b"h2", b"http/1.1"]
        } else {
            &[b"http/1.1"]
        };
        let setup_started = Instant::now();
        let tls_config = Arc::new(self.tls_config(alpn, verify_tls)?);
        timings.socket_ms += elapsed_ms(setup_started);

        if allow_h2 {
            let pool_started = Instant::now();
            let pooled = self.connections(verify_tls).h2(&key);
            timings.socket_ms += elapsed_ms(pool_started);
            if let Some(sender) = pooled {
                let cached = self.cached_certificate(&key);
                timings.add_connect(&cached);
                match self
                    .send_h2(&sender, hop, headers, target, timeout, timings)
                    .await?
                {
                    Some(response) => return Ok(response),
                    // Nothing was sent; the pooled connection died while idle.
                    None => self.connections(verify_tls).evict_h2(&key),
                }
            }
        }

        let (negotiated, connect_timings) = if allow_h2 && !target.tls {
            let (sender, connect_timings) =
                tokio::time::timeout(timeout, proxy::connect_h2c_timed(&target.host, target.port))
                    .await
                    .map_err(|_| anyhow!("upstream connect timed out"))??;
            (Negotiated::H2(sender), connect_timings)
        } else {
            tokio::time::timeout(
                timeout,
                proxy::connect_negotiated_timed(
                    &target.host,
                    target.port,
                    target.tls,
                    allow_h2,
                    &tls_config,
                ),
            )
            .await
            .map_err(|_| anyhow!("upstream connect timed out"))??
        };
        timings.add_connect(&connect_timings);
        self.remember_certificate(&key, &connect_timings);

        match negotiated {
            Negotiated::H2(sender) => {
                self.connections(verify_tls).put_h2(key, sender.clone());
                self.send_h2(&sender, hop, headers, target, timeout, timings)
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
                self.send_h1(upstream, hop, headers, target, timeout, timings)
                    .await
            }
        }
    }

    /// Complete an NTLMv2 handshake over one fresh HTTP/1.1 connection.
    ///
    /// NTLM is connection-oriented, so the probe, Type 1 negotiate and Type 3
    /// authenticate exchange all run on the same socket with `keep-alive`.
    /// The request body is only sent on the authenticated Type 3 exchange so
    /// unauthenticated attempts cannot trigger side effects.
    async fn send_ntlm_hop(
        &self,
        hop: &Hop,
        headers: &[(String, String)],
        credentials: &api_ntlm::NtlmCredentials,
        timeout: Duration,
        verify_tls: bool,
        timings: &mut ApiTimings,
    ) -> Result<SentResponse> {
        let target = split_target(&hop.url)?;
        let tls_config = Arc::new(self.tls_config(&[b"http/1.1"], verify_tls)?);
        let (negotiated, connect_timings) = proxy::connect_negotiated_timed(
            &target.host,
            target.port,
            target.tls,
            false,
            &tls_config,
        )
        .await?;
        timings.add_connect(&connect_timings);
        let key = UpstreamKey {
            tls: target.tls,
            host: target.host.clone(),
            port: target.port,
        };
        self.remember_certificate(&key, &connect_timings);
        let Negotiated::H1(mut upstream) = negotiated else {
            bail!("NTLM authentication requires HTTP/1.1");
        };
        let base_headers: Vec<(String, String)> = headers
            .iter()
            .filter(|(name, _)| !name.eq_ignore_ascii_case("authorization"))
            .cloned()
            .collect();

        // Probe without credentials, without a body.
        let first = ntlm_exchange(
            &mut upstream,
            NtlmRequest {
                hop,
                headers: &base_headers,
                authorization: None,
                body: &[],
                timeout,
                cap: self.max_response_bytes,
            },
            timings,
        )
        .await?;
        if first.status != 401 {
            return Ok(first);
        }
        let Some(challenge) = ntlm_challenge(&first.headers)? else {
            // A non-NTLM 401 (e.g. Basic-only) is surfaced as-is.
            return Ok(first);
        };
        let type2_bytes = if let Some(token) = challenge {
            // Some origins send the Type 2 challenge in the first 401.
            token
        } else {
            let type1 =
                base64::engine::general_purpose::STANDARD.encode(api_ntlm::negotiate_message());
            let second = ntlm_exchange(
                &mut upstream,
                NtlmRequest {
                    hop,
                    headers: &base_headers,
                    authorization: Some(&type1),
                    body: &[],
                    timeout,
                    cap: self.max_response_bytes,
                },
                timings,
            )
            .await?;
            if second.status != 401 {
                return Ok(second);
            }
            let Some(challenge) = ntlm_challenge(&second.headers)? else {
                return Ok(second);
            };
            challenge.ok_or_else(|| anyhow!("NTLM Type 2 challenge token is missing"))?
        };
        let type2 = api_ntlm::parse_type2(&type2_bytes).map_err(|message| anyhow!("{message}"))?;
        let type3 = api_ntlm::authenticate_message(&type2, credentials)
            .map_err(|message| anyhow!("{message}"))?;
        let type3 = base64::engine::general_purpose::STANDARD.encode(type3);
        ntlm_exchange(
            &mut upstream,
            NtlmRequest {
                hop,
                headers: &base_headers,
                authorization: Some(&type3),
                body: &hop.body,
                timeout,
                cap: self.max_response_bytes,
            },
            timings,
        )
        .await
    }

    async fn send_h2(
        &self,
        sender: &h2::client::SendRequest<Bytes>,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
        timings: &mut ApiTimings,
    ) -> Result<Option<SentResponse>> {
        let ttfb_started = Instant::now();
        let Some(pending) = self
            .send_h2_pending(sender, hop, headers, target, timeout)
            .await?
        else {
            return Ok(None);
        };
        timings.ttfb_ms += elapsed_ms(ttfb_started);
        let response = self.read_h2_response(pending, timeout, timings).await?;
        Ok(Some(response))
    }

    /// Send one h2 request and stop at the response headers, leaving the body
    /// open. Shared by the buffered unary path and server streaming.
    async fn send_h2_pending(
        &self,
        sender: &h2::client::SendRequest<Bytes>,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
    ) -> Result<Option<h2_upstream::PendingResponse>> {
        h2_upstream::send_request(
            sender,
            h2_upstream::H2Request {
                method: &hop.method,
                tls: target.tls,
                host: &target.host,
                port: target.port,
                path: &target.path,
                headers,
                body: &hop.body,
                trailers: &[],
                timeout,
            },
        )
        .await
    }

    async fn send_h1(
        &self,
        upstream: Upstream,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
        timings: &mut ApiTimings,
    ) -> Result<SentResponse> {
        let head = build_h1_head(hop, headers, target);
        let ttfb_started = Instant::now();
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
            read_h1_response(
                &mut reader,
                &hop.method,
                self.max_response_bytes,
                timings,
                ttfb_started,
            ),
        )
        .await
        .map_err(|_| anyhow!("upstream response timed out"))?
    }

    /// Try every discovered h3 target, returning `None` when none is available
    /// (nothing was sent) so the caller can fall back to h1/h2.
    async fn try_h3(
        &self,
        hop: &Hop,
        headers: &[(String, String)],
        target: &Target,
        timeout: Duration,
        verify_tls: bool,
        timings: &mut ApiTimings,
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
            let ttfb_started = Instant::now();
            let pending = self
                .connections(verify_tls)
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
                        headers,
                        body: &hop.body,
                        trailers: &[],
                        timeout,
                    },
                )
                .await;
            match pending {
                Ok(Some(pending)) => {
                    timings.ttfb_ms += elapsed_ms(ttfb_started);
                    let response = self.read_h3_response(pending, timeout, timings).await?;
                    return Ok(Some(response));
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
        timings: &mut ApiTimings,
    ) -> Result<SentResponse> {
        let download_started = Instant::now();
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
        timings.download_ms += elapsed_ms(download_started);
        let process_started = Instant::now();
        let (body, decoded_truncated) = decode_body(body, &headers, self.max_response_bytes);
        timings.process_ms += elapsed_ms(process_started);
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
        timings: &mut ApiTimings,
    ) -> Result<SentResponse> {
        let download_started = Instant::now();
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
        timings.download_ms += elapsed_ms(download_started);
        let process_started = Instant::now();
        let (body, decoded_truncated) = decode_body(body, &headers, self.max_response_bytes);
        timings.process_ms += elapsed_ms(process_started);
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

struct TcpRequest<'a> {
    hop: &'a Hop,
    headers: &'a [(String, String)],
    target: &'a Target,
    timeout: Duration,
    mode: TimeoutTarget,
    verify_tls: bool,
}

struct NtlmRequest<'a> {
    hop: &'a Hop,
    headers: &'a [(String, String)],
    authorization: Option<&'a str>,
    body: &'a [u8],
    timeout: Duration,
    cap: usize,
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
#[derive(Clone)]
pub struct RequestSpec {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// Request body bytes after `raw`/`json`/`base64`/`graphql` decoding or
    /// multipart assembly.
    pub body: Vec<u8>,
    /// Resolved auth. Basic/Bearer/API-key arrive as headers; only Digest is
    /// interpreted here.
    pub auth: RequestAuth,
    /// Cookie-jar namespace (collection or environment id).
    pub context_id: String,
    pub settings: RequestSettings,
}

// Redact credential-bearing headers and the Digest password so a stray debug
// log can never print a secret.
impl std::fmt::Debug for RequestSpec {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RequestSpec")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("headers", &RedactedHeaders(&self.headers))
            .field("body_len", &self.body.len())
            .field("auth", &self.auth)
            .field("context_id", &self.context_id)
            .field("settings", &self.settings)
            .finish()
    }
}

struct RedactedHeaders<'a>(&'a [(String, String)]);

impl std::fmt::Debug for RedactedHeaders<'_> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut list = formatter.debug_list();
        for (name, value) in self.0 {
            if matches!(
                name.to_ascii_lowercase().as_str(),
                "authorization" | "proxy-authorization" | "cookie" | "set-cookie"
            ) {
                list.entry(&format!("{name}: [redacted]"));
            } else {
                list.entry(&format!("{name}: {value}"));
            }
        }
        list.finish()
    }
}

/// Authentication that the transport itself must perform.
#[derive(Clone, PartialEq, Eq, Default)]
pub enum RequestAuth {
    #[default]
    None,
    /// RFC 7616 Digest; retried on a matching 401.
    Digest {
        username: String,
        password: String,
        algorithm: String,
        qop: String,
        disable_retry: bool,
    },
    /// NTLMv2 challenge-response handshake over HTTP/1.1.
    Ntlm {
        username: String,
        password: String,
        domain: String,
        workstation: String,
    },
}

// Never render passwords, even through `{:?}` of a whole RequestSpec.
impl std::fmt::Debug for RequestAuth {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::None => formatter.write_str("None"),
            Self::Digest {
                username,
                algorithm,
                qop,
                disable_retry,
                ..
            } => formatter
                .debug_struct("Digest")
                .field("username", username)
                .field("password", &"[redacted]")
                .field("algorithm", algorithm)
                .field("qop", qop)
                .field("disable_retry", disable_retry)
                .finish(),
            Self::Ntlm {
                username,
                domain,
                workstation,
                ..
            } => formatter
                .debug_struct("Ntlm")
                .field("username", username)
                .field("password", &"[redacted]")
                .field("domain", domain)
                .field("workstation", workstation)
                .finish(),
        }
    }
}

/// Wire protocol used for gRPC calls sent through the generic API client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GrpcProtocol {
    /// Native gRPC framing over HTTP/2 or HTTP/3.
    #[default]
    Grpc,
    /// gRPC-Web binary framing over HTTP/1.1.
    GrpcWeb,
    /// gRPC-Web with base64-encoded body chunks over HTTP/1.1.
    GrpcWebText,
}

impl GrpcProtocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Grpc => "grpc",
            Self::GrpcWeb => "grpc-web",
            Self::GrpcWebText => "grpc-web-text",
        }
    }

    pub fn is_grpc_web(self) -> bool {
        !matches!(self, Self::Grpc)
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Grpc => "application/grpc+proto",
            Self::GrpcWeb => "application/grpc-web+proto",
            Self::GrpcWebText => "application/grpc-web-text+proto",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "" | "grpc" => Ok(Self::Grpc),
            "grpc-web" | "grpcweb" => Ok(Self::GrpcWeb),
            "grpc-web-text" | "grpcwebtext" => Ok(Self::GrpcWebText),
            other => bail!("grpc_protocol must be grpc, grpc-web or grpc-web-text (got {other:?})"),
        }
    }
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
    /// Apply and persist cookies in the configured jar (default true).
    pub cookies: bool,
    /// Send jar cookies on outbound requests (default true). When false,
    /// response `Set-Cookie` headers are still stored for a later applied
    /// session, but existing jar cookies are not attached.
    pub send_cookies: bool,
    /// Native gRPC, gRPC-Web binary or gRPC-Web base64 text framing.
    pub grpc_protocol: GrpcProtocol,
    /// Extra header names that carry credentials. Like `Authorization`, they
    /// are dropped when a redirect leaves the origin.
    pub credential_headers: Vec<String>,
}

impl Default for RequestSettings {
    fn default() -> Self {
        Self {
            timeout_ms: DEFAULT_TIMEOUT_MS,
            follow_redirects: true,
            max_redirects: MAX_REDIRECTS,
            http_version: "auto".to_string(),
            verify_tls: true,
            cookies: true,
            send_cookies: true,
            grpc_protocol: GrpcProtocol::Grpc,
            credential_headers: Vec::new(),
        }
    }
}

impl RequestSettings {
    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms.max(1))
    }
}

/// Measured phase timings and TLS certificate metadata for one API send.
#[derive(Debug, Clone, Default)]
pub struct ApiTimings {
    pub prepare_ms: f64,
    pub socket_ms: f64,
    pub dns_ms: f64,
    pub tcp_ms: f64,
    pub tls_ms: f64,
    pub ttfb_ms: f64,
    pub download_ms: f64,
    pub process_ms: f64,
    pub certificate_cn: Option<String>,
    pub certificate_issuer_cn: Option<String>,
    pub certificate_valid_until: Option<String>,
}

impl ApiTimings {
    fn add_connect(&mut self, timing: &ConnectTimings) {
        self.dns_ms += timing.dns_ms;
        self.tcp_ms += timing.tcp_ms;
        self.tls_ms += timing.tls_ms;
        self.socket_ms += timing.socket_ms;
        if timing.certificate_cn.is_some() {
            self.certificate_cn = timing.certificate_cn.clone();
        }
        if timing.certificate_issuer_cn.is_some() {
            self.certificate_issuer_cn = timing.certificate_issuer_cn.clone();
        }
        if timing.certificate_valid_until.is_some() {
            self.certificate_valid_until = timing.certificate_valid_until.clone();
        }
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
    /// Raw `Set-Cookie` headers from intermediate redirect responses, in the
    /// order they were followed. The final response's headers are in `headers`.
    pub redirect_set_cookies: Vec<(String, String)>,
    pub timings: ApiTimings,
}

impl ApiResponse {
    pub fn is_success(&self) -> bool {
        self.error.is_none()
    }
}

/// Transport protocol used by a streaming API exchange.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamProtocol {
    H1,
    H2,
    H3,
}

impl StreamProtocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::H1 => "http/1.1",
            Self::H2 => "h2",
            Self::H3 => "h3",
        }
    }
}

impl std::fmt::Display for StreamProtocol {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// Response body of a server-streaming or bidirectional request.
///
/// The daemon drives either variant without knowing which transport produced
/// it: h2 flow-control capacity is released as each chunk is read.
pub enum ApiStreamBody {
    H1(Box<H1Body>),
    H2(Box<h2::RecvStream>),
    H3(Box<h3_upstream::H3ResponseBody>),
    GrpcWeb(Box<GrpcWebBody>),
}

impl ApiStreamBody {
    pub fn protocol(&self) -> StreamProtocol {
        match self {
            Self::H1(_) => StreamProtocol::H1,
            Self::H2(_) => StreamProtocol::H2,
            Self::H3(_) => StreamProtocol::H3,
            Self::GrpcWeb(body) => body.inner.protocol(),
        }
    }

    /// Read the next DATA chunk. Returns `None` once the body ends.
    pub async fn next_chunk(&mut self, timeout: Duration) -> Result<Option<Bytes>> {
        match self {
            Self::H1(body) => body.next_chunk(timeout).await,
            Self::H2(stream) => {
                let frame = tokio::time::timeout(timeout, stream.data())
                    .await
                    .map_err(|_| anyhow!("h2 response body timed out"))?;
                let Some(data) = frame else {
                    return Ok(None);
                };
                let data = data.context("read h2 response body")?;
                stream
                    .flow_control()
                    .release_capacity(data.len())
                    .context("release h2 flow control")?;
                Ok(Some(data))
            }
            Self::H3(stream) => tokio::time::timeout(timeout, stream.recv_data())
                .await
                .map_err(|_| anyhow!("h3 response body timed out"))?,
            Self::GrpcWeb(body) => body.next_chunk(timeout).await,
        }
    }

    /// Read the response trailer HEADERS block, if any.
    pub async fn trailers(&mut self, timeout: Duration) -> Result<Vec<(String, String)>> {
        match self {
            Self::H1(body) => Ok(body.trailers()),
            Self::H2(stream) => tokio::time::timeout(timeout, h2_upstream::read_trailers(stream))
                .await
                .map_err(|_| anyhow!("h2 response trailers timed out"))?,
            Self::H3(stream) => tokio::time::timeout(timeout, stream.recv_trailers())
                .await
                .map_err(|_| anyhow!("h3 response trailers timed out"))?,
            Self::GrpcWeb(body) => body.trailers(timeout).await,
        }
    }
}

/// Response head shared by server-streaming and bidirectional exchanges.
pub struct ApiStreamResponseHead {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: ApiStreamBody,
    pub protocol: StreamProtocol,
}

/// Response head of a server-streaming request; the body is still arriving.
pub struct ApiStreamHead {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: ApiStreamBody,
    pub final_url: String,
    pub redirect_count: u32,
    pub protocol: StreamProtocol,
}

/// Request half of a bidirectional-streaming exchange.
///
/// HEADERS have gone out without END_STREAM. The caller writes request DATA
/// through [`Self::send_data`] and closes the request with [`Self::finish`].
pub enum ApiBidiSender {
    H2(Box<h2_upstream::StreamingSender>),
    H3(Box<h3_upstream::H3StreamingSender>),
}

impl ApiBidiSender {
    pub fn protocol(&self) -> StreamProtocol {
        match self {
            Self::H2(_) => StreamProtocol::H2,
            Self::H3(_) => StreamProtocol::H3,
        }
    }

    /// Whether non-empty request DATA has been sent on this stream.
    pub fn has_sent_data(&self) -> bool {
        match self {
            Self::H2(sender) => sender.has_sent_data(),
            Self::H3(sender) => sender.has_sent_data(),
        }
    }

    /// Send one request DATA chunk.
    pub async fn send_data(&mut self, data: Bytes, timeout: Duration) -> Result<()> {
        match self {
            Self::H2(sender) => tokio::time::timeout(timeout, sender.send_data(data))
                .await
                .map_err(|_| anyhow!("request body timed out"))?,
            Self::H3(sender) => sender.send_data(data, timeout).await,
        }
    }

    /// Close the request stream, sending trailers when present.
    pub async fn finish(&mut self, trailers: &[(String, String)], timeout: Duration) -> Result<()> {
        match self {
            Self::H2(sender) => sender.finish(trailers),
            Self::H3(sender) => sender.finish(trailers, timeout).await,
        }
    }
}

/// Response half of a bidirectional-streaming exchange.
pub enum ApiBidiResponse {
    H2(h2_upstream::PendingResponseFuture),
    H3(h3_upstream::H3PendingResponseFuture),
}

impl ApiBidiResponse {
    pub fn protocol(&self) -> StreamProtocol {
        match self {
            Self::H2(_) => StreamProtocol::H2,
            Self::H3(_) => StreamProtocol::H3,
        }
    }

    /// Wait for the response HEADERS, bounded by `timeout`.
    pub async fn head(self, timeout: Duration) -> Result<ApiStreamResponseHead> {
        match self {
            Self::H2(future) => {
                let pending = future.head(timeout).await?;
                Ok(ApiStreamResponseHead {
                    status: pending.status,
                    headers: pending.headers,
                    body: ApiStreamBody::H2(Box::new(pending.body)),
                    protocol: StreamProtocol::H2,
                })
            }
            Self::H3(future) => {
                let pending = future.head(timeout).await?;
                Ok(ApiStreamResponseHead {
                    status: pending.status,
                    headers: pending.headers,
                    body: ApiStreamBody::H3(Box::new(h3_upstream::H3ResponseBody::Recv(Box::new(
                        pending.body,
                    )))),
                    protocol: StreamProtocol::H3,
                })
            }
        }
    }
}

/// Request head of a bidirectional-streaming exchange.
///
/// HEADERS have gone out without END_STREAM. The caller writes request DATA
/// through [`Self::sender`] and awaits the response head through
/// [`Self::take_response`]; neither half needs the other to make progress.
pub struct ApiBidiHead {
    /// URL the request was sent to on this hop.
    pub final_url: String,
    /// Redirects followed to reach [`Self::final_url`].
    pub redirect_count: u32,
    /// Length of any `RequestSpec` body already sent on this hop.
    pub initial_body_bytes: usize,
    pub sender: ApiBidiSender,
    /// Response half; taken exactly once by the caller that waits for the head.
    pub response: Option<ApiBidiResponse>,
    /// Hop state kept for [`crate::ApiClient::follow_bidi_redirect`].
    hop: Hop,
}

impl ApiBidiHead {
    /// Take the response future. Returns `None` when it was already consumed,
    /// which happens when a redirect head was observed before the caller
    /// started streaming.
    pub fn take_response(&mut self) -> Option<ApiBidiResponse> {
        self.response.take()
    }

    /// Whether any request DATA has been sent on this hop.
    ///
    /// Redirects may only be followed while this is `false`; replaying after
    /// DATA could duplicate side effects at the origin.
    pub fn request_data_sent(&self) -> bool {
        self.sender.has_sent_data()
    }
}

/// Which streaming transport the caller asked for (`auto` prefers h3 when the
/// origin advertises it, then falls back to h2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamingMode {
    Auto,
    H2,
    H3,
    /// HTTP/1.1 streaming, used by gRPC-Web (binary or base64 text).
    H1,
}

/// Shared transport restrictions for streaming requests.
fn streaming_preconditions(
    spec: &RequestSpec,
    target: &Target,
    what: &str,
) -> Result<StreamingMode> {
    if matches!(spec.auth, RequestAuth::Digest { .. }) {
        bail!("digest authentication is not supported for {what}");
    }
    if matches!(spec.auth, RequestAuth::Ntlm { .. }) {
        bail!("NTLM authentication is not supported for {what}");
    }
    if spec.settings.grpc_protocol.is_grpc_web() {
        return Ok(StreamingMode::H1);
    }
    if !target.tls && spec.settings.http_version == "h3" {
        bail!(
            "{what} require an https:// URL for HTTP/3 (got {})",
            spec.url
        );
    }
    let mode = streaming_mode(spec, target)?;
    if !target.tls && !matches!(mode, StreamingMode::H2) && spec.settings.http_version != "auto" {
        bail!("{what} require an https:// URL (got {})", spec.url);
    }
    Ok(mode)
}

fn streaming_mode(spec: &RequestSpec, target: &Target) -> Result<StreamingMode> {
    match spec.settings.http_version.as_str() {
        "auto" => Ok(if target.tls {
            StreamingMode::Auto
        } else {
            StreamingMode::H2
        }),
        "h2" => Ok(StreamingMode::H2),
        "h2c" => {
            if target.tls {
                bail!("http_version \"h2c\" requires an http:// URL");
            }
            Ok(StreamingMode::H2)
        }
        "h3" => Ok(StreamingMode::H3),
        other => bail!(
            "streaming requests require HTTP/2 or HTTP/3 (http_version is {other:?}); \
             use \"h2\", \"h2c\", \"h3\" or \"auto\""
        ),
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
    auth: Option<RawAuth>,
    #[serde(default)]
    context_id: Option<String>,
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
    multipart: Option<RawMultipart>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawMultipart {
    fields: Vec<RawMultipartField>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawMultipartField {
    name: String,
    value: Option<String>,
    path: Option<String>,
    filename: Option<String>,
    #[serde(alias = "contentType")]
    content_type: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawAuth {
    #[serde(rename = "type")]
    kind: String,
    username: String,
    password: String,
    token: String,
    algorithm: String,
    qop: String,
    #[serde(alias = "disableRetry")]
    disable_retry: bool,
    domain: String,
    workstation: String,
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
    cookies: Option<bool>,
    #[serde(alias = "sendCookies")]
    send_cookies: Option<bool>,
    #[serde(alias = "grpcProtocol")]
    grpc_protocol: Option<String>,
    /// Extra header names holding credentials (e.g. a custom API-key header),
    /// dropped when a redirect leaves the origin.
    credential_headers: Vec<String>,
}

impl RequestSpec {
    /// Parse a JSON RequestSpec with the default multipart body cap.
    ///
    /// Every malformed field is reported as a clear error so the daemon can
    /// answer `INVALID_ARGUMENT`.
    pub fn parse(json: &str) -> Result<Self> {
        Self::parse_with_limits(json, MAX_MULTIPART_BODY_BYTES)
    }

    /// Parse a JSON RequestSpec, clamping multipart bodies to `max_body_bytes`
    /// (the daemon's `max_body_bytes`; `0` means the hard 64 MiB ceiling).
    pub fn parse_with_limits(json: &str, max_body_bytes: usize) -> Result<Self> {
        let raw: RawSpec = serde_json::from_str(json).context("parse request spec JSON")?;
        Self::from_raw(raw, max_body_bytes)
    }

    fn from_raw(raw: RawSpec, max_body_bytes: usize) -> Result<Self> {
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
                if mode == "json" && !has_header(&headers, "content-type") {
                    headers.push(("content-type".to_string(), "application/json".to_string()));
                }
                body.text.into_bytes()
            }
            "base64" => decode_base64(&body.base64)?,
            "graphql" => {
                let value: serde_json::Value = serde_json::from_str(&body.text)
                    .context("graphql body text is not valid JSON")?;
                if !value.is_object() {
                    bail!("graphql body text must be a JSON object such as {{\"query\":\"...\"}}");
                }
                if !has_header(&headers, "content-type") {
                    headers.push(("content-type".to_string(), "application/json".to_string()));
                }
                body.text.into_bytes()
            }
            "multipart" => {
                let multipart = body
                    .multipart
                    .ok_or_else(|| anyhow!("multipart body requires a `multipart.fields` list"))?;
                let (bytes, content_type) = build_multipart(multipart, max_body_bytes)?;
                set_header(&mut headers, "content-type", content_type);
                bytes
            }
            other => bail!(
                "unsupported body mode {other:?} (expected none, raw, json, base64, graphql or multipart)"
            ),
        };

        let auth = match raw.auth {
            None => RequestAuth::None,
            Some(auth) => {
                let kind = auth.kind.trim().to_ascii_lowercase();
                match kind.as_str() {
                    "" | "none" => RequestAuth::None,
                    // Resolved into headers by the desktop client; nothing for
                    // the transport to do.
                    "basic" | "bearer" | "api-key" | "apikey" => RequestAuth::None,
                    "digest" => {
                        if auth.username.trim().is_empty() {
                            bail!("digest auth requires a username");
                        }
                        let algorithm_raw = if auth.algorithm.trim().is_empty() {
                            "MD5"
                        } else {
                            auth.algorithm.trim()
                        };
                        let qop_raw = if auth.qop.trim().is_empty() {
                            "auth"
                        } else {
                            auth.qop.trim()
                        };
                        let algorithm = api_digest::DigestAlgorithm::parse(algorithm_raw)
                            .map_err(anyhow::Error::msg)?;
                        let qop = api_digest::DigestQop::parse(qop_raw)
                            .map_err(anyhow::Error::msg)?;
                        RequestAuth::Digest {
                            username: auth.username,
                            password: auth.password,
                            algorithm: algorithm.as_str().to_string(),
                            qop: qop.as_str().to_string(),
                            disable_retry: auth.disable_retry,
                        }
                    }
                    "ntlm" => {
                        if auth.username.trim().is_empty() {
                            bail!("ntlm auth requires a username");
                        }
                        RequestAuth::Ntlm {
                            username: auth.username,
                            password: auth.password,
                            domain: auth.domain,
                            workstation: auth.workstation,
                        }
                    }
                    other => bail!(
                        "unsupported auth type {other:?} (expected none, basic, bearer, api-key, digest or ntlm)"
                    ),
                }
            }
        };

        let context_id = raw
            .context_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or("default")
            .to_string();
        if context_id.len() > 128
            || !context_id
                .chars()
                .all(|character| character.is_ascii_graphic())
        {
            bail!("context_id must be at most 128 printable ASCII characters");
        }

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
        if !matches!(http_version.as_str(), "auto" | "h1" | "h2" | "h2c" | "h3") {
            bail!("http_version must be auto, h1, h2, h2c or h3 (got {http_version:?})");
        }
        let grpc_protocol =
            GrpcProtocol::parse(settings.grpc_protocol.as_deref().unwrap_or("grpc"))?;
        let mut body_bytes = body_bytes;
        if grpc_protocol.is_grpc_web() {
            set_header(
                &mut headers,
                "content-type",
                grpc_protocol.content_type().to_string(),
            );
            if !has_header(&headers, "x-grpc-web") {
                headers.push(("x-grpc-web".to_string(), "1".to_string()));
            }
            if !has_header(&headers, "x-user-agent") {
                headers.push(("x-user-agent".to_string(), "grpc-web/htk".to_string()));
            }
            if grpc_protocol == GrpcProtocol::GrpcWebText {
                body_bytes = base64::engine::general_purpose::STANDARD
                    .encode(&body_bytes)
                    .into_bytes();
            }
        }
        Ok(Self {
            method,
            url: url.to_string(),
            headers,
            body: body_bytes,
            auth,
            context_id,
            settings: RequestSettings {
                timeout_ms,
                follow_redirects: settings.follow_redirects.unwrap_or(true),
                max_redirects: settings
                    .max_redirects
                    .unwrap_or(MAX_REDIRECTS)
                    .min(MAX_REDIRECT_LIMIT),
                http_version,
                verify_tls: settings.verify_tls.unwrap_or(true),
                cookies: settings.cookies.unwrap_or(true),
                send_cookies: settings.send_cookies.unwrap_or(true),
                grpc_protocol,
                credential_headers: settings.credential_headers,
            },
        })
    }
}

fn has_header(headers: &[(String, String)], name: &str) -> bool {
    headers
        .iter()
        .any(|(key, _)| key.eq_ignore_ascii_case(name))
}

fn set_cookie_headers(headers: &[(String, String)]) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("set-cookie"))
        .cloned()
        .collect()
}

/// Send one HTTP/1.1 request for the NTLM handshake on an existing upstream.
async fn ntlm_exchange(
    upstream: &mut Upstream,
    request: NtlmRequest<'_>,
    timings: &mut ApiTimings,
) -> Result<SentResponse> {
    let NtlmRequest {
        hop,
        headers,
        authorization,
        body,
        timeout,
        cap,
    } = request;
    let target = split_target(&hop.url)?;
    let default_port = if target.tls { 443 } else { 80 };
    let host = if target.host.contains(':') && !target.host.starts_with('[') {
        format!("[{}]", target.host)
    } else {
        target.host.clone()
    };
    let mut head = format!("{} {} HTTP/1.1\r\n", hop.method, target.path);
    if target.port == default_port {
        head.push_str(&format!("Host: {host}\r\n"));
    } else {
        head.push_str(&format!("Host: {host}:{}\r\n", target.port));
    }
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("authorization") {
            continue;
        }
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    if let Some(token) = authorization {
        head.push_str("Authorization: NTLM ");
        head.push_str(token);
        head.push_str("\r\n");
    }
    let body_method = matches!(
        hop.method.to_ascii_uppercase().as_str(),
        "POST" | "PUT" | "PATCH"
    );
    if !body.is_empty() || body_method {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("Connection: keep-alive\r\n\r\n");
    tokio::time::timeout(timeout, async {
        upstream.write_all(head.as_bytes()).await?;
        if !body.is_empty() {
            upstream.write_all(body).await?;
        }
        upstream.flush().await
    })
    .await
    .map_err(|_| anyhow!("upstream write timed out"))?
    .context("write upstream NTLM request")?;

    let ttfb_started = Instant::now();
    let mut reader = FramedReader::new(&mut *upstream, Vec::new());
    tokio::time::timeout(
        timeout,
        read_h1_response(&mut reader, &hop.method, cap, timings, ttfb_started),
    )
    .await
    .map_err(|_| anyhow!("upstream response timed out"))?
}

/// Find an `NTLM` challenge in `WWW-Authenticate` response headers.
///
/// `Ok(Some(None))` means a bare `NTLM` challenge (send Type 1);
/// `Ok(Some(Some(bytes)))` is a Type 2 challenge token.
fn ntlm_challenge(headers: &[(String, String)]) -> Result<Option<Option<Vec<u8>>>> {
    for (name, value) in headers {
        if !name.eq_ignore_ascii_case("www-authenticate") {
            continue;
        }
        for part in value.split(',') {
            let trimmed = part.trim();
            let lower = trimmed.to_ascii_lowercase();
            if !lower.starts_with("ntlm") {
                continue;
            }
            let rest = &trimmed[4..];
            if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
                continue;
            }
            let token = rest.trim();
            if token.is_empty() {
                return Ok(Some(None));
            }
            let token = token.split_whitespace().next().unwrap_or_default();
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(token)
                .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(token))
                .map_err(|_| anyhow!("NTLM challenge token is not valid base64"))?;
            return Ok(Some(Some(decoded)));
        }
    }
    Ok(None)
}

fn set_header(headers: &mut Vec<(String, String)>, name: &str, value: String) {
    headers.retain(|(key, _)| !key.eq_ignore_ascii_case(name));
    headers.push((name.to_string(), value));
}

/// Merge jar cookies into an existing user `Cookie` header without duplicating
/// a name the caller set explicitly.
fn merge_cookie_header(headers: &mut Vec<(String, String)>, jar_cookie: &str) {
    if let Some((_, value)) = headers
        .iter_mut()
        .find(|(name, _)| name.eq_ignore_ascii_case("cookie"))
    {
        let existing: Vec<String> = value
            .split(';')
            .filter_map(|pair| pair.split('=').next())
            .map(|name| name.trim().to_string())
            .collect();
        for pair in jar_cookie.split("; ") {
            let name = pair.split('=').next().unwrap_or_default().trim();
            if name.is_empty() || existing.iter().any(|existing| existing == name) {
                continue;
            }
            if !value.trim().is_empty() {
                value.push_str("; ");
            }
            value.push_str(pair);
        }
    } else {
        headers.push(("cookie".to_string(), jar_cookie.to_string()));
    }
}

/// Build the Digest `Authorization` value for a 401, or `None` when the
/// challenge is not Digest (never retry those).
fn digest_retry_header(
    hop: &Hop,
    response_headers: &[(String, String)],
    username: &str,
    password: &str,
    algorithm: &str,
    qop: &str,
) -> Result<Option<String>> {
    let defaults = api_digest::DigestDefaults {
        algorithm: api_digest::DigestAlgorithm::parse(algorithm).map_err(anyhow::Error::msg)?,
        qop: api_digest::DigestQop::parse(qop).map_err(anyhow::Error::msg)?,
    };
    let Some(challenge) = api_digest::find_challenge_with_defaults(response_headers, defaults)
        .map_err(|message| anyhow!("{message}"))?
    else {
        return Ok(None);
    };
    let target = split_target(&hop.url)?;
    Ok(Some(api_digest::authorization_for_body(
        &challenge,
        username,
        password,
        &hop.method,
        &target.path,
        &hop.body,
        &api_digest::new_cnonce(),
    )))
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

struct MultipartPart {
    name: String,
    filename: Option<String>,
    content_type: Option<String>,
    data: Vec<u8>,
}

/// Assemble a `multipart/form-data` body from inline values and files.
///
/// Files are read eagerly (bounded by [`MAX_MULTIPART_FILE_BYTES`] and the
/// body cap) so the existing transports can send one buffered body.
fn build_multipart(raw: RawMultipart, max_body_bytes: usize) -> Result<(Vec<u8>, String)> {
    let total_cap = if max_body_bytes == 0 {
        MAX_MULTIPART_BODY_BYTES
    } else {
        max_body_bytes.min(MAX_MULTIPART_BODY_BYTES)
    };
    let file_cap = MAX_MULTIPART_FILE_BYTES.min(total_cap);
    let mut payload_bytes = 0usize;
    let mut parts = Vec::with_capacity(raw.fields.len());

    for (index, field) in raw.fields.into_iter().enumerate() {
        let name = sanitize_part_value(field.name.trim());
        if name.is_empty() {
            bail!("multipart field {index} has no name");
        }
        let remaining = total_cap.saturating_sub(payload_bytes);
        let (data, filename, content_type) = match field.path.as_deref() {
            Some(path) if path.trim().is_empty() => {
                bail!("multipart field {name:?} has an empty file path");
            }
            Some(path) => {
                let path = path.trim();
                let data = read_multipart_file(path, file_cap.min(remaining))?;
                let filename = sanitize_filename(
                    field
                        .filename
                        .as_deref()
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or_else(|| {
                            std::path::Path::new(path)
                                .file_name()
                                .and_then(std::ffi::OsStr::to_str)
                                .unwrap_or("file")
                        }),
                );
                let content_type = match field.content_type {
                    Some(content_type) => validate_content_type(&content_type)?,
                    None => infer_content_type(&filename).to_string(),
                };
                (data, Some(filename), Some(content_type))
            }
            None => {
                let value = field.value.unwrap_or_default();
                let content_type = field
                    .content_type
                    .as_deref()
                    .map(validate_content_type)
                    .transpose()?;
                (value.into_bytes(), None, content_type)
            }
        };
        payload_bytes = payload_bytes.saturating_add(data.len());
        if payload_bytes > total_cap {
            bail!(
                "multipart body exceeds the {total_cap} byte limit (field {name:?} is {} bytes)",
                data.len()
            );
        }
        parts.push(MultipartPart {
            name,
            filename,
            content_type,
            data,
        });
    }

    // A random boundary that cannot occur in any field payload.
    for _ in 0..8 {
        let boundary = format!("----HTKFormBoundary{}", api_digest::new_cnonce());
        let marker = format!("--{boundary}");
        if parts
            .iter()
            .any(|part| contains_subslice(&part.data, marker.as_bytes()))
        {
            continue;
        }
        let body = assemble_multipart(&boundary, &parts);
        if body.len() > total_cap {
            bail!(
                "multipart body is {} bytes; limit is {total_cap}",
                body.len()
            );
        }
        return Ok((body, format!("multipart/form-data; boundary={boundary}")));
    }
    bail!("could not generate a multipart boundary absent from the field payloads")
}

fn assemble_multipart(boundary: &str, parts: &[MultipartPart]) -> Vec<u8> {
    let mut body = Vec::new();
    for part in parts {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(b"Content-Disposition: form-data; name=\"");
        body.extend_from_slice(part.name.as_bytes());
        body.push(b'"');
        if let Some(filename) = &part.filename {
            body.extend_from_slice(b"; filename=\"");
            body.extend_from_slice(filename.as_bytes());
            body.push(b'"');
        }
        body.extend_from_slice(b"\r\n");
        if let Some(content_type) = &part.content_type {
            body.extend_from_slice(b"Content-Type: ");
            body.extend_from_slice(content_type.as_bytes());
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(b"\r\n");
        body.extend_from_slice(&part.data);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

fn read_multipart_file(path: &str, cap: usize) -> Result<Vec<u8>> {
    let path_ref = std::path::Path::new(path);
    let metadata = std::fs::symlink_metadata(path_ref)
        .with_context(|| format!("multipart file {path:?} is missing or unreadable"))?;
    let declared_len = if metadata.file_type().is_symlink() {
        // Follow symlinks but require a regular file whose target respects the
        // same cap; the bounded read below guards a changing target.
        let resolved = std::fs::canonicalize(path_ref)
            .with_context(|| format!("multipart symlink {path:?} cannot be resolved"))?;
        let target = std::fs::metadata(&resolved)
            .with_context(|| format!("multipart symlink {path:?} is unreadable"))?;
        if !target.is_file() {
            bail!("multipart file {path:?} does not point to a regular file");
        }
        target.len()
    } else {
        if !metadata.is_file() {
            bail!("multipart file {path:?} is not a regular file");
        }
        metadata.len()
    };
    if declared_len > cap as u64 {
        bail!("multipart file {path:?} is {declared_len} bytes; the limit is {cap} bytes");
    }
    let file = std::fs::File::open(path_ref)
        .with_context(|| format!("multipart file {path:?} is unreadable"))?;
    let mut data = Vec::with_capacity(declared_len as usize);
    file.take(cap as u64 + 1)
        .read_to_end(&mut data)
        .with_context(|| format!("read multipart file {path:?}"))?;
    if data.len() > cap {
        bail!("multipart file {path:?} grew beyond the {cap} byte limit while being read");
    }
    Ok(data)
}

/// Strip path components and characters that would break the
/// `Content-Disposition` header or a saved filename.
fn sanitize_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let mut cleaned: String = base
        .chars()
        .map(|character| match character {
            '"' | '\\' => '_',
            character if character.is_control() => '_',
            character => character,
        })
        .collect();
    cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        return "file".to_string();
    }
    cleaned.chars().take(255).collect()
}

fn sanitize_part_value(value: &str) -> String {
    value
        .chars()
        .map(|character| match character {
            '"' | '\\' => '_',
            character if character.is_control() => '_',
            character => character,
        })
        .collect()
}

fn validate_content_type(value: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        bail!("multipart content_type must not be empty");
    }
    http::header::HeaderValue::from_str(value)
        .with_context(|| format!("invalid multipart content_type {value:?}"))?;
    Ok(value.to_string())
}

fn infer_content_type(filename: &str) -> &'static str {
    let extension = filename
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "txt" | "log" => "text/plain",
        "json" => "application/json",
        "xml" => "application/xml",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "csv" => "text/csv",
        "md" => "text/markdown",
        "yaml" | "yml" => "application/yaml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "tar" => "application/x-tar",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

#[derive(Debug, Clone)]
pub(crate) struct Target {
    pub(crate) tls: bool,
    pub(crate) host: String,
    pub(crate) port: u16,
    /// Origin-form target including the query, e.g. `/a?b=1`.
    pub(crate) path: String,
}

/// Split an `http(s)://` URL into connection parameters and request target.
pub(crate) fn split_target(url: &str) -> Result<Target> {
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
    if authority
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        bail!("URL host contains a space or control character");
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
    let path = encode_request_target(&path);
    Ok(Target {
        tls,
        host,
        port,
        path,
    })
}

/// Percent-encode bytes that may not appear in a request target. Line breaks
/// (often from a variable's value) would otherwise end the HTTP/1 request line
/// and inject headers. Existing escapes are left alone.
fn encode_request_target(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte > 0x20 && byte < 0x7f {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Same origin, or the same host upgrading from default-port http to https.
fn keeps_credentials(from: &Target, to: &Target) -> bool {
    from.host.eq_ignore_ascii_case(&to.host)
        && ((from.tls == to.tls && from.port == to.port)
            || (!from.tls && from.port == 80 && to.tls && to.port == 443))
}

/// The evolving request across redirects.
#[derive(Clone)]
struct Hop {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    /// URL the user asked for: the only origin their credentials belong to.
    initial_url: String,
    /// Lower-case names of headers the client marked as carrying credentials.
    credential_headers: Vec<String>,
}

impl Hop {
    fn from_spec(spec: &RequestSpec) -> Self {
        Self {
            method: spec.method.clone(),
            url: spec.url.clone(),
            headers: spec.headers.clone(),
            body: spec.body.clone(),
            initial_url: spec.url.clone(),
            credential_headers: spec.settings.credential_headers.clone(),
        }
    }

    /// Whether challenge credentials (Digest/NTLM) may be used for this hop.
    fn accepts_credentials(&self) -> bool {
        match (split_target(&self.initial_url), split_target(&self.url)) {
            (Ok(initial), Ok(current)) => keeps_credentials(&initial, &current),
            _ => false,
        }
    }

    /// Apply one redirect response. Returns `None` when the target is not a
    /// usable HTTP URL, in which case the redirect response is final.
    fn follow(&mut self, status: u16, location: &str) -> Option<()> {
        let next = replay::resolve_location(&self.url, location)?;
        let next_target = split_target(&next).ok()?;
        let current_target = split_target(&self.url).ok()?;
        let origin_changed = current_target.tls != next_target.tls
            || current_target.port != next_target.port
            || !current_target.host.eq_ignore_ascii_case(&next_target.host);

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
        if origin_changed {
            // Never forward credentials to another origin. This covers
            // manually-authored and session-injected Authorization headers.
            self.headers.retain(|(name, _)| {
                !name.eq_ignore_ascii_case("authorization")
                    && !name.eq_ignore_ascii_case("proxy-authorization")
            });
        }
        if !keeps_credentials(&current_target, &next_target) {
            // User-authored cookies and API keys belong to the origin they
            // were written for. Jar cookies are re-evaluated for every hop.
            let marked = std::mem::take(&mut self.credential_headers);
            self.headers.retain(|(name, _)| {
                !is_sensitive_name(name)
                    && !marked
                        .iter()
                        .any(|header| header.eq_ignore_ascii_case(name))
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

/// Return the trimmed `Location` of a redirect response.
///
/// Shared by the buffered unary path, server streaming and the daemon's bidi
/// redirect driver so every path recognises the same redirect statuses.
pub fn redirect_location_for(status: u16, headers: &[(String, String)]) -> Option<String> {
    if !matches!(status, 301 | 302 | 303 | 307 | 308) {
        return None;
    }
    proxy::header(headers, "location")
        .map(|location| location.trim().to_string())
        .filter(|location| !location.is_empty())
}

fn build_h1_head(hop: &Hop, headers: &[(String, String)], target: &Target) -> String {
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
    for (name, value) in headers {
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

async fn read_h1_head<U: AsyncRead + Unpin>(
    reader: &mut FramedReader<U>,
) -> Result<(u16, Vec<(String, String)>)> {
    loop {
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
        return Ok((status, headers));
    }
}

async fn read_h1_response<U: AsyncRead + Unpin>(
    reader: &mut FramedReader<U>,
    method: &str,
    cap: usize,
    timings: &mut ApiTimings,
    ttfb_started: Instant,
) -> Result<SentResponse> {
    let (status, headers) = read_h1_head(reader).await?;

    timings.ttfb_ms += elapsed_ms(ttfb_started);
    let download_started = Instant::now();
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

    timings.download_ms += elapsed_ms(download_started);
    let process_started = Instant::now();
    let (body, decoded_truncated) = decode_body(body, &headers, cap);
    timings.process_ms += elapsed_ms(process_started);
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

/// Streaming HTTP/1.1 response body, preserving chunk/close framing and
/// reading trailers only after the final chunk.
pub struct H1Body {
    reader: FramedReader<Upstream>,
    mode: H1BodyMode,
    trailers: Option<Vec<(String, String)>>,
    finished: bool,
}

enum H1BodyMode {
    Empty,
    Chunked { remaining: usize, need_crlf: bool },
    ContentLength { remaining: usize },
    Close,
}

impl H1Body {
    fn new(
        reader: FramedReader<Upstream>,
        method: &str,
        status: u16,
        headers: &[(String, String)],
    ) -> Self {
        let no_body = method.eq_ignore_ascii_case("HEAD")
            || (100..200).contains(&status)
            || status == 204
            || status == 304;
        let chunked = proxy::header(headers, "transfer-encoding")
            .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
        let mode = if no_body {
            H1BodyMode::Empty
        } else if chunked {
            H1BodyMode::Chunked {
                remaining: 0,
                need_crlf: false,
            }
        } else if let Some(length) =
            proxy::header(headers, "content-length").and_then(|value| value.parse::<usize>().ok())
        {
            H1BodyMode::ContentLength { remaining: length }
        } else {
            H1BodyMode::Close
        };
        let finished = matches!(mode, H1BodyMode::Empty);
        Self {
            reader,
            mode,
            trailers: None,
            finished,
        }
    }

    async fn next_chunk(&mut self, timeout: Duration) -> Result<Option<Bytes>> {
        if self.finished {
            return Ok(None);
        }
        tokio::time::timeout(timeout, self.next_chunk_inner())
            .await
            .map_err(|_| anyhow!("http/1.1 response body timed out"))?
    }

    async fn next_chunk_inner(&mut self) -> Result<Option<Bytes>> {
        loop {
            match &mut self.mode {
                H1BodyMode::Empty => {
                    self.finished = true;
                    return Ok(None);
                }
                H1BodyMode::ContentLength { remaining } => {
                    if *remaining == 0 {
                        self.finished = true;
                        return Ok(None);
                    }
                    let take = (*remaining).min(16 * 1024);
                    let chunk = self
                        .reader
                        .read_some(take)
                        .await
                        .context("read response body")?;
                    if chunk.is_empty() {
                        bail!("upstream closed before Content-Length was satisfied");
                    }
                    *remaining -= chunk.len();
                    return Ok(Some(Bytes::from(chunk)));
                }
                H1BodyMode::Close => {
                    let chunk = self
                        .reader
                        .read_some(16 * 1024)
                        .await
                        .context("read response body")?;
                    if chunk.is_empty() {
                        self.finished = true;
                        return Ok(None);
                    }
                    return Ok(Some(Bytes::from(chunk)));
                }
                H1BodyMode::Chunked {
                    remaining,
                    need_crlf,
                } => {
                    if *remaining > 0 {
                        let take = (*remaining).min(16 * 1024);
                        let chunk = self
                            .reader
                            .read_some(take)
                            .await
                            .context("read chunked response body")?;
                        if chunk.is_empty() {
                            bail!("upstream closed inside a chunked response body");
                        }
                        *remaining -= chunk.len();
                        if *remaining == 0 {
                            *need_crlf = true;
                        }
                        return Ok(Some(Bytes::from(chunk)));
                    }
                    if *need_crlf {
                        let terminator = self
                            .reader
                            .read_exact_vec(2)
                            .await
                            .context("read chunk terminator")?;
                        if terminator != b"\r\n" {
                            bail!("malformed chunk terminator");
                        }
                        *need_crlf = false;
                    }
                    let line = self
                        .reader
                        .read_line()
                        .await
                        .context("read chunked response size")?;
                    let line = String::from_utf8_lossy(&line);
                    let size_text = line.trim().split(';').next().unwrap_or("").trim();
                    let size = usize::from_str_radix(size_text, 16)
                        .with_context(|| format!("invalid chunk size {size_text:?}"))?;
                    if size == 0 {
                        self.trailers = Some(read_h1_trailers(&mut self.reader).await?);
                        self.finished = true;
                        return Ok(None);
                    }
                    *remaining = size;
                }
            }
        }
    }

    fn trailers(&mut self) -> Vec<(String, String)> {
        self.trailers.take().unwrap_or_default()
    }
}

struct Base64StreamDecoder {
    pending: Vec<u8>,
}

impl Base64StreamDecoder {
    fn new() -> Self {
        Self {
            pending: Vec::new(),
        }
    }

    fn push(&mut self, bytes: &[u8]) -> Result<Vec<u8>> {
        for &byte in bytes {
            if byte.is_ascii_whitespace() {
                continue;
            }
            if byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/' || byte == b'=' {
                self.pending.push(byte);
            } else {
                bail!("invalid base64 character 0x{byte:02x} in grpc-web-text response");
            }
        }
        let mut out = Vec::new();
        while self.pending.len() >= 4 {
            let group: Vec<u8> = self.pending.drain(..4).collect();
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(&group)
                .map_err(|error| anyhow!("invalid grpc-web-text base64: {error}"))?;
            out.extend_from_slice(&decoded);
        }
        Ok(out)
    }

    fn finish(&mut self) -> Result<Vec<u8>> {
        if self.pending.is_empty() {
            return Ok(Vec::new());
        }
        if self.pending.len() == 1 || self.pending.len() > 3 {
            bail!("truncated base64 data in grpc-web-text response");
        }
        while !self.pending.len().is_multiple_of(4) {
            self.pending.push(b'=');
        }
        let group = std::mem::take(&mut self.pending);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&group)
            .map_err(|error| anyhow!("invalid grpc-web-text base64: {error}"))?;
        Ok(decoded)
    }
}

fn parse_grpc_web_trailer_block(payload: &[u8]) -> Vec<(String, String)> {
    String::from_utf8_lossy(payload)
        .split(['\r', '\n'])
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .filter(|(name, _)| !name.is_empty())
        .collect()
}

fn merge_trailers(
    mut base: Vec<(String, String)>,
    extra: Vec<(String, String)>,
) -> Vec<(String, String)> {
    base.extend(extra);
    base
}

/// Streaming gRPC-Web body decoder. Converts base64 text (when enabled) and
/// gRPC-Web frames into ordinary gRPC DATA chunks plus a merged trailers list,
/// so the workspace renders gRPC-Web and native gRPC identically.
pub struct GrpcWebBody {
    inner: Box<ApiStreamBody>,
    text: bool,
    decoder: Base64StreamDecoder,
    buffer: Vec<u8>,
    queued: VecDeque<Bytes>,
    trailer_headers: Vec<(String, String)>,
    transport_trailers: Option<Vec<(String, String)>>,
    eof: bool,
    finished: bool,
}

impl GrpcWebBody {
    pub fn new(inner: ApiStreamBody, text: bool) -> Self {
        Self {
            inner: Box::new(inner),
            text,
            decoder: Base64StreamDecoder::new(),
            buffer: Vec::new(),
            queued: VecDeque::new(),
            trailer_headers: Vec::new(),
            transport_trailers: None,
            eof: false,
            finished: false,
        }
    }

    fn parse_frames(&mut self) -> Result<()> {
        while self.buffer.len() >= 5 {
            let flag = self.buffer[0];
            let length = u32::from_be_bytes([
                self.buffer[1],
                self.buffer[2],
                self.buffer[3],
                self.buffer[4],
            ]) as usize;
            if length > MAX_RESPONSE_BYTES {
                bail!("grpc-web frame length {length} exceeds the response limit");
            }
            let total = 5 + length;
            if self.buffer.len() < total {
                break;
            }
            let frame: Vec<u8> = self.buffer.drain(..total).collect();
            if flag & 0x80 != 0 {
                if flag != 0x80 {
                    bail!("unsupported grpc-web trailer frame flags 0x{flag:02x}");
                }
                self.trailer_headers
                    .extend(parse_grpc_web_trailer_block(&frame[5..]));
            } else if flag == 0 || flag == 1 {
                self.queued.push_back(Bytes::from(frame));
            } else {
                bail!("invalid grpc-web frame flag 0x{flag:02x}");
            }
        }
        Ok(())
    }

    async fn next_chunk(&mut self, timeout: Duration) -> Result<Option<Bytes>> {
        if let Some(chunk) = self.queued.pop_front() {
            return Ok(Some(chunk));
        }
        if self.finished {
            return Ok(None);
        }
        loop {
            self.parse_frames()?;
            if let Some(chunk) = self.queued.pop_front() {
                return Ok(Some(chunk));
            }
            if self.eof {
                if self.text {
                    let tail = self.decoder.finish()?;
                    if !tail.is_empty() {
                        self.buffer.extend_from_slice(&tail);
                        self.parse_frames()?;
                        if let Some(chunk) = self.queued.pop_front() {
                            return Ok(Some(chunk));
                        }
                    }
                }
                if !self.buffer.is_empty() {
                    bail!(
                        "grpc-web response ended with {} bytes of an incomplete frame",
                        self.buffer.len()
                    );
                }
                self.finished = true;
                return Ok(None);
            }
            match Box::pin(self.inner.next_chunk(timeout)).await? {
                Some(chunk) => {
                    let decoded = if self.text {
                        self.decoder.push(&chunk)?
                    } else {
                        chunk.to_vec()
                    };
                    if !decoded.is_empty() {
                        self.buffer.extend_from_slice(&decoded);
                    }
                }
                None => self.eof = true,
            }
        }
    }

    async fn trailers(&mut self, timeout: Duration) -> Result<Vec<(String, String)>> {
        if self.transport_trailers.is_none() {
            self.transport_trailers = Some(Box::pin(self.inner.trailers(timeout)).await?);
        }
        Ok(merge_trailers(
            self.transport_trailers.take().unwrap_or_default(),
            std::mem::take(&mut self.trailer_headers),
        ))
    }
}

/// Decode a buffered gRPC-Web unary response into native gRPC wire frames and
/// merged trailers. Non-gRPC-Web response bodies are left untouched.
fn decode_grpc_web_sent(sent: SentResponse, protocol: GrpcProtocol) -> Result<SentResponse> {
    if !protocol.is_grpc_web() {
        return Ok(sent);
    }
    let content_type = proxy::header(&sent.headers, "content-type")
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !sent.body.is_empty() && !content_type.contains("application/grpc-web") {
        // A non-gRPC-Web response (for example an HTTP error page) stays as-is
        // so the UI can display its status and body.
        return Ok(sent);
    }
    let text = protocol == GrpcProtocol::GrpcWebText || content_type.contains("grpc-web-text");
    let mut decoder = Base64StreamDecoder::new();
    let decoded = if text {
        let mut bytes = decoder.push(&sent.body)?;
        bytes.extend_from_slice(&decoder.finish()?);
        bytes
    } else {
        sent.body
    };
    let mut offset = 0usize;
    let mut body = Vec::new();
    let mut frame_trailers = Vec::new();
    while offset < decoded.len() {
        if decoded.len() - offset < 5 {
            bail!("grpc-web response ended with an incomplete frame header");
        }
        let flag = decoded[offset];
        let length = u32::from_be_bytes([
            decoded[offset + 1],
            decoded[offset + 2],
            decoded[offset + 3],
            decoded[offset + 4],
        ]) as usize;
        if length > MAX_RESPONSE_BYTES {
            bail!("grpc-web frame length {length} exceeds the response limit");
        }
        let end = offset + 5 + length;
        if end > decoded.len() {
            bail!("grpc-web response ended with an incomplete frame payload");
        }
        if flag & 0x80 != 0 {
            if flag != 0x80 {
                bail!("unsupported grpc-web trailer frame flags 0x{flag:02x}");
            }
            frame_trailers.extend(parse_grpc_web_trailer_block(&decoded[offset + 5..end]));
        } else if flag == 0 || flag == 1 {
            body.extend_from_slice(&decoded[offset..end]);
        } else {
            bail!("invalid grpc-web frame flag 0x{flag:02x}");
        }
        offset = end;
    }
    Ok(SentResponse {
        trailers: merge_trailers(sent.trailers, frame_trailers),
        body,
        ..sent
    })
}

/// Decode `Content-Encoding` (gzip/deflate/br/zstd, stacked) and clamp the
/// result to the response cap. Decoding is best-effort: unsupported or corrupt
/// encodings leave the wire bytes intact, like capture. Returns the body plus
/// whether the decoded result had to be truncated.
///
/// This deliberately does not use the capture path's decoder: that one gives up
/// at a small preview limit, which would hand the user compressed bytes.
/// Undo `Content-Encoding`. Returns the body and whether `cap` cut it short.
pub fn decode_body(body: Vec<u8>, headers: &[(String, String)], cap: usize) -> (Vec<u8>, bool) {
    let encoding = proxy::header(headers, "content-encoding").unwrap_or_default();
    let mut decoded: Option<Vec<u8>> = None;
    let mut truncated = false;
    for encoding in encoding.split(',').map(str::trim).rev() {
        if encoding.is_empty() || encoding.eq_ignore_ascii_case("identity") {
            continue;
        }
        match decode_layer(decoded.as_deref().unwrap_or(&body), encoding, cap) {
            Some((layer, layer_truncated)) => {
                decoded = Some(layer);
                truncated |= layer_truncated;
            }
            None => {
                decoded = None;
                break;
            }
        }
    }
    let mut result = decoded.unwrap_or(body);
    if result.len() > cap {
        result.truncate(cap);
        truncated = true;
    }
    (result, truncated)
}

/// Decode one encoding, stopping at `cap` bytes so a decompression bomb cannot
/// exhaust memory. `None` means unsupported or corrupt input.
fn decode_layer(body: &[u8], encoding: &str, cap: usize) -> Option<(Vec<u8>, bool)> {
    fn read(reader: impl std::io::Read, cap: usize) -> Option<(Vec<u8>, bool)> {
        let mut out = Vec::new();
        reader.take(cap as u64 + 1).read_to_end(&mut out).ok()?;
        let truncated = out.len() > cap;
        out.truncate(cap);
        Some((out, truncated))
    }
    match encoding.to_ascii_lowercase().as_str() {
        "gzip" | "x-gzip" => read(flate2::read::GzDecoder::new(body), cap),
        "deflate" => read(flate2::read::ZlibDecoder::new(body), cap)
            .or_else(|| read(flate2::read::DeflateDecoder::new(body), cap)),
        "br" => read(brotli_decompressor::Decompressor::new(body, 4096), cap),
        "zstd" => read(zstd::stream::read::Decoder::new(body).ok()?, cap),
        _ => None,
    }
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
