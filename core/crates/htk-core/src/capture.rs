//! Append-only JSONL capture sink plus durable storage fan-out.
//!
//! `CaptureBus::record` only enqueues onto a bounded channel. A background
//! writer task owns the JSONL file and the SQLite write path, commits batches
//! (up to 256 events or 50 ms, whichever comes first) and updates per-session
//! counters in the same transaction as the exchange rows.
//!
//! The request path never waits on the file or the database. If the queue is
//! full the event is dropped, counted and logged at most once per second. Call
//! [`CaptureBus::flush`] before reading what was just recorded, and rely on the
//! batch writer's per-batch flush for crash safety (at most one batch is at
//! risk). See `docs/phase-1/batching.md` for the design and measurements.

use std::{
    fs::File,
    io::Write,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use tokio::sync::{broadcast, mpsc, oneshot};

use crate::store::{BlobRef, SessionRow, Store, WsFrameRow};
use crate::ws::CapturedFrame;

/// Events buffered between the request path and the writer task.
const QUEUE_CAPACITY: usize = 8192;
/// Maximum exchanges committed in one batch.
const BATCH_MAX: usize = 256;
/// Maximum time the first event of a batch waits for company.
const BATCH_INTERVAL: Duration = Duration::from_millis(50);
/// Best-effort flush budget when the last handle is dropped.
const SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Serialize)]
pub struct Exchange {
    pub id: String,
    pub started_at: String,
    pub duration_ms: u64,
    pub tls: bool,
    pub method: String,
    pub url: String,
    pub status: u16,
    /// Upstream protocol that carried this exchange: `h2` or `http/1.1`.
    #[serde(default = "default_protocol")]
    pub protocol: String,
    pub request_headers: Vec<(String, String)>,
    pub response_headers: Vec<(String, String)>,
    /// HTTP trailers received after the request body (rare; forwarded upstream).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub request_trailers: Vec<(String, String)>,
    /// HTTP trailers received after the response body (gRPC status, checksums).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trailers: Vec<(String, String)>,
    pub request_body_bytes: usize,
    pub response_body_bytes: usize,
    pub client: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_body: Option<BlobRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_body: Option<BlobRef>,
}

// Referenced by serde's generated Deserialize impl for old JSONL rows.
#[allow(dead_code)]
fn default_protocol() -> String {
    "http/1.1".to_string()
}

#[derive(Clone)]
pub struct CaptureSink {
    file: Arc<Mutex<File>>,
}

impl CaptureSink {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let file = File::create(path)
            .with_context(|| format!("create capture file {}", path.display()))?;
        Ok(Self {
            file: Arc::new(Mutex::new(file)),
        })
    }

    /// Synchronous single-record write. Used by the writer task for batches
    /// and as a fallback when [`CaptureBus`] is created outside a Tokio
    /// runtime.
    pub fn record(&self, exchange: &Exchange) {
        if let Err(error) = self.write_batch(std::slice::from_ref(exchange)) {
            tracing::warn!(%error, "capture write failed");
        }
    }

    /// Serialise a whole batch into one buffer, then issue a single write and
    /// flush. A serialisation failure skips only that record.
    fn write_batch(&self, exchanges: &[Exchange]) -> Result<()> {
        if exchanges.is_empty() {
            return Ok(());
        }

        let mut buffer = String::with_capacity(exchanges.len() * 512);
        for exchange in exchanges {
            match serde_json::to_string(exchange) {
                Ok(line) => {
                    buffer.push_str(&line);
                    buffer.push('\n');
                }
                Err(error) => {
                    tracing::warn!(%error, id = %exchange.id, "serialize capture exchange failed");
                }
            }
        }

        let mut file = self
            .file
            .lock()
            .map_err(|_| anyhow!("capture file lock poisoned"))?;
        file.write_all(buffer.as_bytes())?;
        file.flush()?;
        Ok(())
    }
}

/// Message sent to the writer task. `Flush` is acknowledged only after every
/// earlier event has been committed to both sinks.
enum Command {
    Event(Box<Exchange>),
    Flush(FlushAck),
}

enum FlushAck {
    Async(oneshot::Sender<()>),
    Blocking(std::sync::mpsc::Sender<()>),
}

