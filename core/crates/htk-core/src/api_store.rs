//! Persistent storage for the API testing client: collections as JSON files
//! and request history in a separate SQLite database.
//!
//! Layout (rooted at `~/.htk`):
//!
//! ```text
//! collections/<id>.json        one collection document per file, atomic writes
//! api-history.db               API history (separate from the capture store)
//! ```
//!
//! Collection documents are owned by the desktop client. The daemon only
//! validates that the `document` field parses as JSON and assigns `id` and
//! `updated_at_unix_ms`. History is capped at [`HISTORY_CAP`] rows, newest
//! first.

use std::{
    collections::hash_map::RandomState,
    fs::{self, File},
    hash::{BuildHasher, Hasher},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tracing::warn;

/// Maximum API history rows retained (oldest are deleted on insert).
pub const HISTORY_CAP: usize = 1000;
/// Default page size when a caller asks for zero rows.
pub const DEFAULT_HISTORY_LIMIT: u32 = 100;
/// Largest page a caller may request.
pub const MAX_HISTORY_LIMIT: u32 = 1000;

/// One saved collection. Mirrors `ApiCollectionDocument` on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CollectionDocument {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// Opaque JSON owned by the desktop client.
    #[serde(default)]
    pub document: String,
    #[serde(default)]
    pub updated_at_unix_ms: i64,
}

/// Header/query/auth names whose values must never reach API history.
pub fn is_sensitive_name(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    if matches!(
        name.as_str(),
        "authorization"
            | "proxy-authorization"
            | "cookie"
            | "set-cookie"
            | "api-key"
            | "api_key"
            | "apikey"
            | "key"
            | "x-api-key"
            | "x-auth-token"
    ) {
        return true;
    }
    ["token", "secret", "password", "passwd", "credential"]
        .iter()
        .any(|needle| name.contains(needle))
}

/// Mask text values of multipart fields whose names look sensitive. File rows
/// keep their path/filename/content type so history still explains what was
/// uploaded.
fn redact_multipart_fields(body: &mut serde_json::Map<String, serde_json::Value>) {
    let Some(fields) = body
        .get_mut("multipart")
        .and_then(|multipart| multipart.as_object_mut())
        .and_then(|multipart| multipart.get_mut("fields"))
        .and_then(|fields| fields.as_array_mut())
    else {
        return;
    };
    for field in fields {
        let Some(map) = field.as_object_mut() else {
            continue;
        };
        let name = map
            .get("name")
            .or_else(|| map.get("key"))
            .and_then(|name| name.as_str())
            .unwrap_or_default();
        if !is_sensitive_name(name) {
            continue;
        }
        // Only text values are credentials. `path`/`filename` identify a
        // local file and stay readable.
        if map.get("value").is_some_and(|value| !value.is_null()) {
            map.insert(
                "value".to_string(),
                serde_json::Value::String("[redacted]".to_string()),
            );
        }
    }
}

fn redact_query(url: &str) -> String {
    let Some((base, query)) = url.split_once('?') else {
        return url.to_string();
    };
    let redacted: Vec<String> = query
        .split('&')
        .map(|pair| match pair.split_once('=') {
            Some((key, _)) if is_sensitive_name(key) => format!("{key}=[redacted]"),
            _ => pair.to_string(),
        })
        .collect();
    format!("{base}?{}", redacted.join("&"))
}

fn redact_form_body(text: &str) -> String {
    text.split('&')
        .map(|pair| match pair.split_once('=') {
            Some((key, _)) if is_sensitive_name(key) => format!("{key}=[redacted]"),
            _ => pair.to_string(),
        })
        .collect::<Vec<_>>()
        .join("&")
}

/// Names whose JSON-form values are credentials. Broader than exact names:
/// `accessToken`, `client_secret` and `X-Auth-Token` all match.
fn is_sensitive_body_key(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    if matches!(
        name.as_str(),
        "password"
            | "passwd"
            | "token"
            | "secret"
            | "api_key"
            | "apikey"
            | "api-key"
            | "client_secret"
            | "authorization"
            | "cookie"
            | "set-cookie"
            | "access_token"
            | "refresh_token"
            | "credential"
            | "credentials"
    ) {
        return true;
    }
    ["token", "secret", "password", "credential"]
        .iter()
        .any(|needle| name.contains(needle))
}

