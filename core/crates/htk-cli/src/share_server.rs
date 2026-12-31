//! Self-hosted relay for encrypted HTK team bundles and shared team notes.
//!
//! Bundle uploads stay plaintext-blind: clients encrypt a `htk.team-bundle`
//! payload with their passphrase before uploading, so this server only
//! validates the envelope shape, stores the opaque bytes under a random
//! capability id and serves them again. It never sees collection names,
//! request bodies, comments or passphrases.
//!
//! Shared capture annotations and API team comments are stored per workspace
//! namespace as small JSON documents with per-item authors, timestamps,
//! revisions and tombstones. Those notes are sent in plaintext to the relay
//! (only when the user explicitly enables shared notes in Settings), so
//! deployments must terminate TLS at a reverse proxy (for example Caddy,
//! nginx or a load balancer). The relay speaks plain HTTP on the listen
//! address.

use std::{
    collections::BTreeMap,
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
use tokio::sync::Mutex;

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

/// Shared notes document format stored per workspace.
const NOTES_FORMAT: &str = "htk.shared-notes";
const NOTES_VERSION: u64 = 1;
const NOTES_DIR: &str = "workspaces";
const WORKSPACE_SUFFIX: &str = ".json";
const MAX_WORKSPACE_LEN: usize = 64;
const MAX_ITEM_ID_LEN: usize = 128;
const MAX_TARGET_LEN: usize = 512;
const MAX_NOTE_CHARS: usize = 20_000;
const MAX_TAGS: usize = 64;
const MAX_TAG_CHARS: usize = 64;
const MAX_AUTHOR_ID_LEN: usize = 128;
const MAX_AUTHOR_NAME_CHARS: usize = 128;
const MAX_SYNC_ITEMS: usize = 500;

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
    let notes = NotesStore::new(config.data_dir.clone());
    notes.prepare().await?;
    match store.prune_expired().await {
        Ok(0) => {}
        Ok(removed) => tracing::info!(removed, "pruned expired share bundles"),
        Err(error) => tracing::warn!(%error, "failed to prune expired share bundles"),
    }

    let token = config.token.as_deref().map(Arc::from);
    let max_bytes = config.max_bytes;
    let state = AppState {
        store: store.clone(),
        notes,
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
         already encrypted client-side, while shared notes are stored in \
         plaintext on disk under the relay data directory."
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
        .route("/v1/workspaces/:workspace/notes", get(pull_workspace_notes))
        .route(
            "/v1/workspaces/:workspace/notes/sync",
            post(sync_workspace_notes),
        )
        .with_state(state)
        .layer(DefaultBodyLimit::max(max_bytes))
}

#[derive(Clone)]
struct AppState {
    store: BundleStore,
    notes: NotesStore,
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

// ---------------------------------------------------------------------------
// Shared notes / team annotations
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum NoteKind {
    CaptureAnnotation,
    ApiComment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct SharedNoteItem {
    id: String,
    kind: NoteKind,
    target: String,
    note: String,
    #[serde(default)]
    tags: Vec<String>,
    author_id: String,
    author_name: String,
    created_at_unix_ms: u64,
    updated_at_unix_ms: u64,
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    deleted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct NotesDocument {
    format: String,
    version: u64,
    workspace: String,
    revision: u64,
    updated_at_unix_ms: u64,
    #[serde(default)]
    items: BTreeMap<String, SharedNoteItem>,
}

impl NotesDocument {
    fn empty(workspace: &str) -> Self {
        Self {
            format: NOTES_FORMAT.to_string(),
            version: NOTES_VERSION,
            workspace: workspace.to_string(),
            revision: 0,
            updated_at_unix_ms: 0,
            items: BTreeMap::new(),
        }
    }

    fn validate(&self, workspace: &str) -> Result<(), String> {
        if self.format != NOTES_FORMAT {
            return Err("workspace notes file has an unsupported format".to_string());
        }
        if self.version != NOTES_VERSION {
            return Err("workspace notes file has an unsupported version".to_string());
        }
        if self.workspace != workspace {
            return Err("workspace notes file belongs to another workspace".to_string());
        }
        Ok(())
    }

    fn items_sorted(&self) -> Vec<SharedNoteItem> {
        self.items.values().cloned().collect()
    }
}

#[derive(Clone, Debug)]
struct PreparedNote {
    id: String,
    kind: NoteKind,
    target: String,
    note: String,
    tags: Vec<String>,
    author_id: String,
    author_name: String,
    created_at_unix_ms: u64,
    updated_at_unix_ms: u64,
    base_revision: u64,
    deleted: bool,
}

#[derive(Debug, Deserialize)]
struct IncomingNoteItem {
    id: String,
    kind: NoteKind,
    target: String,
    #[serde(default)]
    note: String,
    #[serde(default)]
    tags: Vec<String>,
    author_id: String,
    author_name: String,
    created_at_unix_ms: u64,
    updated_at_unix_ms: u64,
    #[serde(default)]
    base_revision: u64,
    #[serde(default)]
    deleted: bool,
}

#[derive(Debug, Deserialize)]
struct SyncRequest {
    #[serde(default)]
    client_id: String,
    #[serde(default)]
    base_workspace_revision: u64,
    #[serde(default)]
    items: Vec<IncomingNoteItem>,
}

#[derive(Debug, Serialize)]
struct PullResponse {
    workspace: String,
    revision: u64,
    updated_at_unix_ms: u64,
    items: Vec<SharedNoteItem>,
}

#[derive(Debug, Serialize)]
struct SyncConflict {
    id: String,
    /// `local-wins` when the incoming edit was newer and overwrote the
    /// server copy, `server-wins` when the stored item was kept.
    resolution: &'static str,
    /// The conflicting server item before this merge (the overwritten copy for
    /// `local-wins`, or the kept copy for `server-wins`).
    server_item: SharedNoteItem,
}

#[derive(Debug, Serialize)]
struct SyncResponse {
    workspace: String,
    revision: u64,
    updated_at_unix_ms: u64,
    items: Vec<SharedNoteItem>,
    accepted: Vec<String>,
    conflicts: Vec<SyncConflict>,
}

#[derive(Clone)]
struct NotesStore {
    root: PathBuf,
    locks: Arc<Mutex<BTreeMap<String, Arc<Mutex<()>>>>>,
}

impl NotesStore {
    fn new(data_dir: PathBuf) -> Self {
        Self {
            root: data_dir.join(NOTES_DIR),
            locks: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    async fn prepare(&self) -> Result<()> {
        #[cfg(unix)]
        let existed = tokio::fs::metadata(&self.root).await.is_ok();
        tokio::fs::create_dir_all(&self.root)
            .await
            .with_context(|| format!("create notes storage {}", self.root.display()))?;
        #[cfg(unix)]
        if !existed {
            use std::os::unix::fs::PermissionsExt;
            let _ = tokio::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))
                .await;
        }
        Ok(())
    }

    async fn lock_for(&self, workspace: &str) -> Arc<Mutex<()>> {
        let mut locks = self.locks.lock().await;
        locks
            .entry(workspace.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn path_for(&self, workspace: &str) -> PathBuf {
        debug_assert!(valid_workspace(workspace));
        self.root.join(format!("{workspace}{WORKSPACE_SUFFIX}"))
    }

    async fn load(&self, workspace: &str) -> Result<NotesDocument> {
        let path = self.path_for(workspace);
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(NotesDocument::empty(workspace))
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("read workspace notes {}", path.display()))
            }
        };
        let document: NotesDocument = serde_json::from_slice(&bytes)
            .with_context(|| format!("parse workspace notes {}", path.display()))?;
        document
            .validate(workspace)
            .map_err(|message| anyhow::anyhow!("{message}: {}", path.display()))?;
        Ok(document)
    }

    async fn write(&self, workspace: &str, document: &NotesDocument) -> Result<()> {
        let path = self.path_for(workspace);
        let temp = self
            .root
            .join(format!(".tmp-{workspace}-{:016x}", rand::random::<u64>()));
        let bytes = serde_json::to_vec_pretty(document).context("encode workspace notes")?;
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            options.mode(0o600);
        }
        let write_result = async {
            let mut file = options.open(&temp).await?;
            file.write_all(&bytes).await?;
            file.sync_all().await?;
            drop(file);
            tokio::fs::rename(&temp, &path).await?;
            Ok::<(), std::io::Error>(())
        }
        .await;
        if let Err(error) = write_result {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(error).context("store workspace notes");
        }
        Ok(())
    }
}

fn valid_workspace(workspace: &str) -> bool {
    !workspace.is_empty()
        && workspace.len() <= MAX_WORKSPACE_LEN
        && workspace
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn valid_item_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ITEM_ID_LEN
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
}

fn contains_control(value: &str) -> bool {
    value.chars().any(|ch| ch.is_control())
}

fn normalize_note(value: &str) -> Result<String, String> {
    if value.chars().count() > MAX_NOTE_CHARS {
        return Err(format!(
            "note text is too long (max {MAX_NOTE_CHARS} characters)"
        ));
    }
    if value.contains('\0') {
        return Err("note text contains a NUL character".to_string());
    }
    Ok(value.to_string())
}

fn normalize_tags(tags: Vec<String>) -> Result<Vec<String>, String> {
    if tags.len() > MAX_TAGS {
        return Err(format!("too many tags (max {MAX_TAGS})"));
    }
    let mut result = Vec::new();
    let mut seen = BTreeMap::new();
    for raw in tags {
        let tag = raw.trim();
        if tag.is_empty() {
            continue;
        }
        if tag.chars().count() > MAX_TAG_CHARS {
            return Err(format!("tag is too long (max {MAX_TAG_CHARS} characters)"));
        }
        if contains_control(tag) {
            return Err("tag contains a control character".to_string());
        }
        let key = tag.to_lowercase();
        if seen.insert(key, ()).is_none() {
            result.push(tag.to_string());
        }
        if result.len() > MAX_TAGS {
            return Err(format!("too many tags (max {MAX_TAGS})"));
        }
    }
    Ok(result)
}

fn prepare_incoming(item: IncomingNoteItem) -> Result<PreparedNote, String> {
    if !valid_item_id(&item.id) {
        return Err(format!("invalid note id: {:?}", item.id));
    }
    let target = item.target.trim();
    if target.is_empty() || target.chars().count() > MAX_TARGET_LEN {
        return Err(format!(
            "note {} has an invalid target (1-{MAX_TARGET_LEN} characters)",
            item.id
        ));
    }
    if contains_control(target) {
        return Err(format!(
            "note {} target contains a control character",
            item.id
        ));
    }
    let author_id = item.author_id.trim();
    if author_id.is_empty() || author_id.len() > MAX_AUTHOR_ID_LEN {
        return Err(format!("note {} has an invalid author id", item.id));
    }
    if contains_control(author_id) {
        return Err(format!(
            "note {} author id contains a control character",
            item.id
        ));
    }
    let author_name = item.author_name.trim();
    if author_name.is_empty() || author_name.chars().count() > MAX_AUTHOR_NAME_CHARS {
        return Err(format!(
            "note {} has an invalid author name (1-{MAX_AUTHOR_NAME_CHARS} characters)",
            item.id
        ));
    }
    if contains_control(author_name) {
        return Err(format!(
            "note {} author name contains a control character",
            item.id
        ));
    }
    if item.updated_at_unix_ms == 0 {
        return Err(format!("note {} has no updated timestamp", item.id));
    }
    if item.created_at_unix_ms > item.updated_at_unix_ms {
        return Err(format!(
            "note {} was created after it was last updated",
            item.id
        ));
    }
    let (note, tags) = if item.deleted {
        (String::new(), Vec::new())
    } else {
        (normalize_note(&item.note)?, normalize_tags(item.tags)?)
    };
    Ok(PreparedNote {
        id: item.id,
        kind: item.kind,
        target: target.to_string(),
        note,
        tags,
        author_id: author_id.to_string(),
        author_name: author_name.to_string(),
        created_at_unix_ms: if item.created_at_unix_ms == 0 {
            item.updated_at_unix_ms
        } else {
            item.created_at_unix_ms
        },
        updated_at_unix_ms: item.updated_at_unix_ms,
        base_revision: item.base_revision,
        deleted: item.deleted,
    })
}

fn same_content(current: &SharedNoteItem, incoming: &PreparedNote) -> bool {
    current.kind == incoming.kind
        && current.target == incoming.target
        && current.note == incoming.note
        && current.tags == incoming.tags
        && current.deleted == incoming.deleted
}

fn apply_prepared_note(
    document: &mut NotesDocument,
    incoming: PreparedNote,
    preserve_created_at: bool,
) -> SharedNoteItem {
    document.revision = document.revision.saturating_add(1);
    let existing_created_at = if preserve_created_at {
        document
            .items
            .get(&incoming.id)
            .map(|item| item.created_at_unix_ms)
            .filter(|created| *created > 0)
    } else {
        None
    };
    let item = SharedNoteItem {
        id: incoming.id,
        kind: incoming.kind,
        target: incoming.target,
        note: incoming.note,
        tags: incoming.tags,
        author_id: incoming.author_id,
        author_name: incoming.author_name,
        created_at_unix_ms: existing_created_at.unwrap_or(incoming.created_at_unix_ms),
        updated_at_unix_ms: incoming.updated_at_unix_ms,
        revision: document.revision,
        deleted: incoming.deleted,
    };
    document.items.insert(item.id.clone(), item.clone());
    item
}

async fn pull_workspace_notes(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(workspace): AxumPath<String>,
) -> Result<Json<PullResponse>, ApiError> {
    authorize(&state, &headers)?;
    if !valid_workspace(&workspace) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "workspace key must be 1-64 characters of letters, digits, '-' or '_'",
        ));
    }
    let lock = state.notes.lock_for(&workspace).await;
    let _guard = lock.lock().await;
    let document = state.notes.load(&workspace).await.map_err(|error| {
        tracing::error!(%error, "failed to load workspace notes");
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "share relay storage error",
        )
    })?;
    let items = document.items_sorted();
    Ok(Json(PullResponse {
        workspace: document.workspace,
        revision: document.revision,
        updated_at_unix_ms: document.updated_at_unix_ms,
        items,
    }))
}

