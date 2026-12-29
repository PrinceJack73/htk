//! Append-only JSONL capture sink plus durable storage fan-out.
//!
//! `CaptureBus::record`, `CaptureBus::record_frames` and `CaptureBus::put_body`
//! only enqueue onto bounded channels. Three background writer tasks own the
//! JSONL file, the SQLite write path and the content-addressed blob store: the
//! exchange writer commits batches (up to 256 events or 50 ms, whichever comes
//! first) and advances per-session counters in the same transaction as the
//! exchange rows, the frame writer compresses frame payloads and inserts frame
//! rows in coalesced blocking commits, and the body writer compresses HTTP
//! bodies and inserts their `blobs` rows.
//!
//! The request path never waits on the file or the database. HTTP bodies are
//! hashed and copied on the caller (the hash and size are needed for an
//! immediate [`BlobRef`]) but compression, the file write and the row insert
//! happen on the body writer. If a queue is full the event, frame batch or body
//! is dropped, counted and logged at most once per second. Call
//! [`CaptureBus::flush`] before reading what was just recorded, and rely on the
//! batch writer's per-batch flush for crash safety (at most one batch is at
//! risk). See `docs/phase-1/batching.md` for the design and
//! `docs/phase-1/performance.md` for the writer details and measurements.

use std::{
    collections::HashMap,
    fs::File,
    io::Write,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, mpsc, oneshot};

use crate::sse::{SseEvent, SseLimits, SseParser};
use crate::store::{
    ws_hex_index, BlobRef, SessionPage, SessionRow, SseEventPage, SseEventRow, Store, WsFrameRow,
    MAX_WS_HEX_INDEX_BYTES, SSE_PREVIEW_BYTES,
};
use crate::ws::{CapturedFrame, FrameLimits};

/// Events buffered between the request path and the writer task.
const QUEUE_CAPACITY: usize = 8192;
/// Maximum exchanges committed in one batch.
const BATCH_MAX: usize = 256;
/// Maximum time the first event of a batch waits for company.
const BATCH_INTERVAL: Duration = Duration::from_millis(50);
/// Best-effort flush budget when the last handle is dropped.
const SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);
/// Frame batches buffered between the proxy path and the frame writer. Each
/// batch is at most one flush window (200 frames) for one exchange.
const FRAME_QUEUE_CAPACITY: usize = 512;
/// Frame batches coalesced into one blocking commit.
const FRAME_BATCH_MAX: usize = 32;
/// HTTP bodies buffered between the proxy path and the body writer.
const BODY_QUEUE_CAPACITY: usize = 64;
/// Total uncompressed body bytes buffered for the body writer. A single body
/// larger than this is dropped rather than blocking the proxy.
const BODY_QUEUE_MAX_BYTES: u64 = 256 * 1024 * 1024;
/// Bodies coalesced into one blocking commit.
const BODY_BATCH_MAX: usize = 16;
/// Bodies at or above this size are stored zstd-compressed. The policy depends
/// only on the size so the [`BlobRef`] returned by `put_body` can name the
/// representation before the writer runs (see `body_compression`).
const BODY_ZSTD_MIN_BYTES: usize = 256;
/// How long [`CaptureBus::get_blob_range`] waits for a body that is still
/// queued or being written before reporting it as missing.
const BODY_INFLIGHT_WAIT: Duration = Duration::from_secs(3);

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
    /// The request exchange that caused this one, e.g. a response pushed for a
    /// parent h3 request. `None` for ordinary exchanges.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_exchange_id: Option<String>,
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
    /// Replace a previously recorded exchange (live raw tunnel totals) without
    /// counting as a second request.
    Update(Box<Exchange>),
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

/// Dropped-item counter with a once-per-second warning budget, so a stalled
/// sink cannot flood the log from the request path.
struct DropCounter {
    dropped: AtomicU64,
    last_warn_ms: AtomicU64,
    message: &'static str,
}

impl DropCounter {
    fn new(message: &'static str) -> Self {
        Self {
            dropped: AtomicU64::new(0),
            last_warn_ms: AtomicU64::new(0),
            message,
        }
    }

    fn count(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// Count every drop; log at most one warning per second.
    fn note(&self, reason: &'static str) {
        let total = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
        let now = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let last = self.last_warn_ms.load(Ordering::Relaxed);
        if now.saturating_sub(last) >= 1_000
            && self
                .last_warn_ms
                .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        {
            tracing::warn!(dropped = total, reason, "{}", self.message);
        }
    }
}

/// Shared queue handle. Dropping the last one asks the writer to commit the
/// backlog, then closes the channel.
struct WriterHandle {
    sender: mpsc::Sender<Command>,
    drops: DropCounter,
    /// Kept so tests can stop the writer; dropping a `JoinHandle` detaches.
    _task: tokio::task::JoinHandle<()>,
}

impl WriterHandle {
    fn enqueue(&self, exchange: Exchange) {
        match self.sender.try_send(Command::Event(Box::new(exchange))) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => self.drops.note("capture queue full"),
            Err(mpsc::error::TrySendError::Closed(_)) => self.drops.note("capture writer stopped"),
        }
    }

    fn enqueue_update(&self, exchange: Exchange) {
        match self.sender.try_send(Command::Update(Box::new(exchange))) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => self.drops.note("capture queue full"),
            Err(mpsc::error::TrySendError::Closed(_)) => self.drops.note("capture writer stopped"),
        }
    }

    fn flush_blocking(&self, timeout: Duration) -> bool {
        flush_blocking(&self.sender, timeout, Command::Flush)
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

/// One flush window of parsed frames for a single exchange. The payload bytes
/// travel with the batch: the proxy task never touches the blob store.
struct FrameBatch {
    exchange_id: String,
    frames: Vec<CapturedFrame>,
}

/// One flush window of parsed SSE events for a single exchange. `keep` is the
/// per-exchange stored-event cap the writer enforces by evicting the oldest
/// rows.
struct SseBatch {
    exchange_id: String,
    events: Vec<SseEvent>,
    keep: usize,
}

/// Message sent to the frame writer.
enum FrameCommand {
    Frames(FrameBatch),
    Sse(SseBatch),
    Flush(FlushAck),
}

/// Same contract as [`WriterHandle`], for WebSocket frame batches.
struct FrameWriter {
    sender: mpsc::Sender<FrameCommand>,
    drops: DropCounter,
    _task: tokio::task::JoinHandle<()>,
}

impl FrameWriter {
    fn enqueue(&self, batch: FrameBatch) {
        match self.sender.try_send(FrameCommand::Frames(batch)) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => self.drops.note("frame queue full"),
            Err(mpsc::error::TrySendError::Closed(_)) => self.drops.note("frame writer stopped"),
        }
    }

    fn enqueue_sse(&self, batch: SseBatch) {
        match self.sender.try_send(FrameCommand::Sse(batch)) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => self.drops.note("sse queue full"),
            Err(mpsc::error::TrySendError::Closed(_)) => self.drops.note("sse writer stopped"),
        }
    }

    fn flush_blocking(&self, timeout: Duration) -> bool {
        flush_blocking(&self.sender, timeout, FrameCommand::Flush)
    }
}

