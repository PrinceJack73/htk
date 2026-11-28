//! Durable capture storage: SQLite metadata + a content-addressed blob store
//! (ADR-0003).
//!
//! Phase 1 slice: correct and durable, not yet batched. Writes happen on the
//! capture path; moving them to a batching writer is tracked in `docs/phase-1`.

use std::{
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
            "#,
        )?;

        Ok(Self {
            db: Mutex::new(db),
            blobs,
        })
    }

    pub fn insert(&self, exchange: &Exchange) -> Result<()> {
        let host = host_of(&exchange.url);
        let request_headers = serde_json::to_string(&exchange.request_headers)?;
        let response_headers = serde_json::to_string(&exchange.response_headers)?;
        let connection = self.db.lock().expect("store mutex");
        connection.execute(
            "INSERT OR REPLACE INTO exchanges (
                id, started_at, duration_ms, tls, method, url, host, status,
                request_body_bytes, response_body_bytes, client,
                request_headers, response_headers, request_blob, response_blob
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
            params![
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
            ],
        )?;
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
        let mut statement = connection.prepare(
            "SELECT id, started_at, duration_ms, tls, method, url, status,
                    request_body_bytes, response_body_bytes, client,
                    request_headers, response_headers, request_blob, response_blob
             FROM exchanges ORDER BY started_at DESC LIMIT ?1",
        )?;
        let rows = statement.query_map(params![limit as i64], |row| {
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
                request_headers: serde_json::from_str(&row.get::<_, String>(10)?)
                    .unwrap_or_default(),
                response_headers: serde_json::from_str(&row.get::<_, String>(11)?)
                    .unwrap_or_default(),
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
            })
        })?;
        Ok(rows.filter_map(Result::ok).collect())
    }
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
    fn compresses_repetitive_bodies() {
        let store = temp_store("compress");
        let body = vec![b'a'; 64 * 1024];
        let blob = store.put_blob(&body).expect("put");
        assert_eq!(blob.compression, "zstd");
        assert_eq!(blob.size as usize, body.len());
        assert_eq!(store.get_blob(&blob.id).expect("get"), Some(body));
    }
}