async fn sync_workspace_notes(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(workspace): AxumPath<String>,
    body: Bytes,
) -> Result<Json<SyncResponse>, ApiError> {
    authorize(&state, &headers)?;
    if !is_json_content_type(&headers) {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "content-type must be application/json",
        ));
    }
    if !valid_workspace(&workspace) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "workspace key must be 1-64 characters of letters, digits, '-' or '_'",
        ));
    }
    let request: SyncRequest = serde_json::from_slice(&body).map_err(|_| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "sync payload is not a valid workspace notes request",
        )
    })?;
    if request.client_id.len() > MAX_AUTHOR_ID_LEN || contains_control(&request.client_id) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "sync payload has an invalid client id",
        ));
    }
    if request.items.len() > MAX_SYNC_ITEMS {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("too many notes in one sync (max {MAX_SYNC_ITEMS})"),
        ));
    }
    let _ = request.base_workspace_revision;
    let mut prepared = Vec::with_capacity(request.items.len());
    let mut seen_ids = BTreeMap::new();
    for item in request.items {
        if seen_ids.insert(item.id.clone(), ()).is_some() {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                format!("duplicate note id in sync: {:?}", item.id),
            ));
        }
        prepared.push(
            prepare_incoming(item)
                .map_err(|message| ApiError::new(StatusCode::BAD_REQUEST, message))?,
        );
    }

    let lock = state.notes.lock_for(&workspace).await;
    let _guard = lock.lock().await;
    let mut document = state.notes.load(&workspace).await.map_err(|error| {
        tracing::error!(%error, "failed to load workspace notes");
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "share relay storage error",
        )
    })?;
    let original_revision = document.revision;
    let mut accepted = Vec::new();
    let mut conflicts = Vec::new();
    for incoming in prepared {
        let id = incoming.id.clone();
        let current = document.items.get(&id).cloned();
        match current {
            None => {
                apply_prepared_note(&mut document, incoming, false);
                accepted.push(id);
            }
            Some(current) if same_content(&current, &incoming) => {
                accepted.push(id);
            }
            Some(current) if incoming.base_revision == current.revision => {
                apply_prepared_note(&mut document, incoming, true);
                accepted.push(id);
            }
            Some(current) if incoming.updated_at_unix_ms > current.updated_at_unix_ms => {
                // Optimistic concurrency check failed, but last-write-wins
                // accepts the newer edit and reports the conflict to the
                // pushing client so it can show a notice.
                let server_item = current;
                apply_prepared_note(&mut document, incoming, true);
                accepted.push(id.clone());
                conflicts.push(SyncConflict {
                    id,
                    resolution: "local-wins",
                    server_item,
                });
            }
            Some(current) => {
                conflicts.push(SyncConflict {
                    id,
                    resolution: "server-wins",
                    server_item: current,
                });
            }
        }
    }
    if document.revision != original_revision {
        document.updated_at_unix_ms = BundleStore::now_unix_ms();
        state
            .notes
            .write(&workspace, &document)
            .await
            .map_err(|error| {
                tracing::error!(%error, "failed to store workspace notes");
                ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "share relay storage error",
                )
            })?;
    }
    let items = document.items_sorted();
    Ok(Json(SyncResponse {
        workspace: document.workspace,
        revision: document.revision,
        updated_at_unix_ms: document.updated_at_unix_ms,
        items,
        accepted,
        conflicts,
    }))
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
        #[cfg(unix)]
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
        let notes = NotesStore::new(config.data_dir.clone());
        notes.prepare().await.expect("prepare notes");
        let state = AppState {
            store: store.clone(),
            notes,
            token: config.token.as_deref().map(Arc::from),
            max_bytes: config.max_bytes,
        };
        (router(state), store)
    }

    fn note_item(
        id: &str,
        target: &str,
        note: &str,
        base_revision: u64,
        updated_at_unix_ms: u64,
    ) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "kind": "capture-annotation",
            "target": target,
            "note": note,
            "tags": ["bug"],
            "author_id": "user-a",
            "author_name": "Alice",
            "created_at_unix_ms": updated_at_unix_ms,
            "updated_at_unix_ms": updated_at_unix_ms,
            "base_revision": base_revision,
            "deleted": false
        })
    }

    fn notes_get_request(uri: &str, auth: Option<&str>) -> Request<Body> {
        let mut request = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .body(Body::empty())
            .expect("request");
        if let Some(auth) = auth {
            request.headers_mut().insert(
                header::AUTHORIZATION,
                HeaderValue::from_str(auth).expect("auth"),
            );
        }
        request
    }

    fn notes_sync_request(uri: &str, body: serde_json::Value, auth: Option<&str>) -> Request<Body> {
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .expect("request");
        if let Some(auth) = auth {
            request.headers_mut().insert(
                header::AUTHORIZATION,
                HeaderValue::from_str(auth).expect("auth"),
            );
        }
        request
    }

    async fn response_json<T: serde::de::DeserializeOwned>(response: Response) -> T {
        serde_json::from_slice(&response_bytes(response).await).expect("json response")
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
        let file = File::options().write(true).open(&path).expect("open");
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
        let file = File::options()
            .write(true)
            .open(&expired_path)
            .expect("open");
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
        let file = File::options().write(true).open(&stale).expect("open");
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

    #[tokio::test]
    async fn shared_notes_are_isolated_by_workspace_and_persist_on_disk() {
        let dir = tempfile::tempdir().expect("temp");
        let cfg = config(dir.path(), None, 4 * 1024 * 1024);
        let (router, _) = app(&cfg).await;
        let response = send(
            &router,
            notes_sync_request(
                "/v1/workspaces/team-a/notes/sync",
                serde_json::json!({
                    "client_id": "device-a",
                    "base_workspace_revision": 0,
                    "items": [note_item("cap_1", "capture:GET api.test/users", "Retries too often", 0, 1_000)]
                }),
                None,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let synced: serde_json::Value = response_json(response).await;
        assert_eq!(synced["workspace"], "team-a");
        assert_eq!(synced["revision"], 1);
        assert_eq!(synced["accepted"], serde_json::json!(["cap_1"]));
        assert_eq!(synced["items"][0]["note"], "Retries too often");
        assert_eq!(synced["items"][0]["author_name"], "Alice");

        let pulled: serde_json::Value = response_json(
            send(
                &router,
                notes_get_request("/v1/workspaces/team-a/notes", None),
            )
            .await,
        )
        .await;
        assert_eq!(pulled["revision"], 1);
        assert_eq!(pulled["items"][0]["id"], "cap_1");

        let other: serde_json::Value = response_json(
            send(
                &router,
                notes_get_request("/v1/workspaces/team-b/notes", None),
            )
            .await,
        )
        .await;
        assert_eq!(other["revision"], 0);
        assert_eq!(other["items"], serde_json::json!([]));

        // A fresh router over the same data directory reads the persisted
        // workspace document from disk.
        let (reloaded, _) = app(&cfg).await;
        let after_reload: serde_json::Value = response_json(
            send(
                &reloaded,
                notes_get_request("/v1/workspaces/team-a/notes", None),
            )
            .await,
        )
        .await;
        assert_eq!(after_reload["items"][0]["note"], "Retries too often");
    }

    #[tokio::test]
    async fn clients_share_edit_delete_and_tombstone_propagation() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;

        // Client A creates an annotation.
        let created: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({
                        "items": [note_item("cap_1", "capture:GET api.test/users", "First", 0, 1_000)]
                    }),
                    None,
                ),
            )
            .await,
        )
        .await;
        assert_eq!(created["revision"], 1);

        // Client B edits it on top of revision 1.
        let mut edited = note_item("cap_1", "capture:GET api.test/users", "Second", 1, 2_000);
        edited["author_id"] = serde_json::json!("user-b");
        edited["author_name"] = serde_json::json!("Bob");
        edited["tags"] = serde_json::json!(["auth", "flaky"]);
        let edit_response = send(
            &router,
            notes_sync_request(
                "/v1/workspaces/team/notes/sync",
                serde_json::json!({ "items": [edited] }),
                None,
            ),
        )
        .await;
        assert_eq!(edit_response.status(), StatusCode::OK);
        let edited_result: serde_json::Value = response_json(edit_response).await;
        assert_eq!(edited_result["accepted"], serde_json::json!(["cap_1"]));
        assert_eq!(edited_result["conflicts"], serde_json::json!([]));
        assert_eq!(edited_result["revision"], 2);
        assert_eq!(edited_result["items"][0]["author_name"], "Bob");
        assert_eq!(
            edited_result["items"][0]["tags"],
            serde_json::json!(["auth", "flaky"])
        );
        assert_eq!(edited_result["items"][0]["created_at_unix_ms"], 1_000);

        // Client A deletes on top of revision 2 -> tombstone propagates.
        let mut deleted = note_item("cap_1", "capture:GET api.test/users", "", 2, 3_000);
        deleted["deleted"] = serde_json::json!(true);
        deleted["tags"] = serde_json::json!([]);
        let deleted_result: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [deleted] }),
                    None,
                ),
            )
            .await,
        )
        .await;
        assert_eq!(deleted_result["revision"], 3);
        assert_eq!(deleted_result["items"][0]["deleted"], true);
        assert_eq!(deleted_result["items"][0]["note"], "");

        // A stale edit based on revision 2 does not resurrect the tombstone.
        let mut stale = note_item("cap_1", "capture:GET api.test/users", "Stale", 2, 2_500);
        stale["author_id"] = serde_json::json!("user-b");
        stale["author_name"] = serde_json::json!("Bob");
        let stale_result: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [stale] }),
                    None,
                ),
            )
            .await,
        )
        .await;
        assert_eq!(stale_result["accepted"], serde_json::json!([]));
        assert_eq!(stale_result["conflicts"][0]["resolution"], "server-wins");
        assert_eq!(stale_result["conflicts"][0]["server_item"]["deleted"], true);
        assert_eq!(stale_result["items"][0]["deleted"], true);
        assert_eq!(stale_result["revision"], 3);

        // A strictly newer edit may win LWW even after a tombstone, and the
        // response reports that the overwritten tombstone conflicted.
        let mut revived = note_item(
            "cap_1",
            "capture:GET api.test/users",
            "Back again",
            2,
            4_000,
        );
        revived["author_id"] = serde_json::json!("user-b");
        revived["author_name"] = serde_json::json!("Bob");
        let revived_result: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [revived] }),
                    None,
                ),
            )
            .await,
        )
        .await;
        assert_eq!(revived_result["revision"], 4);
        assert_eq!(revived_result["conflicts"][0]["resolution"], "local-wins");
        assert_eq!(revived_result["items"][0]["deleted"], false);
        assert_eq!(revived_result["items"][0]["note"], "Back again");
    }

    #[tokio::test]
    async fn concurrent_edits_report_conflicts_and_last_write_wins() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _) = app(&config(dir.path(), None, 4 * 1024 * 1024)).await;
        let base = note_item("cmt_1", "api:col/req", "Original", 0, 1_000);
        let _: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [base] }),
                    None,
                ),
            )
            .await,
        )
        .await;

        // Bob's edit is based on a stale revision but is newer -> accepted,
        // and conflicts reports the overwritten server copy.
        let mut bob = note_item("cmt_1", "api:col/req", "Bob edit", 0, 2_000);
        bob["kind"] = serde_json::json!("api-comment");
        bob["tags"] = serde_json::json!([]);
        bob["author_id"] = serde_json::json!("user-b");
        bob["author_name"] = serde_json::json!("Bob");
        let bob_result: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [bob] }),
                    None,
                ),
            )
            .await,
        )
        .await;
        assert_eq!(bob_result["revision"], 2);
        assert_eq!(bob_result["accepted"], serde_json::json!(["cmt_1"]));
        assert_eq!(bob_result["conflicts"][0]["resolution"], "local-wins");
        assert_eq!(
            bob_result["conflicts"][0]["server_item"]["note"],
            "Original"
        );
        assert_eq!(bob_result["items"][0]["note"], "Bob edit");

        // Alice edits the same base revision 1 with an older timestamp ->
        // rejected; Bob's edit stays authoritative.
        let mut alice = note_item("cmt_1", "api:col/req", "Alice edit", 1, 1_500);
        alice["kind"] = serde_json::json!("api-comment");
        alice["tags"] = serde_json::json!([]);
        alice["author_id"] = serde_json::json!("user-a");
        alice["author_name"] = serde_json::json!("Alice");
        let alice_result: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [alice] }),
                    None,
                ),
            )
            .await,
        )
        .await;
        assert_eq!(alice_result["accepted"], serde_json::json!([]));
        assert_eq!(alice_result["conflicts"][0]["resolution"], "server-wins");
        assert_eq!(
            alice_result["conflicts"][0]["server_item"]["author_name"],
            "Bob"
        );
        assert_eq!(alice_result["items"][0]["note"], "Bob edit");
        assert_eq!(alice_result["revision"], 2);

        // A newer conflicting edit by Alice wins LWW.
        let mut alice_newer = note_item("cmt_1", "api:col/req", "Alice newer", 1, 3_000);
        alice_newer["kind"] = serde_json::json!("api-comment");
        alice_newer["tags"] = serde_json::json!([]);
        alice_newer["author_id"] = serde_json::json!("user-a");
        alice_newer["author_name"] = serde_json::json!("Alice");
        let newer_result: serde_json::Value = response_json(
            send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [alice_newer] }),
                    None,
                ),
            )
            .await,
        )
        .await;
        assert_eq!(newer_result["revision"], 3);
        assert_eq!(newer_result["conflicts"][0]["resolution"], "local-wins");
        assert_eq!(
            newer_result["conflicts"][0]["server_item"]["note"],
            "Bob edit"
        );
        assert_eq!(newer_result["items"][0]["note"], "Alice newer");
    }

    #[tokio::test]
    async fn notes_require_bearer_token_when_configured_and_bundles_still_work() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _) = app(&config(dir.path(), Some("s3cret"), 4 * 1024 * 1024)).await;

        for request in [
            notes_get_request("/v1/workspaces/team/notes", None),
            notes_get_request("/v1/workspaces/team/notes", Some("Bearer wrong")),
            notes_sync_request(
                "/v1/workspaces/team/notes/sync",
                serde_json::json!({ "items": [] }),
                None,
            ),
            notes_sync_request(
                "/v1/workspaces/team/notes/sync",
                serde_json::json!({ "items": [] }),
                Some("Bearer wrong"),
            ),
        ] {
            let response = send(&router, request).await;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(
                response.headers().get(header::WWW_AUTHENTICATE),
                Some(&HeaderValue::from_static("Bearer"))
            );
        }

        let authorized = send(
            &router,
            notes_sync_request(
                "/v1/workspaces/team/notes/sync",
                serde_json::json!({
                    "items": [note_item("cap_1", "capture:GET api.test/users", "Shared", 0, 1_000)]
                }),
                Some("Bearer s3cret"),
            ),
        )
        .await;
        assert_eq!(authorized.status(), StatusCode::OK);
        let pulled = send(
            &router,
            notes_get_request("/v1/workspaces/team/notes", Some("Bearer s3cret")),
        )
        .await;
        assert_eq!(pulled.status(), StatusCode::OK);

        // Existing encrypted bundle upload/download still works alongside notes.
        let mut upload = upload_request(envelope(), "application/json");
        upload.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer s3cret"),
        );
        let upload_response = send(&router, upload).await;
        assert_eq!(upload_response.status(), StatusCode::CREATED);
        let uploaded: UploadResponse =
            serde_json::from_slice(&response_bytes(upload_response).await).expect("upload");
        let download = send(
            &router,
            notes_get_request(&format!("/s/{}", uploaded.id), None),
        )
        .await;
        assert_eq!(download.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn rejects_invalid_workspaces_items_and_oversize_requests() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _) = app(&config(dir.path(), None, 256 * 1024)).await;

        for uri in [
            "/v1/workspaces/bad!key/notes",
            "/v1/workspaces/..%2F..%2Fetc/notes",
        ] {
            let response = send(&router, notes_get_request(uri, None)).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "uri {uri}");
        }
        let too_long_workspace = format!("/v1/workspaces/{}/notes", "a".repeat(65));
        let response = send(&router, notes_get_request(&too_long_workspace, None)).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        let invalid_items = [
            note_item("../escape", "capture:GET x", "bad id", 0, 1_000),
            note_item("cap_1", "", "missing target", 0, 1_000),
            note_item("cap_1", "capture:GET x", "bad\0note", 0, 1_000),
            {
                let mut item = note_item("cap_1", "capture:GET x", "bad author", 0, 1_000);
                item["author_name"] = serde_json::json!("");
                item
            },
            {
                let mut item = note_item("cap_1", "capture:GET x", "bad time", 0, 1_000);
                item["created_at_unix_ms"] = serde_json::json!(2_000);
                item
            },
            {
                let mut item = note_item("cap_1", "capture:GET x", "bad kind", 0, 1_000);
                item["kind"] = serde_json::json!("other");
                item
            },
        ];
        for item in invalid_items {
            let response = send(
                &router,
                notes_sync_request(
                    "/v1/workspaces/team/notes/sync",
                    serde_json::json!({ "items": [item] }),
                    None,
                ),
            )
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }

        let duplicate = serde_json::json!({
            "items": [
                note_item("cap_1", "capture:GET x", "one", 0, 1_000),
                note_item("cap_1", "capture:GET x", "two", 0, 1_000)
            ]
        });
        let response = send(
            &router,
            notes_sync_request("/v1/workspaces/team/notes/sync", duplicate, None),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        let mut too_many = Vec::new();
        for index in 0..=MAX_SYNC_ITEMS {
            too_many.push(note_item(
                &format!("cap_{index}"),
                "capture:GET x",
                "n",
                0,
                1_000,
            ));
        }
        let response = send(
            &router,
            notes_sync_request(
                "/v1/workspaces/team/notes/sync",
                serde_json::json!({ "items": too_many }),
                None,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

        let long_note = "x".repeat(MAX_NOTE_CHARS + 1);
        let response = send(
            &router,
            notes_sync_request(
                "/v1/workspaces/team/notes/sync",
                serde_json::json!({
                    "items": [note_item("cap_1", "capture:GET x", &long_note, 0, 1_000)]
                }),
                None,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        let response = send(
            &router,
            Request::builder()
                .method(Method::POST)
                .uri("/v1/workspaces/team/notes/sync")
                .header(header::CONTENT_TYPE, "text/plain")
                .body(Body::from(r#"{"items":[]}"#))
                .expect("request"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let response = send(
            &router,
            Request::builder()
                .method(Method::POST)
                .uri("/v1/workspaces/team/notes/sync")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("not json"))
                .expect("request"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn oversized_notes_sync_body_is_rejected() {
        let dir = tempfile::tempdir().expect("temp");
        let (router, _) = app(&config(dir.path(), None, 128)).await;
        let response = send(
            &router,
            notes_sync_request(
                "/v1/workspaces/team/notes/sync",
                serde_json::json!({
                    "items": [note_item("cap_1", "capture:GET x", &"x".repeat(512), 0, 1_000)]
                }),
                None,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[test]
    fn workspace_and_note_ids_are_path_safe() {
        assert!(valid_workspace("team-a_1"));
        assert!(!valid_workspace(""));
        assert!(!valid_workspace(".."));
        assert!(!valid_workspace("a/b"));
        assert!(!valid_workspace("with space"));
        assert!(!valid_workspace(&"a".repeat(MAX_WORKSPACE_LEN + 1)));
        assert!(valid_item_id("cap_1"));
        assert!(valid_item_id("cmt:abc.1-2"));
        assert!(!valid_item_id(""));
        assert!(!valid_item_id("../etc"));
        assert!(!valid_item_id("has space"));
        assert!(!valid_item_id(&"a".repeat(MAX_ITEM_ID_LEN + 1)));
    }
}