impl FlushAck {
    fn complete(self) {
        match self {
            FlushAck::Async(ack) => {
                let _ = ack.send(());
            }
            FlushAck::Blocking(ack) => {
                let _ = ack.send(());
            }
        }
    }
}

/// Shared queue handle. Dropping the last one asks the writer to commit the
/// backlog, then closes the channel.
struct WriterHandle {
    sender: mpsc::Sender<Command>,
    dropped: AtomicU64,
    last_warn_ms: AtomicU64,
    /// Kept so tests can stop the writer; dropping a `JoinHandle` detaches.
    _task: tokio::task::JoinHandle<()>,
}

impl WriterHandle {
    fn enqueue(&self, exchange: Exchange) {
        match self.sender.try_send(Command::Event(Box::new(exchange))) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => self.note_drop("capture queue full"),
            Err(mpsc::error::TrySendError::Closed(_)) => self.note_drop("capture writer stopped"),
        }
    }

    /// Count every drop; log at most one warning per second so a stalled sink
    /// cannot flood the log on the request path.
    fn note_drop(&self, reason: &'static str) {
        let total = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
        let now = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let last = self.last_warn_ms.load(Ordering::Relaxed);
        if now.saturating_sub(last) >= 1_000
            && self
                .last_warn_ms
                .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        {
            tracing::warn!(dropped = total, reason, "capture event dropped");
        }
    }

    fn flush_blocking(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let (ack, wait) = std::sync::mpsc::channel();
            match self
                .sender
                .try_send(Command::Flush(FlushAck::Blocking(ack)))
            {
                Ok(()) => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    return wait.recv_timeout(remaining).is_ok();
                }
                Err(mpsc::error::TrySendError::Full(_)) => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return false;
                    }
                    std::thread::sleep(remaining.min(Duration::from_millis(1)));
                }
                Err(mpsc::error::TrySendError::Closed(_)) => return false,
            }
        }
    }
}

impl Drop for WriterHandle {
    fn drop(&mut self) {
        // Blocking a current-thread runtime would stop the writer itself.
        if can_block_for_flush() {
            self.flush_blocking(SHUTDOWN_FLUSH_TIMEOUT);
        }
    }
}

/// Fan-out for live consumers (daemon, tests) alongside the JSONL sink.
#[derive(Clone)]
pub struct CaptureBus {
    sink: CaptureSink,
    store: Option<Arc<Store>>,
    sender: broadcast::Sender<Exchange>,
    active: Arc<Mutex<Option<SessionRow>>>,
    recording: Arc<AtomicBool>,
    writer: Option<Arc<WriterHandle>>,
}

