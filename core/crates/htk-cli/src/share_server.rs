//! Self-hosted relay for encrypted HTK team bundles.
//!
//! The relay is deliberately plaintext-blind. Clients encrypt a
//! `htk.team-bundle` payload with their passphrase before uploading, so this
//! server only validates the envelope shape, stores the opaque bytes under a
//! random capability id and serves them again. It never sees collection names,
//! request bodies, comments or passphrases.
//!
//! Deployments should terminate TLS at a reverse proxy (for example Caddy,
//! nginx or a load balancer). The relay speaks plain HTTP on the listen
//! address; the bundle payload is already encrypted end-to-end by the client.

use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path as AxumPath, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

/// Envelope format written by the desktop app before upload.
const ENVELOPE_FORMAT: &str = "htk.team-bundle.encrypted";
/// Stored bundles are one JSON file per id.
const BUNDLE_SUFFIX: &str = ".json";
/// 24 random bytes -> 192-bit capability ids (128-bit minimum plus margin).
const BUNDLE_ID_BYTES: usize = 24;
/// Longest accepted id; generated ids are 32 base64url characters.
const BUNDLE_ID_MAX_LEN: usize = 64;
/// How often expired files are pruned in the background.
const MAX_PRUNE_INTERVAL: Duration = Duration::from_secs(300);

/// Validated configuration for `htk share-server`.
#[derive(Clone)]
pub struct ShareConfig {
    pub listen: SocketAddr,
    pub data_dir: PathBuf,
    pub ttl: Duration,
    pub token: Option<String>,
    pub max_bytes: usize,
}

impl std::fmt::Debug for ShareConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ShareConfig")
            .field("listen", &self.listen)
            .field("data_dir", &self.data_dir)
            .field("ttl", &self.ttl)
            .field("token", &self.token.as_ref().map(|_| "[redacted]"))
            .field("max_bytes", &self.max_bytes)
            .finish()
    }
}

impl ShareConfig {
    /// Build and validate a configuration from CLI values.
    pub fn new(
        listen: SocketAddr,
        data_dir: PathBuf,
        ttl_days: u64,
        token: Option<String>,
        max_bytes: usize,
    ) -> Result<Self> {
        let ttl_secs = ttl_days
            .checked_mul(86_400)
            .context("--ttl-days is too large")?;
        let config = Self {
            listen,
            data_dir,
            ttl: Duration::from_secs(ttl_secs),
            token: token.map(|token| token.trim().to_string()),
            max_bytes,
        };
        config.validate()?;
        Ok(config)
    }

    /// Reject values that would disable retention or create unusable storage.
    pub fn validate(&self) -> Result<()> {
        if self.ttl.is_zero() {
            anyhow::bail!("--ttl-days must be at least 1");
        }
        if self.max_bytes == 0 {
            anyhow::bail!("--max-bytes must be greater than 0");
        }
        if let Some(token) = &self.token {
            if token.trim().is_empty() {
                anyhow::bail!("--token must not be empty");
            }
        }
        Ok(())
    }
}

/// Run the relay until Ctrl-C.
pub async fn run(config: ShareConfig) -> Result<()> {
    config.validate()?;

    let store = BundleStore::new(config.data_dir.clone(), config.ttl);
    store.prepare().await?;
    match store.prune_expired().await {
        Ok(0) => {}
        Ok(removed) => tracing::info!(removed, "pruned expired share bundles"),
        Err(error) => tracing::warn!(%error, "failed to prune expired share bundles"),
    }

    let token = config.token.as_deref().map(Arc::from);
    let max_bytes = config.max_bytes;
    let state = AppState {
        store: store.clone(),
        token,
        max_bytes,
    };
    let app = router(state);

    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .with_context(|| format!("bind share relay on {}", config.listen))?;
    let local = listener.local_addr().unwrap_or(config.listen);

    println!("HTK share relay listening on http://{local}");
    println!("Storage: {}", config.data_dir.display());
    println!(
        "TTL: {} day(s); max bundle: {} bytes; upload/delete auth: {}",
        config.ttl.as_secs() / 86_400,
        config.max_bytes,
        if config.token.is_some() {
            "bearer token required"
        } else {
            "none"
        }
    );
    println!(
        "TLS termination is expected at a reverse proxy; bundle payloads are \
         already encrypted client-side."
    );

    let prune_task = tokio::spawn(prune_periodically(store, config.ttl));
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await;
    prune_task.abort();
    result.context("share relay server error")
}

