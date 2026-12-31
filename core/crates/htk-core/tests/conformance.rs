//! HAR-derived conformance suite (Phase 0 gate).
//!
//! Each fixture describes a request, a scripted origin response, and what the
//! proxy must relay and capture. Fixtures are HTTP/1.1 only: HTTPS behaviour is
//! covered by `scripts/spike-s1.sh`.

use std::{
    collections::VecDeque,
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig};
use serde::Deserialize;
use serde_json::Value;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[derive(Debug, Deserialize)]
struct Fixture {
    name: String,
    request: Req,
    origin: Origin,
    expect: Expect,
}

#[derive(Debug, Deserialize)]
struct Req {
    method: String,
    path: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    chunked: bool,
}

#[derive(Debug, Deserialize)]
struct Origin {
    status: u16,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    framing: Framing,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Framing {
    #[default]
    ContentLength,
    Chunked,
    Eof,
}

#[derive(Debug, Deserialize)]
struct Expect {
    status: u16,
    #[serde(default)]
    body: String,
    #[serde(default)]
    request_body_bytes: Option<usize>,
    #[serde(default)]
    redacted_headers: Vec<String>,
}

struct ClientResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn har_conformance() {
    init_crypto();
    let proxy = start_proxy().await;

    let mut failures = Vec::new();
    let fixtures = fixtures();
    assert!(
        fixtures.len() >= 25,
        "expected at least 25 fixtures, found {}",
        fixtures.len()
    );

    for fixture in fixtures {
        if let Err(error) = run_case(&fixture, proxy).await {
            failures.push(format!("{}: {error:#}", fixture.name));
        }
    }

    assert!(
        failures.is_empty(),
        "{} fixture(s) failed:\n{}",
        failures.len(),
        failures.join("\n\n")
    );
}

async fn run_case(fixture: &Fixture, proxy: SocketAddr) -> anyhow::Result<()> {
    let (origin_addr, _origin) = start_origin(fixture).await?;
    let response = request_via_proxy(proxy, origin_addr, fixture).await?;

    anyhow::ensure!(
        response.status == fixture.expect.status,
        "status {} != expected {}",
        response.status,
        fixture.expect.status
    );
    anyhow::ensure!(
        response.body == fixture.expect.body.as_bytes(),
        "body {:?} != expected {:?}",
        String::from_utf8_lossy(&response.body),
        fixture.expect.body
    );

    // Every origin header (except framing/connection) must reach the client.
    for (name, value) in &fixture.origin.headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "content-length" | "transfer-encoding" | "connection"
        ) {
            continue;
        }
        anyhow::ensure!(
            response
                .headers
                .iter()
                .any(|(key, seen)| key.eq_ignore_ascii_case(name) && seen == value),
            "response header {name}: {value} missing"
        );
    }

    let url = format!("http://{origin_addr}{}", fixture.request.path);
    let captured = wait_for_capture(proxy, &url).await?;

    anyhow::ensure!(
        captured["method"] == fixture.request.method,
        "captured method mismatch"
    );
    anyhow::ensure!(
        captured["status"] == fixture.expect.status,
        "captured status {} != {}",
        captured["status"],
        fixture.expect.status
    );

    let expected_body_bytes = fixture
        .expect
        .request_body_bytes
        .or_else(|| fixture.request.body.as_ref().map(String::len))
        .unwrap_or(0);
    anyhow::ensure!(
        captured["request_body_bytes"] == expected_body_bytes,
        "captured request_body_bytes {} != {}",
        captured["request_body_bytes"],
        expected_body_bytes
    );

    for header in &fixture.expect.redacted_headers {
        let entry = captured["request_headers"]
            .as_array()
            .and_then(|headers| {
                headers.iter().find(|pair| {
                    pair[0]
                        .as_str()
                        .is_some_and(|k| k.eq_ignore_ascii_case(header))
                })
            })
            .ok_or_else(|| anyhow::anyhow!("header {header} missing from capture"))?;
        let value = entry[1].as_str().unwrap_or_default();
        anyhow::ensure!(
            value.starts_with("<redacted:"),
            "header {header} was not redacted: {value:?}"
        );
    }

    Ok(())
}