impl CaptureBus {
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_inner(path, None, QUEUE_CAPACITY)
    }

    /// JSONL + durable storage. Bodies go through [`CaptureBus::put_body`].
    pub fn open_with_store(jsonl: &Path, store_dir: &Path) -> Result<Self> {
        let store = Arc::new(Store::open(store_dir)?);
        Self::open_inner(jsonl, Some(store), QUEUE_CAPACITY)
    }

    pub fn from_sink(sink: CaptureSink) -> Self {
        Self::from_sink_inner(sink, None, QUEUE_CAPACITY)
    }

    fn open_inner(path: &Path, store: Option<Arc<Store>>, capacity: usize) -> Result<Self> {
        Ok(Self::from_sink_inner(
            CaptureSink::open(path)?,
            store,
            capacity,
        ))
    }

    fn from_sink_inner(sink: CaptureSink, store: Option<Arc<Store>>, capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(1024);

        // Without a runtime there is nothing to drive the writer task, so fall
        // back to synchronous writes (spike/CLI embedding outside Tokio).
        let writer = tokio::runtime::Handle::try_current().ok().map(|handle| {
            let (queue, receiver) = mpsc::channel(capacity);
            let task = handle.spawn(writer_loop(receiver, sink.clone(), store.clone()));
            Arc::new(WriterHandle {
                sender: queue,
                dropped: AtomicU64::new(0),
                last_warn_ms: AtomicU64::new(0),
                _task: task,
            })
        });

        Self {
            sink,
            store,
            sender,
            active: Arc::new(Mutex::new(None)),
            recording: Arc::new(AtomicBool::new(true)),
            writer,
        }
    }

    /// True while a session is recording (always true without a store).
    pub fn is_recording(&self) -> bool {
        self.store.is_none() || self.recording.load(Ordering::Relaxed)
    }

    /// Start a session, or return the one already recording.
    pub fn start_session(&self, name: &str) -> anyhow::Result<SessionRow> {
        let Some(store) = &self.store else {
            bail!("session control requires a store");
        };

        if self.recording.load(Ordering::Relaxed) {
            if let Some(active) = self.active.lock().expect("active lock").clone() {
                return Ok(active);
            }
        }

        let session = store.create_session(name)?;
        *self.active.lock().expect("active lock") = Some(session.clone());
        self.recording.store(true, Ordering::Relaxed);
        Ok(session)
    }

    /// Stop the active session, if any.
    pub fn stop_session(&self) -> anyhow::Result<Option<SessionRow>> {
        let Some(store) = &self.store else {
            bail!("session control requires a store");
        };

        self.recording.store(false, Ordering::Relaxed);
        let active = self.active.lock().expect("active lock").take();
        match active {
            Some(session) => {
                store.end_session(&session.id)?;
                // The writer owns the counter updates; drain it before
                // reporting the final totals so `htk stop` is not stale.
                if can_block_for_flush() {
                    self.flush_blocking(SHUTDOWN_FLUSH_TIMEOUT);
                }
                Ok(store.session(&session.id)?)
            }
            None => Ok(None),
        }
    }

    /// Stop recording without closing the session; events resume in place.
    pub fn pause_session(&self) -> anyhow::Result<Option<SessionRow>> {
        if self.store.is_none() {
            bail!("session control requires a store");
        }
        let active = self.active_session();
        if active.is_some() {
            self.recording.store(false, Ordering::Relaxed);
        }
        Ok(active)
    }

    /// Continue a paused session.
    pub fn resume_session(&self) -> anyhow::Result<Option<SessionRow>> {
        if self.store.is_none() {
            bail!("session control requires a store");
        }
        let active = self.active_session();
        if active.is_some() {
            self.recording.store(true, Ordering::Relaxed);
        }
        Ok(active)
    }

    pub fn active_session(&self) -> Option<SessionRow> {
        self.active.lock().expect("active lock").clone()
    }

    pub fn session(&self, id: &str) -> anyhow::Result<Option<SessionRow>> {
        match &self.store {
            Some(store) => store.session(id),
            None => Ok(None),
        }
    }

    /// Rename a session in the store and keep the live active-session copy in
    /// sync so pause/resume/stop report the new name immediately.
    pub fn rename_session(&self, id: &str, name: &str) -> anyhow::Result<Option<SessionRow>> {
        let Some(store) = &self.store else {
            bail!("session control requires a store");
        };
        let renamed = store.rename_session(id, name)?;
        if renamed.is_some() {
            let mut active = self.active.lock().expect("active lock");
            if let Some(session) = active.as_mut() {
                if session.id == id {
                    session.name = name.to_string();
                }
            }
        }
        Ok(renamed)
    }

    /// Persist WebSocket frames for a captured upgrade. Payloads go through
    /// the content-addressed blob store first (deduplicated and compressed
    /// there); rows carry only the blob id, stored size and truncation flag.
    pub fn record_frames(&self, exchange_id: &str, frames: &[CapturedFrame]) {
        let Some(store) = &self.store else {
            return;
        };
        let rows: Vec<WsFrameRow> = frames
            .iter()
            .map(|frame| {
                let mut row = frame.row.clone();
                if frame.payload.is_empty() {
                    return row;
                }
                match store.put_blob(&frame.payload) {
                    Ok(blob) => {
                        row.payload_blob = Some(blob.id);
                        row.payload_size = blob.size;
                    }
                    Err(error) => {
                        tracing::warn!(%error, "store websocket frame payload failed");
                        // Keep metadata and preview; the payload is unavailable.
                        row.payload_truncated = true;
                        row.payload_size = 0;
                    }
                }
                row
            })
            .collect();
        if let Err(error) = store.insert_ws_frames(exchange_id, &rows) {
            tracing::warn!(%error, "store websocket frames failed");
        }
    }

    pub fn session_exchanges(&self, session_id: &str) -> anyhow::Result<Vec<Exchange>> {
        match &self.store {
            Some(store) => store.session_exchanges(session_id),
            None => Ok(Vec::new()),
        }
    }

    pub fn list_sessions(&self, limit: usize) -> anyhow::Result<Vec<SessionRow>> {
        match &self.store {
            Some(store) => store.list_sessions(limit),
            None => Ok(Vec::new()),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Exchange> {
        self.sender.subscribe()
    }

    pub fn put_body(&self, bytes: &[u8]) -> Option<BlobRef> {
        if !self.is_recording() {
            return None;
        }
        let store = self.store.as_ref()?;
        match store.put_blob(bytes) {
            Ok(blob) => Some(blob),
            Err(error) => {
                tracing::warn!(%error, "store body failed");
                None
            }
        }
    }

    pub fn get_blob_range(&self, id: &str, offset: u64, length: u64) -> Option<Vec<u8>> {
        let store = self.store.as_ref()?;
        match store.get_blob_range(id, offset, length) {
            Ok(bytes) => bytes,
            Err(error) => {
                tracing::warn!(%error, "read blob failed");
                None
            }
        }
    }

    pub fn has_store(&self) -> bool {
        self.store.is_some()
    }

    /// Number of events dropped because the queue was full or the writer had
    /// stopped. Never blocks.
    pub fn dropped(&self) -> u64 {
        self.writer
            .as_ref()
            .map_or(0, |writer| writer.dropped.load(Ordering::Relaxed))
    }

    /// Wait until every event enqueued before this call has been written to
    /// JSONL and committed to SQLite (if configured). Safe to call repeatedly.
    pub async fn flush(&self) {
        let Some(writer) = &self.writer else {
            return;
        };
        let (ack, wait) = oneshot::channel();
        if writer
            .sender
            .send(Command::Flush(FlushAck::Async(ack)))
            .await
            .is_err()
        {
            return;
        }
        let _ = wait.await;
    }

    /// Blocking [`CaptureBus::flush`] for shutdown paths. Returns `false` if
    /// the writer did not acknowledge within `timeout` (for example because it
    /// already exited). Must not be called from a current-thread runtime.
    pub fn flush_blocking(&self, timeout: Duration) -> bool {
        match &self.writer {
            Some(writer) => writer.flush_blocking(timeout),
            None => true,
        }
    }

    pub fn record(&self, exchange: &Exchange) {
        if !self.is_recording() {
            return;
        }

        let mut exchange = exchange.clone();
        if let Some(session) = self.active_session() {
            exchange.session_id = Some(session.id);
        }

        match &self.writer {
            // The writer owns one copy for batching; subscribers get the
            // original. One extra `Exchange` clone is much cheaper than the
            // synchronous write it replaces.
            Some(writer) => writer.enqueue(exchange.clone()),
            None => self.sink.record(&exchange),
        }

        // No subscribers is fine: capture still lands in the sink.
        let _ = self.sender.send(exchange);
    }
}

/// Owns the JSONL file and store connection for writes. Commits the first
/// event with up to [`BATCH_MAX`] peers or after [`BATCH_INTERVAL`], and
/// acknowledges flushes only after both sinks are durable. The actual file and
/// SQLite work runs on Tokio's blocking pool, never on an async worker.
async fn writer_loop(
    mut queue: mpsc::Receiver<Command>,
    sink: CaptureSink,
    store: Option<Arc<Store>>,
) {
    let mut batch: Vec<Exchange> = Vec::with_capacity(BATCH_MAX);

    loop {
        let Some(first) = queue.recv().await else {
            break;
        };

        match first {
            Command::Event(exchange) => batch.push(*exchange),
            Command::Flush(ack) => {
                commit(&mut batch, &sink, store.clone()).await;
                ack.complete();
                continue;
            }
        }

        let deadline = tokio::time::Instant::now() + BATCH_INTERVAL;
        while batch.len() < BATCH_MAX {
            match tokio::time::timeout_at(deadline, queue.recv()).await {
                Ok(Some(Command::Event(exchange))) => batch.push(*exchange),
                Ok(Some(Command::Flush(ack))) => {
                    commit(&mut batch, &sink, store.clone()).await;
                    ack.complete();
                    break;
                }
                // Sender side closed or the batch interval elapsed.
                Ok(None) | Err(_) => break,
            }
        }
        commit(&mut batch, &sink, store.clone()).await;
    }

    commit(&mut batch, &sink, store).await;
}

async fn commit(batch: &mut Vec<Exchange>, sink: &CaptureSink, store: Option<Arc<Store>>) {
    if batch.is_empty() {
        return;
    }

    let exchanges = std::mem::replace(batch, Vec::with_capacity(BATCH_MAX));
    let sink = sink.clone();
    let result = tokio::task::spawn_blocking(move || {
        if let Err(error) = sink.write_batch(&exchanges) {
            tracing::warn!(%error, "write capture batch failed");
        }
        if let Some(store) = store {
            if let Err(error) = store.insert_batch(&exchanges) {
                tracing::warn!(%error, count = exchanges.len(), "store capture batch failed");
            }
        }
    })
    .await;

    if let Err(error) = result {
        tracing::warn!(%error, "capture batch commit task failed");
    }
}

/// Blocking the only worker of a current-thread runtime would starve the
/// writer task we are waiting on.
fn can_block_for_flush() -> bool {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => !matches!(
            handle.runtime_flavor(),
            tokio::runtime::RuntimeFlavor::CurrentThread
        ),
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "htk-capture-{}-{name}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn exchange(id: &str) -> Exchange {
        Exchange {
            id: id.to_string(),
            started_at: "2026-01-01T00:00:00.000+00:00".to_string(),
            duration_ms: 1,
            tls: false,
            method: "GET".to_string(),
            url: "http://example.com/".to_string(),
            status: 200,
            protocol: "http/1.1".to_string(),
            request_headers: Vec::new(),
            response_headers: Vec::new(),
            trailers: Vec::new(),
            request_trailers: Vec::new(),
            request_body_bytes: 0,
            response_body_bytes: 11,
            client: "127.0.0.1:1".to_string(),
            session_id: None,
            request_body: None,
            response_body: None,
        }
    }

    #[tokio::test]
    async fn flush_drains_jsonl_and_store() {
        let dir = temp_dir("drain");
        let bus = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
            .expect("bus");
        let session = bus.start_session("batch").expect("session");

        const N: usize = 300;
        for index in 0..N {
            bus.record(&exchange(&format!("ex_{index}")));
        }
        bus.flush().await;

        let jsonl = std::fs::read_to_string(dir.join("capture.jsonl")).expect("jsonl");
        assert_eq!(jsonl.lines().count(), N);

        // Second connection to the same WAL database observes the commit.
        let store = Store::open(&dir.join("store")).expect("store");
        assert_eq!(store.recent(N + 10).expect("recent").len(), N);
        let loaded = store.session(&session.id).expect("session").expect("row");
        assert_eq!(loaded.request_count, N as u64);
        assert_eq!(loaded.bytes_captured, N as u64 * 11);
    }

    #[tokio::test]
    async fn full_queue_drops_instead_of_blocking() {
        let dir = temp_dir("full");
        let bus = CaptureBus::open_inner(&dir.join("capture.jsonl"), None, 8).expect("bus");

        // No await between records: on a current-thread runtime the writer
        // cannot drain, so the queue deterministically fills.
        for index in 0..30 {
            bus.record(&exchange(&format!("ex_{index}")));
        }
        assert_eq!(bus.dropped(), 22);

        bus.flush().await;
        let jsonl = std::fs::read_to_string(dir.join("capture.jsonl")).expect("jsonl");
        assert_eq!(jsonl.lines().count(), 8);
    }

    #[tokio::test]
    async fn closed_writer_drops_instead_of_panicking() {
        let dir = temp_dir("closed");
        let bus = CaptureBus::open_inner(&dir.join("capture.jsonl"), None, 8).expect("bus");

        bus.writer.as_ref().expect("writer")._task.abort();
        tokio::time::sleep(Duration::from_millis(10)).await;

        bus.record(&exchange("ex_1"));
        bus.record(&exchange("ex_2"));
        assert_eq!(bus.dropped(), 2);
        // A flush after the writer has gone must return, not hang or panic.
        bus.flush().await;
    }
}