impl Drop for FrameWriter {
    fn drop(&mut self) {
        if can_block_for_flush() {
            self.flush_blocking(SHUTDOWN_FLUSH_TIMEOUT);
        }
    }
}

/// Queue limits for the body writer. The daemon always uses the constants;
/// tests inject smaller limits to exercise shedding deterministically.
#[derive(Debug, Clone, Copy)]
struct BodyLimits {
    queue: usize,
    max_bytes: u64,
}

impl Default for BodyLimits {
    fn default() -> Self {
        Self {
            queue: BODY_QUEUE_CAPACITY,
            max_bytes: BODY_QUEUE_MAX_BYTES,
        }
    }
}

/// One HTTP body queued for the writer. The id and compression policy were
/// computed on the caller so the returned [`BlobRef`] is already final.
struct BodyJob {
    id: String,
    bytes: Vec<u8>,
    compression: &'static str,
}

/// Message sent to the body writer.
enum BodyCommand {
    Body(BodyJob),
    Flush(FlushAck),
}

/// A body currently queued or being written, used by `get_blob_range` to wait
/// for a ref the UI already received (exchange rows can be committed before
/// their body blob).
#[derive(Default)]
struct InflightBody {
    done: Mutex<bool>,
    signal: Condvar,
}

/// Bodies owned by the writer, keyed by content hash. Also deduplicates
/// concurrent `put_body` calls for the same bytes.
#[derive(Default)]
struct InflightBodies {
    entries: Mutex<HashMap<String, Arc<InflightBody>>>,
}

impl InflightBodies {
    /// Register a body for writing. `None` means an identical body is already
    /// queued: the caller returns its ref without enqueueing twice.
    fn begin(&self, id: &str) -> Option<Arc<InflightBody>> {
        let mut entries = self.entries.lock().expect("inflight bodies lock");
        if entries.contains_key(id) {
            return None;
        }
        let entry = Arc::new(InflightBody::default());
        entries.insert(id.to_string(), Arc::clone(&entry));
        Some(entry)
    }

    /// Mark a body finished (written or failed) and wake every waiter.
    fn finish(&self, id: &str) {
        let entry = self
            .entries
            .lock()
            .expect("inflight bodies lock")
            .remove(id);
        if let Some(entry) = entry {
            *entry.done.lock().expect("inflight body lock") = true;
            entry.signal.notify_all();
        }
    }

    /// Wait up to `timeout` for `id` to finish. Returns immediately when the
    /// body is not tracked (it was written before, or never queued).
    fn wait(&self, id: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let entry = {
                let entries = self.entries.lock().expect("inflight bodies lock");
                match entries.get(id) {
                    Some(entry) => Arc::clone(entry),
                    None => return true,
                }
            };

            let mut done = entry.done.lock().expect("inflight body lock");
            if *done {
                return true;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (guard, _) = entry
                .signal
                .wait_timeout(done, remaining)
                .expect("inflight body wait");
            done = guard;
            if *done {
                return true;
            }
        }
    }
}

/// Same contract as [`FrameWriter`], for HTTP body blobs.
struct BodyWriter {
    sender: mpsc::Sender<BodyCommand>,
    drops: DropCounter,
    /// Uncompressed bytes accepted but not committed yet.
    queued_bytes: Arc<AtomicU64>,
    max_bytes: u64,
    inflight: Arc<InflightBodies>,
    _task: tokio::task::JoinHandle<()>,
}

impl BodyWriter {
    /// Enqueue a body. Returns `false` (and counts the drop) when the count or
    /// byte budget is exhausted, or the writer is gone; never blocks.
    fn enqueue(&self, job: BodyJob) -> bool {
        let size = job.bytes.len() as u64;
        let queued = self.queued_bytes.fetch_add(size, Ordering::Relaxed) + size;
        if queued > self.max_bytes {
            self.queued_bytes.fetch_sub(size, Ordering::Relaxed);
            self.drops.note("body queue full (bytes)");
            return false;
        }
        match self.sender.try_send(BodyCommand::Body(job)) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.queued_bytes.fetch_sub(size, Ordering::Relaxed);
                self.drops.note("body queue full");
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.queued_bytes.fetch_sub(size, Ordering::Relaxed);
                self.drops.note("body writer stopped");
                false
            }
        }
    }

    fn flush_blocking(&self, timeout: Duration) -> bool {
        flush_blocking(&self.sender, timeout, BodyCommand::Flush)
    }
}

impl Drop for BodyWriter {
    fn drop(&mut self) {
        if can_block_for_flush() {
            self.flush_blocking(SHUTDOWN_FLUSH_TIMEOUT);
        }
    }
}