/// Recurse through a JSON value, replacing values under sensitive keys while
/// keeping the object/array shape and every key.
fn redact_json_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, entry) in map.iter_mut() {
                if is_sensitive_body_key(key) {
                    *entry = serde_json::Value::String("[redacted]".to_string());
                } else {
                    redact_json_value(entry);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                redact_json_value(item);
            }
        }
        _ => {}
    }
}

/// Mask secret JSON values without dropping keys or structure. Non-JSON text
/// (including binary payloads represented as base64) is returned unchanged.
fn redact_json_body(text: &str) -> Option<String> {
    let mut value: serde_json::Value = serde_json::from_str(text).ok()?;
    redact_json_value(&mut value);
    serde_json::to_string(&value).ok()
}

/// Copy of a request document safe to persist in API history.
///
/// Redacts Authorization/Cookie-style headers, auth credentials, sensitive URL
/// query values (API keys/tokens), urlencoded form fields, values under
/// sensitive keys in JSON bodies (recursively, keeping structure and keys), and
/// multipart text fields whose names look sensitive (file rows keep their
/// path/filename). Other bodies (text, XML, binary/base64) remain verbatim:
/// they are user data, not credentials we can identify.
pub fn redact_request_document(document: &str) -> String {
    let mut value: serde_json::Value = match serde_json::from_str(document) {
        Ok(value) => value,
        Err(_) => return document.to_string(),
    };
    if let Some(url) = value.get("url").and_then(|url| url.as_str()) {
        let redacted = redact_query(url);
        value["url"] = serde_json::Value::String(redacted);
    }
    match value.get_mut("headers") {
        Some(serde_json::Value::Array(headers)) => {
            for header in headers {
                let Some(map) = header.as_object_mut() else {
                    continue;
                };
                let name = map
                    .get("name")
                    .and_then(|name| name.as_str())
                    .unwrap_or_default()
                    .to_string();
                if is_sensitive_name(&name) {
                    map.insert(
                        "value".to_string(),
                        serde_json::Value::String("[redacted]".to_string()),
                    );
                }
            }
        }
        // The daemon also accepts headers as a JSON object; a hand-written
        // request or future client must not bypass Authorization redaction.
        Some(serde_json::Value::Object(headers)) => {
            for (name, header_value) in headers.iter_mut() {
                if is_sensitive_name(name) {
                    *header_value = serde_json::Value::String("[redacted]".to_string());
                }
            }
        }
        _ => {}
    }
    if let Some(auth) = value.get_mut("auth").and_then(|auth| auth.as_object_mut()) {
        for key in [
            "password",
            "client_secret",
            "token",
            "access_token",
            "refresh_token",
            "secret",
        ] {
            if auth.contains_key(key) {
                auth.insert(
                    key.to_string(),
                    serde_json::Value::String("[redacted]".to_string()),
                );
            }
        }
    }
    let content_type = match value.get("headers") {
        Some(serde_json::Value::Array(headers)) => headers
            .iter()
            .find(|header| {
                header
                    .get("name")
                    .and_then(|name| name.as_str())
                    .is_some_and(|name| name.eq_ignore_ascii_case("content-type"))
            })
            .and_then(|header| header.get("value").and_then(|value| value.as_str()))
            .unwrap_or_default()
            .to_string(),
        Some(serde_json::Value::Object(headers)) => headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("content-type"))
            .and_then(|(_, value)| value.as_str())
            .unwrap_or_default()
            .to_string(),
        _ => String::new(),
    }
    .to_ascii_lowercase();
    if let Some(body) = value.get_mut("body").and_then(|body| body.as_object_mut()) {
        let mode = body
            .get("mode")
            .and_then(|mode| mode.as_str())
            .unwrap_or_default()
            .to_string();
        if content_type.contains("application/x-www-form-urlencoded") && mode == "raw" {
            if let Some(text) = body.get("text").and_then(|text| text.as_str()) {
                let redacted = redact_form_body(text);
                body.insert("text".to_string(), serde_json::Value::String(redacted));
            }
        } else if mode == "multipart" {
            redact_multipart_fields(body);
        } else if mode == "json"
            || mode == "graphql"
            || (mode == "raw" && content_type.contains("json"))
        {
            if let Some(text) = body.get("text").and_then(|text| text.as_str()) {
                if let Some(redacted) = redact_json_body(text) {
                    body.insert("text".to_string(), serde_json::Value::String(redacted));
                }
            }
        }
    }
    serde_json::to_string(&value).unwrap_or_else(|_| document.to_string())
}

