//! Local-origin benchmark harness (Phase 0 baseline).
//!
//! Measures the proxy against a direct connection-per-request baseline. Both
//! paths open a new TCP connection per request, because the Phase 0 proxy does
//! not implement keep-alive yet; that keeps the comparison honest.

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{bail, Context, Result};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinSet,
};

use crate::{
    ca::Ca,
    capture::CaptureBus,
    proxy::{self, ProxyConfig},
};

#[derive(Debug, Clone, Copy)]
pub struct BenchConfig {
    pub requests: usize,
    pub concurrency: usize,
    pub payload_bytes: usize,
    pub warmup: usize,
    /// Artificial origin latency, to model a real network RTT.
    pub origin_delay_ms: u64,
}

impl Default for BenchConfig {
    fn default() -> Self {
        Self {
            requests: 1_000,
            concurrency: 16,
            payload_bytes: 1024,
            warmup: 100,
            origin_delay_ms: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Stats {
    pub requests: usize,
    pub errors: usize,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub mean_ms: f64,
    pub throughput_rps: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct BenchReport {
    pub config: BenchConfig,
    pub direct: Stats,
    pub proxied: Stats,
}

impl BenchReport {
    pub fn overhead_p50_pct(&self) -> f64 {
        if self.direct.p50_ms <= 0.0 {
            return 0.0;
        }
        (self.proxied.p50_ms / self.direct.p50_ms - 1.0) * 100.0
    }

    pub fn overhead_p95_pct(&self) -> f64 {
        if self.direct.p95_ms <= 0.0 {
            return 0.0;
        }
        (self.proxied.p95_ms / self.direct.p95_ms - 1.0) * 100.0
    }
}

pub async fn run(config: BenchConfig) -> Result<BenchReport> {
    if config.requests == 0 || config.concurrency == 0 {
        bail!("requests and concurrency must be greater than zero");
    }

    let payload = vec![b'x'; config.payload_bytes];
    let (origin_addr, _origin) = start_origin(payload.clone(), config.origin_delay_ms).await?;
    let proxy_addr = start_proxy().await?;

    let host = origin_addr.to_string();
    let direct_target = "/bench".to_string();
    let proxied_target = format!("http://{origin_addr}/bench");

    // Warm caches, TLS providers and allocator on both paths.
    if config.warmup > 0 {
        let warm = config.warmup.clamp(1, 500);
        let concurrency = config.concurrency.min(warm);
        phase(
            warm,
            concurrency,
            origin_addr,
            &host,
            &direct_target,
            payload.len(),
        )
        .await;
        phase(
            warm,
            concurrency,
            proxy_addr,
            &host,
            &proxied_target,
            payload.len(),
        )
        .await;
    }

    let direct = phase(
        config.requests,
        config.concurrency,
        origin_addr,
        &host,
        &direct_target,
        payload.len(),
    )
    .await;

    let proxied = phase(
        config.requests,
        config.concurrency,
        proxy_addr,
        &host,
        &proxied_target,
        payload.len(),
    )
    .await;

    Ok(BenchReport {
        config,
        direct,
        proxied,
    })
}

async fn start_origin(
    payload: Vec<u8>,
    delay_ms: u64,
) -> Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .context("bind bench origin")?;
    let addr = listener.local_addr()?;

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let payload = payload.clone();
            tokio::spawn(async move {
                let mut head = Vec::with_capacity(1024);
                let mut chunk = [0u8; 1024];
                loop {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    head.extend_from_slice(&chunk[..n]);
                    if head.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }

                if delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }

                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.write_all(&payload).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    Ok((addr, handle))
}

async fn start_proxy() -> Result<SocketAddr> {
    // Reserve a port, then let the proxy bind it.
    let probe = std::net::TcpListener::bind("127.0.0.1:0").context("reserve proxy port")?;
    let addr = probe.local_addr()?;
    drop(probe);

    let dir =
        std::env::temp_dir().join(format!("htk-bench-{}-{}", std::process::id(), addr.port()));
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca"))?);
    let capture = CaptureBus::open(&dir.join("capture.jsonl"))?;

    tokio::spawn(async move {
        let _ = proxy::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(30),
            max_body_bytes: 0,
            pool: std::sync::Arc::new(crate::upstream::UpstreamPool::default()),
            upstream_tls: None,
            rules: None,
            pause: None,
        })
        .await;
    });

    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return Ok(addr);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    bail!("proxy did not start on {addr}")
}

async fn phase(
    requests: usize,
    concurrency: usize,
    connect_to: SocketAddr,
    host: &str,
    target: &str,
    expected_body: usize,
) -> Stats {
    let started = Instant::now();
    let mut set: JoinSet<(Vec<f64>, usize)> = JoinSet::new();

    let per_worker = requests / concurrency;
    let remainder = requests % concurrency;

    for worker in 0..concurrency {
        let count = per_worker + usize::from(worker < remainder);
        let host = host.to_string();
        let target = target.to_string();
        set.spawn(async move {
            let mut latencies = Vec::with_capacity(count);
            let mut errors = 0usize;
            for _ in 0..count {
                match one_request(connect_to, &host, &target, expected_body).await {
                    Ok(elapsed) => latencies.push(elapsed.as_secs_f64() * 1000.0),
                    Err(_) => errors += 1,
                }
            }
            (latencies, errors)
        });
    }

    let mut latencies = Vec::with_capacity(requests);
    let mut errors = 0usize;
    while let Some(result) = set.join_next().await {
        match result {
            Ok((mut values, errs)) => {
                latencies.append(&mut values);
                errors += errs;
            }
            Err(_) => errors += 1,
        }
    }

    let wall = started.elapsed().as_secs_f64();
    latencies.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

    let percentile = |p: f64| -> f64 {
        if latencies.is_empty() {
            return 0.0;
        }
        let index = ((latencies.len() - 1) as f64 * p).round() as usize;
        latencies[index]
    };
    let mean = if latencies.is_empty() {
        0.0
    } else {
        latencies.iter().sum::<f64>() / latencies.len() as f64
    };

    Stats {
        requests,
        errors,
        p50_ms: percentile(0.50),
        p95_ms: percentile(0.95),
        p99_ms: percentile(0.99),
        mean_ms: mean,
        throughput_rps: if wall > 0.0 {
            requests as f64 / wall
        } else {
            0.0
        },
    }
}

async fn one_request(
    connect_to: SocketAddr,
    host: &str,
    target: &str,
    expected_body: usize,
) -> Result<Duration> {
    let started = Instant::now();
    let mut stream = TcpStream::connect(connect_to).await?;
    let request = format!("GET {target} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await?;

    let mut response = Vec::with_capacity(expected_body + 256);
    stream.read_to_end(&mut response).await?;
    let elapsed = started.elapsed();

    if !response.starts_with(b"HTTP/1.1 200") && !response.starts_with(b"HTTP/1.0 200") {
        bail!(
            "unexpected response: {:?}",
            String::from_utf8_lossy(&response[..response.len().min(64)])
        );
    }
    if response.len() < expected_body {
        bail!("short body: {} bytes", response.len());
    }
    Ok(elapsed)
}
