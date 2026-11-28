//! Append-only JSONL capture sink for the Phase 0 spike.
//!
//! Replaced by SQLite + blob store in Phase 1 (ADR-0003).

use std::{
    fs::File,
    io::Write,
    path::Path,
    sync::{Arc, Mutex},
};

use tokio::sync::broadcast;

use anyhow::{Context, Result};
use serde::Serialize;

use crate::store::{BlobRef, Store};

#[derive(Debug, Clone, Serialize)]
pub struct Exchange {
    pub id: String,
    pub started_at: String,
    pub duration_ms: u64,
    pub tls: bool,
    pub method: String,
    pub url: String,
    pub status: u16,
    pub request_headers: Vec<(String, String)>,
    pub response_headers: Vec<(String, String)>,
    pub request_body_bytes: usize,
    pub response_body_bytes: usize,
    pub client: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_body: Option<BlobRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_body: Option<BlobRef>,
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

    pub fn record(&self, exchange: &Exchange) {
        if let Ok(line) = serde_json::to_string(exchange) {
            if let Ok(mut file) = self.file.lock() {
                let _ = writeln!(file, "{line}");
                let _ = file.flush();
            }
        }
    }
}

/// Fan-out for live consumers (daemon, tests) alongside the JSONL sink.
#[derive(Clone)]
pub struct CaptureBus {
    sink: CaptureSink,
    store: Option<Arc<Store>>,
    sender: broadcast::Sender<Exchange>,
}

impl CaptureBus {
    pub fn open(path: &Path) -> Result<Self> {
        Ok(Self::from_sink(CaptureSink::open(path)?))
    }

    /// JSONL + durable storage. Bodies go through [`CaptureBus::put_body`].
    pub fn open_with_store(jsonl: &Path, store_dir: &Path) -> Result<Self> {
        Ok(Self {
            sink: CaptureSink::open(jsonl)?,
            store: Some(Arc::new(Store::open(store_dir)?)),
            sender: broadcast::channel(1024).0,
        })
    }

    pub fn from_sink(sink: CaptureSink) -> Self {
        let (sender, _) = broadcast::channel(1024);
        Self {
            sink,
            store: None,
            sender,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Exchange> {
        self.sender.subscribe()
    }

    pub fn put_body(&self, bytes: &[u8]) -> Option<BlobRef> {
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

    pub fn record(&self, exchange: &Exchange) {
        self.sink.record(exchange);
        if let Some(store) = &self.store {
            if let Err(error) = store.insert(exchange) {
                tracing::warn!(%error, "store exchange failed");
            }
        }
        // No subscribers is fine: capture still lands in the sink.
        let _ = self.sender.send(exchange.clone());
    }
}