/// The history row's display URL, with sensitive query values masked.
pub fn redact_api_url(url: &str) -> String {
    redact_query(url)
}

#[derive(Debug, Clone)]
pub struct HistoryInsert {
    pub method: String,
    pub url: String,
    pub status: u16,
    pub duration_ms: u64,
    pub started_at_unix_ms: i64,
    pub request_document: String,
}

/// A stored history row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    pub id: String,
    pub method: String,
    pub url: String,
    pub status: u16,
    pub duration_ms: u64,
    pub started_at_unix_ms: i64,
    pub request_document: String,
}

/// One page of history plus the total row count.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryPage {
    pub entries: Vec<HistoryEntry>,
    pub total: u32,
}

/// Errors surfaced to the daemon's RPC layer.
#[derive(Debug)]
pub enum ApiStoreError {
    InvalidArgument(String),
    NotFound(String),
    Internal(String),
}

impl std::fmt::Display for ApiStoreError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidArgument(message) | Self::NotFound(message) | Self::Internal(message) => {
                formatter.write_str(message)
            }
        }
    }
}

impl std::error::Error for ApiStoreError {}

impl From<rusqlite::Error> for ApiStoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Internal(format!("API history database error: {error}"))
    }
}

impl From<std::io::Error> for ApiStoreError {
    fn from(error: std::io::Error) -> Self {
        Self::Internal(format!("API store IO error: {error}"))
    }
}

impl From<serde_json::Error> for ApiStoreError {
    fn from(error: serde_json::Error) -> Self {
        Self::Internal(format!("API store JSON error: {error}"))
    }
}

/// Collections + history storage.
pub struct ApiStore {
    collections_dir: PathBuf,
    db: Mutex<Connection>,
}

impl ApiStore {
    /// Open storage rooted at `root` (`~/.htk` in production).
    pub fn open(root: &Path) -> Result<Self, ApiStoreError> {
        Self::open_paths(root.join("collections"), root.join("api-history.db"))
    }