async fn start_proxy() -> SocketAddr {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve proxy port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let dir = std::env::temp_dir().join(format!(
        "htk-conformance-{}-{}",
        std::process::id(),
        addr.port()
    ));
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let capture = CaptureBus::open(&dir.join("capture.jsonl")).expect("capture sink");

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(15),
            max_body_bytes: 0,
            pool: std::sync::Arc::new(htk_core::UpstreamPool::default()),
            upstream_tls: None,
            rules: None,
            pause: None,
        })
        .await;
    });

    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return addr;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

/// Drain the request body so the origin can reply after the whole upload has
/// arrived. `head` may already contain body bytes read past the header block.
async fn drain_request_body(stream: &mut TcpStream, head: &[u8]) -> anyhow::Result<()> {
    let split = head
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap_or(head.len());
    let head_text = String::from_utf8_lossy(&head[..split]).to_ascii_lowercase();
    let mut buffered = VecDeque::from(head[(split + 4).min(head.len())..].to_vec());

    if head_text.contains("transfer-encoding: chunked") {
        loop {
            let line = read_test_line(stream, &mut buffered).await?;
            let size = usize::from_str_radix(
                String::from_utf8_lossy(&line)
                    .trim()
                    .split(';')
                    .next()
                    .unwrap_or("")
                    .trim(),
                16,
            )?;
            if size == 0 {
                loop {
                    if read_test_line(stream, &mut buffered).await? == b"\r\n" {
                        break;
                    }
                }
                return Ok(());
            }
            for _ in 0..size {
                read_test_byte(stream, &mut buffered).await?;
            }
            // Trailing CRLF after the chunk data.
            read_test_line(stream, &mut buffered).await?;
        }
    }

    let length = head_text
        .lines()
        .find_map(|line| line.strip_prefix("content-length:"))
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let mut remaining = length.saturating_sub(buffered.len());
    let mut chunk = [0u8; 1024];
    while remaining > 0 {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            anyhow::bail!("origin saw EOF before the request body completed");
        }
        remaining = remaining.saturating_sub(read);
    }
    Ok(())
}

async fn read_test_byte(stream: &mut TcpStream, buffered: &mut VecDeque<u8>) -> anyhow::Result<u8> {
    if let Some(byte) = buffered.pop_front() {
        return Ok(byte);
    }
    let mut one = [0u8; 1];
    let read = stream.read(&mut one).await?;
    anyhow::ensure!(read > 0, "origin saw EOF in the request body");
    Ok(one[0])
}

async fn read_test_line(
    stream: &mut TcpStream,
    buffered: &mut VecDeque<u8>,
) -> anyhow::Result<Vec<u8>> {
    let mut line = Vec::new();
    loop {
        line.push(read_test_byte(stream, buffered).await?);
        if line.ends_with(b"\r\n") {
            return Ok(line);
        }
    }
}

async fn start_origin(
    fixture: &Fixture,
) -> anyhow::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;

    let status = fixture.origin.status;
    let reason = fixture
        .origin
        .reason
        .clone()
        .unwrap_or_else(|| "OK".to_string());
    let headers = fixture.origin.headers.clone();
    let body = fixture.origin.body.clone().into_bytes();
    let framing = fixture.origin.framing;

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let headers = headers.clone();
            let body = body.clone();
            let reason = reason.clone();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut chunk = [0u8; 1024];
                loop {
                    let read = stream.read(&mut chunk).await.unwrap_or(0);
                    if read == 0 {
                        return;
                    }
                    head.extend_from_slice(&chunk[..read]);
                    if head.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }

                let mut response = format!("HTTP/1.1 {status} {reason}\r\n");
                for (name, value) in &headers {
                    response.push_str(&format!("{name}: {value}\r\n"));
                }

                // A real origin consumes the request body before answering; the
                // proxy now streams it, so respond only once it has arrived.
                if let Err(error) = drain_request_body(&mut stream, &head).await {
                    eprintln!("conformance origin failed to read request body: {error}");
                    return;
                }

                match framing {
                    Framing::ContentLength => {
                        response.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
                        let _ = stream.write_all(response.as_bytes()).await;
                        let _ = stream.write_all(&body).await;
                    }
                    Framing::Chunked => {
                        response.push_str("Transfer-Encoding: chunked\r\n\r\n");
                        let _ = stream.write_all(response.as_bytes()).await;
                        for piece in body.chunks(7) {
                            let _ = stream
                                .write_all(format!("{:x}\r\n", piece.len()).as_bytes())
                                .await;
                            let _ = stream.write_all(piece).await;
                            let _ = stream.write_all(b"\r\n").await;
                        }
                        let _ = stream.write_all(b"0\r\n\r\n").await;
                    }
                    Framing::Eof => {
                        response.push_str("\r\n");
                        let _ = stream.write_all(response.as_bytes()).await;
                        let _ = stream.write_all(&body).await;
                    }
                }
                let _ = stream.shutdown().await;
            });
        }
    });

    Ok((addr, handle))
}