fn router(state: AppState) -> Router {
    let max_bytes = state.max_bytes;
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/bundles", post(upload_bundle))
        .route(
            "/v1/bundles/:id",
            get(download_bundle).delete(delete_bundle),
        )
        .route("/s/:id", get(download_bundle))
        .with_state(state)
        .layer(DefaultBodyLimit::max(max_bytes))
}

#[derive(Clone)]
struct AppState {
    store: BundleStore,
    token: Option<Arc<str>>,
    max_bytes: usize,
}

async fn healthz() -> impl IntoResponse {
    (StatusCode::OK, "ok")
}

#[derive(Serialize, Deserialize)]
struct UploadResponse {
    id: String,
    expires_at_unix_ms: u64,
}

async fn upload_bundle(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    authorize(&state, &headers)?;
    if !is_json_content_type(&headers) {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "content-type must be application/json",
        ));
    }
    validate_envelope(&body).map_err(|message| ApiError::new(StatusCode::BAD_REQUEST, message))?;

    let stored = state.store.put(&body).await.map_err(|error| {
        tracing::error!(%error, "failed to store share bundle");
        ApiError::internal()
    })?;

    Ok((
        StatusCode::CREATED,
        Json(UploadResponse {
            id: stored.id,
            expires_at_unix_ms: stored.expires_at_unix_ms,
        }),
    ))
}

async fn download_bundle(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, ApiError> {
    match state.store.get(&id).await {
        Ok(Some(bytes)) => {
            let mut response = Response::new(axum::body::Body::from(bytes));
            *response.status_mut() = StatusCode::OK;
            let headers = response.headers_mut();
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            headers.insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            Ok(response)
        }
        Ok(None) => Err(ApiError::not_found()),
        Err(error) => {
            tracing::error!(%error, "failed to read share bundle");
            Err(ApiError::internal())
        }
    }
}

async fn delete_bundle(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, ApiError> {
    authorize(&state, &headers)?;
    match state.store.delete(&id).await {
        Ok(true) => Ok(StatusCode::NO_CONTENT),
        Ok(false) => Err(ApiError::not_found()),
        Err(error) => {
            tracing::error!(%error, "failed to delete share bundle");
            Err(ApiError::internal())
        }
    }
}

fn authorize(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let Some(expected) = state.token.as_deref() else {
        return Ok(());
    };
    let provided = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(bearer_token);
    match provided {
        Some(token) if constant_time_eq(token.as_bytes(), expected.as_bytes()) => Ok(()),
        _ => Err(ApiError::unauthorized()),
    }
}

fn bearer_token(value: &str) -> Option<&str> {
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then_some(token)
}

/// Compare without an early exit so a wrong token does not reveal its prefix.
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    let mut difference = left.len() ^ right.len();
    let longest = left.len().max(right.len());
    for index in 0..longest {
        difference |= usize::from(
            left.get(index).copied().unwrap_or(0) ^ right.get(index).copied().unwrap_or(0),
        );
    }
    difference == 0
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(header::CONTENT_TYPE) else {
        return false;
    };
    let Ok(value) = value.to_str() else {
        return false;
    };
    let mime = value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    mime == "application/json" || mime.ends_with("+json")
}

/// Cheap structural check only: the relay must stay able to pass through
/// envelopes produced by newer clients, so it does not enforce algorithms.
fn validate_envelope(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("bundle envelope is empty".to_string());
    }
    let value: serde_json::Value = serde_json::from_slice(bytes)
        .map_err(|_| "bundle envelope is not valid JSON".to_string())?;
    let object = value
        .as_object()
        .ok_or_else(|| "bundle envelope must be a JSON object".to_string())?;
    match object.get("format").and_then(|value| value.as_str()) {
        Some(format) if format == ENVELOPE_FORMAT => {}
        _ => {
            return Err(format!(
                "bundle envelope format must be {ENVELOPE_FORMAT:?}"
            ))
        }
    }
    let version = object
        .get("version")
        .and_then(|value| value.as_u64())
        .ok_or_else(|| "bundle envelope has no numeric version".to_string())?;
    if version == 0 {
        return Err("bundle envelope version must be at least 1".to_string());
    }
    match object.get("ciphertext").and_then(|value| value.as_str()) {
        Some(ciphertext) if !ciphertext.is_empty() => {}
        _ => return Err("bundle envelope has no ciphertext".to_string()),
    }
    Ok(())
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn unauthorized() -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "missing or invalid bearer token")
    }

    fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "bundle not found or expired")
    }

    fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "share relay storage error",
        )
    }
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = (
            self.status,
            Json(ErrorBody {
                error: self.message,
            }),
        )
            .into_response();
        if self.status == StatusCode::UNAUTHORIZED {
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        }
        response
    }
}