    /// Open with explicit paths; tests use this to isolate storage.
    pub fn open_paths(
        collections_dir: PathBuf,
        history_db: PathBuf,
    ) -> Result<Self, ApiStoreError> {
        fs::create_dir_all(&collections_dir)?;
        if let Some(parent) = history_db.parent() {
            fs::create_dir_all(parent)?;
        }
        let db = Connection::open(&history_db)?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "NORMAL")?;
        db.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS api_history (
                id TEXT PRIMARY KEY,
                method TEXT NOT NULL,
                url TEXT NOT NULL,
                status INTEGER NOT NULL,
                duration_ms INTEGER NOT NULL,
                started_at_unix_ms INTEGER NOT NULL,
                request_document TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS api_history_started
                ON api_history(started_at_unix_ms DESC);
            "#,
        )?;
        Ok(Self {
            collections_dir,
            db: Mutex::new(db),
        })
    }

    pub fn collections_dir(&self) -> &Path {
        &self.collections_dir
    }

    /// Every valid collection, newest update first. Malformed files are
    /// skipped with a warning instead of failing the whole list.
    pub fn list_collections(&self) -> Result<Vec<CollectionDocument>, ApiStoreError> {
        let entries = match fs::read_dir(&self.collections_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        let mut collections = Vec::new();
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    warn!(%error, "skipping unreadable API collection directory entry");
                    continue;
                }
            };
            let path = entry.path();
            if path.extension().and_then(std::ffi::OsStr::to_str) != Some("json") {
                continue;
            }
            let text = match fs::read_to_string(&path) {
                Ok(text) => text,
                Err(error) => {
                    warn!(path = %path.display(), %error, "skipping unreadable API collection");
                    continue;
                }
            };
            let mut document: CollectionDocument = match serde_json::from_str(&text) {
                Ok(document) => document,
                Err(error) => {
                    warn!(path = %path.display(), %error, "skipping malformed API collection");
                    continue;
                }
            };
            let parsed: serde_json::Value = match serde_json::from_str(&document.document) {
                Ok(value) => value,
                Err(error) => {
                    warn!(path = %path.display(), %error, "skipping API collection with invalid document JSON");
                    continue;
                }
            };
            if document.id.is_empty() {
                document.id = path
                    .file_stem()
                    .and_then(std::ffi::OsStr::to_str)
                    .unwrap_or_default()
                    .to_string();
            }
            if document.name.trim().is_empty() {
                document.name = parsed
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .unwrap_or(document.id.as_str())
                    .to_string();
            }
            if document.updated_at_unix_ms <= 0 {
                document.updated_at_unix_ms = file_modified_ms(&path).unwrap_or(0);
            }
            collections.push(document);
        }
        collections.sort_by(|left, right| {
            right
                .updated_at_unix_ms
                .cmp(&left.updated_at_unix_ms)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(collections)
    }

    /// Create (empty id) or update (existing id) one collection.
    pub fn save_collection(
        &self,
        collection: CollectionDocument,
    ) -> Result<CollectionDocument, ApiStoreError> {
        let _lock = self.lock_collections()?;
        self.save_collection_locked(collection)
    }

    /// Change the stored collection `id` in place. The desktop service and
    /// `htk mcp` are separate processes, so the read and the write happen under
    /// one file lock. An error from `edit` leaves the file untouched.
    pub fn update_collection<T>(
        &self,
        id: &str,
        edit: impl FnOnce(&mut serde_json::Value) -> Result<T, ApiStoreError>,
    ) -> Result<(CollectionDocument, T), ApiStoreError> {
        let _lock = self.lock_collections()?;
        let mut stored = self
            .list_collections()?
            .into_iter()
            .find(|collection| collection.id == id)
            .ok_or_else(|| ApiStoreError::NotFound(format!("unknown collection {id}")))?;
        let mut document: serde_json::Value = serde_json::from_str(&stored.document)?;
        let result = edit(&mut document)?;
        stored.document = document.to_string();
        Ok((self.save_collection_locked(stored)?, result))
    }

    /// Held until the returned file is dropped.
    fn lock_collections(&self) -> Result<File, ApiStoreError> {
        let file = File::create(self.collections_dir.join(".lock"))?;
        file.lock()?;
        Ok(file)
    }

    fn save_collection_locked(
        &self,
        collection: CollectionDocument,
    ) -> Result<CollectionDocument, ApiStoreError> {
        let parsed: serde_json::Value =
            serde_json::from_str(&collection.document).map_err(|error| {
                ApiStoreError::InvalidArgument(format!(
                    "collection document is not valid JSON: {error}"
                ))
            })?;

        let create = collection.id.trim().is_empty();
        let id = if create {
            new_collection_id()
        } else {
            let id = collection.id.trim().to_string();
            validate_collection_id(&id)?;
            if !self.collection_path(&id).exists() {
                return Err(ApiStoreError::NotFound(format!("unknown collection {id}")));
            }
            id
        };

        let name = if !collection.name.trim().is_empty() {
            collection.name.trim().to_string()
        } else {
            parsed
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| id.clone())
        };

        let saved = CollectionDocument {
            id: id.clone(),
            name,
            document: collection.document,
            // Always moves forward, so a reader can tell two quick saves apart.
            updated_at_unix_ms: now_ms().max(collection.updated_at_unix_ms.saturating_add(1)),
        };
        let bytes = serde_json::to_vec_pretty(&saved)?;
        atomic_write(&self.collection_path(&id), &bytes)?;
        Ok(saved)
    }

    /// Delete one collection file. `Ok(false)` means it did not exist.
    pub fn delete_collection(&self, id: &str) -> Result<bool, ApiStoreError> {
        let id = id.trim();
        validate_collection_id(id)?;
        match fs::remove_file(self.collection_path(id)) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    /// Append one history row and prune the oldest rows beyond [`HISTORY_CAP`].
    pub fn record_history(&self, entry: HistoryInsert) -> Result<(), ApiStoreError> {
        let mut connection = self.db.lock().expect("api history mutex");
        let transaction = connection.transaction()?;
        transaction.execute(
            "INSERT INTO api_history
                (id, method, url, status, duration_ms, started_at_unix_ms, request_document)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                new_history_id(),
                entry.method,
                entry.url,
                entry.status as i64,
                entry.duration_ms as i64,
                entry.started_at_unix_ms,
                entry.request_document,
            ],
        )?;
        transaction.execute(
            "DELETE FROM api_history WHERE rowid IN (
                SELECT rowid FROM api_history
                ORDER BY started_at_unix_ms DESC, rowid DESC
                LIMIT -1 OFFSET ?1
             )",
            params![HISTORY_CAP as i64],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Newest-first page plus the total row count.
    pub fn list_history(&self, offset: u32, limit: u32) -> Result<HistoryPage, ApiStoreError> {
        let limit = if limit == 0 {
            DEFAULT_HISTORY_LIMIT
        } else {
            limit.min(MAX_HISTORY_LIMIT)
        };
        let connection = self.db.lock().expect("api history mutex");
        let total: i64 =
            connection.query_row("SELECT COUNT(*) FROM api_history", [], |row| row.get(0))?;
        let mut statement = connection.prepare(
            "SELECT id, method, url, status, duration_ms, started_at_unix_ms, request_document
             FROM api_history
             ORDER BY started_at_unix_ms DESC, rowid DESC
             LIMIT ?1 OFFSET ?2",
        )?;
        let entries = statement
            .query_map(params![limit as i64, offset as i64], |row| {
                Ok(HistoryEntry {
                    id: row.get(0)?,
                    method: row.get(1)?,
                    url: row.get(2)?,
                    status: row.get::<_, i64>(3)? as u16,
                    duration_ms: row.get::<_, i64>(4)? as u64,
                    started_at_unix_ms: row.get(5)?,
                    request_document: row.get(6)?,
                })
            })?
            .filter_map(std::result::Result::ok)
            .collect();
        Ok(HistoryPage {
            entries,
            total: total.clamp(0, u32::MAX as i64) as u32,
        })
    }

    /// Delete every history row.
    pub fn clear_history(&self) -> Result<(), ApiStoreError> {
        let connection = self.db.lock().expect("api history mutex");
        connection.execute("DELETE FROM api_history", [])?;
        Ok(())
    }

    fn collection_path(&self, id: &str) -> PathBuf {
        self.collections_dir.join(format!("{id}.json"))
    }
}