/// Send a `Flush` marker after every earlier command and wait (blocking) for
/// the writer to acknowledge it. Retries while the queue is momentarily full
/// and gives up at `timeout`.
fn flush_blocking<T>(
    sender: &mpsc::Sender<T>,
    timeout: Duration,
    wrap: impl Fn(FlushAck) -> T,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        let (ack, wait) = std::sync::mpsc::channel();
        match sender.try_send(wrap(FlushAck::Blocking(ack))) {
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

/// A live SSE event together with the exchange/session it belongs to.
#[derive(Debug, Clone)]
pub struct SseEventEnvelope {
    pub exchange_id: String,
    pub session_id: Option<String>,
    pub event: SseEvent,
}

/// Fan-out for live consumers (daemon, tests) alongside the JSONL sink.
#[derive(Clone)]
pub struct CaptureBus {
    sink: CaptureSink,
    store: Option<Arc<Store>>,
    sender: broadcast::Sender<Exchange>,
    sse_sender: broadcast::Sender<SseEventEnvelope>,
    active: Arc<Mutex<Option<SessionRow>>>,
    recording: Arc<AtomicBool>,
    writer: Option<Arc<WriterHandle>>,
    frame_writer: Option<Arc<FrameWriter>>,
    body_writer: Option<Arc<BodyWriter>>,
    frame_limits: FrameLimits,
    /// Live WebSocket tunnels the control plane may inject frames into. Shared
    /// by every clone of this bus, so the daemon and proxy see one registry.
    ws_tunnels: Arc<crate::ws_tunnel::WsTunnelRegistry>,
    /// Phone tunnels and the apps on them that refuse the HTK certificate.
    tls_passthrough: Arc<crate::tls_passthrough::TlsPassthrough>,
}

impl CaptureBus {
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_inner(path, None, QUEUE_CAPACITY, FrameLimits::default())
    }

    /// JSONL + durable storage. Bodies go through [`CaptureBus::put_body`].
    pub fn open_with_store(jsonl: &Path, store_dir: &Path) -> Result<Self> {
        Self::open_with_store_and_limits(jsonl, store_dir, FrameLimits::default())
    }

    /// JSONL + durable storage with explicit WebSocket payload budgets. The
    /// limits are read by the proxy when it creates a [`crate::ws::FrameObserver`].
    pub fn open_with_store_and_limits(
        jsonl: &Path,
        store_dir: &Path,
        frame_limits: FrameLimits,
    ) -> Result<Self> {
        frame_limits.validate()?;
        let store = Arc::new(Store::open(store_dir)?);
        Self::open_inner(jsonl, Some(store), QUEUE_CAPACITY, frame_limits)
    }

    pub fn from_sink(sink: CaptureSink) -> Self {
        Self::from_sink_inner(sink, None, QUEUE_CAPACITY, FrameLimits::default())
    }

    fn open_inner(
        path: &Path,
        store: Option<Arc<Store>>,
        capacity: usize,
        frame_limits: FrameLimits,
    ) -> Result<Self> {
        Self::open_inner_with_body_limits(
            path,
            store,
            capacity,
            frame_limits,
            BodyLimits::default(),
        )
    }

    fn open_inner_with_body_limits(
        path: &Path,
        store: Option<Arc<Store>>,
        capacity: usize,
        frame_limits: FrameLimits,
        body_limits: BodyLimits,
    ) -> Result<Self> {
        let mut bus =
            Self::from_sink_inner(CaptureSink::open(path)?, store, capacity, frame_limits);
        bus.start_frame_writer();
        bus.start_body_writer(body_limits);
        Ok(bus)
    }

    fn from_sink_inner(
        sink: CaptureSink,
        store: Option<Arc<Store>>,
        capacity: usize,
        frame_limits: FrameLimits,
    ) -> Self {
        let (sender, _) = broadcast::channel(1024);
        let (sse_sender, _) = broadcast::channel(1024);

        // Without a runtime there is nothing to drive the writer task, so fall
        // back to synchronous writes (spike/CLI embedding outside Tokio).
        let writer = tokio::runtime::Handle::try_current().ok().map(|handle| {
            let (queue, receiver) = mpsc::channel(capacity);
            let task = handle.spawn(writer_loop(receiver, sink.clone(), store.clone()));
            Arc::new(WriterHandle {
                sender: queue,
                drops: DropCounter::new("capture event dropped"),
                _task: task,
            })
        });

        Self {
            sink,
            store,
            sender,
            sse_sender,
            active: Arc::new(Mutex::new(None)),
            recording: Arc::new(AtomicBool::new(true)),
            writer,
            frame_writer: None,
            body_writer: None,
            frame_limits,
            ws_tunnels: Arc::new(crate::ws_tunnel::WsTunnelRegistry::new()),
            tls_passthrough: Arc::default(),
        }
    }

    /// Spawn the frame writer once a store and a Tokio runtime exist. Kept out
    /// of the constructors so `from_sink` stays infallible.
    fn start_frame_writer(&mut self) {
        let Some(store) = self.store.clone() else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (queue, receiver) = mpsc::channel(FRAME_QUEUE_CAPACITY);
        let task = handle.spawn(frame_writer_loop(receiver, store));
        self.frame_writer = Some(Arc::new(FrameWriter {
            sender: queue,
            drops: DropCounter::new("capture frame batch dropped"),
            _task: task,
        }));
    }

    /// Spawn the body writer next to the frame writer. Bodies enqueued before
    /// it exists (no runtime) fall back to synchronous storage.
    fn start_body_writer(&mut self, limits: BodyLimits) {
        let Some(store) = self.store.clone() else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (queue, receiver) = mpsc::channel(limits.queue.max(1));
        let queued_bytes = Arc::new(AtomicU64::new(0));
        let inflight = Arc::new(InflightBodies::default());
        let task = handle.spawn(body_writer_loop(
            receiver,
            store,
            Arc::clone(&inflight),
            Arc::clone(&queued_bytes),
        ));
        self.body_writer = Some(Arc::new(BodyWriter {
            sender: queue,
            drops: DropCounter::new("capture body dropped"),
            queued_bytes,
            max_bytes: limits.max_bytes,
            inflight,
            _task: task,
        }));
    }

    /// Payload budgets the proxy applies when it parses WebSocket frames.
    pub fn frame_limits(&self) -> FrameLimits {
        self.frame_limits
    }

    /// Live WebSocket tunnels, shared with every clone of this bus. The proxy
    /// registers a tunnel while it relays; the daemon reads it to enable the
    /// frame composer and to inject frames.
    pub fn ws_tunnels(&self) -> Arc<crate::ws_tunnel::WsTunnelRegistry> {
        Arc::clone(&self.ws_tunnels)
    }

    /// Shared with the daemon, which registers phone tunnels here.
    pub fn tls_passthrough(&self) -> Arc<crate::tls_passthrough::TlsPassthrough> {
        Arc::clone(&self.tls_passthrough)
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

    /// Hand captured WebSocket frames to the background writer.
    ///
    /// The caller's buffer is always emptied (payload bytes move into the
    /// queue), so the proxy task retains nothing after this returns. Ordering
    /// per exchange follows enqueue order: one writer consumes the queue
    /// sequentially. When the queue is full the whole batch is dropped, the
    /// frame drop counter is incremented, and the call still returns
    /// immediately.
    pub fn record_frames(&self, exchange_id: &str, frames: &mut Vec<CapturedFrame>) {
        if frames.is_empty() {
            return;
        }
        let Some(store) = &self.store else {
            frames.clear();
            return;
        };

        let batch = FrameBatch {
            exchange_id: exchange_id.to_string(),
            frames: std::mem::take(frames),
        };
        match &self.frame_writer {
            Some(writer) => writer.enqueue(batch),
            // No Tokio runtime: embedders get the old synchronous behavior.
            None => commit_frames_now(store, vec![batch]),
        }
    }

    /// Hand captured Server-Sent Events to live subscribers and the background
    /// writer. Events are already bounded by the parser; `events` is drained.
    pub fn record_sse_events(&self, exchange_id: &str, events: &mut Vec<SseEvent>) {
        for event in events.drain(..) {
            self.record_sse_event(exchange_id, event);
        }
    }

    /// Record one SSE event: broadcast it live (when recording) and enqueue it
    /// for storage. Live subscribers see the complete bounded event data;
    /// stored rows keep a 256 B preview plus a blob for the full payload.
    pub fn record_sse_event(&self, exchange_id: &str, event: SseEvent) {
        self.record_sse_event_capped(exchange_id, event, crate::sse::MAX_EVENTS_PER_EXCHANGE);
    }

    /// Record one SSE event with an explicit stored-event cap. The parser's
    /// sequence keeps counting past the cap; the writer evicts the oldest stored
    /// rows so the newest `keep` events remain queryable.
    pub fn record_sse_event_capped(&self, exchange_id: &str, event: SseEvent, keep: usize) {
        if !self.is_recording() {
            return;
        }
        let session_id = self.active_session().map(|session| session.id);
        let _ = self.sse_sender.send(SseEventEnvelope {
            exchange_id: exchange_id.to_string(),
            session_id,
            event: event.clone(),
        });

        let Some(store) = &self.store else {
            return;
        };
        let batch = SseBatch {
            exchange_id: exchange_id.to_string(),
            events: vec![event],
            keep,
        };
        match &self.frame_writer {
            Some(writer) => writer.enqueue_sse(batch),
            // No Tokio runtime: embedders keep the synchronous behavior.
            None => commit_sse_now(store, vec![batch]),
        }
    }

    /// Stored SSE events for one exchange, oldest first, plus the total count.
    pub fn sse_events(
        &self,
        exchange_id: &str,
        offset: usize,
        limit: usize,
    ) -> anyhow::Result<SseEventPage> {
        match &self.store {
            Some(store) => store.sse_events(exchange_id, offset, limit),
            None => Ok(SseEventPage::default()),
        }
    }

    pub fn session_exchanges(&self, session_id: &str) -> anyhow::Result<Vec<Exchange>> {
        match &self.store {
            Some(store) => store.session_exchanges(session_id),
            None => Ok(Vec::new()),
        }
    }

    /// Newest `limit` exchanges of a session, oldest first (UI page path).
    pub fn session_exchanges_limited(
        &self,
        session_id: &str,
        limit: usize,
    ) -> anyhow::Result<Vec<Exchange>> {
        match &self.store {
            Some(store) => store.session_exchanges_limited(session_id, limit),
            None => Ok(Vec::new()),
        }
    }

    /// One page of session history plus the session's total exchange count.
    pub fn session_exchanges_page(
        &self,
        session_id: &str,
        offset: usize,
        limit: usize,
    ) -> anyhow::Result<SessionPage> {
        match &self.store {
            Some(store) => store.session_exchanges_page(session_id, offset, limit),
            None => Ok(SessionPage::default()),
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

    /// Live SSE events for every recording exchange (daemon fan-out).
    pub fn subscribe_sse(&self) -> broadcast::Receiver<SseEventEnvelope> {
        self.sse_sender.subscribe()
    }

    /// Hand a captured HTTP body to the background writer and return its
    /// content-addressed ref immediately.
    ///
    /// The caller pays for the SHA-256 hash and one copy of the bytes (the
    /// exchange record needs both before the writer runs); compression, the
    /// file write and the `blobs` row happen on the body writer. Identical
    /// content is deduplicated against the store and against bodies already in
    /// flight, so it is never queued twice. When the queue is full the body is
    /// dropped (counted, logged at most once per second) and `None` is
    /// returned; the exchange still records the real body length.
    pub fn put_body(&self, bytes: &[u8]) -> Option<BlobRef> {
        if !self.is_recording() {
            return None;
        }
        let store = self.store.as_ref()?;

        let id = hex::encode(Sha256::digest(bytes));
        if let Some(blob) = store.try_blob_ref(&id) {
            return Some(blob);
        }

        let compression = body_compression(bytes.len());
        let blob = BlobRef {
            id: id.clone(),
            size: bytes.len() as u64,
            compression: compression.to_string(),
        };

        let Some(writer) = &self.body_writer else {
            // No Tokio runtime: embedders keep the synchronous behavior.
            return match store.put_blob(bytes) {
                Ok(blob) => Some(blob),
                Err(error) => {
                    tracing::warn!(%error, "store body failed");
                    None
                }
            };
        };

        if writer.inflight.begin(&id).is_none() {
            // The same content is already queued: share its ref, do not
            // enqueue a second copy.
            return Some(blob);
        }

        let job = BodyJob {
            id: id.clone(),
            bytes: bytes.to_vec(),
            compression,
        };
        if writer.enqueue(job) {
            Some(blob)
        } else {
            writer.inflight.finish(&id);
            None
        }
    }

    /// Read a byte range of a stored body. When `id` is still in the body
    /// writer's queue (exchange rows can be committed before their blob), wait
    /// up to [`BODY_INFLIGHT_WAIT`] for it to land, then retry once. Returns
    /// `None` when the body is unknown or the wait expires.
    ///
    /// This blocks the calling thread. The daemon calls it from a multi-thread
    /// runtime worker; a task on a current-thread runtime should wrap it in
    /// `spawn_blocking`. The writer completes and notifies from its blocking
    /// commit task, so the wait itself never needs the caller's runtime.
    pub fn get_blob_range(&self, id: &str, offset: u64, length: u64) -> Option<Vec<u8>> {
        let store = self.store.as_ref()?;
        match store.get_blob_range(id, offset, length) {
            Ok(Some(bytes)) => return Some(bytes),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(%error, "read blob failed");
                return None;
            }
        }

        let writer = self.body_writer.as_ref()?;
        if !writer.inflight.wait(id, BODY_INFLIGHT_WAIT) {
            tracing::warn!(%id, "body still in flight; giving up");
            return None;
        }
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
            .map_or(0, |writer| writer.drops.count())
    }

    /// Frame batches dropped for the same reasons. Reported separately so a
    /// frame burst cannot be confused with lost exchanges.
    pub fn dropped_frames(&self) -> u64 {
        self.frame_writer
            .as_ref()
            .map_or(0, |writer| writer.drops.count())
    }

    /// HTTP bodies dropped because the writer queue was full or had stopped.
    /// The exchange keeps its byte counters but has no body blob.
    pub fn dropped_bodies(&self) -> u64 {
        self.body_writer
            .as_ref()
            .map_or(0, |writer| writer.drops.count())
    }
}

impl CaptureBus {
    /// Wait until every event, frame batch and HTTP body enqueued before this
    /// call has been written to JSONL and committed to SQLite (if configured).
    /// Safe to call repeatedly.
    pub async fn flush(&self) {
        if let Some(writer) = &self.writer {
            let (ack, wait) = oneshot::channel();
            if writer
                .sender
                .send(Command::Flush(FlushAck::Async(ack)))
                .await
                .is_ok()
            {
                let _ = wait.await;
            }
        }
        if let Some(writer) = &self.frame_writer {
            let (ack, wait) = oneshot::channel();
            if writer
                .sender
                .send(FrameCommand::Flush(FlushAck::Async(ack)))
                .await
                .is_ok()
            {
                let _ = wait.await;
            }
        }
        if let Some(writer) = &self.body_writer {
            let (ack, wait) = oneshot::channel();
            if writer
                .sender
                .send(BodyCommand::Flush(FlushAck::Async(ack)))
                .await
                .is_ok()
            {
                let _ = wait.await;
            }
        }
    }

    /// Blocking [`CaptureBus::flush`] for shutdown paths. Returns `false` if a
    /// writer did not acknowledge within `timeout` (for example because it
    /// already exited). Must not be called from a current-thread runtime.
    pub fn flush_blocking(&self, timeout: Duration) -> bool {
        let events = match &self.writer {
            Some(writer) => writer.flush_blocking(timeout),
            None => true,
        };
        let frames = match &self.frame_writer {
            Some(writer) => writer.flush_blocking(timeout),
            None => true,
        };
        let bodies = match &self.body_writer {
            Some(writer) => writer.flush_blocking(timeout),
            None => true,
        };
        events && frames && bodies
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

    /// Amend a previously recorded exchange (a raw tunnel updating its final
    /// byte counts and duration when it closes). Session request counters are
    /// not incremented again; subscribers receive the updated row.
    pub fn record_update(&self, exchange: &Exchange) {
        if !self.is_recording() {
            return;
        }
        let mut exchange = exchange.clone();
        if exchange.session_id.is_none() {
            if let Some(session) = self.active_session() {
                exchange.session_id = Some(session.id);
            }
        }
        match &self.writer {
            Some(writer) => writer.enqueue_update(exchange.clone()),
            None => {
                self.sink.record(&exchange);
                if let Some(store) = &self.store {
                    if let Err(error) = store.update_exchange(&exchange) {
                        tracing::warn!(%error, id = %exchange.id, "store capture update failed");
                    }
                }
            }
        }
        let _ = self.sender.send(exchange);
    }
}

/// Live SSE capture for one exchange: feeds relayed response bytes through the
/// parser, broadcasts completed events, and enforces the per-exchange storage
/// cap by evicting the oldest stored rows.
///
/// Live subscribers always see every event, even past the cap; the stored page
/// keeps the newest `max_events_per_exchange` rows with monotonic sequences.
/// Creating one only when the response is an event stream keeps the hot path
/// free of parser state for ordinary responses.
pub struct SseCapture {
    bus: CaptureBus,
    exchange_id: String,
    parser: SseParser,
    limits: SseLimits,
    emitted: u64,
    evicted: u64,
    warned: bool,
    events: Vec<SseEvent>,
}

impl SseCapture {
    pub fn new(bus: CaptureBus, exchange_id: &str, limits: SseLimits) -> Self {
        Self {
            bus,
            exchange_id: exchange_id.to_string(),
            parser: SseParser::new(limits),
            limits,
            emitted: 0,
            evicted: 0,
            warned: false,
            events: Vec::new(),
        }
    }

    /// Feed relayed response bytes; completed events are emitted immediately.
    pub fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.parser.push(bytes, &mut self.events);
        self.emit_pending();
    }

    /// Flush the final partial event when the stream closes.
    pub fn finish(&mut self) {
        self.parser.finish(&mut self.events);
        self.emit_pending();
    }

    /// Events evicted from storage after [`SseLimits::max_events_per_exchange`].
    /// They were still broadcast live.
    pub fn evicted(&self) -> u64 {
        self.evicted
    }

    fn emit_pending(&mut self) {
        if self.events.is_empty() {
            return;
        }
        let cap = self.limits.max_events_per_exchange;
        for event in self.events.drain(..) {
            let over_cap = self.emitted >= cap as u64;
            self.emitted += 1;
            if over_cap {
                self.evicted = self.evicted.saturating_add(1);
                if !self.warned {
                    self.warned = true;
                    tracing::warn!(
                        exchange = %self.exchange_id,
                        cap,
                        "SSE event cap reached; evicting the oldest stored events"
                    );
                }
            }
            // 0 disables trimming, so a stream that never reaches the cap pays
            // no trim query per flush.
            self.bus.record_sse_event_capped(
                &self.exchange_id,
                event,
                if over_cap { cap } else { 0 },
            );
        }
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
            Command::Update(exchange) => {
                commit(&mut batch, &sink, store.clone()).await;
                apply_update(*exchange, &sink, store.clone()).await;
                continue;
            }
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
                Ok(Some(Command::Update(exchange))) => {
                    commit(&mut batch, &sink, store.clone()).await;
                    apply_update(*exchange, &sink, store.clone()).await;
                    break;
                }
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

async fn apply_update(exchange: Exchange, sink: &CaptureSink, store: Option<Arc<Store>>) {
    let sink = sink.clone();
    let result = tokio::task::spawn_blocking(move || {
        if let Err(error) = sink.write_batch(std::slice::from_ref(&exchange)) {
            tracing::warn!(%error, "write capture update failed");
        }
        if let Some(store) = store {
            match store.update_exchange(&exchange) {
                Ok(true) => {}
                Ok(false) => {
                    tracing::debug!(id = %exchange.id, "capture update skipped; row is absent");
                }
                Err(error) => {
                    tracing::warn!(%error, id = %exchange.id, "store capture update failed");
                }
            }
        }
    })
    .await;
    if let Err(error) = result {
        tracing::warn!(%error, "capture update task failed");
    }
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

/// Frame writer task: coalesce queued batches (no timer — a batch is already a
/// flush window) and commit them on the blocking pool. Payload compression,
/// blob writes and the frame-row transaction all happen there, never on a
/// proxy worker.
async fn frame_writer_loop(mut queue: mpsc::Receiver<FrameCommand>, store: Arc<Store>) {
    let mut batches: Vec<FrameBatch> = Vec::with_capacity(FRAME_BATCH_MAX);
    let mut sse_batches: Vec<SseBatch> = Vec::with_capacity(FRAME_BATCH_MAX);

    loop {
        let Some(first) = queue.recv().await else {
            break;
        };

        match first {
            FrameCommand::Frames(batch) => batches.push(batch),
            FrameCommand::Sse(batch) => sse_batches.push(batch),
            FrameCommand::Flush(ack) => {
                commit_frames(&mut batches, &mut sse_batches, &store).await;
                ack.complete();
                continue;
            }
        }

        while batches.len() + sse_batches.len() < FRAME_BATCH_MAX {
            match queue.try_recv() {
                Ok(FrameCommand::Frames(batch)) => batches.push(batch),
                Ok(FrameCommand::Sse(batch)) => sse_batches.push(batch),
                Ok(FrameCommand::Flush(ack)) => {
                    commit_frames(&mut batches, &mut sse_batches, &store).await;
                    ack.complete();
                    break;
                }
                Err(_) => break,
            }
        }
        commit_frames(&mut batches, &mut sse_batches, &store).await;
    }

    commit_frames(&mut batches, &mut sse_batches, &store).await;
}

async fn commit_frames(
    batches: &mut Vec<FrameBatch>,
    sse_batches: &mut Vec<SseBatch>,
    store: &Arc<Store>,
) {
    if batches.is_empty() && sse_batches.is_empty() {
        return;
    }
    let batches = std::mem::take(batches);
    let sse_batches = std::mem::take(sse_batches);
    let store = Arc::clone(store);
    let result = tokio::task::spawn_blocking(move || {
        commit_frames_now(&store, batches);
        commit_sse_now(&store, sse_batches);
    })
    .await;
    if let Err(error) = result {
        tracing::warn!(%error, "frame commit task failed");
    }
}

/// Synchronous frame commit: payload blobs first (deduplicated and compressed
/// by the store), then one transaction for every row batch.
fn commit_frames_now(store: &Store, batches: Vec<FrameBatch>) {
    let mut rows: Vec<(String, Vec<WsFrameRow>)> = Vec::with_capacity(batches.len());
    for batch in batches {
        let mut frame_rows = Vec::with_capacity(batch.frames.len());
        for frame in batch.frames {
            // Only message starts carry an indexed representation. Text
            // messages index their (possibly truncated) UTF-8 prefix; binary
            // messages index a bounded lowercase-hex byte string. Continuation
            // frames have no payload and stay out of the index.
            let opcode = frame.row.opcode;
            let mut row = frame.row;
            if opcode == 1 && !frame.payload.is_empty() {
                row.payload_text = Some(String::from_utf8_lossy(&frame.payload).into_owned());
            } else if opcode == 2 && !frame.payload.is_empty() {
                let indexed = &frame.payload[..frame.payload.len().min(MAX_WS_HEX_INDEX_BYTES)];
                row.payload_hex = Some(ws_hex_index(indexed));
                row.payload_hex_truncated = indexed.len() < frame.payload.len();
            }
            if frame.payload.is_empty() {
                frame_rows.push(row);
                continue;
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
            frame_rows.push(row);
        }
        rows.push((batch.exchange_id, frame_rows));
    }

    if let Err(error) = store.insert_ws_frames_batch(&rows) {
        tracing::warn!(%error, exchanges = rows.len(), "store websocket frames failed");
    }
}

/// Synchronous SSE commit: store each bounded event payload as a blob, then
/// insert every row batch in one transaction. An empty payload needs no blob
/// (the inline preview is empty too, and `data_size` stays 0).
fn commit_sse_now(store: &Store, batches: Vec<SseBatch>) {
    let mut rows: Vec<(String, Vec<SseEventRow>, usize)> = Vec::with_capacity(batches.len());
    for batch in batches {
        let keep = batch.keep;
        let mut event_rows = Vec::with_capacity(batch.events.len());
        for event in batch.events {
            let preview = event.preview(SSE_PREVIEW_BYTES);
            let (data_blob, data_size) = if event.data.is_empty() {
                (None, 0)
            } else {
                match store.put_blob(&event.data) {
                    Ok(blob) => (Some(blob.id), blob.size),
                    Err(error) => {
                        tracing::warn!(%error, "store SSE event data failed");
                        (None, 0)
                    }
                }
            };
            event_rows.push(SseEventRow {
                sequence: event.sequence,
                event: event.name,
                id: event.id,
                retry: event.retry,
                preview,
                data_blob,
                data_size,
                data_bytes: event.data_bytes,
                truncated: event.truncated,
                timestamp_ms: event.timestamp_ms,
            });
        }
        rows.push((batch.exchange_id, event_rows, keep));
    }

    let mut keeps: Vec<(String, usize)> = Vec::with_capacity(rows.len());
    let payloads: Vec<(String, Vec<SseEventRow>)> = rows
        .into_iter()
        .map(|(exchange_id, events, keep)| {
            keeps.push((exchange_id.clone(), keep));
            (exchange_id, events)
        })
        .collect();
    let count = payloads.len();
    if let Err(error) = store.insert_sse_events_batch(&payloads) {
        tracing::warn!(%error, exchanges = count, "store SSE events failed");
    }
    for (exchange_id, keep) in keeps {
        if let Err(error) = store.trim_sse_events(&exchange_id, keep) {
            tracing::warn!(%error, exchange = %exchange_id, "trim SSE events failed");
        }
    }
}

/// Deterministic storage policy for HTTP bodies: zstd at or above
/// [`BODY_ZSTD_MIN_BYTES`], raw below. `put_body` must name the representation
/// before the writer runs, so the choice cannot depend on the compression
/// result. The trade-off is that incompressible bodies above the threshold are
/// stored slightly larger than raw (zstd frame overhead) instead of falling
/// back to `"none"`; small bodies stay raw because the frame overhead would
/// dominate.
fn body_compression(size: usize) -> &'static str {
    if size >= BODY_ZSTD_MIN_BYTES {
        "zstd"
    } else {
        "none"
    }
}

/// Body writer task: coalesce queued bodies and commit them on the blocking
/// pool. Hashing already happened on the caller; this task compresses, writes
/// the blob file and inserts the `blobs` row.
async fn body_writer_loop(
    mut queue: mpsc::Receiver<BodyCommand>,
    store: Arc<Store>,
    inflight: Arc<InflightBodies>,
    queued_bytes: Arc<AtomicU64>,
) {
    let mut batch: Vec<BodyJob> = Vec::with_capacity(BODY_BATCH_MAX);

    loop {
        let Some(first) = queue.recv().await else {
            break;
        };

        match first {
            BodyCommand::Body(job) => batch.push(job),
            BodyCommand::Flush(ack) => {
                commit_bodies(&mut batch, &store, &inflight, &queued_bytes).await;
                ack.complete();
                continue;
            }
        }

        while batch.len() < BODY_BATCH_MAX {
            match queue.try_recv() {
                Ok(BodyCommand::Body(job)) => batch.push(job),
                Ok(BodyCommand::Flush(ack)) => {
                    commit_bodies(&mut batch, &store, &inflight, &queued_bytes).await;
                    ack.complete();
                    break;
                }
                Err(_) => break,
            }
        }
        commit_bodies(&mut batch, &store, &inflight, &queued_bytes).await;
    }

    commit_bodies(&mut batch, &store, &inflight, &queued_bytes).await;
}

async fn commit_bodies(
    batch: &mut Vec<BodyJob>,
    store: &Arc<Store>,
    inflight: &Arc<InflightBodies>,
    queued_bytes: &Arc<AtomicU64>,
) {
    if batch.is_empty() {
        return;
    }

    let jobs = std::mem::take(batch);
    let completion = BodyCompletion {
        inflight: Arc::clone(inflight),
        queued_bytes: Arc::clone(queued_bytes),
        pending: jobs
            .iter()
            .map(|job| (job.id.clone(), job.bytes.len() as u64))
            .collect(),
    };

    let store = Arc::clone(store);
    let result = tokio::task::spawn_blocking(move || {
        let mut completion = completion;
        for job in jobs {
            if let Err(error) = store.put_blob_prepared(&job.id, &job.bytes, job.compression) {
                tracing::warn!(%error, id = %job.id, "store body failed");
            }
            // Wake readers from the blocking thread: `get_blob_range` may be
            // blocking the only worker of a current-thread runtime, so the
            // async writer task cannot be the one to notify it.
            completion.complete(&job.id);
        }
    })
    .await;

    if let Err(error) = result {
        tracing::warn!(%error, "body commit task failed");
    }
}

/// Marks bodies as finished as the blocking commit reaches them. `Drop` runs
/// for any ids left over when the commit task panics, so a waiter and later
/// dedupe checks are never wedged on a leaked in-flight entry.
struct BodyCompletion {
    inflight: Arc<InflightBodies>,
    queued_bytes: Arc<AtomicU64>,
    pending: Vec<(String, u64)>,
}

impl BodyCompletion {
    fn complete(&mut self, id: &str) {
        let Some(index) = self.pending.iter().position(|(pending, _)| pending == id) else {
            return;
        };
        let (id, size) = self.pending.remove(index);
        self.finish(&id, size);
    }

    fn finish(&self, id: &str, size: u64) {
        self.queued_bytes.fetch_sub(size, Ordering::Relaxed);
        self.inflight.finish(id);
    }
}

impl Drop for BodyCompletion {
    fn drop(&mut self) {
        let pending = std::mem::take(&mut self.pending);
        for (id, size) in pending {
            self.finish(&id, size);
        }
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
            parent_exchange_id: None,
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
        let bus =
            CaptureBus::open_inner(&dir.join("capture.jsonl"), None, 8, FrameLimits::default())
                .expect("bus");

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
        let bus =
            CaptureBus::open_inner(&dir.join("capture.jsonl"), None, 8, FrameLimits::default())
                .expect("bus");

        bus.writer.as_ref().expect("writer")._task.abort();
        tokio::time::sleep(Duration::from_millis(10)).await;

        bus.record(&exchange("ex_1"));
        bus.record(&exchange("ex_2"));
        assert_eq!(bus.dropped(), 2);
        // A flush after the writer has gone must return, not hang or panic.
        bus.flush().await;
    }

    fn captured_frame(sequence: u64, client_to_server: bool, payload: &[u8]) -> CapturedFrame {
        CapturedFrame {
            row: WsFrameRow {
                sequence,
                client_to_server,
                opcode: 1,
                length: payload.len() as u64,
                timestamp_ms: sequence as i64,
                preview: payload[..payload.len().min(256)].to_vec(),
                truncated: payload.len() > 256,
                payload_blob: None,
                payload_truncated: false,
                payload_size: payload.len() as u64,
                payload_text: None,
                message_first_sequence: sequence,
                message_bytes: 0,
                reassembled: false,
                payload_hex: None,
                payload_hex_truncated: false,
                injected: false,
            },
            payload: payload.to_vec(),
        }
    }

    #[tokio::test]
    async fn frames_are_written_asynchronously_and_drained_by_flush() {
        let dir = temp_dir("frames-async");
        let bus = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
            .expect("bus");

        let mut frames = vec![
            captured_frame(0, true, b"ping"),
            captured_frame(1, false, b"hello"),
        ];
        bus.record_frames("ex_ws", &mut frames);
        // The payloads moved into the queue; nothing is retained by the caller.
        assert!(frames.is_empty(), "enqueue must empty the caller buffer");
        assert_eq!(bus.dropped_frames(), 0);

        bus.flush().await;

        let store = Store::open(&dir.join("store")).expect("store");
        let rows = store.ws_frames("ex_ws", 10).expect("frames");
        assert_eq!(rows.len(), 2);
        assert!(rows[0].client_to_server);
        assert_eq!(rows[0].preview, b"ping");
        assert_eq!(rows[1].preview, b"hello");
        let client_blob = rows[0].payload_blob.as_deref().expect("client blob");
        let server_blob = rows[1].payload_blob.as_deref().expect("server blob");
        assert_eq!(
            store.get_blob(client_blob).expect("client payload"),
            Some(b"ping".to_vec())
        );
        assert_eq!(
            store.get_blob(server_blob).expect("server payload"),
            Some(b"hello".to_vec())
        );
    }

    #[tokio::test]
    async fn binary_frames_index_a_bounded_hex_representation() {
        let dir = temp_dir("frames-hex");
        let bus = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
            .expect("bus");

        let mut payload: Vec<u8> = (0..MAX_WS_HEX_INDEX_BYTES + 8)
            .map(|index| (index % 251) as u8)
            .collect();
        // A tail that cannot occur inside the indexed prefix.
        let end = payload.len();
        payload[end - 4..].copy_from_slice(&[0xfb, 0xfc, 0xfd, 0xfe]);
        let mut frame = captured_frame(0, false, &payload);
        frame.row.opcode = 2;
        frame.row.message_bytes = payload.len() as u64;
        let mut frames = vec![frame];
        bus.record_frames("ex_hex", &mut frames);
        bus.flush().await;

        let store = Store::open(&dir.join("store")).expect("store");
        let rows = store.ws_frames("ex_hex", 10).expect("frames");
        assert_eq!(rows.len(), 1);
        assert!(rows[0].payload_hex_truncated);
        assert_eq!(rows[0].message_bytes, payload.len() as u64);
        // The stored payload blob is complete; only the index is capped.
        assert_eq!(rows[0].payload_size, payload.len() as u64);

        assert_eq!(
            store
                .search_ws_frames("ex_hex", "000102", 10)
                .expect("hex hit")
                .matched,
            1
        );
        // Bytes past the 64 KiB index cap are not searchable.
        assert_eq!(
            store
                .search_ws_frames("ex_hex", "fbfcfdfe", 10)
                .expect("past cap")
                .matched,
            0
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn full_frame_queue_drops_batches_without_blocking() {
        let dir = temp_dir("frames-full");
        let bus = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
            .expect("bus");

        // No await between enqueues: on a current-thread runtime the frame
        // writer cannot drain, so the bounded queue fills deterministically.
        let total = FRAME_QUEUE_CAPACITY + 16;
        for sequence in 0..total {
            let mut frames = vec![captured_frame(sequence as u64, true, b"x")];
            bus.record_frames("ex_ws", &mut frames);
        }
        assert_eq!(bus.dropped_frames(), 16);

        // Dropped batches are lost, not reordered or duplicated.
        bus.flush().await;
        let store = Store::open(&dir.join("store")).expect("store");
        let rows = store.ws_frames("ex_ws", total + 10).expect("frames");
        assert_eq!(rows.len(), FRAME_QUEUE_CAPACITY);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropping_the_bus_drains_pending_frames() {
        let dir = temp_dir("frames-shutdown");
        let store_dir = dir.join("store");
        {
            let bus =
                CaptureBus::open_with_store(&dir.join("capture.jsonl"), &store_dir).expect("bus");
            let mut frames = vec![captured_frame(0, true, b"bye")];
            bus.record_frames("ex_shutdown", &mut frames);
        }

        // The writer handle's best-effort Drop flush committed the batch.
        let store = Store::open(&store_dir).expect("store");
        let rows = store.ws_frames("ex_shutdown", 10).expect("frames");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].preview, b"bye");
    }

    fn body_bus(dir: &Path, limits: BodyLimits) -> CaptureBus {
        let store = Arc::new(Store::open(&dir.join("store")).expect("store"));
        CaptureBus::open_inner_with_body_limits(
            &dir.join("capture.jsonl"),
            Some(store),
            QUEUE_CAPACITY,
            FrameLimits::default(),
            limits,
        )
        .expect("bus")
    }

    fn blob_path(dir: &Path, id: &str) -> PathBuf {
        dir.join("store").join("blobs").join(&id[..2]).join(id)
    }

    #[tokio::test]
    async fn put_body_returns_before_the_file_exists_then_drains() {
        let dir = temp_dir("body-async");
        let bus = body_bus(&dir, BodyLimits::default());

        // Below the zstd threshold: raw, written by the writer.
        let small = bus.put_body(b"tiny body").expect("small blob");
        assert_eq!(small.compression, "none");
        // At/above the threshold the ref advertises zstd before compression.
        let large = vec![b'x'; 1024];
        let compressed = bus.put_body(&large).expect("large blob");
        assert_eq!(compressed.compression, "zstd");
        assert_eq!(compressed.size, large.len() as u64);

        // On this current-thread runtime the writer task cannot have run yet.
        assert!(
            !blob_path(&dir, &small.id).exists(),
            "put_body must return before the blob file is written"
        );
        assert!(!blob_path(&dir, &compressed.id).exists());

        bus.flush().await;

        assert!(blob_path(&dir, &small.id).exists());
        assert_eq!(
            bus.get_blob_range(&small.id, 0, small.size),
            Some(b"tiny body".to_vec())
        );
        let stored = std::fs::metadata(blob_path(&dir, &compressed.id)).expect("blob file");
        assert!(
            stored.len() < large.len() as u64,
            "zstd body should be smaller on disk"
        );
        assert_eq!(bus.get_blob_range(&compressed.id, 0, 4096), Some(large));
        assert_eq!(bus.get_blob_range("missing", 0, 10), None);
    }

    #[tokio::test]
    async fn duplicate_bodies_are_enqueued_once() {
        let dir = temp_dir("body-dupe");
        // One queue slot: a duplicate must not consume it.
        let bus = body_bus(
            &dir,
            BodyLimits {
                queue: 1,
                max_bytes: BODY_QUEUE_MAX_BYTES,
            },
        );

        let first = bus.put_body(b"same").expect("first");
        let again = bus.put_body(b"same").expect("duplicate ref");
        assert_eq!(first, again);
        // A different body can only be accepted if the duplicate did not
        // enqueue a second copy; the full queue then sheds it.
        assert!(bus.put_body(b"other").is_none());
        assert_eq!(bus.dropped_bodies(), 1);

        bus.flush().await;
        assert_eq!(bus.get_blob_range(&first.id, 0, 4), Some(b"same".to_vec()));
        assert_eq!(bus.dropped_bodies(), 1);
    }

    #[tokio::test]
    async fn full_body_queue_drops_capture_without_blocking() {
        let dir = temp_dir("body-full");
        let bus = body_bus(
            &dir,
            BodyLimits {
                queue: 2,
                max_bytes: BODY_QUEUE_MAX_BYTES,
            },
        );

        // No await between puts: on a current-thread runtime the writer cannot
        // drain, so the bounded queue fills deterministically.
        let first = bus.put_body(b"one").expect("first");
        let second = bus.put_body(b"two").expect("second");
        assert!(bus.put_body(b"three").is_none());
        assert_eq!(bus.dropped_bodies(), 1);

        bus.flush().await;
        assert!(bus.get_blob_range(&first.id, 0, 3).is_some());
        assert!(bus.get_blob_range(&second.id, 0, 3).is_some());
    }

    #[tokio::test]
    async fn body_byte_budget_sheds_oversized_capture() {
        let dir = temp_dir("body-bytes");
        let bus = body_bus(
            &dir,
            BodyLimits {
                queue: 8,
                max_bytes: 4096,
            },
        );

        assert!(bus.put_body(&vec![b'x'; 8192]).is_none());
        assert_eq!(bus.dropped_bodies(), 1);
        let fits = bus.put_body(&vec![b'y'; 2048]).expect("fits");
        assert_eq!(bus.dropped_bodies(), 1);

        bus.flush().await;
        assert!(bus.get_blob_range(&fits.id, 0, 2048).is_some());
    }

    #[tokio::test]
    async fn reader_waits_for_an_inflight_body() {
        let dir = temp_dir("body-inflight");
        let bus = body_bus(&dir, BodyLimits::default());
        let body = vec![b'w'; 4096];
        let blob = bus.put_body(&body).expect("blob");
        assert!(!blob_path(&dir, &blob.id).exists());

        // The reader blocks on another OS thread while this current-thread
        // runtime drives the writer (spawn_blocking) and notifies it.
        let (started, is_started) = std::sync::mpsc::channel();
        let reader_bus = bus.clone();
        let reader_id = blob.id.clone();
        let reader_size = blob.size;
        let reader = std::thread::spawn(move || {
            started.send(()).expect("signal start");
            reader_bus.get_blob_range(&reader_id, 0, reader_size)
        });
        is_started.recv().expect("reader started");

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(reader.join().expect("reader result"), Some(body));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropping_the_bus_drains_pending_bodies() {
        let dir = temp_dir("body-shutdown");
        let store_dir = dir.join("store");
        let id = {
            let store = Arc::new(Store::open(&store_dir).expect("store"));
            let bus = CaptureBus::open_inner_with_body_limits(
                &dir.join("capture.jsonl"),
                Some(store),
                QUEUE_CAPACITY,
                FrameLimits::default(),
                BodyLimits::default(),
            )
            .expect("bus");
            let blob = bus.put_body(b"bye body").expect("body");
            blob.id
        };

        // The writer handle's best-effort Drop flush committed the body.
        let store = Store::open(&store_dir).expect("store");
        assert_eq!(
            store.get_blob(&id).expect("read body"),
            Some(b"bye body".to_vec())
        );
    }

    #[tokio::test]
    async fn sse_cap_evicts_the_oldest_stored_events_but_streams_every_event() {
        let dir = temp_dir("sse-cap");
        let store_dir = dir.join("store");
        let bus = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &store_dir).expect("bus");
        bus.start_session("sse-cap").expect("session");
        let mut live = bus.subscribe_sse();
        let limits = SseLimits {
            max_events_per_exchange: 3,
            ..SseLimits::default()
        };
        let mut capture = SseCapture::new(bus.clone(), "ex_cap", limits);

        for index in 0..5u64 {
            capture.push(format!("data: event-{index}\n\n").as_bytes());
        }
        capture.finish();
        assert_eq!(capture.evicted(), 2, "two events were evicted from storage");

        // Live subscribers saw all five, including the evicted ones.
        for index in 0..5u64 {
            let envelope = live.recv().await.expect("live event");
            assert_eq!(envelope.event.sequence, index);
            assert_eq!(envelope.event.data, format!("event-{index}").into_bytes());
        }

        bus.flush().await;
        let store = Store::open(&store_dir).expect("store");
        let page = store.sse_events("ex_cap", 0, 100).expect("events");
        assert_eq!(page.total, 3);
        assert_eq!(
            page.events
                .iter()
                .map(|event| event.sequence)
                .collect::<Vec<_>>(),
            vec![2, 3, 4],
            "stored sequences are a monotonic suffix"
        );
        assert_eq!(page.events[0].preview, b"event-2");
    }

    #[test]
    fn trim_sse_events_keeps_a_monotonic_suffix_and_collects_blobs() {
        let dir = temp_dir("sse-trim");
        let store = Store::open(&dir.join("store")).expect("store");
        let rows: Vec<SseEventRow> = (0..6)
            .map(|sequence| {
                let data = format!("row-{sequence}");
                let blob = store.put_blob(data.as_bytes()).expect("blob");
                SseEventRow {
                    sequence,
                    event: "message".to_string(),
                    id: String::new(),
                    retry: None,
                    preview: data.as_bytes().to_vec(),
                    data_blob: Some(blob.id),
                    data_size: blob.size,
                    data_bytes: data.len() as u64,
                    truncated: false,
                    timestamp_ms: sequence as i64,
                }
            })
            .collect();
        store
            .insert_sse_events("ex_trim", &rows)
            .expect("insert events");
        let evicted_blob = rows[0].data_blob.clone().expect("blob");

        assert_eq!(store.trim_sse_events("ex_trim", 2).expect("trim"), 4);
        let page = store.sse_events("ex_trim", 0, 100).expect("events");
        assert_eq!(page.total, 2);
        assert_eq!(
            page.events
                .iter()
                .map(|event| event.sequence)
                .collect::<Vec<_>>(),
            vec![4, 5]
        );
        assert_eq!(
            store.get_blob(&evicted_blob).expect("evicted blob"),
            None,
            "blobs only the evicted rows referenced are removed"
        );
        // Re-trimming below the current count is a no-op.
        assert_eq!(store.trim_sse_events("ex_trim", 10).expect("trim"), 0);
        assert_eq!(
            store.sse_events("ex_trim", 0, 100).expect("events").total,
            2
        );
    }

    #[test]
    fn frame_limits_are_validated_and_exposed() {
        let dir = temp_dir("frame-limits");
        let limits = FrameLimits::new(0, 0);
        let bus = CaptureBus::open_with_store_and_limits(
            &dir.join("capture.jsonl"),
            &dir.join("store"),
            limits,
        )
        .expect("bus");
        assert_eq!(bus.frame_limits(), limits);

        let invalid = FrameLimits::new(usize::MAX, 0);
        assert!(
            CaptureBus::open_with_store_and_limits(
                &dir.join("invalid.jsonl"),
                &dir.join("invalid-store"),
                invalid,
            )
            .is_err(),
            "out-of-range budgets are rejected"
        );
    }
}
