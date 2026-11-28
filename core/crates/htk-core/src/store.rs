//! Durable capture storage: SQLite metadata + a content-addressed blob store
//! (ADR-0003).
//!
//! Exchange rows are written by the capture batch writer through
//! [`Store::insert_batch`]: one transaction per batch, with per-session
//! counters updated in the same transaction. [`Store::insert`] remains as a
//! single-row convenience for tests and tools.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::capture::Exchange;

/// Reference to a stored body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BlobRef {
    /// SHA-256 of the uncompressed content.
    pub id: String,
    /// Uncompressed size in bytes.
    pub size: u64,
    /// `"zstd"` or `"none"`.
    pub compression: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsFrameRow {
    pub sequence: u64,
    pub client_to_server: bool,
    pub opcode: u8,
    pub length: u64,
    pub timestamp_ms: i64,
    pub preview: Vec<u8>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRow {
    pub id: String,
    pub name: String,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub request_count: u64,
    pub bytes_captured: u64,
}

pub struct Store {
    db: Mutex<Connection>,
    blobs: PathBuf,
}

impl Store {
    /// Open (or create) a store rooted at `dir`. Metadata lives in
    /// `dir/htk.db`, bodies in `dir/blobs/ab/<sha256>`.
    pub fn open(dir: &Path) -> Result<Self> {
        fs::create_dir_all(dir).with_context(|| format!("create store dir {}", dir.display()))?;
        let blobs = dir.join("blobs");
        fs::create_dir_all(&blobs)?;

        let db = Connection::open(dir.join("htk.db"))
            .with_context(|| format!("open {}", dir.join("htk.db").display()))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "NORMAL")?;
        db.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS exchanges (
                id TEXT PRIMARY KEY,
                started_at TEXT NOT NULL,
                duration_ms INTEGER NOT NULL,
                tls INTEGER NOT NULL,
                method TEXT NOT NULL,
                url TEXT NOT NULL,
                host TEXT NOT NULL,
                status INTEGER NOT NULL,
                request_body_bytes INTEGER NOT NULL,
                response_body_bytes INTEGER NOT NULL,
                client TEXT NOT NULL,
                request_headers TEXT NOT NULL,
                response_headers TEXT NOT NULL,
                request_blob TEXT,
                response_blob TEXT
            );
            CREATE INDEX IF NOT EXISTS exchanges_started ON exchanges(started_at);
            CREATE INDEX IF NOT EXISTS exchanges_host ON exchanges(host);
            CREATE INDEX IF NOT EXISTS exchanges_status ON exchanges(status);

            CREATE TABLE IF NOT EXISTS blobs (
                id TEXT PRIMARY KEY,
                size INTEGER NOT NULL,
                stored_bytes INTEGER NOT NULL,
                compression TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ws_frames (
                exchange_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                client_to_server INTEGER NOT NULL,
                opcode INTEGER NOT NULL,
                length INTEGER NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                preview BLOB NOT NULL,
                truncated INTEGER NOT NULL,
                PRIMARY KEY (exchange_id, sequence)
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                request_count INTEGER NOT NULL DEFAULT 0,
                bytes_captured INTEGER NOT NULL DEFAULT 0
            );
            "#,
        )?;

        // Phase 1 migration: exchanges gained a session reference.
        let has_session = {
            let mut statement = db.prepare("PRAGMA table_info(exchanges)")?;
            let names: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "session_id")
        };
        if !has_session {
            db.execute_batch("ALTER TABLE exchanges ADD COLUMN session_id TEXT")?;
        }

        Ok(Self {
            db: Mutex::new(db),
            blobs,
        })
    }

    pub fn create_session(&self, name: &str) -> Result<SessionRow> {
        let id = format!(
            "sess_{}",
            &hex::encode(Sha256::digest(
                format!(
                    "{}-{}",
                    chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
                    name
                )
                .as_bytes()
            ))[..16]
        );
        let started_at = chrono::Utc::now().to_rfc3339();
        let connection = self.db.lock().expect("store mutex");
        connection.execute(
            "INSERT INTO sessions (id, name, started_at, ended_at, request_count, bytes_captured)
             VALUES (?1, ?2, ?3, NULL, 0, 0)",
            params![id, name, started_at],
        )?;

        Ok(SessionRow {
            id,
            name: name.to_string(),
            started_at,
            ended_at: None,
            request_count: 0,
            bytes_captured: 0,
        })
    }

    pub fn end_session(&self, id: &str) -> Result<()> {
        let connection = self.db.lock().expect("store mutex");
        connection.execute(
            "UPDATE sessions SET ended_at = ?2 WHERE id = ?1 AND ended_at IS NULL",
            params![id, chrono::Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    pub fn session(&self, id: &str) -> Result<Option<SessionRow>> {
        let connection = self.db.lock().expect("store mutex");
        Ok(connection
            .query_row(
                "SELECT id, name, started_at, ended_at, request_count, bytes_captured
                 FROM sessions WHERE id = ?1",
                params![id],
                row_to_session,
            )
            .optional()?)
    }

    pub fn list_sessions(&self, limit: usize) -> Result<Vec<SessionRow>> {
        let connection = self.db.lock().expect("store mutex");
        let mut statement = connection.prepare(
            "SELECT id, name, started_at, ended_at, request_count, bytes_captured
             FROM sessions ORDER BY started_at DESC LIMIT ?1",
        )?;
        let rows = statement.query_map(params![limit as i64], row_to_session)?;
        Ok(rows.filter_map(Result::ok).collect())
    }

    /// Append WebSocket frame metadata for an exchange (previews only).
    pub fn insert_ws_frames(&self, exchange_id: &str, frames: &[WsFrameRow]) -> Result<()> {
        if frames.is_empty() {
            return Ok(());
        }
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;
        {
            let mut statement = transaction.prepare(
                "INSERT OR REPLACE INTO ws_frames
                 (exchange_id, sequence, client_to_server, opcode, length, timestamp_ms, preview, truncated)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            )?;
            for frame in frames {
                statement.execute(params![
                    exchange_id,
                    frame.sequence as i64,
                    frame.client_to_server as i64,
                    frame.opcode as i64,
                    frame.length as i64,
                    frame.timestamp_ms,
                    frame.preview,
                    frame.truncated as i64,
                ])?;
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn ws_frames(&self, exchange_id: &str, limit: usize) -> Result<Vec<WsFrameRow>> {
        let connection = self.db.lock().expect("store mutex");
        let mut statement = connection.prepare(
            "SELECT sequence, client_to_server, opcode, length, timestamp_ms, preview, truncated
             FROM ws_frames WHERE exchange_id = ?1 ORDER BY sequence ASC LIMIT ?2",
        )?;
        let rows = statement.query_map(params![exchange_id, limit as i64], |row| {
            Ok(WsFrameRow {
                sequence: row.get::<_, i64>(0)? as u64,
                client_to_server: row.get::<_, i64>(1)? != 0,
                opcode: row.get::<_, i64>(2)? as u8,
                length: row.get::<_, i64>(3)? as u64,
                timestamp_ms: row.get(4)?,
                preview: row.get(5)?,
                truncated: row.get::<_, i64>(6)? != 0,
            })
        })?;
        Ok(rows.filter_map(Result::ok).collect())
    }

    pub fn insert(&self, exchange: &Exchange) -> Result<()> {
        self.insert_batch(std::slice::from_ref(exchange))
    }

    /// Insert exchanges in one transaction and fold their session counters
    /// into the same commit.
    pub fn insert_batch(&self, exchanges: &[Exchange]) -> Result<()> {
        if exchanges.is_empty() {
            return Ok(());
        }

        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;

        // Aggregate counters so one session costs one UPDATE, not one per row.
        let mut counters: HashMap<&str, (i64, i64)> = HashMap::new();
        {
            let mut insert = transaction.prepare_cached(
                "INSERT OR REPLACE INTO exchanges (
                    id, started_at, duration_ms, tls, method, url, host, status,
                    request_body_bytes, response_body_bytes, client,
                    request_headers, response_headers, request_blob, response_blob, session_id
                ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
            )?;

            for exchange in exchanges {
                let host = host_of(&exchange.url);
                let request_headers = serde_json::to_string(&exchange.request_headers)?;
                let response_headers = serde_json::to_string(&exchange.response_headers)?;
                insert.execute(params![
                    exchange.id,
                    exchange.started_at,
                    exchange.duration_ms as i64,
                    exchange.tls as i64,
                    exchange.method,
                    exchange.url,
                    host,
                    exchange.status as i64,
                    exchange.request_body_bytes as i64,
                    exchange.response_body_bytes as i64,
                    exchange.client,
                    request_headers,
                    response_headers,
                    exchange.request_body.as_ref().map(|blob| blob.id.clone()),
                    exchange.response_body.as_ref().map(|blob| blob.id.clone()),
                    exchange.session_id,
                ])?;

                if let Some(session_id) = &exchange.session_id {
                    let counter = counters.entry(session_id.as_str()).or_default();
                    counter.0 += 1;
                    counter.1 +=
                        (exchange.request_body_bytes + exchange.response_body_bytes) as i64;
                }
            }
        }

        if !counters.is_empty() {
            let mut update = transaction.prepare_cached(
                "UPDATE sessions
                 SET request_count = request_count + ?2,
                     bytes_captured = bytes_captured + ?3
                 WHERE id = ?1",
            )?;
            for (session_id, (count, bytes)) in counters {
                update.execute(params![session_id, count, bytes])?;
            }
        }

        transaction.commit()?;
        Ok(())
    }

    /// Store a body, deduplicated by content hash. Compresses when it helps.
    pub fn put_blob(&self, bytes: &[u8]) -> Result<BlobRef> {
        let id = hex::encode(Sha256::digest(bytes));
        let connection = self.db.lock().expect("store mutex");

        if let Some((size, compression)) = connection
            .query_row(
                "SELECT size, compression FROM blobs WHERE id = ?1",
                params![id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?
        {
            return Ok(BlobRef {
                id,
                size: size as u64,
                compression,
            });
        }

        let compressed = zstd::bulk::compress(bytes, 3)?;
        let (data, compression) = if compressed.len() < bytes.len() {
            (compressed, "zstd")
        } else {
            (bytes.to_vec(), "none")
        };

        let prefix = &id[..2];
        let dir = self.blobs.join(prefix);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join(&id), &data).with_context(|| format!("write blob {id}"))?;

        connection.execute(
            "INSERT OR REPLACE INTO blobs (id, size, stored_bytes, compression, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                id,
                bytes.len() as i64,
                data.len() as i64,
                compression,
                chrono::Utc::now().to_rfc3339(),
            ],
        )?;

        Ok(BlobRef {
            id,
            size: bytes.len() as u64,
            compression: compression.to_string(),
        })
    }

    /// Read a byte range of a stored blob. Decompresses the whole body first;
    /// large-blob chunked reads are a later optimization.
    pub fn get_blob_range(&self, id: &str, offset: u64, length: u64) -> Result<Option<Vec<u8>>> {
        let Some((size, compression)) = self.blob_meta(id)? else {
            return Ok(None);
        };
        let path = self.blobs.join(&id[..2]).join(id);
        let stored = fs::read(&path).with_context(|| format!("read blob {id}"))?;
        let bytes = if compression == "zstd" {
            zstd::bulk::decompress(&stored, size as usize)?
        } else {
            stored
        };

        let start = offset.min(bytes.len() as u64) as usize;
        let end = (offset + length).min(bytes.len() as u64) as usize;
        Ok(Some(bytes[start..end].to_vec()))
    }

    pub fn get_blob(&self, id: &str) -> Result<Option<Vec<u8>>> {
        let Some((size, _)) = self.blob_meta(id)? else {
            return Ok(None);
        };
        self.get_blob_range(id, 0, size)
    }

    fn blob_meta(&self, id: &str) -> Result<Option<(u64, String)>> {
        let connection = self.db.lock().expect("store mutex");
        Ok(connection
            .query_row(
                "SELECT size, compression FROM blobs WHERE id = ?1",
                params![id],
                |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, String>(1)?)),
            )
            .optional()?)
    }

    /// Most recent exchanges, newest first. Used by tests and the CLI.
    pub fn recent(&self, limit: usize) -> Result<Vec<Exchange>> {
        let connection = self.db.lock().expect("store mutex");
        let mut statement = connection.prepare(&format!(
            "SELECT {EXCHANGE_COLUMNS} FROM exchanges ORDER BY started_at DESC LIMIT ?1"
        ))?;
        let rows = statement.query_map(params![limit as i64], row_to_exchange)?;
        Ok(rows.filter_map(Result::ok).collect())
    }

    /// One exchange by id, or `None` when it was never captured.
    pub fn exchange(&self, id: &str) -> Result<Option<Exchange>> {
        let connection = self.db.lock().expect("store mutex");
        Ok(connection
            .query_row(
                &format!("SELECT {EXCHANGE_COLUMNS} FROM exchanges WHERE id = ?1"),
                params![id],
                row_to_exchange,
            )
            .optional()?)
    }

    /// Every exchange recorded in a session, oldest first (HAR order).
    pub fn session_exchanges(&self, session_id: &str) -> Result<Vec<Exchange>> {
        let connection = self.db.lock().expect("store mutex");
        let mut statement = connection.prepare(&format!(
            "SELECT {EXCHANGE_COLUMNS} FROM exchanges
             WHERE session_id = ?1 ORDER BY started_at ASC"
        ))?;
        let rows = statement.query_map(params![session_id], row_to_exchange)?;
        Ok(rows.filter_map(Result::ok).collect())
    }
}

const EXCHANGE_COLUMNS: &str = "id, started_at, duration_ms, tls, method, url, status,
        request_body_bytes, response_body_bytes, client,
        request_headers, response_headers, request_blob, response_blob, session_id";

fn row_to_exchange(row: &rusqlite::Row<'_>) -> rusqlite::Result<Exchange> {
    Ok(Exchange {
        id: row.get(0)?,
        started_at: row.get(1)?,
        duration_ms: row.get::<_, i64>(2)? as u64,
        tls: row.get::<_, i64>(3)? != 0,
        method: row.get(4)?,
        url: row.get(5)?,
        status: row.get::<_, i64>(6)? as u16,
        request_body_bytes: row.get::<_, i64>(7)? as usize,
        response_body_bytes: row.get::<_, i64>(8)? as usize,
        client: row.get(9)?,
        request_headers: serde_json::from_str(&row.get::<_, String>(10)?).unwrap_or_default(),
        response_headers: serde_json::from_str(&row.get::<_, String>(11)?).unwrap_or_default(),
        request_body: row.get::<_, Option<String>>(12)?.map(|id| BlobRef {
            id,
            size: 0,
            compression: String::new(),
        }),
        response_body: row.get::<_, Option<String>>(13)?.map(|id| BlobRef {
            id,
            size: 0,
            compression: String::new(),
        }),
        session_id: row.get(14)?,
    })
}

fn row_to_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionRow> {
    Ok(SessionRow {
        id: row.get(0)?,
        name: row.get(1)?,
        started_at: row.get(2)?,
        ended_at: row.get(3)?,
        request_count: row.get::<_, i64>(4)? as u64,
        bytes_captured: row.get::<_, i64>(5)? as u64,
    })
}

fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    let end = rest.find(['/', '?']).unwrap_or(rest.len());
    let authority = &rest[..end];
    match authority.rsplit_once(':') {
        Some((host, port)) if port.parse::<u16>().is_ok() => host.to_string(),
        _ => authority.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::Exchange;

    fn temp_store(name: &str) -> Store {
        let dir = std::env::temp_dir().join(format!(
            "htk-store-{}-{name}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        Store::open(&dir).expect("store")
    }

    fn exchange(id: &str) -> Exchange {
        Exchange {
            id: id.to_string(),
            started_at: "2026-01-01T00:00:00.000+00:00".to_string(),
            duration_ms: 12,
            tls: true,
            method: "GET".to_string(),
            url: "https://example.com/a?b=1".to_string(),
            status: 200,
            request_headers: vec![("Accept".to_string(), "*/*".to_string())],
            response_headers: vec![("Content-Type".to_string(), "text/plain".to_string())],
            request_body_bytes: 0,
            response_body_bytes: 11,
            client: "127.0.0.1:1".to_string(),
            session_id: None,
            request_body: None,
            response_body: None,
        }
    }

    #[test]
    fn stores_and_reads_exchanges() {
        let store = temp_store("exchanges");
        store.insert(&exchange("ex_1")).expect("insert");
        let rows = store.recent(10).expect("recent");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "ex_1");
        assert_eq!(rows[0].url, "https://example.com/a?b=1");
        assert_eq!(rows[0].request_headers.len(), 1);
    }

    #[test]
    fn deduplicates_blobs_by_content() {
        let store = temp_store("dedupe");
        let a = store.put_blob(b"hello world").expect("put");
        let b = store.put_blob(b"hello world").expect("put again");
        assert_eq!(a.id, b.id);
        assert_eq!(a.size, 11);
        assert_eq!(
            store.get_blob(&a.id).expect("get"),
            Some(b"hello world".to_vec())
        );
    }

    #[test]
    fn reads_blob_ranges() {
        let store = temp_store("ranges");
        let blob = store.put_blob(b"0123456789").expect("put");
        assert_eq!(
            store.get_blob_range(&blob.id, 2, 4).expect("range"),
            Some(b"2345".to_vec())
        );
        assert_eq!(
            store.get_blob_range(&blob.id, 8, 100).expect("clamp"),
            Some(b"89".to_vec())
        );
        assert_eq!(
            store.get_blob_range(&blob.id, 100, 5).expect("past end"),
            Some(Vec::new())
        );
    }

    #[test]
    fn missing_blob_is_none() {
        let store = temp_store("missing");
        assert_eq!(store.get_blob("does-not-exist").expect("get"), None);
    }

    #[test]
    fn inserts_batches_with_counters() {
        let store = temp_store("batch");
        let session = store.create_session("batch").expect("session");
        let exchanges: Vec<Exchange> = (0..50)
            .map(|index| {
                let mut ex = exchange(&format!("ex_batch_{index}"));
                ex.session_id = Some(session.id.clone());
                ex
            })
            .collect();

        store.insert_batch(&exchanges).expect("batch");
        assert_eq!(store.recent(100).expect("recent").len(), 50);

        let loaded = store.session(&session.id).expect("get").expect("exists");
        assert_eq!(loaded.request_count, 50);
        assert_eq!(loaded.bytes_captured, 50 * 11);
    }

    #[test]
    fn empty_batch_is_a_noop() {
        let store = temp_store("empty-batch");
        store.insert_batch(&[]).expect("empty batch");
        assert!(store.recent(10).expect("recent").is_empty());
    }

    #[test]
    fn sessions_track_exchange_counts() {
        let store = temp_store("sessions");
        let session = store.create_session("demo").expect("session");
        assert_eq!(session.request_count, 0);

        let mut ex = exchange("ex_session");
        ex.session_id = Some(session.id.clone());
        store.insert(&ex).expect("insert");

        let loaded = store.session(&session.id).expect("get").expect("exists");
        assert_eq!(loaded.request_count, 1);
        assert!(loaded.bytes_captured > 0);
        assert!(loaded.ended_at.is_none());

        store.end_session(&session.id).expect("end");
        let closed = store.session(&session.id).expect("get").expect("exists");
        assert!(closed.ended_at.is_some());

        let all = store.list_sessions(10).expect("list");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].name, "demo");
    }

    #[test]
    fn exchanges_keep_their_session_reference() {
        let store = temp_store("session-ref");
        let session = store.create_session("ref").expect("session");
        let mut ex = exchange("ex_ref");
        ex.session_id = Some(session.id.clone());
        store.insert(&ex).expect("insert");

        let rows = store.recent(1).expect("recent");
        assert_eq!(rows[0].session_id.as_deref(), Some(session.id.as_str()));
    }

    #[test]
    fn stores_websocket_frames() {
        let store = temp_store("ws-frames");
        let frames = vec![
            WsFrameRow {
                sequence: 0,
                client_to_server: true,
                opcode: 1,
                length: 4,
                timestamp_ms: 1,
                preview: b"ping".to_vec(),
                truncated: false,
            },
            WsFrameRow {
                sequence: 1,
                client_to_server: false,
                opcode: 1,
                length: 5,
                timestamp_ms: 2,
                preview: b"hello".to_vec(),
                truncated: false,
            },
        ];
        store
            .insert_ws_frames("ex_ws", &frames)
            .expect("insert frames");
        let loaded = store.ws_frames("ex_ws", 100).expect("read frames");
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].preview, b"ping");
        assert!(loaded[0].client_to_server);
        assert!(!loaded[1].client_to_server);
    }

    #[test]
    fn compresses_repetitive_bodies() {
        let store = temp_store("compress");
        let body = vec![b'a'; 64 * 1024];
        let blob = store.put_blob(&body).expect("put");
        assert_eq!(blob.compression, "zstd");
        assert_eq!(blob.size as usize, body.len());
        assert_eq!(store.get_blob(&blob.id).expect("get"), Some(body));
    }
}