fn validate_collection_id(id: &str) -> Result<(), ApiStoreError> {
    if !id.starts_with("col_") {
        return Err(ApiStoreError::InvalidArgument(format!(
            "collection id must start with `col_`, got {id:?}"
        )));
    }
    if id.len() > 128
        || !id.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '-'
        })
    {
        return Err(ApiStoreError::InvalidArgument(format!(
            "invalid collection id {id:?}"
        )));
    }
    Ok(())
}

fn new_collection_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u128(now_nanos());
    hasher.write_u32(std::process::id());
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    format!("col_{:016x}", hasher.finish())
}

fn new_history_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    format!(
        "hist_{:x}_{:x}",
        now_nanos(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn file_modified_ms(path: &Path) -> Option<i64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as i64)
}

/// Write via a sibling temporary file and rename, so a crash can never leave a
/// half-written file behind. Only the user may read it.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), ApiStoreError> {
    let parent = path
        .parent()
        .ok_or_else(|| ApiStoreError::Internal(format!("{} has no parent", path.display())))?;
    fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or("collection.json");
    let temporary = parent.join(format!(
        ".{file_name}.tmp-{}-{}",
        std::process::id(),
        now_nanos()
    ));
    {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "htk-api-store-{name}-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn collection(document: &str) -> CollectionDocument {
        CollectionDocument {
            id: String::new(),
            name: String::new(),
            document: document.to_string(),
            updated_at_unix_ms: 0,
        }
    }

    #[test]
    fn creates_updates_lists_and_deletes_collections() {
        let root = temp_root("crud");
        let store = ApiStore::open(&root).expect("open");

        let created = store
            .save_collection(collection(r#"{"name":"Payments","items":[]}"#))
            .expect("create");
        assert!(created.id.starts_with("col_"));
        assert_eq!(created.name, "Payments");
        assert!(created.updated_at_unix_ms > 0);

        let listed = store.list_collections().expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);

        let mut update = created.clone();
        update.document = r#"{"name":"Payments v2","items":[{"type":"request"}]}"#.to_string();
        update.name.clear();
        let updated = store.save_collection(update).expect("update");
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "Payments v2");
        assert!(updated.updated_at_unix_ms >= created.updated_at_unix_ms);
        assert_eq!(store.list_collections().expect("list").len(), 1);

        // A malformed document is rejected before anything is written.
        let bad = store
            .save_collection(collection("{not json"))
            .expect_err("malformed document");
        assert!(matches!(bad, ApiStoreError::InvalidArgument(_)));
        assert_eq!(store.list_collections().expect("list").len(), 1);

        // Updating an unknown id is NOT_FOUND.
        let missing = CollectionDocument {
            id: "col_does_not_exist".to_string(),
            ..collection("{}")
        };
        assert!(matches!(
            store.save_collection(missing),
            Err(ApiStoreError::NotFound(_))
        ));

        assert!(store.delete_collection(&created.id).expect("delete"));
        assert!(!store.delete_collection(&created.id).expect("delete"));
        assert!(store.list_collections().expect("list").is_empty());
        assert!(matches!(
            store.delete_collection("../escape"),
            Err(ApiStoreError::InvalidArgument(_))
        ));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn list_skips_malformed_collection_files() {
        let root = temp_root("malformed");
        let store = ApiStore::open(&root).expect("open");
        store
            .save_collection(collection(r#"{"name":"good"}"#))
            .expect("create");
        fs::write(root.join("collections").join("col_broken.json"), b"{oops").expect("write");

        let listed = store.list_collections().expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "good");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn history_is_newest_first_capped_and_clearable() {
        let root = temp_root("history");
        let store = ApiStore::open(&root).expect("open");

        for index in 0..(HISTORY_CAP + 5) {
            store
                .record_history(HistoryInsert {
                    method: "GET".to_string(),
                    url: format!("https://example.test/{index}"),
                    status: 200,
                    duration_ms: index as u64,
                    started_at_unix_ms: index as i64,
                    request_document: format!(r#"{{"index":{index}}}"#),
                })
                .expect("record");
        }

        let page = store.list_history(0, 10).expect("page");
        assert_eq!(page.total as usize, HISTORY_CAP);
        assert_eq!(page.entries.len(), 10);
        assert_eq!(page.entries[0].url, "https://example.test/1004");
        assert_eq!(page.entries[0].duration_ms, 1004);

        let second = store.list_history(10, 5).expect("page");
        assert_eq!(second.entries[0].url, "https://example.test/994");
        assert_eq!(second.total as usize, HISTORY_CAP);

        store.clear_history().expect("clear");
        let empty = store.list_history(0, 10).expect("empty");
        assert_eq!(empty.total, 0);
        assert!(empty.entries.is_empty());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn redacts_credentials_before_history() {
        let document = r#"{"method":"POST","url":"https://api.test/a?api_key=secret&x=1",
            "headers":[{"name":"Authorization","value":"Bearer tok"},
                       {"name":"Accept","value":"*/*"},
                       {"name":"Content-Type","value":"application/x-www-form-urlencoded"}],
            "auth":{"type":"digest","username":"user","password":"hunter2"},
            "body":{"mode":"raw","text":"client_secret=shh&user=user"}}"#;
        let redacted = redact_request_document(document);
        assert!(!redacted.contains("Bearer tok"));
        assert!(!redacted.contains("hunter2"));
        assert!(!redacted.contains("shh"));
        assert!(!redacted.contains("api_key=secret"));
        assert!(redacted.contains("api_key=[redacted]"));
        assert!(redacted.contains("\"Accept\""));
        assert!(redacted.contains("*/*"));
        assert!(redacted.contains("\"username\":\"user\""));
        assert!(redacted.contains("user=user"));
        assert_eq!(
            redact_api_url("https://x.test/?token=abc&q=1"),
            "https://x.test/?token=[redacted]&q=1"
        );
    }

    #[test]
    fn redacts_sensitive_json_body_values_recursively() {
        let document = r#"{"method":"POST","url":"https://api.test/a",
            "headers":[{"name":"Content-Type","value":"application/json"}],
            "body":{"mode":"json","text":"{\"user\":{\"name\":\"Ada\",\"password\":\"hunter2\"},\"items\":[{\"access_token\":\"aaa\"},{\"label\":\"ok\"}],\"profile\":{\"apiKey\":\"bbb\",\"nested\":{\"client_secret\":\"ccc\"}},\"count\":2,\"active\":true}"}}"#;
        let redacted = redact_request_document(document);
        assert!(!redacted.contains("hunter2"));
        assert!(!redacted.contains("aaa"));
        assert!(!redacted.contains("bbb"));
        assert!(!redacted.contains("ccc"));
        let value: serde_json::Value = serde_json::from_str(&redacted).expect("redacted json");
        let body: serde_json::Value =
            serde_json::from_str(value["body"]["text"].as_str().expect("text")).expect("body json");
        assert_eq!(body["user"]["name"], "Ada");
        assert_eq!(body["user"]["password"], "[redacted]");
        assert_eq!(body["items"][0]["access_token"], "[redacted]");
        assert_eq!(body["items"][1]["label"], "ok");
        assert_eq!(body["profile"]["apiKey"], "[redacted]");
        assert_eq!(body["profile"]["nested"]["client_secret"], "[redacted]");
        assert_eq!(body["count"], 2);
        assert_eq!(body["active"], true);
    }

    #[test]
    fn redacts_urlencoded_body_without_touching_other_modes() {
        let form = r#"{"method":"POST","url":"https://api.test/a",
            "headers":[{"name":"Content-Type","value":"application/x-www-form-urlencoded"}],
            "body":{"mode":"raw","text":"user=ada&password=hunter2&token=abc&note=hello+world"}}"#;
        let redacted = redact_request_document(form);
        assert!(!redacted.contains("hunter2"));
        assert!(!redacted.contains("abc"));
        assert!(redacted.contains("user=ada"));
        assert!(redacted.contains("password=[redacted]"));
        assert!(redacted.contains("token=[redacted]"));
        assert!(redacted.contains("note=hello+world"));

        let text = r#"{"method":"POST","url":"https://api.test/a",
            "headers":[{"name":"Content-Type","value":"text/plain"}],
            "body":{"mode":"raw","text":"{\"password\":\"plain-text\"}"}}"#;
        let redacted = redact_request_document(text);
        assert!(
            redacted.contains("plain-text"),
            "non-JSON bodies stay verbatim"
        );

        let binary = r#"{"method":"POST","url":"https://api.test/a",
            "headers":[{"name":"Content-Type","value":"application/octet-stream"}],
            "body":{"mode":"base64","base64":"c2VjcmV0"}}"#;
        let redacted = redact_request_document(binary);
        assert!(
            redacted.contains("\"base64\":\"c2VjcmV0\""),
            "binary bodies stay verbatim: {redacted}"
        );
    }

    #[test]
    fn redacts_multipart_text_fields_but_keeps_file_rows() {
        let document = r#"{"method":"POST","url":"https://api.test/upload",
            "headers":[{"name":"Content-Type","value":"multipart/form-data"}],
            "body":{"mode":"multipart","multipart":{"fields":[
                {"name":"password","value":"hunter2"},
                {"name":"access_token","value":"aaa"},
                {"name":"note","value":"hello"},
                {"name":"avatar","path":"/tmp/avatar.png","filename":"avatar.png","content_type":"image/png"}
            ]}}}"#;
        let redacted = redact_request_document(document);
        assert!(!redacted.contains("hunter2"));
        assert!(!redacted.contains("\"aaa\""));
        assert!(redacted.contains("hello"));
        assert!(redacted.contains("/tmp/avatar.png"));
        assert!(redacted.contains("avatar.png"));
        assert!(redacted.contains("image/png"));
        assert!(redacted.contains("\"value\":\"[redacted]\""));
    }

    #[test]
    fn redacts_map_form_authorization_headers_and_json_bodies() {
        let sentinel = "session-sentinel-map-9f3a";
        let document = format!(
            r#"{{"method":"POST","url":"https://api.test/a","headers":{{"Authorization":"Bearer {sentinel}","Content-Type":"application/json"}},"body":{{"mode":"raw","text":"{{\"token\":\"{sentinel}\",\"label\":\"ok\"}}"}}}}"#
        );
        let redacted = redact_request_document(&document);
        assert!(
            !redacted.contains(sentinel),
            "map-form header/body leaked: {redacted}"
        );
        let value: serde_json::Value =
            serde_json::from_str(&redacted).expect("redacted document json");
        assert_eq!(value["headers"]["Authorization"], "[redacted]");
        let body: serde_json::Value =
            serde_json::from_str(value["body"]["text"].as_str().expect("body text"))
                .expect("body json");
        assert_eq!(body["token"], "[redacted]");
        assert_eq!(body["label"], "ok");
    }

    #[test]
    fn session_bearer_token_never_reaches_sqlite_history() {
        let root = temp_root("session-history");
        let store = ApiStore::open(&root).expect("open");
        let sentinel = "htk-session-sentinel-4c1f9a2b7e";
        let raw = serde_json::json!({
            "method": "GET",
            "url": "https://api.test/me",
            "headers": [{
                "name": "Authorization",
                "value": format!("Bearer {sentinel}"),
            }],
            "body": {"mode": "none"}
        })
        .to_string();
        let redacted = redact_request_document(&raw);
        assert!(!redacted.contains(sentinel));

        store
            .record_history(HistoryInsert {
                method: "GET".to_string(),
                url: redact_api_url("https://api.test/me"),
                status: 200,
                duration_ms: 10,
                started_at_unix_ms: 1,
                request_document: redacted,
            })
            .expect("record");
        let page = store.list_history(0, 10).expect("page");
        assert_eq!(page.entries.len(), 1);
        assert!(!page.entries[0].request_document.contains(sentinel));
        let parsed: serde_json::Value =
            serde_json::from_str(&page.entries[0].request_document).expect("stored json");
        assert_eq!(parsed["headers"][0]["value"], "[redacted]");

        // Inspect the SQLite database and WAL directly: the raw token must
        // never have been handed to SQLite at all.
        for entry in fs::read_dir(&root).expect("read root") {
            let path = entry.expect("entry").path();
            let name = path
                .file_name()
                .and_then(std::ffi::OsStr::to_str)
                .unwrap_or_default();
            if !name.starts_with("api-history.db") {
                continue;
            }
            let bytes = fs::read(&path).expect("read history file");
            assert!(
                !bytes
                    .windows(sentinel.len())
                    .any(|window| window == sentinel.as_bytes()),
                "sentinel persisted in {}",
                path.display()
            );
        }

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn response_like_documents_are_not_rewritten() {
        let document = r#"{"response":{"body":{"password":"keep-me"},"status":200}}"#;
        assert_eq!(redact_request_document(document), document);
    }

    #[test]
    fn keeps_explicitly_named_collection_documents() {
        let root = temp_root("name");
        let store = ApiStore::open(&root).expect("open");
        let saved = store
            .save_collection(CollectionDocument {
                id: String::new(),
                name: "  Explicit  ".to_string(),
                document: r#"{"name":"ignored"}"#.to_string(),
                updated_at_unix_ms: 0,
            })
            .expect("save");
        assert_eq!(saved.name, "Explicit");
        let _ = fs::remove_dir_all(root);
    }
}
