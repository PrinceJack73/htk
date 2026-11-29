//! Request-body streaming: normal traffic relays the body to the origin as it
//! arrives, teeing only a bounded copy for capture. Rules that need the body
//! still take the buffered path (covered by `tests/rules.rs` and
//! `tests/pause.rs`).

use std::{
    net::SocketAddr,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use base64::Engine;
use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, UpstreamPool};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

const MAX_BODY: usize = 1024;

#[derive(Debug, Clone, Default)]
struct Seen {
    head: String,
    body_len: usize,
    trailers: Vec<(String, String)>,
}

#[tokio::test]
async fn h1_client_streams_large_content_length_upload() {
    init_crypto();
    let dir = temp_dir("stream-h1-length");
    let (origin_addr, seen) = start_h1_origin().await;
    let (proxy_addr, _capture) = start_proxy(&dir, None, None, MAX_BODY).await;

    const LEN: usize = 8 * 1024 * 1024;
    let request = format!(
        "POST http://127.0.0.1:{}/upload HTTP/1.1\r\nHost: 127.0.0.1\r\n\
         Content-Length: {LEN}\r\nConnection: close\r\n\r\n",
        origin_addr.port()
    );
    let response = upload(&proxy_addr, request, b'x', LEN).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.body_len, LEN, "origin did not receive the full body");
    assert!(
        seen.head
            .to_ascii_lowercase()
            .contains(&format!("content-length: {LEN}")),
        "streamed body should stay length-framed:\n{}",
        seen.head
    );

    // The tee stops at the cap, but the length still reflects the whole body.
    let exchange = wait_for_exchange(dir.join("store"), "/upload").await;
    assert_eq!(exchange.request_body_bytes, LEN);
    assert!(
        exchange.request_body.is_none(),
        "a body over max_body_bytes must not be stored"
    );
}

#[tokio::test]
async fn h1_client_streams_chunked_upload_with_trailers() {
    init_crypto();
    let dir = temp_dir("stream-h1-chunked");
    let (origin_addr, seen) = start_h1_origin().await;
    let (proxy_addr, _capture) = start_proxy(&dir, None, None, MAX_BODY).await;

    const CHUNK: usize = 16 * 1024;
    const CHUNKS: usize = 128;
    const TOTAL: usize = CHUNK * CHUNKS;

    let mut client = TcpStream::connect(proxy_addr).await.expect("proxy connect");
    let head = format!(
        "POST http://127.0.0.1:{}/chunked HTTP/1.1\r\nHost: 127.0.0.1\r\n\
         Transfer-Encoding: chunked\r\nTrailer: X-Checksum\r\n\
         Connection: close\r\n\r\n",
        origin_addr.port()
    );
    client.write_all(head.as_bytes()).await.expect("head");

    let chunk = vec![b'z'; CHUNK];
    for _ in 0..CHUNKS {
        client
            .write_all(format!("{CHUNK:x}\r\n").as_bytes())
            .await
            .expect("chunk size");
        client.write_all(&chunk).await.expect("chunk data");
        client.write_all(b"\r\n").await.expect("chunk end");
    }
    client
        .write_all(b"0\r\nX-Checksum: abc123\r\n\r\n")
        .await
        .expect("trailers");
    client.flush().await.expect("flush");

    let mut response = Vec::new();
    client
        .read_to_end(&mut response)
        .await
        .expect("read response");
    assert!(
        String::from_utf8_lossy(&response).starts_with("HTTP/1.1 200"),
        "{}",
        String::from_utf8_lossy(&response)
    );

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.body_len, TOTAL);
    assert!(
        seen.head
            .to_ascii_lowercase()
            .contains("transfer-encoding: chunked"),
        "chunked upload should stay chunked upstream:\n{}",
        seen.head
    );
    assert_eq!(
        seen.trailers,
        [("X-Checksum".to_string(), "abc123".to_string())]
    );

    let exchange = wait_for_exchange(dir.join("store"), "/chunked").await;
    assert_eq!(exchange.request_body_bytes, TOTAL);
    assert!(exchange.request_body.is_none());
}

#[tokio::test]
async fn h1_client_streams_large_upload_to_h2_origin() {
    init_crypto();
    let dir = temp_dir("stream-h1-to-h2");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let (origin_addr, seen) = start_h2_origin(Arc::clone(&origin_ca)).await;
    let upstream_tls = trust_origin(&origin_ca);
    let (proxy_addr, _capture) = start_proxy(&dir, None, Some(upstream_tls), MAX_BODY).await;

    const LEN: usize = 4 * 1024 * 1024;
    let request = format!(
        "POST https://localhost:{}/upload HTTP/1.1\r\nHost: localhost\r\n\
         Content-Length: {LEN}\r\nConnection: close\r\n\r\n",
        origin_addr.port()
    );
    let response = upload(&proxy_addr, request, b'h', LEN).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    assert_eq!(
        seen.lock().expect("seen").len,
        LEN,
        "h2 origin did not receive the full streamed body"
    );
    let exchange = wait_for_exchange(dir.join("store"), "/upload").await;
    assert_eq!(exchange.request_body_bytes, LEN);
    assert!(exchange.request_body.is_none());
    assert_eq!(exchange.protocol, "h2");
}

