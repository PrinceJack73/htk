//! Phase 1 daemon slice: gRPC over TCP with bearer auth, streaming capture
//! events, plus a `htk tail` client that proves the contract.
//!
//! UDS transport and real session control land next; this is the vertical
//! slice that makes the protobuf contract executable.

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use anyhow::{bail, Context, Result};
use htk_core::{CaptureBus, Exchange, ProxyConfig};
use htk_proto::v1::{
    capture_event,
    capture_service_client::CaptureServiceClient,
    capture_service_server::{CaptureService, CaptureServiceServer},
    BlobChunk, CaptureEvent, CaptureStats, ExchangeCompleted, ExchangeHeaders, ExchangeStarted,
    ExportSessionRequest, ExportSessionResponse, Filter, GetBlobRangeRequest,
    Header as ProtoHeader, ReplayExchangeRequest, Session, SessionState, StartSessionRequest,
    StopSessionRequest, StreamEventsRequest, Timing, UpdateFilterRequest,
};
use tokio::net::TcpStream;
use tokio_stream::{Stream, StreamExt};
use tonic::{transport::Server, Request, Response, Status};

const SESSION_ID: &str = "sess_local";

pub struct DaemonConfig {
    pub grpc: SocketAddr,
    pub proxy: SocketAddr,
    pub ca_dir: PathBuf,
    pub capture: PathBuf,
    pub token_file: PathBuf,
}

pub async fn run(config: DaemonConfig) -> Result<()> {
    let token = load_or_create_token(&config.token_file)?;
    let capture = CaptureBus::open(&config.capture)?;

    let ca = Arc::new(htk_core::Ca::create(&config.ca_dir)?);
    let proxy_config = ProxyConfig {
        listen: config.proxy,
        ca,
        capture: capture.clone(),
        timeout: Duration::from_secs(120),
    };
    tokio::spawn(async move {
        if let Err(error) = htk_core::run(proxy_config).await {
            eprintln!("proxy stopped: {error:#}");
        }
    });

    wait_for_listener(config.proxy).await?;

    println!("HTK2 daemon");
    println!("  proxy:    http://{}", config.proxy);
    println!("  gRPC:     http://{}", config.grpc);
    println!("  CA:       {}", config.ca_dir.join("ca.pem").display());
    println!("  capture:  {}", config.capture.display());
    println!("  token:    {}", config.token_file.display());
    println!();
    println!("Stream events with:");
    println!(
        "  htk tail --grpc {} --token-file {}",
        config.grpc,
        config.token_file.display()
    );

    let daemon = Daemon {
        capture,
        token: Arc::new(token),
        session_id: SESSION_ID.to_string(),
        sequence: Arc::new(AtomicU64::new(0)),
    };

    Server::builder()
        .add_service(CaptureServiceServer::new(daemon))
        .serve(config.grpc)
        .await
        .context("serve gRPC")
}

async fn wait_for_listener(addr: SocketAddr) -> Result<()> {
    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    bail!("proxy did not start on {addr}")
}

struct Daemon {
    capture: CaptureBus,
    token: Arc<String>,
    session_id: String,
    sequence: Arc<AtomicU64>,
}

#[allow(clippy::result_large_err)] // tonic::Status is the contract's error type
fn authorize<T>(request: &Request<T>, token: &str) -> Result<(), Status> {
    let presented = request
        .metadata()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if presented != format!("Bearer {token}") {
        return Err(Status::unauthenticated("missing or invalid bearer token"));
    }
    Ok(())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn started_at_ms(exchange: &Exchange) -> i64 {
    chrono::DateTime::parse_from_rfc3339(&exchange.started_at)
        .map(|value| value.timestamp_millis())
        .unwrap_or(0)
}

fn started_event(exchange: &Exchange, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Started(ExchangeStarted {
            exchange_id: exchange.id.clone(),
            started_at_unix_ms: started_at_ms(exchange),
            method: exchange.method.clone(),
            url: exchange.url.clone(),
            http_version: "HTTP/1.1".to_string(),
            tls: exchange.tls,
            client_address: exchange.client.clone(),
            parent_exchange_id: String::new(),
        })),
    }
}

fn headers_event(exchange: &Exchange, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    let convert = |headers: &[(String, String)]| {
        headers
            .iter()
            .map(|(name, value)| ProtoHeader {
                name: name.clone(),
                value: value.clone(),
                sensitive: value.starts_with("<redacted:"),
            })
            .collect::<Vec<_>>()
    };
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Headers(ExchangeHeaders {
            request_headers: convert(&exchange.request_headers),
            response_headers: convert(&exchange.response_headers),
            status_code: exchange.status as u32,
        })),
    }
}

fn completed_event(exchange: &Exchange, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Completed(ExchangeCompleted {
            exchange_id: exchange.id.clone(),
            ended_at_unix_ms: started_at_ms(exchange) + exchange.duration_ms as i64,
            status_code: exchange.status as u32,
            response_body_bytes: exchange.response_body_bytes as u64,
            timing: Some(Timing {
                ttfb_ms: exchange.duration_ms.min(u32::MAX as u64) as u32,
                ..Default::default()
            }),
        })),
    }
}

fn stats_event(dropped: u64, session: &str, sequence: &AtomicU64) -> CaptureEvent {
    CaptureEvent {
        session_id: session.to_string(),
        sequence: sequence.fetch_add(1, Ordering::Relaxed),
        event: Some(capture_event::Event::Stats(CaptureStats {
            total_requests: 0,
            total_bytes: 0,
            active_connections: 0,
            dropped_events: dropped.min(u32::MAX as u64) as u32,
        })),
    }
}

