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
    /// Content-addressed blob holding the frame payload, when one was stored.
    #[serde(default)]
    pub payload_blob: Option<String>,
    /// The payload blob is a prefix of the frame, or was skipped by the budget.
    #[serde(default)]
    pub payload_truncated: bool,
    /// Uncompressed payload bytes actually stored (0 when there is no blob).
    #[serde(default)]
    pub payload_size: u64,
    /// UTF-8 text of a stored text frame, kept for full-payload search.
    ///
    /// Populated at storage time for the first frame of an opcode 1 message
    /// only (continuations carry no payload); binary messages leave this
    /// `None`. Never read back through [`Store::ws_frames`].
    #[serde(default)]
    pub payload_text: Option<String>,
    /// Sequence of the first frame of the message this frame belongs to.
    /// Equal to `sequence` for standalone frames and message starts.
    #[serde(default)]
    pub message_first_sequence: u64,
    /// Declared payload bytes of the whole message (the sum of its fragments).
    #[serde(default)]
    pub message_bytes: u64,
    /// This frame belongs to a message that arrived in more than one fragment.
    /// Continuation frames are marked too; they carry metadata/preview only.
    #[serde(default)]
    pub reassembled: bool,
    /// Lowercase hex of the complete binary message, byte pairs separated by a
    /// space (`"de ad be ef"`), capped at [`MAX_WS_HEX_INDEX_BYTES`]. Search
    /// only; never read back through [`Store::ws_frames`].
    #[serde(default)]
    pub payload_hex: Option<String>,
    /// The hex representation stops before the end of the binary message.
    #[serde(default)]
    pub payload_hex_truncated: bool,
    /// The frame was injected by the user through `SendWebSocketFrame` rather
    /// than relayed from either peer. Additive; legacy rows read as `false`.
    #[serde(default)]
    pub injected: bool,
}

/// One stored Server-Sent Event. The event payload lives in the content
/// addressed blob store (`data_blob`); `preview` keeps the first 256 B inline
/// so lists never fetch blobs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SseEventRow {
    pub sequence: u64,
    /// Event name; `message` when the stream did not set one.
    pub event: String,
    /// Last event id at dispatch (may be empty).
    pub id: String,
    /// Retry hint in milliseconds, when the stream sent one.
    pub retry: Option<u64>,
    /// First [`SSE_PREVIEW_BYTES`] of the data, inline.
    pub preview: Vec<u8>,
    /// Content-addressed blob holding the complete (bounded) event data.
    pub data_blob: Option<String>,
    /// Bytes stored in `data_blob` (0 when there is no blob).
    pub data_size: u64,
    /// Data bytes before the per-event cap.
    pub data_bytes: u64,
    /// The parser capped the data (or lost a line to the pending cap).
    pub truncated: bool,
    /// Dispatch time, Unix milliseconds.
    pub timestamp_ms: i64,
}

/// Inline preview bytes kept for an SSE event.
pub const SSE_PREVIEW_BYTES: usize = 256;

/// One page of stored SSE events plus the exchange's total event count.
#[derive(Debug, Default, Clone)]
pub struct SseEventPage {
    pub events: Vec<SseEventRow>,
    pub total: u64,
}

/// Bytes of a binary message indexed as searchable hex. 64 KiB balanced search
/// coverage against index size; the message itself is still stored in full
/// (up to the capture budgets) and flagged when the index is truncated.
pub const MAX_WS_HEX_INDEX_BYTES: usize = 64 * 1024;

/// True when a search query is a hex byte string: ASCII hex, even length.
/// Such queries search binary messages; everything else searches text.
pub fn is_hex_query(raw: &str) -> bool {
    let raw = raw.trim();
    !raw.is_empty()
        && raw.len().is_multiple_of(2)
        && raw.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Render bytes as the indexed hex form: lowercase byte pairs, space separated.
pub fn ws_hex_index(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 3);
    for (index, byte) in bytes.iter().enumerate() {
        if index > 0 {
            out.push(' ');
        }
        let _ = write!(out, "{byte:02x}");
    }
    out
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
    /// Whether the FTS5 search index is available; otherwise `search` scans
    /// with LIKE.
    fts: bool,
    /// Whether the WebSocket payload index is available; otherwise payload
    /// search scans the indexed text column with `instr`.
    ws_fts: bool,
}

/// What a retention pass removed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PruneReport {
    pub sessions_removed: usize,
    pub exchanges_removed: usize,
    pub blobs_removed: usize,
}

/// What an explicit session delete removed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DeleteSessionReport {
    pub exchanges_removed: usize,
    pub frames_removed: usize,
    pub blobs_removed: usize,
}

/// Text plus structured filters for [`Store::search_page`]. Empty values mean
/// "any"; `status_class` is `None` for any and otherwise 1..=5.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SearchFilter {
    pub query: String,
    pub session_id: Option<String>,
    pub method: Option<String>,
    pub status_class: Option<u8>,
    pub host_contains: Option<String>,
    pub protocol: Option<String>,
}

/// Exchanges with exactly these hosts, for [`Store::host_traffic`].
#[derive(Debug, Default, Clone)]
pub struct HostTraffic {
    /// Host names without a port.
    pub hosts: Vec<String>,
    /// Substring of the URL, not counting its query string. Headers and query
    /// values are deliberately not searched: a match would reveal them.
    pub url_contains: String,
    pub method: Option<String>,
    pub status_class: Option<u8>,
}

/// One page of search results plus the total number of matches.
#[derive(Debug, Default, Clone)]
pub struct SearchPage {
    pub exchanges: Vec<Exchange>,
    pub total: u64,
}

/// WebSocket frames for one exchange plus the frame counts the Frames tab
/// needs for "N of total". `total` counts every frame of the exchange;
/// `matched` counts frames whose indexed payload text matched (equal to
/// `total` when no query was given).
#[derive(Debug, Default, Clone)]
pub struct WsFramePage {
    pub frames: Vec<WsFrameRow>,
    pub total: u64,
    pub matched: u64,
}

/// One page of session history plus the total number of exchanges.
#[derive(Debug, Default, Clone)]
pub struct SessionPage {
    pub exchanges: Vec<Exchange>,
    pub total: u64,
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
                protocol TEXT NOT NULL DEFAULT 'http/1.1',
                request_body_bytes INTEGER NOT NULL,
                response_body_bytes INTEGER NOT NULL,
                client TEXT NOT NULL,
                request_headers TEXT NOT NULL,
                response_headers TEXT NOT NULL,
                request_trailers TEXT NOT NULL DEFAULT '[]',
                trailers TEXT NOT NULL DEFAULT '[]',
                request_blob TEXT,
                response_blob TEXT,
                parent_exchange_id TEXT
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
                payload_blob TEXT,
                payload_truncated INTEGER NOT NULL DEFAULT 0,
                payload_size INTEGER NOT NULL DEFAULT 0,
                payload_text TEXT,
                message_first_sequence INTEGER,
                message_bytes INTEGER NOT NULL DEFAULT 0,
                reassembled INTEGER NOT NULL DEFAULT 0,
                payload_hex TEXT,
                payload_hex_truncated INTEGER NOT NULL DEFAULT 0,
                injected INTEGER NOT NULL DEFAULT 0,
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