#[tokio::test]
async fn body_rewrite_rule_still_buffers_and_rewrites() {
    init_crypto();
    let dir = temp_dir("stream-rewrite");
    let (origin_addr, seen) = start_h1_origin().await;

    let rules = htk_core::RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            r#"{"rules":[{"name":"rewrite","path_contains":"/upload",
                 "request_body":"replacement"}]}"#,
        )
        .expect("save rules");
    let (proxy_addr, _capture) = start_proxy(&dir, Some(Arc::new(rules)), None, MAX_BODY).await;

    let request = format!(
        "POST http://127.0.0.1:{}/upload HTTP/1.1\r\nHost: 127.0.0.1\r\n\
         Content-Length: 13\r\nConnection: close\r\n\r\noriginal body",
        origin_addr.port()
    );
    let response = upload(&proxy_addr, request, b'x', 0).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.body_len, b"replacement".len());
    assert!(
        seen.head
            .to_ascii_lowercase()
            .contains("content-length: 11"),
        "replacement is re-framed with an exact length:\n{}",
        seen.head
    );

    let exchange = wait_for_exchange(dir.join("store"), "/upload").await;
    assert_eq!(exchange.request_body_bytes, 11);
    assert!(exchange.request_body.is_some());
}

/// A captured body is readable through the capture bus as soon as the live
/// exchange event arrives, even if the body writer has not committed it yet:
/// `get_blob_range` waits for the in-flight body. This is the UI/gRPC path.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn captured_bodies_are_fetchable_immediately() {
    init_crypto();
    let dir = temp_dir("stream-body-fetch");
    let (origin_addr, _seen) = start_h1_origin().await;
    const LIMIT: usize = 1024 * 1024;
    let (proxy_addr, capture) = start_proxy(&dir, None, None, LIMIT).await;
    let mut events = capture.subscribe();

    const LEN: usize = 512 * 1024;
    let request = format!(
        "POST http://127.0.0.1:{}/fetch HTTP/1.1\r\nHost: 127.0.0.1\r\n\
         Content-Length: {LEN}\r\nConnection: close\r\n\r\n",
        origin_addr.port()
    );
    let upload = tokio::spawn(async move { upload(&proxy_addr, request, b'u', LEN).await });

    let exchange = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await {
                Ok(exchange) if exchange.url.ends_with("/fetch") => return exchange,
                Ok(_) => {}
                Err(error) => panic!("capture event stream failed: {error}"),
            }
        }
    })
    .await
    .expect("exchange event");
    assert_eq!(exchange.request_body_bytes, LEN);

    let request_body = exchange.request_body.expect("request body ref");
    assert_eq!(request_body.size, LEN as u64);
    let fetched = capture
        .get_blob_range(&request_body.id, 0, request_body.size)
        .expect("request body readable");
    assert_eq!(fetched.len(), LEN);
    assert!(fetched.iter().all(|byte| *byte == b'u'));

    let response_body = exchange.response_body.expect("response body ref");
    assert_eq!(
        capture.get_blob_range(&response_body.id, 0, response_body.size),
        Some(b"ok".to_vec())
    );

    let response = upload.await.expect("upload task");
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
}

/// Write `request` then `len` copies of `byte`, and read the response to EOF.
async fn upload(proxy: &SocketAddr, request: String, byte: u8, len: usize) -> String {
    let mut client = TcpStream::connect(proxy).await.expect("proxy connect");
    client
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    let chunk = vec![byte; 64 * 1024];
    let mut sent = 0;
    while sent < len {
        let take = (len - sent).min(chunk.len());
        client.write_all(&chunk[..take]).await.expect("write body");
        sent += take;
    }
    client.flush().await.expect("flush");

    let mut response = Vec::new();
    client
        .read_to_end(&mut response)
        .await
        .expect("read response");
    String::from_utf8_lossy(&response).into_owned()
}