#[tonic::async_trait]
impl CaptureService for Daemon {
    type StreamEventsStream =
        Pin<Box<dyn Stream<Item = Result<CaptureEvent, Status>> + Send + 'static>>;

    async fn start_session(
        &self,
        request: Request<StartSessionRequest>,
    ) -> Result<Response<Session>, Status> {
        authorize(&request, &self.token)?;
        let name = request.into_inner().name;
        Ok(Response::new(Session {
            id: self.session_id.clone(),
            name,
            started_at_unix_ms: now_ms(),
            ended_at_unix_ms: 0,
            state: SessionState::Recording as i32,
            request_count: 0,
            bytes_captured: 0,
            capture_file: String::new(),
        }))
    }

    async fn stop_session(
        &self,
        request: Request<StopSessionRequest>,
    ) -> Result<Response<Session>, Status> {
        authorize(&request, &self.token)?;
        let id = request.into_inner().session_id;
        Ok(Response::new(Session {
            id,
            name: String::new(),
            started_at_unix_ms: 0,
            ended_at_unix_ms: now_ms(),
            state: SessionState::Closed as i32,
            request_count: 0,
            bytes_captured: 0,
            capture_file: String::new(),
        }))
    }

    async fn stream_events(
        &self,
        request: Request<StreamEventsRequest>,
    ) -> Result<Response<Self::StreamEventsStream>, Status> {
        authorize(&request, &self.token)?;
        let mut receiver = self.capture.subscribe();
        let session = self.session_id.clone();
        let sequence = Arc::clone(&self.sequence);

        let stream = async_stream::stream! {
            loop {
                match receiver.recv().await {
                    Ok(exchange) => {
                        yield Ok(started_event(&exchange, &session, &sequence));
                        yield Ok(headers_event(&exchange, &session, &sequence));
                        yield Ok(completed_event(&exchange, &session, &sequence));
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        yield Ok(stats_event(skipped, &session, &sequence));
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        };

        Ok(Response::new(Box::pin(stream)))
    }

    async fn get_blob_range(
        &self,
        request: Request<GetBlobRangeRequest>,
    ) -> Result<Response<BlobChunk>, Status> {
        authorize(&request, &self.token)?;
        Err(Status::unimplemented(
            "blob store lands with the storage slice",
        ))
    }

    async fn update_filter(
        &self,
        request: Request<UpdateFilterRequest>,
    ) -> Result<Response<Filter>, Status> {
        authorize(&request, &self.token)?;
        Ok(Response::new(Filter::default()))
    }

    async fn replay_exchange(
        &self,
        request: Request<ReplayExchangeRequest>,
    ) -> Result<Response<ExchangeStarted>, Status> {
        authorize(&request, &self.token)?;
        Err(Status::unimplemented("replay lands after the rules slice"))
    }

    async fn export_session(
        &self,
        request: Request<ExportSessionRequest>,
    ) -> Result<Response<ExportSessionResponse>, Status> {
        authorize(&request, &self.token)?;
        Err(Status::unimplemented("export lands with the HAR writer"))
    }
}

/// `htk tail` — stream capture events for the daemon.
pub async fn tail(grpc: SocketAddr, token_file: &Path) -> Result<()> {
    let token = load_or_create_token(token_file)?;
    let mut client = CaptureServiceClient::connect(format!("http://{grpc}")).await?;

    let mut start = Request::new(StartSessionRequest {
        name: "tail".to_string(),
        retention: None,
    });
    start.metadata_mut().insert(
        "authorization",
        tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
            .context("token metadata")?,
    );
    let session = client.start_session(start).await?.into_inner();
    println!("attached to {} ({})", session.id, session.name);

    let mut request = Request::new(StreamEventsRequest {
        session_id: session.id.clone(),
        from_sequence: 0,
        filter: None,
    });
    request.metadata_mut().insert(
        "authorization",
        tonic::metadata::MetadataValue::try_from(format!("Bearer {token}"))
            .context("token metadata")?,
    );

    let mut stream = client.stream_events(request).await?.into_inner();
    let mut pending: HashMap<String, (String, String)> = HashMap::new();

    while let Some(event) = stream.next().await {
        let event = event?;
        match event.event {
            Some(capture_event::Event::Started(started)) => {
                println!("→ {} {}", started.method, started.url);
                pending.insert(started.exchange_id, (started.method, started.url));
            }
            Some(capture_event::Event::Headers(headers)) => {
                println!(
                    "  {} request headers, {} response headers, status {}",
                    headers.request_headers.len(),
                    headers.response_headers.len(),
                    headers.status_code
                );
            }
            Some(capture_event::Event::Completed(completed)) => {
                let (method, url) = pending
                    .remove(&completed.exchange_id)
                    .unwrap_or_else(|| ("?".to_string(), String::new()));
                let elapsed = completed
                    .timing
                    .as_ref()
                    .map(|timing| timing.ttfb_ms)
                    .unwrap_or(0);
                println!(
                    "← {} {} {} ({} ms, {} B)",
                    completed.status_code, method, url, elapsed, completed.response_body_bytes
                );
            }
            Some(capture_event::Event::Stats(stats)) => {
                eprintln!("! dropped {} events (backpressure)", stats.dropped_events);
            }
            _ => {}
        }
    }

    Ok(())
}

fn load_or_create_token(path: &Path) -> Result<String> {
    if let Ok(existing) = std::fs::read_to_string(path) {
        let token = existing.trim();
        if !token.is_empty() {
            return Ok(token.to_string());
        }
    }

    use std::io::Read;
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .context("open /dev/urandom")?
        .read_exact(&mut bytes)
        .context("read token entropy")?;
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, &token)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(token)
}
