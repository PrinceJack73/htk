//! Upstream connection pooling and framed response reading.
//!
//! The Phase 0 proxy forced `Connection: close` in both directions, so every
//! exchange paid for a TCP + TLS handshake on each side. Keep-alive needs two
//! things: a pool of idle upstream connections, and response framing that
//! knows where a body ends (Content-Length, chunked, or close-delimited).

use std::{
    collections::{HashMap, VecDeque},
    io,
    pin::Pin,
    sync::Mutex,
    task::{Context, Poll},
    time::{Duration, Instant},
};

use bytes::Bytes;
use h2::client::SendRequest;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf},
    net::TcpStream,
};
use tokio_rustls::client::TlsStream;

use crate::h3_upstream::H3Pool;

/// Idle pooled connections older than this are discarded.
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Per-origin cap; browsers open ~6 connections per host, this covers a few
/// tabs without unbounded growth.
const MAX_PER_KEY: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UpstreamKey {
    pub tls: bool,
    pub host: String,
    pub port: u16,
}

pub enum Upstream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for Upstream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Upstream::Plain(stream) => Pin::new(stream).poll_read(cx, buf),
            Upstream::Tls(stream) => Pin::new(stream.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Upstream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Upstream::Plain(stream) => Pin::new(stream).poll_write(cx, buf),
            Upstream::Tls(stream) => Pin::new(stream.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Upstream::Plain(stream) => Pin::new(stream).poll_flush(cx),
            Upstream::Tls(stream) => Pin::new(stream.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Upstream::Plain(stream) => Pin::new(stream).poll_shutdown(cx),
            Upstream::Tls(stream) => Pin::new(stream.as_mut()).poll_shutdown(cx),
        }
    }
}

struct Pooled {
    stream: Upstream,
    idle_since: Instant,
}

#[derive(Default)]
pub struct UpstreamPool {
    connections: Mutex<HashMap<UpstreamKey, Vec<Pooled>>>,
    /// One HTTP/2 sender per origin. Clones share the multiplexed connection;
    /// the driver task is spawned when the connection is negotiated.
    h2: Mutex<HashMap<UpstreamKey, SendRequest<Bytes>>>,
    /// QUIC endpoints, pooled h3 connections and the Alt-Svc cache. One set is
    /// shared process-wide through this pool.
    h3: H3Pool,
}

impl UpstreamPool {
    pub fn take(&self, key: &UpstreamKey) -> Option<Upstream> {
        let mut connections = self.connections.lock().expect("pool mutex");
        let entries = connections.get_mut(key)?;
        while let Some(pooled) = entries.pop() {
            if pooled.idle_since.elapsed() <= IDLE_TIMEOUT {
                return Some(pooled.stream);
            }
        }
        None
    }

    /// A clone of the origin's HTTP/2 sender, if a connection is pooled.
    pub fn h2(&self, key: &UpstreamKey) -> Option<SendRequest<Bytes>> {
        self.h2.lock().expect("pool mutex").get(key).cloned()
    }

    pub fn put_h2(&self, key: UpstreamKey, sender: SendRequest<Bytes>) {
        self.h2.lock().expect("pool mutex").insert(key, sender);
    }

    pub fn evict_h2(&self, key: &UpstreamKey) {
        self.h2.lock().expect("pool mutex").remove(key);
    }

    /// Shared HTTP/3 transport and Alt-Svc cache.
    pub fn h3(&self) -> &H3Pool {
        &self.h3
    }

    pub fn put(&self, key: UpstreamKey, stream: Upstream) {
        let mut connections = self.connections.lock().expect("pool mutex");
        let entries = connections.entry(key).or_default();
        if entries.len() >= MAX_PER_KEY {
            entries.remove(0);
        }
        entries.push(Pooled {
            stream,
            idle_since: Instant::now(),
        });
    }
}

/// Reads from an upstream that may already have buffered bytes (the leftover
/// returned by `read_head`). Keeps framing explicit so a connection can be
/// reused after the body ends.
pub struct FramedReader<U> {
    inner: U,
    buffered: VecDeque<u8>,
}

impl<U: AsyncRead + Unpin> FramedReader<U> {
    pub fn new(inner: U, leftover: Vec<u8>) -> Self {
        Self {
            inner,
            buffered: VecDeque::from(leftover),
        }
    }

    /// The wrapped stream, for returning a reusable connection to the pool.
    pub fn into_inner(self) -> U {
        self.inner
    }

    async fn read_byte(&mut self) -> io::Result<u8> {
        if let Some(byte) = self.buffered.pop_front() {
            return Ok(byte);
        }
        let mut byte = [0u8; 1];
        let read = self.inner.read(&mut byte).await?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "upstream closed mid-body",
            ));
        }
        Ok(byte[0])
    }

    /// One CRLF-terminated line, including the CRLF.
    pub async fn read_line(&mut self) -> io::Result<Vec<u8>> {
        let mut line = Vec::new();
        loop {
            let byte = self.read_byte().await?;
            line.push(byte);
            if line.ends_with(b"\r\n") {
                return Ok(line);
            }
            if line.len() > 8 * 1024 {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
            }
        }
    }

    /// Exactly `count` bytes (used for chunk data plus its trailing CRLF).
    pub async fn read_exact_vec(&mut self, count: usize) -> io::Result<Vec<u8>> {
        let mut out = Vec::with_capacity(count);
        while out.len() < count {
            if let Some(byte) = self.buffered.pop_front() {
                out.push(byte);
                continue;
            }
            let remaining = count - out.len();
            let mut chunk = vec![0u8; remaining.min(16 * 1024)];
            let read = self.inner.read(&mut chunk).await?;
            if read == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "upstream closed mid-body",
                ));
            }
            out.extend_from_slice(&chunk[..read]);
        }
        Ok(out)
    }

    /// Whatever is available right now (buffered bytes, else a single read),
    /// capped at `count`; `Ok(empty)` means EOF. Used by streaming bodies that
    /// must not wait for a full chunk to arrive.
    pub async fn read_some(&mut self, count: usize) -> io::Result<Vec<u8>> {
        if count == 0 {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(count.min(16 * 1024));
        while out.len() < count {
            let Some(byte) = self.buffered.pop_front() else {
                break;
            };
            out.push(byte);
        }
        if !out.is_empty() {
            return Ok(out);
        }
        let mut chunk = vec![0u8; count.min(16 * 1024)];
        let read = self.inner.read(&mut chunk).await?;
        if read == 0 {
            return Ok(Vec::new());
        }
        out.extend_from_slice(&chunk[..read]);
        Ok(out)
    }

    /// Up to `count` bytes; `Ok(empty)` means EOF.
    pub async fn read_upto(&mut self, count: usize) -> io::Result<Vec<u8>> {
        let mut out = Vec::with_capacity(count.min(16 * 1024));
        while out.len() < count {
            if let Some(byte) = self.buffered.pop_front() {
                out.push(byte);
                if out.len() == count {
                    break;
                }
                continue;
            }
            let mut chunk = vec![0u8; (count - out.len()).min(16 * 1024)];
            let read = self.inner.read(&mut chunk).await?;
            if read == 0 {
                break;
            }
            out.extend_from_slice(&chunk[..read]);
        }
        Ok(out)
    }
}