async fn start_h1_origin() -> (SocketAddr, Arc<Mutex<Seen>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let seen = Arc::new(Mutex::new(Seen::default()));
    let recorded = Arc::clone(&seen);

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let mut seen = Seen {
                    head: read_head(&mut socket).await,
                    ..Seen::default()
                };
                let lower = seen.head.to_ascii_lowercase();
                if lower.contains("transfer-encoding: chunked") {
                    loop {
                        let line = read_crlf_line(&mut socket).await;
                        let size =
                            usize::from_str_radix(line.trim().split(';').next().unwrap_or(""), 16)
                                .unwrap_or(0);
                        if size == 0 {
                            loop {
                                let trailer = read_crlf_line(&mut socket).await;
                                if trailer.trim().is_empty() {
                                    break;
                                }
                                if let Some((name, value)) = trailer.split_once(':') {
                                    seen.trailers
                                        .push((name.trim().to_string(), value.trim().to_string()));
                                }
                            }
                            break;
                        }
                        let mut remaining = size;
                        while remaining > 0 {
                            let want = remaining.min(16 * 1024);
                            let mut chunk = vec![0u8; want];
                            socket.read_exact(&mut chunk).await.expect("chunk");
                            seen.body_len += chunk.len();
                            remaining -= chunk.len();
                        }
                        // Trailing CRLF after the chunk data.
                        let mut crlf = [0u8; 2];
                        socket.read_exact(&mut crlf).await.expect("chunk end");
                    }
                } else {
                    let length = lower
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    let mut remaining = length;
                    while remaining > 0 {
                        let want = remaining.min(16 * 1024);
                        let mut chunk = vec![0u8; want];
                        socket.read_exact(&mut chunk).await.expect("body");
                        seen.body_len += chunk.len();
                        remaining -= chunk.len();
                    }
                }
                *recorded.lock().expect("seen") = seen;

                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
                let _ = socket.flush().await;
            });
        }
    });

    (addr, seen)
}

struct H2Seen {
    len: usize,
}

async fn start_h2_origin(ca: Arc<Ca>) -> (SocketAddr, Arc<Mutex<H2Seen>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let acceptor = ca.acceptor_with_alpn(&[b"h2"]).expect("h2 acceptor");
    let seen = Arc::new(Mutex::new(H2Seen { len: 0 }));
    let recorded = Arc::clone(&seen);

    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                let Ok(mut connection) = h2::server::handshake(tls).await else {
                    return;
                };
                while let Some(Ok((request, mut respond))) = connection.accept().await {
                    let recorded = Arc::clone(&recorded);
                    tokio::spawn(async move {
                        let mut received = 0usize;
                        let mut body = request.into_body();
                        while let Some(chunk) = body.data().await {
                            let chunk = chunk.expect("origin body");
                            received += chunk.len();
                            let _ = body.flow_control().release_capacity(chunk.len());
                        }
                        *recorded.lock().expect("seen") = H2Seen { len: received };

                        let response = http::Response::builder()
                            .status(200)
                            .header("content-length", 2)
                            .body(())
                            .expect("response");
                        if let Ok(mut send) = respond.send_response(response, false) {
                            let _ = send.send_data(bytes::Bytes::from_static(b"ok"), true);
                        }
                    });
                }
            });
        }
    });

    (addr, seen)
}

async fn wait_for_exchange(store_dir: std::path::PathBuf, suffix: &str) -> htk_core::Exchange {
    let store = htk_core::Store::open(&store_dir).expect("store");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(exchange) = store
            .recent(20)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.url.ends_with(suffix))
        {
            return exchange;
        }
        assert!(Instant::now() < deadline, "exchange not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn start_proxy(
    dir: &Path,
    rules: Option<Arc<htk_core::RuleStore>>,
    upstream_tls: Option<Arc<rustls::ClientConfig>>,
    max_body_bytes: usize,
) -> (SocketAddr, CaptureBus) {
    let probe = TcpListener::bind("127.0.0.1:0").await.expect("reserve");
    let addr = probe.local_addr().expect("addr");
    drop(probe);

    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");
    let bus = capture.clone();

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(20),
            max_body_bytes,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls,
            rules,
            pause: None,
        })
        .await;
    });

    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return (addr, bus);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

fn trust_origin(ca: &Ca) -> Arc<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(pem_to_der(ca.ca_pem()))
        .expect("trust the origin CA");
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Arc::new(config)
}

async fn read_head<S>(stream: &mut S) -> String
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = stream.read(&mut byte).await.expect("read head");
        assert!(read > 0, "EOF before headers completed");
        head.push(byte[0]);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&head).into_owned()
}

async fn read_crlf_line<S>(stream: &mut S) -> String
where
    S: AsyncRead + Unpin,
{
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = stream.read(&mut byte).await.expect("read line");
        assert!(read > 0, "EOF in line");
        line.push(byte[0]);
        if line.ends_with(b"\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&line).into_owned()
}

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "htk-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn pem_to_der(pem: &str) -> rustls::pki_types::CertificateDer<'static> {
    let body: String = pem
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(body)
        .expect("decode CA PEM");
    rustls::pki_types::CertificateDer::from(der)
}