            CREATE TABLE IF NOT EXISTS sse_events (
                exchange_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                event TEXT NOT NULL,
                id TEXT NOT NULL,
                retry INTEGER,
                preview BLOB NOT NULL,
                data_blob TEXT,
                data_size INTEGER NOT NULL DEFAULT 0,
                data_bytes INTEGER NOT NULL DEFAULT 0,
                truncated INTEGER NOT NULL DEFAULT 0,
                timestamp_ms INTEGER NOT NULL,
                PRIMARY KEY (exchange_id, sequence)
            );
            CREATE INDEX IF NOT EXISTS sse_events_exchange
                ON sse_events(exchange_id, sequence);
            "#,
        )?;

        // SSE events can be flushed before the exchange row is committed (they
        // are written by the frame writer while the exchange is still open), so
        // do not constrain them to an existing exchange. Earlier builds added a
        // FOREIGN KEY; rebuild those stores once without it. Explicit deletes
        // and prune already remove SSE rows with their exchange.
        let sse_has_foreign_key = {
            let mut statement = db.prepare("PRAGMA foreign_key_list(sse_events)")?;
            let mut rows = statement.query([])?;
            rows.next()?.is_some()
        };
        if sse_has_foreign_key {
            db.execute_batch(
                "BEGIN;
                 ALTER TABLE sse_events RENAME TO sse_events_foreign_key;
                 CREATE TABLE sse_events (
                    exchange_id TEXT NOT NULL,
                    sequence INTEGER NOT NULL,
                    event TEXT NOT NULL,
                    id TEXT NOT NULL,
                    retry INTEGER,
                    preview BLOB NOT NULL,
                    data_blob TEXT,
                    data_size INTEGER NOT NULL DEFAULT 0,
                    data_bytes INTEGER NOT NULL DEFAULT 0,
                    truncated INTEGER NOT NULL DEFAULT 0,
                    timestamp_ms INTEGER NOT NULL,
                    PRIMARY KEY (exchange_id, sequence)
                 );
                 INSERT INTO sse_events
                    SELECT exchange_id, sequence, event, id, retry, preview,
                           data_blob, data_size, data_bytes, truncated, timestamp_ms
                    FROM sse_events_foreign_key;
                 DROP TABLE sse_events_foreign_key;
                 CREATE INDEX IF NOT EXISTS sse_events_exchange
                    ON sse_events(exchange_id, sequence);
                 COMMIT;",
            )?;
        }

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

        // Phase 3 migration: exchanges remember their upstream protocol.
        let has_protocol = {
            let mut statement = db.prepare("PRAGMA table_info(exchanges)")?;
            let names: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "protocol")
        };
        if !has_protocol {
            db.execute_batch(
                "ALTER TABLE exchanges ADD COLUMN protocol TEXT NOT NULL DEFAULT 'http/1.1'",
            )?;
        }

        // Phase 3 migration: response trailers (mostly gRPC metadata).
        let has_trailers = {
            let mut statement = db.prepare("PRAGMA table_info(exchanges)")?;
            let names: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "trailers")
        };
        if !has_trailers {
            db.execute_batch(
                "ALTER TABLE exchanges ADD COLUMN trailers TEXT NOT NULL DEFAULT '[]'",
            )?;
        }

        let has_request_trailers = {
            let mut statement = db.prepare("PRAGMA table_info(exchanges)")?;
            let names: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "request_trailers")
        };
        if !has_request_trailers {
            db.execute_batch(
                "ALTER TABLE exchanges ADD COLUMN request_trailers TEXT NOT NULL DEFAULT '[]'",
            )?;
        }

        // Server-push children remember the request that caused them.
        let has_parent_exchange = {
            let mut statement = db.prepare("PRAGMA table_info(exchanges)")?;
            let names: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "parent_exchange_id")
        };
        if !has_parent_exchange {
            db.execute_batch("ALTER TABLE exchanges ADD COLUMN parent_exchange_id TEXT")?;
        }

        // Session history reads the newest exchanges of one session; the
        // session column arrived by migration, so index it after that.
        db.execute_batch(
            "CREATE INDEX IF NOT EXISTS exchanges_session ON exchanges(session_id, started_at);
             CREATE INDEX IF NOT EXISTS exchanges_parent ON exchanges(parent_exchange_id);",
        )?;

        // WebSocket frame payloads: stores capture full payload blobs. Older
        // stores keep their metadata rows and gain empty payload columns.
        let ws_columns: Vec<String> = {
            let mut statement = db.prepare("PRAGMA table_info(ws_frames)")?;
            let names: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .filter_map(Result::ok)
                .collect();
            names
        };
        if !ws_columns.iter().any(|name| name == "payload_blob") {
            db.execute_batch("ALTER TABLE ws_frames ADD COLUMN payload_blob TEXT")?;
        }
        if !ws_columns.iter().any(|name| name == "payload_truncated") {
            db.execute_batch(
                "ALTER TABLE ws_frames ADD COLUMN payload_truncated INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        if !ws_columns.iter().any(|name| name == "payload_size") {
            db.execute_batch(
                "ALTER TABLE ws_frames ADD COLUMN payload_size INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        // Full-payload search migration: frames captured before this column
        // existed have no indexed text (the payload blobs are not scanned).
        if !ws_columns.iter().any(|name| name == "payload_text") {
            db.execute_batch("ALTER TABLE ws_frames ADD COLUMN payload_text TEXT")?;
        }
        // Fragmented-message identity + binary hex search. Legacy rows keep
        // NULL/zero/0 and read back as standalone frames of their own length.
        if !ws_columns
            .iter()
            .any(|name| name == "message_first_sequence")
        {
            db.execute_batch("ALTER TABLE ws_frames ADD COLUMN message_first_sequence INTEGER")?;
        }
        if !ws_columns.iter().any(|name| name == "message_bytes") {
            db.execute_batch(
                "ALTER TABLE ws_frames ADD COLUMN message_bytes INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        if !ws_columns.iter().any(|name| name == "reassembled") {
            db.execute_batch(
                "ALTER TABLE ws_frames ADD COLUMN reassembled INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        if !ws_columns.iter().any(|name| name == "payload_hex") {
            db.execute_batch("ALTER TABLE ws_frames ADD COLUMN payload_hex TEXT")?;
        }
        if !ws_columns
            .iter()
            .any(|name| name == "payload_hex_truncated")
        {
            db.execute_batch(
                "ALTER TABLE ws_frames
                 ADD COLUMN payload_hex_truncated INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        // User-injected frames (composer). Legacy rows are relayed frames.
        if !ws_columns.iter().any(|name| name == "injected") {
            db.execute_batch(
                "ALTER TABLE ws_frames ADD COLUMN injected INTEGER NOT NULL DEFAULT 0",
            )?;
        }

        // REPLACE on an existing exchange must fire the search index's delete
        // trigger, which needs recursive triggers.
        db.pragma_update(None, "recursive_triggers", "ON")?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )?;

        // Search index over the metadata users actually search. FTS5 is
        // best-effort: a SQLite build without it degrades to LIKE scans
        // instead of failing to open the store. The index version changes
        // when the indexed columns do; older indexes are rebuilt.
        let fts = match setup_search_index(&db) {
            Ok(()) => true,
            Err(error) => {
                tracing::warn!(%error, "FTS5 unavailable; search falls back to LIKE");
                false
            }
        };
        let ws_fts = match setup_ws_search_index(&db) {
            Ok(()) => true,
            Err(error) => {
                tracing::warn!(
                    %error,
                    "FTS5 unavailable for WebSocket payloads; payload search falls back to instr"
                );
                false
            }
        };

        Ok(Self {
            db: Mutex::new(db),
            blobs,
            fts,
            ws_fts,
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

    /// Rename a stored session (the active one included). Returns the updated
    /// row, or `None` when the id is unknown.
    pub fn rename_session(&self, id: &str, name: &str) -> Result<Option<SessionRow>> {
        let connection = self.db.lock().expect("store mutex");
        let updated = connection.execute(
            "UPDATE sessions SET name = ?2 WHERE id = ?1",
            params![id, name],
        )?;
        if updated == 0 {
            return Ok(None);
        }
        Ok(connection
            .query_row(
                "SELECT id, name, started_at, ended_at, request_count, bytes_captured
                 FROM sessions WHERE id = ?1",
                params![id],
                row_to_session,
            )
            .optional()?)
    }

    /// Delete a session and everything it owns: exchanges, WebSocket frames,
    /// and every blob no remaining exchange or frame references.
    /// Content-addressed bodies shared with other sessions survive. Returns
    /// `None` for an unknown id.
    ///
    /// Unlike [`Store::prune`], this has no grace period: the caller asked for
    /// the data to go away now, and bodies orphaned by the delete are exactly
    /// what should disappear. An exported HAR already fetched by a client is
    /// unaffected.
    pub fn delete_session(&self, id: &str) -> Result<Option<DeleteSessionReport>> {
        let mut report = DeleteSessionReport::default();
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;

        let exists = transaction
            .query_row("SELECT 1 FROM sessions WHERE id = ?1", params![id], |row| {
                row.get::<_, i64>(0)
            })
            .optional()?
            .is_some();
        if !exists {
            return Ok(None);
        }

        report.frames_removed = transaction.execute(
            "DELETE FROM ws_frames WHERE exchange_id IN (
                SELECT id FROM exchanges WHERE session_id = ?1)",
            params![id],
        )?;
        transaction.execute(
            "DELETE FROM sse_events WHERE exchange_id IN (
                SELECT id FROM exchanges WHERE session_id = ?1)",
            params![id],
        )?;
        report.exchanges_removed =
            transaction.execute("DELETE FROM exchanges WHERE session_id = ?1", params![id])?;
        transaction.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
        let orphans = gc_blobs(&transaction, None)?;
        report.blobs_removed = orphans.len();

        transaction.commit()?;
        drop(connection);

        remove_blob_files(&self.blobs, &orphans);
        Ok(Some(report))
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

    /// Append WebSocket frame metadata and payload blob references for an
    /// exchange. Payload bytes are written through [`Store::put_blob`] before
    /// this call; rows only carry the blob id and size.
    pub fn insert_ws_frames(&self, exchange_id: &str, frames: &[WsFrameRow]) -> Result<()> {
        if frames.is_empty() {
            return Ok(());
        }
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;
        insert_ws_frame_rows(&transaction, exchange_id, frames)?;
        transaction.commit()?;
        Ok(())
    }

    /// Insert frame rows for several exchanges in one transaction. Used by the
    /// background frame writer so a burst of flush windows costs one commit.
    pub fn insert_ws_frames_batch(&self, batches: &[(String, Vec<WsFrameRow>)]) -> Result<()> {
        if batches.iter().all(|(_, frames)| frames.is_empty()) {
            return Ok(());
        }
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;
        for (exchange_id, frames) in batches {
            insert_ws_frame_rows(&transaction, exchange_id, frames)?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Frame metadata for an exchange, oldest sequence first. Never reads the
    /// payload blobs: callers fetch those with [`Store::get_blob`].
    pub fn ws_frames(&self, exchange_id: &str, limit: usize) -> Result<Vec<WsFrameRow>> {
        let connection = self.db.lock().expect("store mutex");
        ws_frame_rows(&connection, exchange_id, limit)
    }

    /// Search the stored payloads of one exchange, oldest frame first.
    ///
    /// A query that is an even-length ASCII hex string (see [`is_hex_query`])
    /// searches the indexed hex of complete binary messages (opcode 2), at byte
    /// boundaries. Every other query searches indexed text messages (opcode 1)
    /// with FTS5 token-prefix matching. In both modes only the first frame of a
    /// reassembled message is indexed, so a fragmented message is returned
    /// once; continuation frames and frames captured before the index existed
    /// never match. An empty query returns the ordinary frame list with
    /// `matched == total`. FTS5 is used when available, otherwise a
    /// case-insensitive `instr` scan of the indexed column (never the payload
    /// blobs).
    pub fn search_ws_frames(
        &self,
        exchange_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<WsFramePage> {
        let query = query.trim();
        let connection = self.db.lock().expect("store mutex");
        let total = connection.query_row(
            "SELECT COUNT(*) FROM ws_frames WHERE exchange_id = ?1",
            params![exchange_id],
            |row| row.get::<_, i64>(0),
        )? as u64;
        if query.is_empty() {
            return Ok(WsFramePage {
                frames: ws_frame_rows(&connection, exchange_id, limit)?,
                total,
                matched: total,
            });
        }

        // Hex-looking queries search the binary-message index; all other
        // queries keep the historical text semantics. Continuation frames
        // never match: their indexed columns are empty.
        let hex = is_hex_query(query);
        let opcode = if hex { 2 } else { 1 };
        let fts_query = if self.ws_fts {
            if hex {
                Some(hex_match_query(query))
            } else {
                fts_match_query(query)
            }
        } else {
            None
        };
        let (from, predicate, value): (&str, &str, rusqlite::types::Value) = match fts_query {
            Some(match_query) => (
                "ws_frame_search f JOIN ws_frames w ON w.rowid = f.rowid",
                "ws_frame_search MATCH ?",
                rusqlite::types::Value::Text(match_query),
            ),
            None if hex => (
                "ws_frames w",
                "instr(lower(w.payload_hex), lower(?)) > 0",
                rusqlite::types::Value::Text(ws_hex_index(&hex_bytes(query))),
            ),
            None => (
                "ws_frames w",
                "instr(lower(w.payload_text), lower(?)) > 0",
                rusqlite::types::Value::Text(query.to_string()),
            ),
        };
        let matched: i64 = connection.query_row(
            &format!(
                "SELECT COUNT(*) FROM {from}
                 WHERE {predicate} AND w.exchange_id = ? AND w.opcode = ?"
            ),
            params![value, exchange_id, opcode],
            |row| row.get(0),
        )?;

        let frames = if limit == 0 {
            Vec::new()
        } else {
            let mut statement = connection.prepare(&format!(
                "SELECT {WS_FRAME_COLUMNS}
                 FROM {from}
                 WHERE {predicate} AND w.exchange_id = ? AND w.opcode = ?
                 ORDER BY w.sequence ASC LIMIT ?"
            ))?;
            let rows = statement.query_map(
                params![value, exchange_id, opcode, limit as i64],
                row_to_ws_frame,
            )?;
            rows.filter_map(Result::ok).collect()
        };
        Ok(WsFramePage {
            frames,
            total,
            matched: matched as u64,
        })
    }

    /// Append SSE event metadata and payload blob references for an exchange.
    /// Payload bytes are written through [`Store::put_blob`] before this call;
    /// rows only carry the blob id, size and an inline preview.
    pub fn insert_sse_events(&self, exchange_id: &str, events: &[SseEventRow]) -> Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;
        insert_sse_event_rows(&transaction, exchange_id, events)?;
        transaction.commit()?;
        Ok(())
    }

    /// Insert event rows for several exchanges in one transaction (background
    /// SSE writer).
    pub fn insert_sse_events_batch(&self, batches: &[(String, Vec<SseEventRow>)]) -> Result<()> {
        if batches.iter().all(|(_, events)| events.is_empty()) {
            return Ok(());
        }
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;
        for (exchange_id, events) in batches {
            insert_sse_event_rows(&transaction, exchange_id, events)?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Keep only the newest `keep` stored events for an exchange, evicting the
    /// oldest rows (and any blobs they uniquely referenced). Sequence numbers
    /// are not rewritten, so the remaining rows stay a contiguous, monotonic
    /// suffix of the wire stream. `keep == 0` is a no-op rather than an
    /// instruction to delete everything.
    pub fn trim_sse_events(&self, exchange_id: &str, keep: usize) -> Result<usize> {
        if keep == 0 {
            return Ok(0);
        }
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;
        let cutoff: Option<i64> = transaction
            .query_row(
                "SELECT sequence FROM sse_events WHERE exchange_id = ?1
                 ORDER BY sequence DESC LIMIT 1 OFFSET ?2",
                params![exchange_id, keep as i64],
                |row| row.get(0),
            )
            .optional()?;
        let Some(cutoff) = cutoff else {
            return Ok(0);
        };
        let mut candidates = Vec::new();
        {
            let mut statement = transaction.prepare(
                "SELECT DISTINCT data_blob FROM sse_events
                 WHERE exchange_id = ?1 AND sequence <= ?2 AND data_blob IS NOT NULL",
            )?;
            let rows =
                statement.query_map(params![exchange_id, cutoff], |row| row.get::<_, String>(0))?;
            for row in rows {
                candidates.push(row?);
            }
        }
        let removed = transaction.execute(
            "DELETE FROM sse_events WHERE exchange_id = ?1 AND sequence <= ?2",
            params![exchange_id, cutoff],
        )?;
        let mut orphans = Vec::new();
        for id in candidates {
            let referenced: bool = transaction.query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM exchanges WHERE request_blob = ?1 OR response_blob = ?1
                     UNION ALL
                     SELECT 1 FROM ws_frames WHERE payload_blob = ?1
                     UNION ALL
                     SELECT 1 FROM sse_events WHERE data_blob = ?1
                 )",
                params![id],
                |row| row.get(0),
            )?;
            if !referenced {
                transaction.execute("DELETE FROM blobs WHERE id = ?1", params![id])?;
                orphans.push(id);
            }
        }
        transaction.commit()?;
        drop(connection);
        remove_blob_files(&self.blobs, &orphans);
        Ok(removed)
    }

    /// One page of an exchange's SSE events, oldest sequence first, plus the
    /// exchange's total event count.
    pub fn sse_events(
        &self,
        exchange_id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<SseEventPage> {
        let connection = self.db.lock().expect("store mutex");
        let total: i64 = connection.query_row(
            "SELECT COUNT(*) FROM sse_events WHERE exchange_id = ?1",
            params![exchange_id],
            |row| row.get(0),
        )?;
        if limit == 0 {
            return Ok(SseEventPage {
                events: Vec::new(),
                total: total as u64,
            });
        }
        let mut statement = connection.prepare(
            "SELECT sequence, event, id, retry, preview, data_blob, data_size,
                    data_bytes, truncated, timestamp_ms
             FROM sse_events WHERE exchange_id = ?1
             ORDER BY sequence ASC LIMIT ?2 OFFSET ?3",
        )?;
        let rows = statement.query_map(
            params![exchange_id, limit as i64, offset as i64],
            row_to_sse_event,
        )?;
        Ok(SseEventPage {
            events: rows.filter_map(Result::ok).collect(),
            total: total as u64,
        })
    }

    pub fn insert(&self, exchange: &Exchange) -> Result<()> {
        self.insert_batch(std::slice::from_ref(exchange))
    }

    /// Replace an already stored exchange in place (for example a live raw
    /// tunnel that records final byte counts when it closes) without
    /// incrementing the session request count again. Adjusts the session's
    /// captured-byte counter by the byte delta. Returns `false` when the row
    /// does not exist yet (for example capture was paused when it started).
    pub fn update_exchange(&self, exchange: &Exchange) -> Result<bool> {
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;
        let existing = transaction
            .query_row(
                "SELECT session_id, request_body_bytes, response_body_bytes
                 FROM exchanges WHERE id = ?1",
                params![exchange.id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((existing_session, old_request_bytes, old_response_bytes)) = existing else {
            return Ok(false);
        };
        let session_id = existing_session.or_else(|| exchange.session_id.clone());
        let host = host_of(&exchange.url);
        let request_headers = serde_json::to_string(&exchange.request_headers)?;
        let response_headers = serde_json::to_string(&exchange.response_headers)?;
        let request_trailers = serde_json::to_string(&exchange.request_trailers)?;
        let trailers = serde_json::to_string(&exchange.trailers)?;
        transaction.execute(
            "UPDATE exchanges SET
                started_at = ?2, duration_ms = ?3, tls = ?4, method = ?5, url = ?6,
                host = ?7, status = ?8, protocol = ?9, request_body_bytes = ?10,
                response_body_bytes = ?11, client = ?12, request_headers = ?13,
                response_headers = ?14, request_trailers = ?15, trailers = ?16,
                request_blob = ?17, response_blob = ?18, session_id = ?19,
                parent_exchange_id = ?20
             WHERE id = ?1",
            params![
                exchange.id,
                exchange.started_at,
                exchange.duration_ms as i64,
                exchange.tls as i64,
                exchange.method,
                exchange.url,
                host,
                exchange.status as i64,
                exchange.protocol,
                exchange.request_body_bytes as i64,
                exchange.response_body_bytes as i64,
                exchange.client,
                request_headers,
                response_headers,
                request_trailers,
                trailers,
                exchange.request_body.as_ref().map(|blob| blob.id.clone()),
                exchange.response_body.as_ref().map(|blob| blob.id.clone()),
                session_id,
                exchange.parent_exchange_id,
            ],
        )?;
        if let Some(session_id) = session_id {
            let old_total = old_request_bytes.saturating_add(old_response_bytes);
            let new_total = (exchange.request_body_bytes as i64)
                .saturating_add(exchange.response_body_bytes as i64);
            let delta = new_total.saturating_sub(old_total);
            if delta != 0 {
                transaction.execute(
                    "UPDATE sessions
                     SET bytes_captured = MAX(0, bytes_captured + ?2)
                     WHERE id = ?1",
                    params![session_id, delta],
                )?;
            }
        }
        transaction.commit()?;
        Ok(true)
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
                    id, started_at, duration_ms, tls, method, url, host, status, protocol,
                    request_body_bytes, response_body_bytes, client,
                    request_headers, response_headers, request_trailers, trailers,
                    request_blob, response_blob, session_id, parent_exchange_id
                ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)",
            )?;

            for exchange in exchanges {
                let host = host_of(&exchange.url);
                let request_headers = serde_json::to_string(&exchange.request_headers)?;
                let response_headers = serde_json::to_string(&exchange.response_headers)?;
                let request_trailers = serde_json::to_string(&exchange.request_trailers)?;
                let trailers = serde_json::to_string(&exchange.trailers)?;
                insert.execute(params![
                    exchange.id,
                    exchange.started_at,
                    exchange.duration_ms as i64,
                    exchange.tls as i64,
                    exchange.method,
                    exchange.url,
                    host,
                    exchange.status as i64,
                    exchange.protocol,
                    exchange.request_body_bytes as i64,
                    exchange.response_body_bytes as i64,
                    exchange.client,
                    request_headers,
                    response_headers,
                    request_trailers,
                    trailers,
                    exchange.request_body.as_ref().map(|blob| blob.id.clone()),
                    exchange.response_body.as_ref().map(|blob| blob.id.clone()),
                    exchange.session_id,
                    exchange.parent_exchange_id,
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

    /// Store a body whose SHA-256 id and compression policy are already known.
    ///
    /// The capture body writer hashes on the proxy task (so it can return a
    /// [`BlobRef`] immediately) and picks the representation from the body
    /// size; this method writes exactly that representation off the proxy
    /// task. Existing content wins: if another path (replay/HAR, a WebSocket
    /// frame, or a concurrent writer) already stored the id, its row and
    /// compression are returned and the file is not rewritten.
    ///
    /// `compression` must be `"zstd"` or `"none"`; the returned ref reports the
    /// representation actually stored.
    pub fn put_blob_prepared(&self, id: &str, bytes: &[u8], compression: &str) -> Result<BlobRef> {
        if let Some(existing) = self.blob_ref(id)? {
            return Ok(existing);
        }

        // Compress outside the database lock: the capture bus reads this
        // database on proxy tasks and must not wait behind zstd.
        let data = if compression == "zstd" {
            zstd::bulk::compress(bytes, 3)?
        } else {
            bytes.to_vec()
        };

        let connection = self.db.lock().expect("store mutex");

        // Another path (replay/HAR, a frame payload, a concurrent writer) may
        // have stored the content while we compressed.
        {
            let mut statement =
                connection.prepare_cached("SELECT size, compression FROM blobs WHERE id = ?1")?;
            if let Some((size, existing)) = statement
                .query_row(params![id], |row| {
                    Ok((row.get::<_, i64>(0)? as u64, row.get::<_, String>(1)?))
                })
                .optional()?
            {
                return Ok(BlobRef {
                    id: id.to_string(),
                    size,
                    compression: existing,
                });
            }
        }

        let prefix = &id[..2];
        let dir = self.blobs.join(prefix);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join(id), &data).with_context(|| format!("write blob {id}"))?;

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
            id: id.to_string(),
            size: bytes.len() as u64,
            compression: compression.to_string(),
        })
    }

    /// Metadata for a stored body, if present. Used by the capture bus to
    /// deduplicate a body without reading it.
    pub fn blob_ref(&self, id: &str) -> Result<Option<BlobRef>> {
        let connection = self.db.lock().expect("store mutex");
        let mut statement =
            connection.prepare_cached("SELECT size, compression FROM blobs WHERE id = ?1")?;
        Ok(statement
            .query_row(params![id], |row| {
                Ok(BlobRef {
                    id: id.to_string(),
                    size: row.get::<_, i64>(0)? as u64,
                    compression: row.get(1)?,
                })
            })
            .optional()?)
    }

    /// Best-effort [`Store::blob_ref`] that never waits for a busy writer.
    ///
    /// Returns `None` both when the id is absent and when another task
    /// currently holds the store lock. The capture body writer repeats the
    /// dedupe when it drains its queue, so skipping the lookup costs at most
    /// one redundant queue slot, never correctness, and keeps `put_body` from
    /// blocking behind a commit.
    pub fn try_blob_ref(&self, id: &str) -> Option<BlobRef> {
        let connection = self.db.try_lock().ok()?;
        let mut statement = connection
            .prepare_cached("SELECT size, compression FROM blobs WHERE id = ?1")
            .ok()?;
        statement
            .query_row(params![id], |row| {
                Ok(BlobRef {
                    id: id.to_string(),
                    size: row.get::<_, i64>(0)? as u64,
                    compression: row.get(1)?,
                })
            })
            .optional()
            .ok()
            .flatten()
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

    /// Open an existing store for reading while another process may be writing
    /// to it. `None` when nothing was ever captured.
    pub fn open_read_only(dir: &Path) -> Result<Option<Self>> {
        let path = dir.join("htk.db");
        if !path.is_file() {
            return Ok(None);
        }
        let db = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .with_context(|| format!("open {}", path.display()))?;
        Ok(Some(Self {
            db: Mutex::new(db),
            blobs: dir.join("blobs"),
            fts: false,
            ws_fts: false,
        }))
    }

    /// Newest-first exchanges of the given hosts only.
    pub fn host_traffic(
        &self,
        wanted: &HostTraffic,
        offset: usize,
        limit: usize,
    ) -> Result<SearchPage> {
        use rusqlite::types::Value;
        let marks = vec!["?"; wanted.hosts.len()].join(", ");
        let mut clauses = vec![format!("lower(e.host) IN ({marks})")];
        let mut values: Vec<Value> = wanted
            .hosts
            .iter()
            .map(|host| Value::Text(host.to_lowercase()))
            .collect();
        if !wanted.url_contains.is_empty() {
            clauses.push(
                "instr(lower(substr(e.url, 1, instr(e.url || '?', '?') - 1)), lower(?)) > 0".into(),
            );
            values.push(Value::Text(wanted.url_contains.clone()));
        }
        if let Some(method) = &wanted.method {
            clauses.push("e.method COLLATE NOCASE = ?".into());
            values.push(Value::Text(method.clone()));
        }
        if let Some(class) = wanted.status_class {
            clauses.push("e.status / 100 = ?".into());
            values.push(Value::Integer(i64::from(class)));
        }
        let filter = clauses.join(" AND ");
        let connection = self.db.lock().expect("store mutex");
        let total: i64 = connection.query_row(
            &format!("SELECT COUNT(*) FROM exchanges e WHERE {filter}"),
            rusqlite::params_from_iter(values.iter()),
            |row| row.get(0),
        )?;
        values.push(Value::Integer(limit as i64));
        values.push(Value::Integer(offset as i64));
        let mut statement = connection.prepare(&format!(
            "SELECT {EXCHANGE_COLUMNS_ALIASED} FROM exchanges e WHERE {filter}
             ORDER BY e.started_at DESC, e.rowid DESC LIMIT ? OFFSET ?"
        ))?;
        let exchanges = statement
            .query_map(rusqlite::params_from_iter(values.iter()), row_to_exchange)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(SearchPage {
            exchanges,
            total: total as u64,
        })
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

    /// Full-text search over method, URL, host, status and headers, newest
    /// first. `session_id` of `None` searches every stored session.
    pub fn search(
        &self,
        query: &str,
        session_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Exchange>> {
        let filter = SearchFilter {
            query: query.to_string(),
            session_id: session_id.map(str::to_string),
            ..Default::default()
        };
        Ok(self.search_page(&filter, 0, limit)?.exchanges)
    }

    /// Filtered, paginated search with a total match count. The text query and
    /// every structured filter are applied in SQL; results are newest first.
    /// An empty query searches every stored exchange when at least one filter
    /// (or a session) narrows the set, and returns nothing otherwise.
    pub fn search_page(
        &self,
        filter: &SearchFilter,
        offset: usize,
        limit: usize,
    ) -> Result<SearchPage> {
        let query = filter.query.trim();
        let session = filter
            .session_id
            .as_deref()
            .filter(|value| !value.is_empty());
        let method = filter
            .method
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let host = filter
            .host_contains
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let protocol = filter
            .protocol
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let status_class = filter.status_class.filter(|class| (1..=5).contains(class));

        let structured = session.is_some()
            || method.is_some()
            || host.is_some()
            || protocol.is_some()
            || status_class.is_some();
        if query.is_empty() && !structured {
            return Ok(SearchPage::default());
        }

        let connection = self.db.lock().expect("store mutex");
        let mut clauses: Vec<&str> = Vec::new();
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        let from;

        let fts_query = if !query.is_empty() && self.fts {
            fts_match_query(query)
        } else {
            None
        };
        if let Some(match_query) = fts_query {
            from = "exchange_search f JOIN exchanges e ON e.rowid = f.rowid";
            clauses.push("exchange_search MATCH ?");
            values.push(rusqlite::types::Value::Text(match_query));
        } else {
            from = "exchanges e";
            if !query.is_empty() {
                clauses.push(
                    "(e.method LIKE ? OR e.url LIKE ? OR e.host LIKE ?
                      OR CAST(e.status AS TEXT) LIKE ?
                      OR e.request_headers LIKE ? OR e.response_headers LIKE ?
                      OR e.request_trailers LIKE ? OR e.trailers LIKE ?)",
                );
                let pattern = rusqlite::types::Value::Text(format!("%{query}%"));
                for _ in 0..8 {
                    values.push(pattern.clone());
                }
            }
        }

        if let Some(session) = session {
            clauses.push("e.session_id = ?");
            values.push(rusqlite::types::Value::Text(session.to_string()));
        }
        if let Some(method) = method {
            clauses.push("e.method COLLATE NOCASE = ?");
            values.push(rusqlite::types::Value::Text(method.to_string()));
        }
        if let Some(class) = status_class {
            clauses.push("e.status >= ? AND e.status < ?");
            values.push(rusqlite::types::Value::Integer(i64::from(class) * 100));
            values.push(rusqlite::types::Value::Integer(
                i64::from(class) * 100 + 100,
            ));
        }
        if let Some(host) = host {
            clauses.push("instr(lower(e.host), lower(?)) > 0");
            values.push(rusqlite::types::Value::Text(host.to_string()));
        }
        if let Some(protocol) = protocol {
            clauses.push("e.protocol COLLATE NOCASE = ?");
            values.push(rusqlite::types::Value::Text(protocol.to_string()));
        }

        let where_sql = if clauses.is_empty() {
            "1".to_string()
        } else {
            clauses.join(" AND ")
        };
        let total: i64 = connection.query_row(
            &format!("SELECT COUNT(*) FROM {from} WHERE {where_sql}"),
            rusqlite::params_from_iter(values.iter()),
            |row| row.get(0),
        )?;

        if limit == 0 {
            return Ok(SearchPage {
                exchanges: Vec::new(),
                total: total as u64,
            });
        }

        let mut page_values = values;
        page_values.push(rusqlite::types::Value::Integer(limit as i64));
        page_values.push(rusqlite::types::Value::Integer(offset as i64));
        let mut statement = connection.prepare(&format!(
            "SELECT {EXCHANGE_COLUMNS_ALIASED}
             FROM {from}
             WHERE {where_sql}
             ORDER BY e.started_at DESC, e.rowid DESC
             LIMIT ? OFFSET ?"
        ))?;
        let rows = statement.query_map(
            rusqlite::params_from_iter(page_values.iter()),
            row_to_exchange,
        )?;
        Ok(SearchPage {
            exchanges: rows.filter_map(Result::ok).collect(),
            total: total as u64,
        })
    }

    /// Apply retention: keep at most `max_sessions` finished sessions and
    /// `max_exchanges_per_session` exchanges in every session, then drop
    /// bodies nothing references any more (with a day of grace so a fresh HAR
    /// export stays readable). Zero means "unlimited".
    pub fn prune(
        &self,
        max_sessions: usize,
        max_exchanges_per_session: usize,
    ) -> Result<PruneReport> {
        let mut report = PruneReport::default();
        let mut connection = self.db.lock().expect("store mutex");
        let transaction = connection.transaction()?;

        if max_sessions > 0 {
            let doomed: Vec<String> = {
                let mut statement = transaction.prepare(
                    "SELECT id FROM sessions WHERE ended_at IS NOT NULL
                     ORDER BY started_at DESC LIMIT -1 OFFSET ?1",
                )?;
                let rows = statement
                    .query_map(params![max_sessions as i64], |row| row.get::<_, String>(0))?;
                rows.filter_map(Result::ok).collect()
            };
            for id in doomed {
                report.exchanges_removed += transaction
                    .execute("DELETE FROM exchanges WHERE session_id = ?1", params![id])?;
                transaction.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
                report.sessions_removed += 1;
            }
        }

        if max_exchanges_per_session > 0 {
            let sessions: Vec<String> = {
                let mut statement = transaction.prepare("SELECT id FROM sessions")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
                rows.filter_map(Result::ok).collect()
            };
            for id in sessions {
                report.exchanges_removed += transaction.execute(
                    "DELETE FROM exchanges WHERE id IN (
                        SELECT id FROM exchanges WHERE session_id = ?1
                        ORDER BY started_at DESC LIMIT -1 OFFSET ?2)",
                    params![id, max_exchanges_per_session as i64],
                )?;
            }
            // Captures made before any session was started have no session
            // reference; bound that bucket too.
            report.exchanges_removed += transaction.execute(
                "DELETE FROM exchanges WHERE session_id IS NULL AND id IN (
                    SELECT id FROM exchanges WHERE session_id IS NULL
                    ORDER BY started_at DESC LIMIT -1 OFFSET ?1)",
                params![max_exchanges_per_session as i64],
            )?;
        }

        if report.exchanges_removed > 0 {
            // A pruned parent must not leave its pushed children behind. Pushed
            // captures are one level deep, so one pass is enough.
            loop {
                let orphaned = transaction.execute(
                    "DELETE FROM exchanges WHERE parent_exchange_id IS NOT NULL
                     AND parent_exchange_id NOT IN (SELECT id FROM exchanges)",
                    [],
                )?;
                report.exchanges_removed += orphaned;
                if orphaned == 0 {
                    break;
                }
            }
            transaction.execute(
                "DELETE FROM ws_frames WHERE exchange_id NOT IN (SELECT id FROM exchanges)",
                [],
            )?;
            transaction.execute(
                "DELETE FROM sse_events WHERE exchange_id NOT IN (SELECT id FROM exchanges)",
                [],
            )?;
            transaction.execute(
                "UPDATE sessions SET
                    request_count = (
                        SELECT COUNT(*) FROM exchanges e WHERE e.session_id = sessions.id),
                    bytes_captured = (
                        SELECT COALESCE(SUM(e.request_body_bytes + e.response_body_bytes), 0)
                        FROM exchanges e WHERE e.session_id = sessions.id)",
                [],
            )?;
        }

        let cutoff = (chrono::Utc::now() - chrono::Duration::days(1)).to_rfc3339();
        let orphans = gc_blobs(&transaction, Some(&cutoff))?;
        report.blobs_removed = orphans.len();

        transaction.commit()?;
        drop(connection);

        remove_blob_files(&self.blobs, &orphans);
        Ok(report)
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

    /// The newest `limit` exchanges of a session, returned oldest first. This
    /// is the UI page path for large sessions: the index on
    /// `(session_id, started_at)` bounds the scan to the requested rows instead
    /// of materialising the whole session.
    pub fn session_exchanges_limited(
        &self,
        session_id: &str,
        limit: usize,
    ) -> Result<Vec<Exchange>> {
        Ok(self.session_exchanges_page(session_id, 0, limit)?.exchanges)
    }

    /// One page of session history plus the total count.
    ///
    /// Offsets count from the newest exchange: offset 0 is the newest page,
    /// and each page is returned oldest-first so a client can prepend older
    /// pages above the list it already shows.
    pub fn session_exchanges_page(
        &self,
        session_id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<SessionPage> {
        let connection = self.db.lock().expect("store mutex");
        let total: i64 = connection.query_row(
            "SELECT COUNT(*) FROM exchanges WHERE session_id = ?1",
            params![session_id],
            |row| row.get(0),
        )?;
        if limit == 0 {
            return Ok(SessionPage {
                exchanges: Vec::new(),
                total: total as u64,
            });
        }

        let mut statement = connection.prepare(&format!(
            "SELECT {EXCHANGE_COLUMNS} FROM (
                 SELECT *, rowid AS page_rowid FROM exchanges
                 WHERE session_id = ?1
                 ORDER BY started_at DESC, rowid DESC
                 LIMIT ?2 OFFSET ?3
             ) ORDER BY page_rowid ASC"
        ))?;
        let rows = statement.query_map(
            params![session_id, limit as i64, offset as i64],
            row_to_exchange,
        )?;
        Ok(SessionPage {
            exchanges: rows.filter_map(Result::ok).collect(),
            total: total as u64,
        })
    }
}

/// Bind and execute frame rows inside an open transaction.
fn insert_ws_frame_rows(
    connection: &Connection,
    exchange_id: &str,
    frames: &[WsFrameRow],
) -> Result<()> {
    let mut statement = connection.prepare(
        "INSERT OR REPLACE INTO ws_frames
         (exchange_id, sequence, client_to_server, opcode, length, timestamp_ms,
          preview, truncated, payload_blob, payload_truncated, payload_size,
          payload_text, message_first_sequence, message_bytes, reassembled,
          payload_hex, payload_hex_truncated, injected)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",
    )?;
    for frame in frames {
        // Only message starts are searchable. Binding `None` for every other
        // opcode keeps continuations (opcode 0) out of the index even if a
        // caller sets an indexed representation by mistake.
        let payload_text = (frame.opcode == 1)
            .then_some(frame.payload_text.as_deref())
            .flatten();
        let payload_hex = (frame.opcode == 2)
            .then_some(frame.payload_hex.as_deref())
            .flatten();
        statement.execute(params![
            exchange_id,
            frame.sequence as i64,
            frame.client_to_server as i64,
            frame.opcode as i64,
            frame.length as i64,
            frame.timestamp_ms,
            frame.preview,
            frame.truncated as i64,
            frame.payload_blob,
            frame.payload_truncated as i64,
            frame.payload_size as i64,
            payload_text,
            frame.message_first_sequence as i64,
            frame.message_bytes as i64,
            frame.reassembled as i64,
            payload_hex,
            frame.payload_hex_truncated as i64,
            frame.injected as i64,
        ])?;
    }
    Ok(())
}

/// Bind and execute SSE event rows inside an open transaction.
fn insert_sse_event_rows(
    connection: &Connection,
    exchange_id: &str,
    events: &[SseEventRow],
) -> Result<()> {
    let mut statement = connection.prepare(
        "INSERT OR REPLACE INTO sse_events
         (exchange_id, sequence, event, id, retry, preview, data_blob,
          data_size, data_bytes, truncated, timestamp_ms)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
    )?;
    for event in events {
        statement.execute(params![
            exchange_id,
            event.sequence as i64,
            event.event,
            event.id,
            event.retry.map(|retry| retry as i64),
            event.preview,
            event.data_blob,
            event.data_size as i64,
            event.data_bytes as i64,
            event.truncated as i64,
            event.timestamp_ms,
        ])?;
    }
    Ok(())
}

fn row_to_sse_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<SseEventRow> {
    Ok(SseEventRow {
        sequence: row.get::<_, i64>(0)? as u64,
        event: row.get(1)?,
        id: row.get(2)?,
        retry: row
            .get::<_, Option<i64>>(3)?
            .map(|retry| retry.max(0) as u64),
        preview: row.get(4)?,
        data_blob: row.get(5)?,
        data_size: row.get::<_, i64>(6)? as u64,
        data_bytes: row.get::<_, i64>(7)? as u64,
        truncated: row.get::<_, i64>(8)? != 0,
        timestamp_ms: row.get(9)?,
    })
}

const WS_FRAME_COLUMNS: &str = "w.sequence, w.client_to_server, w.opcode, w.length,
        w.timestamp_ms, w.preview, w.truncated, w.payload_blob,
        w.payload_truncated, w.payload_size, w.message_first_sequence,
        w.message_bytes, w.reassembled, w.payload_hex_truncated, w.injected";

/// Frame metadata for one exchange, oldest first (no payload blobs).
fn ws_frame_rows(
    connection: &Connection,
    exchange_id: &str,
    limit: usize,
) -> Result<Vec<WsFrameRow>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {WS_FRAME_COLUMNS}
         FROM ws_frames w WHERE w.exchange_id = ?1
         ORDER BY w.sequence ASC LIMIT ?2"
    ))?;
    let rows = statement.query_map(params![exchange_id, limit as i64], row_to_ws_frame)?;
    Ok(rows.filter_map(Result::ok).collect())
}

fn row_to_ws_frame(row: &rusqlite::Row<'_>) -> rusqlite::Result<WsFrameRow> {
    let sequence = row.get::<_, i64>(0)? as u64;
    let length = row.get::<_, i64>(3)? as u64;
    Ok(WsFrameRow {
        sequence,
        client_to_server: row.get::<_, i64>(1)? != 0,
        opcode: row.get::<_, i64>(2)? as u8,
        length,
        timestamp_ms: row.get(4)?,
        preview: row.get(5)?,
        truncated: row.get::<_, i64>(6)? != 0,
        payload_blob: row.get(7)?,
        payload_truncated: row.get::<_, i64>(8)? != 0,
        payload_size: row.get::<_, i64>(9)? as u64,
        payload_text: None,
        // Legacy rows predate reassembly: treat them as standalone messages.
        message_first_sequence: row
            .get::<_, Option<i64>>(10)?
            .map(|value| value as u64)
            .unwrap_or(sequence),
        message_bytes: match row.get::<_, i64>(11)? as u64 {
            0 => length,
            value => value,
        },
        reassembled: row.get::<_, i64>(12)? != 0,
        payload_hex: None,
        payload_hex_truncated: row.get::<_, i64>(13)? != 0,
        injected: row.get::<_, i64>(14)? != 0,
    })
}

/// Delete blob metadata rows no exchange or WebSocket frame references any
/// more. `cutoff` restricts the pass to blobs created before that RFC 3339
/// timestamp (the prune grace period); `None` collects every orphan. Returns
/// the ids removed from the database so the caller can unlink their files after
/// commit.
fn gc_blobs(connection: &Connection, cutoff: Option<&str>) -> Result<Vec<String>> {
    let mut statement = connection.prepare(
        "SELECT id FROM blobs
         WHERE (?1 IS NULL OR created_at < ?1)
           AND id NOT IN (
             SELECT request_blob FROM exchanges WHERE request_blob IS NOT NULL
             UNION
             SELECT response_blob FROM exchanges WHERE response_blob IS NOT NULL
             UNION
             SELECT payload_blob FROM ws_frames WHERE payload_blob IS NOT NULL
             UNION
             SELECT data_blob FROM sse_events WHERE data_blob IS NOT NULL)",
    )?;
    let rows = statement.query_map(params![cutoff], |row| row.get::<_, String>(0))?;
    let orphans: Vec<String> = rows.filter_map(Result::ok).collect();
    for id in &orphans {
        connection.execute("DELETE FROM blobs WHERE id = ?1", params![id])?;
    }
    Ok(orphans)
}

/// Unlink blob files after their metadata rows were committed.
fn remove_blob_files(blobs: &Path, ids: &[String]) {
    for id in ids {
        if id.len() >= 2 {
            let _ = fs::remove_file(blobs.join(&id[..2]).join(id));
        }
    }
}

/// (Re)build the FTS5 index. `fts_version` tracks the indexed column set: a
/// store written by an older version drops and rebuilds once on open.
fn setup_search_index(db: &Connection) -> Result<()> {
    let version: Option<String> = db
        .query_row(
            "SELECT value FROM meta WHERE key = 'fts_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let upgrade = version.as_deref() != Some("2");
    if upgrade {
        db.execute_batch(
            "DROP TRIGGER IF EXISTS exchanges_search_insert;
             DROP TRIGGER IF EXISTS exchanges_search_delete;
             DROP TRIGGER IF EXISTS exchanges_search_update;
             DROP TABLE IF EXISTS exchange_search;",
        )?;
    }

    db.execute_batch(
        r#"
        CREATE VIRTUAL TABLE IF NOT EXISTS exchange_search USING fts5(
            method, url, host, status,
            request_headers, response_headers, request_trailers, trailers,
            content='exchanges', content_rowid='rowid'
        );
        CREATE TRIGGER IF NOT EXISTS exchanges_search_insert
        AFTER INSERT ON exchanges BEGIN
            INSERT INTO exchange_search(
                rowid, method, url, host, status,
                request_headers, response_headers, request_trailers, trailers
            ) VALUES (
                new.rowid, new.method, new.url, new.host, new.status,
                new.request_headers, new.response_headers,
                new.request_trailers, new.trailers
            );
        END;
        CREATE TRIGGER IF NOT EXISTS exchanges_search_delete
        AFTER DELETE ON exchanges BEGIN
            INSERT INTO exchange_search(
                exchange_search, rowid, method, url, host, status,
                request_headers, response_headers, request_trailers, trailers
            ) VALUES (
                'delete', old.rowid, old.method, old.url, old.host, old.status,
                old.request_headers, old.response_headers,
                old.request_trailers, old.trailers
            );
        END;
        CREATE TRIGGER IF NOT EXISTS exchanges_search_update
        AFTER UPDATE ON exchanges BEGIN
            INSERT INTO exchange_search(
                exchange_search, rowid, method, url, host, status,
                request_headers, response_headers, request_trailers, trailers
            ) VALUES (
                'delete', old.rowid, old.method, old.url, old.host, old.status,
                old.request_headers, old.response_headers,
                old.request_trailers, old.trailers
            );
            INSERT INTO exchange_search(
                rowid, method, url, host, status,
                request_headers, response_headers, request_trailers, trailers
            ) VALUES (
                new.rowid, new.method, new.url, new.host, new.status,
                new.request_headers, new.response_headers,
                new.request_trailers, new.trailers
            );
        END;
        "#,
    )?;

    if upgrade {
        db.execute_batch(
            "INSERT INTO exchange_search(exchange_search) VALUES('rebuild');
             INSERT OR REPLACE INTO meta(key, value) VALUES ('fts_version', '2');",
        )?;
    }
    Ok(())
}

/// (Re)build the WebSocket payload index. External-content FTS5 over the
/// `payload_text` and `payload_hex` columns keeps the index in step with frame
/// rows (including REPLACE/delete via triggers). `ws_fts_version` changes when
/// the indexed shape does; older stores rebuild once, which indexes whatever
/// payloads were captured after the columns existed (older frames stay `NULL`).
fn setup_ws_search_index(db: &Connection) -> Result<()> {
    let version: Option<String> = db
        .query_row(
            "SELECT value FROM meta WHERE key = 'ws_fts_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let upgrade = version.as_deref() != Some("2");
    if upgrade {
        db.execute_batch(
            "DROP TRIGGER IF EXISTS ws_frames_search_insert;
             DROP TRIGGER IF EXISTS ws_frames_search_delete;
             DROP TRIGGER IF EXISTS ws_frames_search_update;
             DROP TABLE IF EXISTS ws_frame_search;",
        )?;
    }

    db.execute_batch(
        r#"
        CREATE VIRTUAL TABLE IF NOT EXISTS ws_frame_search USING fts5(
            payload_text,
            payload_hex,
            content='ws_frames', content_rowid='rowid'
        );
        CREATE TRIGGER IF NOT EXISTS ws_frames_search_insert
        AFTER INSERT ON ws_frames BEGIN
            INSERT INTO ws_frame_search(rowid, payload_text, payload_hex)
            VALUES (new.rowid, new.payload_text, new.payload_hex);
        END;
        CREATE TRIGGER IF NOT EXISTS ws_frames_search_delete
        AFTER DELETE ON ws_frames BEGIN
            INSERT INTO ws_frame_search(ws_frame_search, rowid, payload_text, payload_hex)
            VALUES ('delete', old.rowid, old.payload_text, old.payload_hex);
        END;
        CREATE TRIGGER IF NOT EXISTS ws_frames_search_update
        AFTER UPDATE ON ws_frames BEGIN
            INSERT INTO ws_frame_search(ws_frame_search, rowid, payload_text, payload_hex)
            VALUES ('delete', old.rowid, old.payload_text, old.payload_hex);
            INSERT INTO ws_frame_search(rowid, payload_text, payload_hex)
            VALUES (new.rowid, new.payload_text, new.payload_hex);
        END;
        "#,
    )?;

    if upgrade {
        db.execute_batch(
            "INSERT INTO ws_frame_search(ws_frame_search) VALUES('rebuild');
             INSERT OR REPLACE INTO meta(key, value) VALUES ('ws_fts_version', '2');",
        )?;
    }
    Ok(())
}

const EXCHANGE_COLUMNS: &str = "id, started_at, duration_ms, tls, method, url, status,
        request_body_bytes, response_body_bytes, client,
        request_headers, response_headers, request_blob, response_blob, session_id,
        protocol, request_trailers, trailers, parent_exchange_id";

/// Same columns, qualified for joins against the search index.
const EXCHANGE_COLUMNS_ALIASED: &str = "e.id, e.started_at, e.duration_ms, e.tls, e.method,
        e.url, e.status, e.request_body_bytes, e.response_body_bytes, e.client,
        e.request_headers, e.response_headers, e.request_blob, e.response_blob,
        e.session_id, e.protocol, e.request_trailers, e.trailers, e.parent_exchange_id";

/// Turn free text into an FTS5 query: every whitespace token becomes a quoted
/// prefix phrase, AND-ed together. Punctuation-only tokens are dropped; `None`
/// means there is nothing searchable (the caller falls back to LIKE).
/// Decode an even-length ASCII hex query into bytes. [`is_hex_query`] must be
/// checked first; invalid nibbles are treated as zero here.
fn hex_bytes(raw: &str) -> Vec<u8> {
    let (pairs, _) = raw.trim().as_bytes().as_chunks::<2>();
    pairs
        .iter()
        .map(|pair| {
            let high = (pair[0] as char).to_digit(16).unwrap_or(0) as u8;
            let low = (pair[1] as char).to_digit(16).unwrap_or(0) as u8;
            high << 4 | low
        })
        .collect()
}

/// FTS5 phrase for a hex query: the indexed byte tokens must be adjacent, so
/// `"de ad be ef"` matches that byte sequence anywhere in the message.
fn hex_match_query(raw: &str) -> String {
    let words: Vec<String> = hex_bytes(raw)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("\"{}\"", words.join(" "))
}

fn fts_match_query(raw: &str) -> Option<String> {
    let mut terms = Vec::new();
    for token in raw.split_whitespace() {
        let cleaned = token.replace('"', " ");
        let cleaned = cleaned.trim();
        if cleaned.is_empty() || !cleaned.chars().any(char::is_alphanumeric) {
            continue;
        }
        terms.push(format!("\"{cleaned}\"*"));
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" AND "))
    }
}

fn row_to_exchange(row: &rusqlite::Row<'_>) -> rusqlite::Result<Exchange> {
    Ok(Exchange {
        id: row.get(0)?,
        started_at: row.get(1)?,
        duration_ms: row.get::<_, i64>(2)? as u64,
        tls: row.get::<_, i64>(3)? != 0,
        method: row.get(4)?,
        url: row.get(5)?,
        status: row.get::<_, i64>(6)? as u16,
        protocol: row.get(15)?,
        request_body_bytes: row.get::<_, i64>(7)? as usize,
        response_body_bytes: row.get::<_, i64>(8)? as usize,
        client: row.get(9)?,
        request_headers: serde_json::from_str(&row.get::<_, String>(10)?).unwrap_or_default(),
        response_headers: serde_json::from_str(&row.get::<_, String>(11)?).unwrap_or_default(),
        request_trailers: serde_json::from_str(&row.get::<_, String>(16)?).unwrap_or_default(),
        trailers: serde_json::from_str(&row.get::<_, String>(17)?).unwrap_or_default(),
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
        parent_exchange_id: row.get(18)?,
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

    fn temp_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "htk-store-{}-{name}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ))
    }

    fn temp_store(name: &str) -> Store {
        Store::open(&temp_dir(name)).expect("store")
    }

    fn frame_row(sequence: u64, payload: Option<&BlobRef>, payload_truncated: bool) -> WsFrameRow {
        WsFrameRow {
            sequence,
            client_to_server: sequence.is_multiple_of(2),
            opcode: 1,
            length: payload.map_or(4, |blob| blob.size),
            timestamp_ms: sequence as i64,
            preview: b"ping".to_vec(),
            truncated: false,
            payload_blob: payload.map(|blob| blob.id.clone()),
            payload_truncated,
            payload_size: payload.map_or(0, |blob| blob.size),
            payload_text: None,
            message_first_sequence: sequence,
            message_bytes: 0,
            reassembled: false,
            payload_hex: None,
            payload_hex_truncated: false,
            injected: false,
        }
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
            protocol: "http/1.1".to_string(),
            request_headers: vec![("Accept".to_string(), "*/*".to_string())],
            response_headers: vec![("Content-Type".to_string(), "text/plain".to_string())],
            trailers: Vec::new(),
            request_trailers: Vec::new(),
            request_body_bytes: 0,
            response_body_bytes: 11,
            client: "127.0.0.1:1".to_string(),
            parent_exchange_id: None,
            session_id: None,
            request_body: None,
            response_body: None,
        }
    }

    #[test]
    fn stores_and_reads_exchanges() {
        let store = temp_store("exchanges");
        let mut first = exchange("ex_1");
        first.protocol = "h2".to_string();
        first.trailers = vec![("grpc-status".to_string(), "0".to_string())];
        first.request_trailers = vec![("x-checksum".to_string(), "abc".to_string())];
        store.insert(&first).expect("insert");
        let rows = store.recent(10).expect("recent");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "ex_1");
        assert_eq!(rows[0].url, "https://example.com/a?b=1");
        assert_eq!(rows[0].request_headers.len(), 1);
        assert_eq!(rows[0].protocol, "h2");
        assert_eq!(
            rows[0].trailers,
            [("grpc-status".to_string(), "0".to_string())]
        );
    }

    #[test]
    fn stores_and_reads_parent_exchange_id() {
        let store = temp_store("push-parent");
        let parent = exchange("ex_parent");
        store.insert(&parent).expect("insert parent");
        let mut child = exchange("ex_child");
        child.parent_exchange_id = Some(parent.id.clone());
        store.insert(&child).expect("insert child");

        let rows = store.recent(10).expect("recent");
        let child = rows
            .iter()
            .find(|exchange| exchange.id == "ex_child")
            .expect("child row");
        assert_eq!(child.parent_exchange_id.as_deref(), Some("ex_parent"));
        let parent = rows
            .iter()
            .find(|exchange| exchange.id == "ex_parent")
            .expect("parent row");
        assert!(parent.parent_exchange_id.is_none());
    }

    #[test]
    fn migrates_parent_exchange_id_on_a_legacy_store() {
        let dir = temp_dir("parent-migration");
        std::fs::create_dir_all(&dir).expect("store dir");
        {
            let connection = rusqlite::Connection::open(dir.join("htk.db")).expect("legacy db");
            connection
                .execute_batch(
                    "CREATE TABLE exchanges (
                        id TEXT PRIMARY KEY,
                        started_at TEXT NOT NULL,
                        duration_ms INTEGER NOT NULL,
                        tls INTEGER NOT NULL,
                        method TEXT NOT NULL,
                        url TEXT NOT NULL,
                        host TEXT NOT NULL,
                        status INTEGER NOT NULL,
                        protocol TEXT NOT NULL DEFAULT 'http/1.1',
                        request_body_bytes INTEGER NOT NULL,
                        response_body_bytes INTEGER NOT NULL,
                        client TEXT NOT NULL,
                        request_headers TEXT NOT NULL,
                        response_headers TEXT NOT NULL,
                        request_trailers TEXT NOT NULL DEFAULT '[]',
                        trailers TEXT NOT NULL DEFAULT '[]',
                        request_blob TEXT,
                        response_blob TEXT,
                        session_id TEXT
                    );",
                )
                .expect("legacy schema");
        }

        let store = Store::open(&dir).expect("migrated store");
        let parent = exchange("ex_parent");
        store.insert(&parent).expect("insert parent");
        let mut child = exchange("ex_child");
        child.parent_exchange_id = Some(parent.id.clone());
        store.insert(&child).expect("insert child after migration");

        let rows = store.recent(10).expect("recent");
        let child = rows
            .iter()
            .find(|exchange| exchange.id == "ex_child")
            .expect("child row");
        assert_eq!(child.parent_exchange_id.as_deref(), Some("ex_parent"));
    }

    #[test]
    fn prune_removes_children_of_a_pruned_parent() {
        let store = temp_store("prune-push-children");
        let session = store.create_session("push").expect("session");
        let mut parent = exchange("ex_parent");
        parent.session_id = Some(session.id.clone());
        parent.started_at = "2026-01-01T00:00:00.000+00:00".to_string();
        store.insert(&parent).expect("insert parent");
        let mut child = exchange("ex_child");
        child.session_id = Some(session.id.clone());
        child.parent_exchange_id = Some(parent.id.clone());
        child.started_at = "2026-01-01T00:00:01.000+00:00".to_string();
        store.insert(&child).expect("insert child");

        let report = store.prune(1, 1).expect("prune");
        assert_eq!(report.exchanges_removed, 2);
        let rows = store.recent(10).expect("recent");
        assert!(
            rows.iter().all(|exchange| exchange.id != "ex_child"),
            "a child must not outlive its pruned parent"
        );
        assert_eq!(
            store
                .session(&session.id)
                .expect("session")
                .expect("kept")
                .request_count,
            0
        );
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
    fn searches_exchanges_by_url_header_and_status() {
        let store = temp_store("search");
        let first_session = store.create_session("first").expect("session");
        let second_session = store.create_session("second").expect("session");

        let mut first = exchange("ex_a");
        first.url = "https://api.example.com/items?q=1".to_string();
        first.session_id = Some(first_session.id.clone());
        first.request_headers = vec![("X-Trace".to_string(), "abc123".to_string())];
        first.request_trailers = vec![("X-Checksum".to_string(), "req-trailer".to_string())];
        first.trailers = vec![("grpc-status".to_string(), "res-trailer".to_string())];
        store.insert(&first).expect("insert first");

        let mut second = exchange("ex_b");
        second.url = "https://other.test/health".to_string();
        second.status = 503;
        second.session_id = Some(second_session.id.clone());
        store.insert(&second).expect("insert second");

        let ids = |hits: &[Exchange]| hits.iter().map(|hit| hit.id.clone()).collect::<Vec<_>>();

        assert_eq!(
            ids(&store.search("example.com", None, 10).expect("url")),
            ["ex_a"]
        );
        assert_eq!(
            ids(&store.search("abc123", None, 10).expect("header")),
            ["ex_a"]
        );
        assert_eq!(
            ids(&store.search("503", None, 10).expect("status")),
            ["ex_b"]
        );
        assert_eq!(
            ids(&store.search("GET other", None, 10).expect("method+host")),
            ["ex_b"]
        );
        assert!(store
            .search("example.com", Some(&second_session.id), 10)
            .expect("session filter")
            .is_empty());
        assert!(store
            .search("no-such-token", None, 10)
            .expect("miss")
            .is_empty());
    }

    #[test]
    fn replacing_an_exchange_refreshes_the_search_index() {
        let store = temp_store("search-replace");
        let mut first = exchange("ex_dup");
        first.url = "https://first.test/a".to_string();
        store.insert(&first).expect("insert");

        let mut replacement = exchange("ex_dup");
        replacement.url = "https://second.test/b".to_string();
        store.insert(&replacement).expect("replace");

        assert!(store.search("first", None, 10).expect("old").is_empty());
        assert_eq!(
            store.search("second", None, 10).expect("new").len(),
            1,
            "one index row after REPLACE"
        );
    }

    #[test]
    fn search_filters_combine_with_text_and_report_total() {
        let store = temp_store("search-filters");
        let session = store.create_session("filters").expect("session");
        let rows = [
            ("ex_a", "GET", 200, "https://api.example.com/a", "h2"),
            ("ex_b", "POST", 404, "https://api.example.com/b", "h2"),
            ("ex_c", "GET", 500, "https://other.test/c", "h2"),
            ("ex_d", "GET", 404, "https://api.example.com/d", "http/1.1"),
            ("ex_e", "GET", 404, "https://api.example.com/e", "h2"),
        ];
        for (index, (id, method, status, url, protocol)) in rows.iter().enumerate() {
            let mut ex = exchange(id);
            ex.method = method.to_string();
            ex.status = *status;
            ex.url = url.to_string();
            ex.protocol = protocol.to_string();
            ex.session_id = Some(session.id.clone());
            ex.started_at = format!("2026-01-01T00:00:{index:02}.000+00:00");
            store.insert(&ex).expect("insert");
        }

        let filter = SearchFilter {
            query: "api".to_string(),
            method: Some("get".to_string()),
            status_class: Some(4),
            host_contains: Some("EXAMPLE.com".to_string()),
            protocol: Some("h2".to_string()),
            ..Default::default()
        };
        let page = store.search_page(&filter, 0, 10).expect("filtered");
        assert_eq!(page.total, 1);
        assert_eq!(page.exchanges[0].id, "ex_e");

        // Text plus one session narrows the same way.
        let session_filter = SearchFilter {
            query: "api".to_string(),
            session_id: Some(session.id.clone()),
            ..Default::default()
        };
        assert_eq!(
            store
                .search_page(&session_filter, 0, 10)
                .expect("session")
                .total,
            4
        );

        // Empty filters with an empty query is an empty search, not a scan.
        assert_eq!(
            store
                .search_page(&SearchFilter::default(), 0, 10)
                .expect("empty")
                .total,
            0
        );
    }

    #[test]
    fn search_pages_are_stable_and_do_not_overlap() {
        let store = temp_store("search-pages");
        for index in 0..7 {
            let mut ex = exchange(&format!("ex_page_{index}"));
            ex.url = format!("https://api.example.com/{index}");
            ex.started_at = format!("2026-01-01T00:00:{index:02}.000+00:00");
            store.insert(&ex).expect("insert");
        }
        let filter = SearchFilter {
            query: "api".to_string(),
            ..Default::default()
        };

        let first = store.search_page(&filter, 0, 3).expect("first");
        let second = store.search_page(&filter, 3, 3).expect("second");
        let third = store.search_page(&filter, 6, 3).expect("third");
        assert_eq!(first.total, 7);
        assert_eq!(second.total, 7);
        assert_eq!(third.total, 7);
        assert_eq!(first.exchanges.len(), 3);
        assert_eq!(second.exchanges.len(), 3);
        assert_eq!(third.exchanges.len(), 1);
        assert_eq!(
            first
                .exchanges
                .iter()
                .map(|exchange| exchange.id.as_str())
                .collect::<Vec<_>>(),
            ["ex_page_6", "ex_page_5", "ex_page_4"]
        );
        assert_eq!(second.exchanges[0].id, "ex_page_3");
        assert_eq!(third.exchanges[0].id, "ex_page_0");

        let all: Vec<&str> = first
            .exchanges
            .iter()
            .chain(second.exchanges.iter())
            .chain(third.exchanges.iter())
            .map(|exchange| exchange.id.as_str())
            .collect();
        let unique: std::collections::HashSet<&str> = all.iter().copied().collect();
        assert_eq!(unique.len(), all.len(), "pages never overlap");
    }

    #[test]
    fn prune_keeps_recent_sessions_and_exchanges() {
        let store = temp_store("prune");
        let oldest = store.create_session("oldest").expect("old session");
        let older = store.create_session("older").expect("older session");
        let newest = store.create_session("new").expect("new session");

        for index in 0..3 {
            let mut ex = exchange(&format!("ex_old_{index}"));
            ex.session_id = Some(oldest.id.clone());
            ex.started_at = format!("2026-01-01T00:00:0{index}.000+00:00");
            store.insert(&ex).expect("insert old");
        }
        store.end_session(&oldest.id).expect("end oldest");
        store.end_session(&older.id).expect("end older");

        for index in 0..4 {
            let mut ex = exchange(&format!("ex_new_{index}"));
            ex.session_id = Some(newest.id.clone());
            ex.started_at = format!("2026-01-02T00:00:0{index}.000+00:00");
            store.insert(&ex).expect("insert new");
        }

        // Session-less captures (daemon recording before any session starts)
        // are bounded by the same per-session cap.
        for index in 0..3 {
            let mut ex = exchange(&format!("ex_loose_{index}"));
            ex.started_at = format!("2026-01-03T00:00:0{index}.000+00:00");
            store.insert(&ex).expect("insert loose");
        }

        let report = store.prune(1, 2).expect("prune");
        // One finished session is kept (the newest); the older one is gone.
        assert_eq!(report.sessions_removed, 1);
        assert!(store.session(&oldest.id).expect("lookup").is_none());
        assert!(store
            .session_exchanges(&oldest.id)
            .expect("old exchanges")
            .is_empty());
        assert!(store.session(&older.id).expect("lookup").is_some());

        let kept: Vec<String> = store
            .session_exchanges(&newest.id)
            .expect("new exchanges")
            .into_iter()
            .map(|exchange| exchange.id)
            .collect();
        assert_eq!(kept, ["ex_new_2", "ex_new_3"]);

        let session = store.session(&newest.id).expect("lookup").expect("kept");
        assert_eq!(session.request_count, 2);
        assert_eq!(session.bytes_captured, 22);

        let loose: Vec<String> = store
            .recent(10)
            .expect("recent")
            .into_iter()
            .filter(|exchange| exchange.session_id.is_none())
            .map(|exchange| exchange.id)
            .collect();
        assert_eq!(loose, ["ex_loose_2", "ex_loose_1"]);
    }

    #[test]
    fn prune_drops_only_unreferenced_aged_blobs() {
        let store = temp_store("prune-blobs");
        let orphan = store.put_blob(b"orphan").expect("orphan blob");
        let kept = store.put_blob(b"kept").expect("kept blob");

        let mut ex = exchange("ex_blob");
        ex.response_body = Some(kept.clone());
        store.insert(&ex).expect("insert");

        {
            let connection = store.db.lock().expect("store mutex");
            connection
                .execute(
                    "UPDATE blobs SET created_at = '2000-01-01T00:00:00+00:00'",
                    [],
                )
                .expect("age blobs");
        }

        let report = store.prune(0, 0).expect("prune");
        assert_eq!(report.blobs_removed, 1);
        assert!(store.get_blob(&orphan.id).expect("orphan").is_none());
        assert_eq!(
            store.get_blob(&kept.id).expect("kept").expect("present"),
            b"kept"
        );
    }

    #[test]
    fn renames_sessions() {
        let store = temp_store("rename");
        let session = store.create_session("before").expect("session");

        let renamed = store
            .rename_session(&session.id, "after")
            .expect("rename")
            .expect("exists");
        assert_eq!(renamed.name, "after");
        assert_eq!(
            store.session(&session.id).expect("get").expect("row").name,
            "after"
        );
        assert!(store
            .rename_session("sess_missing", "x")
            .expect("miss")
            .is_none());
    }

    #[test]
    fn deleting_a_session_cascades_exchanges_frames_and_orphan_blobs() {
        let store = temp_store("delete-session");
        let doomed = store.create_session("doomed").expect("doomed");
        let kept = store.create_session("kept").expect("kept");
        let shared = store.put_blob(b"shared body").expect("shared");
        let orphan = store.put_blob(b"doomed only").expect("orphan");

        let mut gone_a = exchange("ex_gone_a");
        gone_a.session_id = Some(doomed.id.clone());
        gone_a.response_body = Some(shared.clone());
        let mut gone_b = exchange("ex_gone_b");
        gone_b.session_id = Some(doomed.id.clone());
        gone_b.response_body = Some(orphan.clone());
        let mut survivor = exchange("ex_survivor");
        survivor.session_id = Some(kept.id.clone());
        survivor.request_body = Some(shared.clone());
        store
            .insert_batch(&[gone_a, gone_b, survivor])
            .expect("batch");

        let frames = [WsFrameRow {
            sequence: 0,
            client_to_server: true,
            opcode: 1,
            length: 4,
            timestamp_ms: 1,
            preview: b"ping".to_vec(),
            truncated: false,
            payload_blob: None,
            payload_truncated: false,
            payload_size: 0,
            payload_text: None,
            message_first_sequence: 0,
            message_bytes: 0,
            reassembled: false,
            payload_hex: None,
            payload_hex_truncated: false,
            injected: false,
        }];
        store
            .insert_ws_frames("ex_gone_a", &frames)
            .expect("doomed frames");
        store
            .insert_ws_frames("ex_survivor", &frames)
            .expect("kept frames");

        let report = store
            .delete_session(&doomed.id)
            .expect("delete")
            .expect("existed");
        assert_eq!(report.exchanges_removed, 2);
        assert_eq!(report.frames_removed, 1);
        assert_eq!(report.blobs_removed, 1);
        assert!(store.session(&doomed.id).expect("get").is_none());
        assert!(store
            .session_exchanges(&doomed.id)
            .expect("exchanges")
            .is_empty());
        assert!(store.ws_frames("ex_gone_a", 10).expect("frames").is_empty());
        assert!(store.get_blob(&orphan.id).expect("orphan").is_none());
        assert_eq!(
            store.get_blob(&shared.id).expect("shared").expect("kept"),
            b"shared body"
        );
        assert_eq!(
            store
                .ws_frames("ex_survivor", 10)
                .expect("kept frames")
                .len(),
            1
        );
        let kept = store.session(&kept.id).expect("get").expect("kept");
        assert_eq!(kept.request_count, 1);
        assert!(store.delete_session(&doomed.id).expect("again").is_none());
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
                payload_blob: None,
                payload_truncated: false,
                payload_size: 0,
                payload_text: None,
                message_first_sequence: 0,
                message_bytes: 0,
                reassembled: false,
                payload_hex: None,
                payload_hex_truncated: false,
                injected: false,
            },
            WsFrameRow {
                sequence: 1,
                client_to_server: false,
                opcode: 1,
                length: 5,
                timestamp_ms: 2,
                preview: b"hello".to_vec(),
                truncated: false,
                payload_blob: None,
                payload_truncated: false,
                payload_size: 0,
                payload_text: None,
                message_first_sequence: 1,
                message_bytes: 0,
                reassembled: false,
                payload_hex: None,
                payload_hex_truncated: false,
                injected: false,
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
        assert!(loaded[0].payload_blob.is_none());
        assert_eq!(loaded[0].payload_size, 0);
        assert!(!loaded[0].payload_truncated);
    }

    #[test]
    fn stores_websocket_frame_payload_blobs() {
        let store = temp_store("ws-frame-payloads");
        let payload = b"hello frame payload".to_vec();
        let blob = store.put_blob(&payload).expect("payload blob");
        let frames = [frame_row(0, Some(&blob), false)];
        store
            .insert_ws_frames("ex_ws_payload", &frames)
            .expect("insert frames");

        let loaded = store.ws_frames("ex_ws_payload", 10).expect("read frames");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].payload_blob.as_deref(), Some(blob.id.as_str()));
        assert_eq!(loaded[0].payload_size, payload.len() as u64);
        assert!(!loaded[0].payload_truncated);
        assert_eq!(
            store.get_blob(&blob.id).expect("get blob"),
            Some(payload.clone())
        );
        assert_eq!(
            store.get_blob_range(&blob.id, 6, 5).expect("blob range"),
            Some(b"frame".to_vec())
        );

        // A truncated payload stores the retained prefix only.
        let prefix = store.put_blob(b"partial").expect("prefix blob");
        let truncated = frame_row(1, Some(&prefix), true);
        store
            .insert_ws_frames("ex_ws_truncated", &[truncated])
            .expect("insert truncated");
        let loaded = store.ws_frames("ex_ws_truncated", 10).expect("frames");
        assert!(loaded[0].payload_truncated);
        assert_eq!(loaded[0].payload_size, 7);
    }

    #[test]
    fn inserts_frame_batches_for_several_exchanges_in_one_transaction() {
        let store = temp_store("ws-frame-batches");
        let batches = vec![
            ("ex_a".to_string(), vec![frame_row(0, None, false)]),
            (
                "ex_b".to_string(),
                vec![frame_row(0, None, false), frame_row(1, None, false)],
            ),
            ("ex_empty".to_string(), Vec::new()),
        ];
        store
            .insert_ws_frames_batch(&batches)
            .expect("batch insert");

        assert_eq!(store.ws_frames("ex_a", 10).expect("a").len(), 1);
        assert_eq!(store.ws_frames("ex_b", 10).expect("b").len(), 2);
        assert!(store.ws_frames("ex_empty", 10).expect("empty").is_empty());

        // An all-empty batch is a no-op, not an error.
        store
            .insert_ws_frames_batch(&[("ex_c".to_string(), Vec::new())])
            .expect("empty batch");
    }

    #[test]
    fn indexes_only_text_frame_payloads_for_search() {
        let store = temp_store("ws-frame-search");
        let mut frames = vec![
            frame_row(0, None, false),
            frame_row(1, None, false),
            frame_row(2, None, false),
        ];
        frames[0].payload_text = Some("Hello WebSocket world".to_string());
        frames[1].opcode = 2;
        // Even if a caller supplies text on a binary frame, it must not be
        // indexed.
        frames[1].payload_text = Some("secret binary payload".to_string());
        frames[2].payload_text = None;
        store
            .insert_ws_frames("ex_search", &frames)
            .expect("insert frames");

        let hit = store
            .search_ws_frames("ex_search", "WEBSOCKET", 10)
            .expect("search");
        assert_eq!(hit.matched, 1);
        assert_eq!(hit.total, 3);
        assert_eq!(hit.frames.len(), 1);
        assert_eq!(hit.frames[0].sequence, 0);

        assert_eq!(
            store
                .search_ws_frames("ex_search", "secret", 10)
                .expect("binary")
                .matched,
            0,
            "binary payloads are never indexed"
        );
        assert_eq!(
            store
                .search_ws_frames("ex_search", "nothing-here", 10)
                .expect("miss")
                .matched,
            0
        );

        // A prefix token matches too, which is how the FTS query is built.
        assert_eq!(
            store
                .search_ws_frames("ex_search", "webso", 10)
                .expect("prefix")
                .matched,
            1
        );

        // The limit bounds the returned frames, not the reported match count.
        let limited = store
            .search_ws_frames("ex_search", "world", 1)
            .expect("limited");
        assert_eq!(limited.frames.len(), 1);
        assert_eq!(limited.matched, 1);

        // Empty query is the ordinary frame list.
        let all = store.search_ws_frames("ex_search", "  ", 10).expect("all");
        assert_eq!(all.total, 3);
        assert_eq!(all.matched, 3);
        assert_eq!(all.frames.len(), 3);

        // Search is scoped to the exchange.
        assert_eq!(
            store
                .search_ws_frames("ex_other", "hello", 10)
                .expect("other")
                .matched,
            0
        );
    }

    #[test]
    fn reassembled_text_message_is_searchable_once() {
        let store = temp_store("ws-frame-reassembled-search");
        let mut start = frame_row(0, None, false);
        start.length = 5;
        start.payload_text = Some("hello world".to_string());
        start.message_bytes = 11;
        start.reassembled = true;
        let mut continuation = frame_row(1, None, false);
        continuation.opcode = 0;
        continuation.length = 6;
        continuation.preview = b"world".to_vec();
        continuation.message_first_sequence = 0;
        continuation.message_bytes = 11;
        continuation.reassembled = true;
        store
            .insert_ws_frames("ex_frag", &[start, continuation])
            .expect("frames");

        let hit = store
            .search_ws_frames("ex_frag", "world", 100)
            .expect("search");
        assert_eq!(hit.total, 2);
        assert_eq!(hit.matched, 1, "the complete message matches once");
        assert_eq!(hit.frames.len(), 1);
        assert_eq!(hit.frames[0].sequence, 0);
        assert!(hit.frames[0].reassembled);
        assert_eq!(hit.frames[0].message_bytes, 11);

        // The continuation's preview does not create a second hit.
        assert_eq!(
            store
                .search_ws_frames("ex_frag", "wor", 100)
                .expect("prefix")
                .matched,
            1
        );
    }

    #[test]
    fn hex_queries_search_complete_binary_messages() {
        let store = temp_store("ws-frame-hex-search");
        let mut binary = frame_row(0, None, false);
        binary.opcode = 2;
        binary.length = 2;
        binary.payload_hex = Some(ws_hex_index(&[0xde, 0xad, 0xbe, 0xef]));
        binary.message_bytes = 4;
        binary.reassembled = true;
        let mut continuation = frame_row(1, None, false);
        continuation.opcode = 0;
        continuation.message_first_sequence = 0;
        continuation.message_bytes = 4;
        continuation.reassembled = true;
        let mut text = frame_row(2, None, false);
        text.payload_text = Some("deadbeef is also text".to_string());
        store
            .insert_ws_frames("ex_hex", &[binary, continuation, text])
            .expect("frames");

        for query in ["deadbeef", "DEAD", "beef", "adbe"] {
            let hit = store
                .search_ws_frames("ex_hex", query, 100)
                .expect("hex search");
            assert_eq!(hit.matched, 1, "{query} should match the binary message");
            assert_eq!(hit.frames[0].sequence, 0);
        }
        // Byte-boundary only: `ad be` is adjacent, `da be` is not.
        assert_eq!(
            store
                .search_ws_frames("ex_hex", "adbe", 100)
                .expect("adjacent")
                .matched,
            1
        );
        assert_eq!(
            store
                .search_ws_frames("ex_hex", "dabe", 100)
                .expect("straddling")
                .matched,
            0
        );
        // Hex queries never search text, and odd-length "hex" is text.
        assert_eq!(
            store
                .search_ws_frames("ex_hex", "9965", 100)
                .expect("no hit")
                .matched,
            0
        );
        assert_eq!(
            store
                .search_ws_frames("ex_hex", "deadbee", 100)
                .expect("odd is text")
                .matched,
            1,
            "odd-length queries keep text semantics"
        );
    }

    #[test]
    fn hex_query_detection_is_even_and_ascii_hex() {
        assert!(is_hex_query("deadbeef"));
        assert!(is_hex_query("DEAD"));
        assert!(is_hex_query("00"));
        assert!(!is_hex_query(""));
        assert!(!is_hex_query("abc"));
        assert!(!is_hex_query("hello"));
        assert!(!is_hex_query("de ad"));
        assert!(!is_hex_query("0x12"));
    }

    #[test]
    fn hex_index_cap_and_truncation_round_trip() {
        let store = temp_store("ws-frame-hex-cap");
        let payload: Vec<u8> = (0..MAX_WS_HEX_INDEX_BYTES + 8)
            .map(|index| index as u8)
            .collect();
        let mut binary = frame_row(0, None, false);
        binary.opcode = 2;
        binary.length = payload.len() as u64;
        binary.message_bytes = payload.len() as u64;
        binary.payload_size = payload.len() as u64;
        binary.payload_hex = Some(ws_hex_index(&payload[..MAX_WS_HEX_INDEX_BYTES]));
        binary.payload_hex_truncated = true;
        store
            .insert_ws_frames("ex_hex_cap", &[binary])
            .expect("frames");

        let loaded = store.ws_frames("ex_hex_cap", 10).expect("frames");
        assert!(loaded[0].payload_hex_truncated);
        assert_eq!(loaded[0].message_bytes, payload.len() as u64);
    }

    #[test]
    fn replacing_a_frame_refreshes_the_payload_index() {
        let store = temp_store("ws-frame-search-replace");
        let mut first = frame_row(0, None, false);
        first.payload_text = Some("first payload".to_string());
        store
            .insert_ws_frames("ex_replace", &[first])
            .expect("first");
        assert_eq!(
            store
                .search_ws_frames("ex_replace", "first", 10)
                .expect("first search")
                .matched,
            1
        );

        let mut second = frame_row(0, None, false);
        second.payload_text = Some("second payload".to_string());
        store
            .insert_ws_frames("ex_replace", &[second])
            .expect("replace");
        assert_eq!(
            store
                .search_ws_frames("ex_replace", "first", 10)
                .expect("old search")
                .matched,
            0,
            "REPLACE deletes the old index entry"
        );
        assert_eq!(
            store
                .search_ws_frames("ex_replace", "second", 10)
                .expect("new search")
                .matched,
            1
        );
    }

    #[test]
    fn payload_search_migrates_stores_without_indexed_text() {
        let dir = temp_dir("ws-frame-search-migrate");
        std::fs::create_dir_all(&dir).expect("dir");
        {
            let db = Connection::open(dir.join("htk.db")).expect("legacy db");
            db.execute_batch(
                "CREATE TABLE ws_frames (
                    exchange_id TEXT NOT NULL,
                    sequence INTEGER NOT NULL,
                    client_to_server INTEGER NOT NULL,
                    opcode INTEGER NOT NULL,
                    length INTEGER NOT NULL,
                    timestamp_ms INTEGER NOT NULL,
                    preview BLOB NOT NULL,
                    truncated INTEGER NOT NULL,
                    payload_blob TEXT,
                    payload_truncated INTEGER NOT NULL DEFAULT 0,
                    payload_size INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (exchange_id, sequence)
                );
                INSERT INTO ws_frames
                    (exchange_id, sequence, client_to_server, opcode, length,
                     timestamp_ms, preview, truncated)
                VALUES ('ex_old', 0, 1, 1, 5, 1, x'6f6c64', 0);",
            )
            .expect("legacy schema");
        }

        let store = Store::open(&dir).expect("open migrated store");
        let frames = store.ws_frames("ex_old", 10).expect("old frames");
        assert_eq!(frames.len(), 1, "legacy metadata survives");
        assert_eq!(frames[0].preview, b"old");
        assert_eq!(frames[0].message_first_sequence, 0);
        assert_eq!(frames[0].message_bytes, 5);
        assert!(!frames[0].reassembled);
        assert_eq!(
            store
                .search_ws_frames("ex_old", "old", 10)
                .expect("old search")
                .matched,
            0,
            "legacy frames have no indexed payload text and blobs are not scanned"
        );

        let mut fresh = frame_row(0, None, false);
        fresh.payload_text = Some("newly indexed text".to_string());
        store
            .insert_ws_frames("ex_new", &[fresh])
            .expect("new frame");
        assert_eq!(
            store
                .search_ws_frames("ex_new", "indexed", 10)
                .expect("new search")
                .matched,
            1
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn session_exchanges_limited_returns_the_newest_page() {
        let store = temp_store("session-page");
        let session = store.create_session("page").expect("session");
        for index in 0..10 {
            let mut ex = exchange(&format!("ex_{index}"));
            ex.session_id = Some(session.id.clone());
            ex.started_at = format!("2026-01-01T00:00:{index:02}.000+00:00");
            store.insert(&ex).expect("insert");
        }

        let page = store
            .session_exchanges_limited(&session.id, 3)
            .expect("page");
        let ids: Vec<&str> = page.iter().map(|exchange| exchange.id.as_str()).collect();
        assert_eq!(ids, ["ex_7", "ex_8", "ex_9"], "newest page, oldest first");
        assert!(store
            .session_exchanges_limited(&session.id, 0)
            .expect("zero")
            .is_empty());
        assert_eq!(
            store
                .session_exchanges_limited(&session.id, 100)
                .expect("all")
                .len(),
            10
        );
    }

    #[test]
    fn session_exchanges_page_walks_backwards_with_total() {
        let store = temp_store("session-pages");
        let session = store.create_session("pages").expect("session");
        for index in 0..10 {
            let mut ex = exchange(&format!("ex_{index}"));
            ex.session_id = Some(session.id.clone());
            ex.started_at = format!("2026-01-01T00:00:{index:02}.000+00:00");
            store.insert(&ex).expect("insert");
        }

        let newest = store
            .session_exchanges_page(&session.id, 0, 4)
            .expect("newest");
        assert_eq!(newest.total, 10);
        assert_eq!(
            newest
                .exchanges
                .iter()
                .map(|exchange| exchange.id.as_str())
                .collect::<Vec<_>>(),
            ["ex_6", "ex_7", "ex_8", "ex_9"]
        );

        let older = store
            .session_exchanges_page(&session.id, 4, 4)
            .expect("older");
        assert_eq!(older.total, 10);
        assert_eq!(
            older
                .exchanges
                .iter()
                .map(|exchange| exchange.id.as_str())
                .collect::<Vec<_>>(),
            ["ex_2", "ex_3", "ex_4", "ex_5"]
        );

        let oldest = store
            .session_exchanges_page(&session.id, 8, 4)
            .expect("oldest");
        assert_eq!(oldest.total, 10);
        assert_eq!(
            oldest
                .exchanges
                .iter()
                .map(|exchange| exchange.id.as_str())
                .collect::<Vec<_>>(),
            ["ex_0", "ex_1"]
        );

        let past_end = store
            .session_exchanges_page(&session.id, 20, 4)
            .expect("past end");
        assert_eq!(past_end.total, 10);
        assert!(past_end.exchanges.is_empty());
    }

    #[test]
    fn migrates_ws_frame_payload_columns() {
        let dir = temp_dir("ws-frame-migration");
        std::fs::create_dir_all(&dir).expect("store dir");
        {
            let connection = rusqlite::Connection::open(dir.join("htk.db")).expect("legacy db");
            connection
                .execute_batch(
                    "CREATE TABLE ws_frames (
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
                    INSERT INTO ws_frames VALUES ('ex_legacy', 0, 1, 1, 4, 1, X'70696e67', 0);",
                )
                .expect("legacy schema");
        }

        let store = Store::open(&dir).expect("migrated store");
        let frames = store.ws_frames("ex_legacy", 10).expect("legacy frames");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].preview, b"ping");
        assert!(frames[0].payload_blob.is_none());
        assert!(!frames[0].payload_truncated);
        assert_eq!(frames[0].payload_size, 0);
        // Legacy rows read back as standalone messages of their own length.
        assert_eq!(frames[0].message_first_sequence, 0);
        assert_eq!(frames[0].message_bytes, 4);
        assert!(!frames[0].reassembled);
        assert!(!frames[0].payload_hex_truncated);

        // New payload rows work after the in-place migration.
        let blob = store.put_blob(b"pong").expect("blob");
        store
            .insert_ws_frames("ex_legacy", &[frame_row(1, Some(&blob), false)])
            .expect("insert after migration");
        let frames = store.ws_frames("ex_legacy", 10).expect("frames");
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1].payload_blob.as_deref(), Some(blob.id.as_str()));
    }

    #[test]
    fn prune_keeps_referenced_frame_payloads_and_drops_orphans() {
        let store = temp_store("prune-frame-payloads");
        let referenced = store.put_blob(b"frame payload").expect("referenced");
        let orphan = store.put_blob(b"orphan frame").expect("orphan");
        store.insert(&exchange("ex_ws_prune")).expect("exchange");
        store
            .insert_ws_frames("ex_ws_prune", &[frame_row(0, Some(&referenced), false)])
            .expect("frames");

        {
            let connection = store.db.lock().expect("store mutex");
            connection
                .execute(
                    "UPDATE blobs SET created_at = '2000-01-01T00:00:00+00:00'",
                    [],
                )
                .expect("age blobs");
        }

        let report = store.prune(0, 0).expect("prune");
        assert_eq!(report.blobs_removed, 1);
        assert!(store.get_blob(&orphan.id).expect("orphan").is_none());
        assert_eq!(
            store
                .get_blob(&referenced.id)
                .expect("referenced")
                .expect("present"),
            b"frame payload"
        );
        assert_eq!(
            store.ws_frames("ex_ws_prune", 10).expect("frames")[0]
                .payload_blob
                .as_deref(),
            Some(referenced.id.as_str())
        );
    }

    #[test]
    fn deleting_a_session_removes_frame_payloads_and_keeps_shared_ones() {
        let store = temp_store("delete-frame-payloads");
        let doomed = store.create_session("doomed-ws").expect("doomed");
        let kept = store.create_session("kept-ws").expect("kept");
        let shared = store.put_blob(b"shared frame payload").expect("shared");
        let orphan = store.put_blob(b"doomed frame payload").expect("orphan");

        let mut gone = exchange("ex_gone_ws");
        gone.session_id = Some(doomed.id.clone());
        let mut survivor = exchange("ex_kept_ws");
        survivor.session_id = Some(kept.id.clone());
        store.insert_batch(&[gone, survivor]).expect("insert batch");
        store
            .insert_ws_frames(
                "ex_gone_ws",
                &[
                    frame_row(0, Some(&shared), false),
                    frame_row(1, Some(&orphan), false),
                ],
            )
            .expect("doomed frames");
        store
            .insert_ws_frames("ex_kept_ws", &[frame_row(2, Some(&shared), false)])
            .expect("kept frames");

        let report = store
            .delete_session(&doomed.id)
            .expect("delete")
            .expect("existed");
        assert_eq!(report.frames_removed, 2);
        assert_eq!(report.blobs_removed, 1);
        assert!(store.get_blob(&orphan.id).expect("orphan").is_none());
        assert_eq!(
            store
                .get_blob(&shared.id)
                .expect("shared")
                .expect("present"),
            b"shared frame payload"
        );
        assert!(store.ws_frames("ex_gone_ws", 10).expect("gone").is_empty());
        assert_eq!(
            store.ws_frames("ex_kept_ws", 10).expect("kept")[0]
                .payload_blob
                .as_deref(),
            Some(shared.id.as_str())
        );
    }

    #[test]
    fn stores_and_pages_sse_events_and_cascades_on_session_delete() {
        let store = temp_store("sse-events");
        let session = store.create_session("sse").expect("session");
        let mut ex = exchange("ex_sse");
        ex.session_id = Some(session.id.clone());
        store.insert(&ex).expect("exchange");
        let blob = store.put_blob(b"first payload").expect("blob");
        let row = |sequence: u64, data: &str| SseEventRow {
            sequence,
            event: if sequence == 0 { "tick" } else { "message" }.to_string(),
            id: "7".to_string(),
            retry: (sequence == 0).then_some(1500),
            preview: data.as_bytes().to_vec(),
            data_blob: Some(blob.id.clone()),
            data_size: data.len() as u64,
            data_bytes: data.len() as u64,
            truncated: false,
            timestamp_ms: sequence as i64,
        };
        store
            .insert_sse_events("ex_sse", &[row(0, "first payload"), row(1, "second")])
            .expect("insert");

        let page = store.sse_events("ex_sse", 0, 1).expect("page");
        assert_eq!(page.total, 2);
        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].event, "tick");
        assert_eq!(page.events[0].retry, Some(1500));
        let second = store.sse_events("ex_sse", 1, 10).expect("offset");
        assert_eq!(second.events[0].sequence, 1);
        assert_eq!(second.events[0].event, "message");

        store.delete_session(&session.id).expect("delete");
        assert!(store.sse_events("ex_sse", 0, 10).expect("gone").total == 0);
        assert!(store.get_blob(&blob.id).expect("blob").is_none());
    }

    #[test]
    fn accepts_sse_events_before_the_exchange_row() {
        let store = temp_store("sse-before-exchange");
        let blob = store.put_blob(b"early").expect("blob");
        let row = SseEventRow {
            sequence: 0,
            event: "message".to_string(),
            id: String::new(),
            retry: None,
            preview: b"early".to_vec(),
            data_blob: Some(blob.id.clone()),
            data_size: 5,
            data_bytes: 5,
            truncated: false,
            timestamp_ms: 1,
        };
        // The frame writer can flush while the exchange is still recording.
        store
            .insert_sse_events("ex_late", &[row])
            .expect("early insert");
        store.insert(&exchange("ex_late")).expect("exchange");
        assert_eq!(store.sse_events("ex_late", 0, 10).expect("page").total, 1);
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