async fn request_via_proxy(
    proxy: SocketAddr,
    origin: SocketAddr,
    fixture: &Fixture,
) -> anyhow::Result<ClientResponse> {
    let mut stream = TcpStream::connect(proxy).await?;
    let url = format!("http://{origin}{}", fixture.request.path);
    // The harness reads to EOF, so it must not be offered keep-alive.
    let mut request = format!(
        "{} {} HTTP/1.1\r\nHost: {origin}\r\nConnection: close\r\n",
        fixture.request.method, url
    );
    for (name, value) in &fixture.request.headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }

    match &fixture.request.body {
        Some(body) if fixture.request.chunked => {
            request.push_str("Transfer-Encoding: chunked\r\n\r\n");
            stream.write_all(request.as_bytes()).await?;
            for piece in body.as_bytes().chunks(5) {
                stream
                    .write_all(format!("{:x}\r\n", piece.len()).as_bytes())
                    .await?;
                stream.write_all(piece).await?;
                stream.write_all(b"\r\n").await?;
            }
            stream.write_all(b"0\r\n\r\n").await?;
        }
        Some(body) => {
            request.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
            stream.write_all(request.as_bytes()).await?;
            stream.write_all(body.as_bytes()).await?;
        }
        None => {
            request.push_str("\r\n");
            stream.write_all(request.as_bytes()).await?;
        }
    }
    stream.flush().await?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await?;
    parse_response(&raw, fixture.request.method.eq_ignore_ascii_case("HEAD"))
}

fn parse_response(raw: &[u8], head_only: bool) -> anyhow::Result<ClientResponse> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| anyhow::anyhow!("response has no header terminator"))?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| anyhow::anyhow!("empty response"))?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| anyhow::anyhow!("malformed status line"))?
        .parse::<u16>()?;
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .collect();

    let rest = &raw[split + 4..];
    let chunked = headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("transfer-encoding")
            && value.to_ascii_lowercase().contains("chunked")
    });
    let content_length = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.parse::<usize>().ok());

    let body = if head_only {
        Vec::new()
    } else if chunked {
        decode_chunked(rest)?
    } else if let Some(length) = content_length {
        rest[..length.min(rest.len())].to_vec()
    } else {
        rest.to_vec()
    };

    Ok(ClientResponse {
        status,
        headers,
        body,
    })
}

fn decode_chunked(raw: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut body = Vec::new();
    let mut cursor = 0usize;
    loop {
        let line_end = raw[cursor..]
            .windows(2)
            .position(|window| window == b"\r\n")
            .ok_or_else(|| anyhow::anyhow!("chunked: missing size line"))?
            + cursor;
        let size_text = std::str::from_utf8(&raw[cursor..line_end])?;
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)?;
        cursor = line_end + 2;
        if size == 0 {
            break;
        }
        anyhow::ensure!(cursor + size <= raw.len(), "chunked: short chunk");
        body.extend_from_slice(&raw[cursor..cursor + size]);
        cursor += size + 2;
    }
    Ok(body)
}

async fn wait_for_capture(proxy: SocketAddr, url: &str) -> anyhow::Result<Value> {
    let path = capture_path(proxy);
    for _ in 0..250 {
        if let Ok(text) = fs::read_to_string(&path) {
            for line in text.lines() {
                if let Ok(value) = serde_json::from_str::<Value>(line) {
                    if value["url"].as_str() == Some(url) {
                        return Ok(value);
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    anyhow::bail!("no capture record for {url}")
}

fn capture_path(proxy: SocketAddr) -> PathBuf {
    std::env::temp_dir()
        .join(format!(
            "htk-conformance-{}-{}",
            std::process::id(),
            proxy.port()
        ))
        .join("capture.jsonl")
}

fn fixtures() -> Vec<Fixture> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/har");
    let mut paths: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap_or_else(|error| panic!("read {}: {error}", dir.display()))
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();

    paths
        .iter()
        .map(|path| {
            let text = fs::read_to_string(path)
                .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            serde_json::from_str(&text)
                .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
        })
        .collect()
}