#[derive(Clone)]
struct BundleStore {
    root: PathBuf,
    ttl: Duration,
}

struct StoredBundle {
    id: String,
    expires_at_unix_ms: u64,
}

impl BundleStore {
    fn new(root: PathBuf, ttl: Duration) -> Self {
        Self { root, ttl }
    }

    async fn prepare(&self) -> Result<()> {
        let existed = tokio::fs::metadata(&self.root).await.is_ok();
        tokio::fs::create_dir_all(&self.root)
            .await
            .with_context(|| format!("create share storage {}", self.root.display()))?;
        // Tighten permissions only on a directory we created; bundle files are
        // 0600 either way. Avoid changing an operator's existing directory.
        #[cfg(unix)]
        if !existed {
            use std::os::unix::fs::PermissionsExt;
            let _ = tokio::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))
                .await;
        }
        Ok(())
    }

    fn path_for(&self, id: &str) -> PathBuf {
        self.root.join(format!("{id}{BUNDLE_SUFFIX}"))
    }

    fn now_unix_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(0)
    }

    async fn put(&self, bytes: &[u8]) -> Result<StoredBundle> {
        let id = generate_id();
        let path = self.path_for(&id);
        let temp = self
            .root
            .join(format!(".tmp-{id}-{:016x}", rand::random::<u64>()));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            options.mode(0o600);
        }
        let write_result = async {
            let mut file = options.open(&temp).await?;
            file.write_all(bytes).await?;
            file.sync_all().await?;
            drop(file);
            tokio::fs::rename(&temp, &path).await?;
            Ok::<(), std::io::Error>(())
        }
        .await;
        if let Err(error) = write_result {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(error).context("store share bundle");
        }
        Ok(StoredBundle {
            id,
            expires_at_unix_ms: Self::now_unix_ms()
                .saturating_add(self.ttl.as_millis().min(u64::MAX as u128) as u64),
        })
    }

    async fn get(&self, id: &str) -> Result<Option<Vec<u8>>> {
        if !valid_id(id) {
            return Ok(None);
        }
        let path = self.path_for(id);
        let metadata = match tokio::fs::metadata(&path).await {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("read share metadata {}", path.display()))
            }
        };
        if self.is_expired(&metadata) {
            let _ = tokio::fs::remove_file(&path).await;
            return Ok(None);
        }
        match tokio::fs::read(&path).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => {
                Err(error).with_context(|| format!("read share bundle {}", path.display()))
            }
        }
    }

    async fn delete(&self, id: &str) -> Result<bool> {
        if !valid_id(id) {
            return Ok(false);
        }
        let path = self.path_for(id);
        let metadata = match tokio::fs::metadata(&path).await {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("read share metadata {}", path.display()))
            }
        };
        if self.is_expired(&metadata) {
            let _ = tokio::fs::remove_file(&path).await;
            return Ok(false);
        }
        match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => {
                Err(error).with_context(|| format!("delete share bundle {}", path.display()))
            }
        }
    }

    async fn prune_expired(&self) -> Result<usize> {
        let mut entries = match tokio::fs::read_dir(&self.root).await {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("list share storage {}", self.root.display()))
            }
        };
        let mut removed = 0;
        while let Some(entry) = entries.next_entry().await? {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            let temporary = name.starts_with(".tmp-");
            if !temporary {
                let Some(id) = name.strip_suffix(BUNDLE_SUFFIX) else {
                    continue;
                };
                if !valid_id(id) {
                    continue;
                }
            }
            let Ok(metadata) = entry.metadata().await else {
                continue;
            };
            if !metadata.is_file() || !self.is_expired(&metadata) {
                continue;
            }
            if tokio::fs::remove_file(entry.path()).await.is_ok() && !temporary {
                removed += 1;
            }
        }
        Ok(removed)
    }

    fn is_expired(&self, metadata: &std::fs::Metadata) -> bool {
        let Ok(modified) = metadata.modified() else {
            return true;
        };
        let Ok(modified) = modified.duration_since(UNIX_EPOCH) else {
            return true;
        };
        let modified_ms = modified.as_millis().min(u64::MAX as u128) as u64;
        let expires_at =
            modified_ms.saturating_add(self.ttl.as_millis().min(u64::MAX as u128) as u64);
        Self::now_unix_ms() >= expires_at
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= BUNDLE_ID_MAX_LEN
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn generate_id() -> String {
    let mut bytes = [0u8; BUNDLE_ID_BYTES];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

async fn prune_periodically(store: BundleStore, ttl: Duration) {
    let period = ttl.min(MAX_PRUNE_INTERVAL).max(Duration::from_secs(1));
    let mut interval = tokio::time::interval(period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The first tick is immediate; startup already pruned, so skip it.
    interval.tick().await;
    loop {
        interval.tick().await;
        match store.prune_expired().await {
            Ok(0) => {}
            Ok(removed) => tracing::debug!(removed, "pruned expired share bundles"),
            Err(error) => tracing::warn!(%error, "share bundle prune failed"),
        }
    }
}

async fn shutdown_signal() {
    if let Err(error) = tokio::signal::ctrl_c().await {
        tracing::warn!(%error, "failed to listen for Ctrl-C");
    }
    tracing::info!("shutting down share relay");
}

#[cfg(test)]
mod tests {
    use std::{
        fs::{File, FileTimes},
        path::Path,
    };

    use axum::{
        body::Body,
        http::{Method, Request},
    };
    use tower::ServiceExt;

    use super::*;

    fn config(dir: &Path, token: Option<&str>, max_bytes: usize) -> ShareConfig {
        ShareConfig {
            listen: "127.0.0.1:0".parse().expect("listen"),
            data_dir: dir.to_path_buf(),
            ttl: Duration::from_secs(3_600),
            token: token.map(str::to_string),
            max_bytes,
        }
    }

    async fn app(config: &ShareConfig) -> (Router, BundleStore) {
        let store = BundleStore::new(config.data_dir.clone(), config.ttl);
        store.prepare().await.expect("prepare");
        let state = AppState {
            store: store.clone(),
            token: config.token.as_deref().map(Arc::from),
            max_bytes: config.max_bytes,
        };
        (router(state), store)
    }

    fn envelope() -> Vec<u8> {
        br#"{
            "format": "htk.team-bundle.encrypted",
            "version": 1,
            "kdf": "PBKDF2-HMAC-SHA256",
            "iterations": 200000,
            "salt": "c2FsdA==",
            "cipher": "AES-256-GCM",
            "nonce": "bm9uY2U=",
            "ciphertext": "ZW5jcnlwdGVk",
            "mac": "bWFj"
        }"#
        .to_vec()
    }

    fn upload_request(body: impl Into<Body>, content_type: &str) -> Request<Body> {
        Request::builder()
            .method(Method::POST)
            .uri("/v1/bundles")
            .header(header::CONTENT_TYPE, content_type)
            .body(body.into())
            .expect("request")
    }

    async fn send(router: &Router, request: Request<Body>) -> Response {
        router.clone().oneshot(request).await.expect("router call")
    }

    async fn response_bytes(response: Response) -> Vec<u8> {
        axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body")
            .to_vec()
    }

    async fn upload(router: &Router, payload: &[u8]) -> UploadResponse {
        let response = send(router, upload_request(payload.to_vec(), "application/json")).await;
        assert_eq!(response.status(), StatusCode::CREATED);
        serde_json::from_slice(&response_bytes(response).await).expect("upload response")
    }

    #[tokio::test]
    async fn health_endpoint_returns_ok() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        let response = send(
            &router,
            Request::builder()
                .method(Method::GET)
                .uri("/healthz")
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response_bytes(response).await, b"ok");
    }

    #[tokio::test]
    async fn upload_stores_the_envelope_and_both_link_routes_return_it() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        let payload = envelope();
        let uploaded = upload(&router, &payload).await;

        assert!(valid_id(&uploaded.id));
        assert!(uploaded.expires_at_unix_ms > BundleStore::now_unix_ms());

        for uri in [
            format!("/s/{}", uploaded.id),
            format!("/v1/bundles/{}", uploaded.id),
        ] {
            let response = send(
                &router,
                Request::builder()
                    .method(Method::GET)
                    .uri(uri)
                    .body(Body::empty())
                    .expect("request"),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                response.headers().get(header::CONTENT_TYPE),
                Some(&HeaderValue::from_static("application/json"))
            );
            assert_eq!(
                response.headers().get(header::CACHE_CONTROL),
                Some(&HeaderValue::from_static("no-store"))
            );
            assert_eq!(response_bytes(response).await, payload);
        }
    }

    #[tokio::test]
    async fn uploads_get_unique_ids() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        let first = upload(&router, &envelope()).await;
        let second = upload(&router, &envelope()).await;
        assert_ne!(first.id, second.id);
    }

    #[tokio::test]
    async fn bearer_token_protects_writes_but_not_links() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), Some("s3cret"), 4 * 1024 * 1024)).await;

        let response = send(&router, upload_request(envelope(), "application/json")).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response.headers().get(header::WWW_AUTHENTICATE),
            Some(&HeaderValue::from_static("Bearer"))
        );

        let mut wrong = upload_request(envelope(), "application/json");
        wrong.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer wrong"),
        );
        assert_eq!(
            send(&router, wrong).await.status(),
            StatusCode::UNAUTHORIZED
        );

        let mut authorized = upload_request(envelope(), "application/json");
        authorized.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer s3cret"),
        );
        let response = send(&router, authorized).await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let uploaded: UploadResponse =
            serde_json::from_slice(&response_bytes(response).await).expect("upload");

        let link = send(
            &router,
            Request::builder()
                .method(Method::GET)
                .uri(format!("/s/{}", uploaded.id))
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(link.status(), StatusCode::OK, "GET stays capability-based");

        let delete_uri = format!("/v1/bundles/{}", uploaded.id);
        let delete = |auth: Option<&'static str>| {
            let mut request = Request::builder()
                .method(Method::DELETE)
                .uri(&delete_uri)
                .body(Body::empty())
                .expect("request");
            if let Some(auth) = auth {
                request
                    .headers_mut()
                    .insert(header::AUTHORIZATION, HeaderValue::from_static(auth));
            }
            request
        };
        assert_eq!(
            send(&router, delete(None)).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(&router, delete(Some("Bearer wrong"))).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(&router, delete(Some("Bearer s3cret"))).await.status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            send(
                &router,
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/v1/bundles/{}", uploaded.id))
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            send(&router, delete(Some("Bearer s3cret"))).await.status(),
            StatusCode::NOT_FOUND,
            "a deleted id is no longer present"
        );
    }

    #[tokio::test]
    async fn delete_removes_a_bundle() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        let uploaded = upload(&router, &envelope()).await;
        assert!(store.path_for(&uploaded.id).is_file());

        let response = send(
            &router,
            Request::builder()
                .method(Method::DELETE)
                .uri(format!("/v1/bundles/{}", uploaded.id))
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert!(!store.path_for(&uploaded.id).exists());
    }

    #[tokio::test]
    async fn rejects_bad_content_type_and_bad_envelopes() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;

        assert_eq!(
            send(&router, upload_request(envelope(), "text/plain"))
                .await
                .status(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        );
        assert_eq!(
            send(
                &router,
                upload_request(b"not json".to_vec(), "application/json")
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            send(&router, upload_request(b"{}".to_vec(), "application/json"))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            send(
                &router,
                upload_request(
                    br#"{"format":"other","version":1,"ciphertext":"x"}"#.to_vec(),
                    "application/json"
                )
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            send(
                &router,
                upload_request(
                    br#"{"format":"htk.team-bundle.encrypted","version":0,"ciphertext":"x"}"#
                        .to_vec(),
                    "application/json"
                )
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            send(
                &router,
                upload_request(
                    br#"{"format":"htk.team-bundle.encrypted","version":1,"ciphertext":""}"#
                        .to_vec(),
                    "application/json"
                )
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn accepts_a_json_content_type_with_parameters() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        let response = send(
            &router,
            upload_request(envelope(), "application/json; charset=utf-8"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
    }

    #[tokio::test]
    async fn rejects_oversize_uploads() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), None, 128)).await;
        let response = send(&router, upload_request(vec![b'a'; 256], "application/json")).await;
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn missing_ids_are_not_found() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        for uri in ["/s/doesnotexist", "/v1/bundles/doesnotexist"] {
            let response = send(
                &router,
                Request::builder()
                    .method(Method::GET)
                    .uri(uri)
                    .body(Body::empty())
                    .expect("request"),
            )
            .await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
    }

    #[tokio::test]
    async fn expired_bundles_are_not_found_and_are_removed() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, store) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        let uploaded = upload(&router, &envelope()).await;
        let path = store.path_for(&uploaded.id);
        let file = File::open(&path).expect("open");
        file.set_times(FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1)))
            .expect("backdate");
        drop(file);

        let response = send(
            &router,
            Request::builder()
                .method(Method::GET)
                .uri(format!("/s/{}", uploaded.id))
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(!path.exists(), "reads prune the expired file");
    }

    #[tokio::test]
    async fn prune_removes_only_expired_bundles() {
        let dir = tempfile::tempdir().expect("temp");
        let store = BundleStore::new(dir.path().to_path_buf(), Duration::from_secs(3_600));
        store.prepare().await.expect("prepare");
        let expired = store.put(&envelope()).await.expect("expired");
        let fresh = store.put(&envelope()).await.expect("fresh");
        let expired_path = store.path_for(&expired.id);
        let file = File::open(&expired_path).expect("open");
        file.set_times(FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1)))
            .expect("backdate");
        drop(file);

        assert_eq!(store.prune_expired().await.expect("prune"), 1);
        assert!(!expired_path.exists());
        assert!(store.path_for(&fresh.id).exists());
        assert!(store.get(&fresh.id).await.expect("get").is_some());
    }

    #[tokio::test]
    async fn prune_removes_stale_temporary_uploads_without_counting_them() {
        let dir = tempfile::tempdir().expect("temp");
        let store = BundleStore::new(dir.path().to_path_buf(), Duration::from_secs(3_600));
        store.prepare().await.expect("prepare");
        let stale = dir.path().join(".tmp-stale");
        let fresh = dir.path().join(".tmp-fresh");
        tokio::fs::write(&stale, b"partial").await.expect("stale");
        tokio::fs::write(&fresh, b"partial").await.expect("fresh");
        let file = File::open(&stale).expect("open");
        file.set_times(FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1)))
            .expect("backdate");
        drop(file);

        assert_eq!(store.prune_expired().await.expect("prune"), 0);
        assert!(!stale.exists());
        assert!(fresh.exists());
    }

    #[test]
    fn ids_are_url_safe_and_reject_traversal() {
        let id = generate_id();
        assert!(valid_id(&id));
        assert!(id.len() >= 22);
        assert!(!valid_id(""));
        assert!(!valid_id(".."));
        assert!(!valid_id("../etc/passwd"));
        assert!(!valid_id("with space"));
        assert!(!valid_id(&"a".repeat(BUNDLE_ID_MAX_LEN + 1)));
        assert!(valid_id(&"a".repeat(BUNDLE_ID_MAX_LEN)));
    }

    #[test]
    fn config_validation_rejects_unusable_values() {
        let config = |ttl_days, token: Option<&str>, max_bytes| {
            ShareConfig::new(
                "127.0.0.1:0".parse().expect("listen"),
                PathBuf::from("/tmp/htk-share-test"),
                ttl_days,
                token.map(str::to_string),
                max_bytes,
            )
        };
        assert!(config(7, None, 1024).is_ok());
        assert!(config(0, None, 1024).is_err());
        assert!(config(7, Some("  "), 1024).is_err());
        assert!(config(7, None, 0).is_err());
        assert!(config(7, Some("token"), 1024).is_ok());
        assert_eq!(
            config(7, Some(" token "), 1024)
                .expect("config")
                .token
                .as_deref(),
            Some("token"),
            "tokens are trimmed and stored without surrounding whitespace"
        );
    }

    #[test]
    fn config_debug_redacts_the_token() {
        let config = ShareConfig::new(
            "127.0.0.1:0".parse().expect("listen"),
            PathBuf::from("/tmp/htk-share-test"),
            7,
            Some("super-secret-token".to_string()),
            1024,
        )
        .expect("config");
        let debug = format!("{config:?}");
        assert!(!debug.contains("super-secret-token"));
        assert!(debug.contains("[redacted]"));
    }

    #[test]
    fn constant_time_comparison_handles_lengths_and_content() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(!constant_time_eq(b"", b"a"));
        assert!(constant_time_eq(b"", b""));
    }
}
