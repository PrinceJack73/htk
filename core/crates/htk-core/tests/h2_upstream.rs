//! Upstream ALPN: an h2 origin is reached over a multiplexed connection and
//! relayed to an HTTP/1.1 proxy client; an origin that declines h2 still works.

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

/// What an h2 origin saw: request line, :authority, headers and body.
type SeenH2 = Arc<Mutex<Option<(String, String, Vec<(String, String)>, Vec<u8>)>>>;

#[tokio::test]
async fn https_origin_on_h2_is_relayed_to_an_http11_client() {
    init_crypto();
    let dir = temp_dir("h2-upstream");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("CA"));
    let acceptor = origin_ca.acceptor_with_alpn(&[b"h2"]).expect("h2 acceptor");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen: SeenH2 = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&seen);

    tokio::spawn(async move {
        let (socket, _) = origin.accept().await.expect("accept origin");
        let tls = acceptor.accept(socket).await.expect("origin TLS");
        assert_eq!(tls.get_ref().1.alpn_protocol(), Some(&b"h2"[..]));
        let mut connection = h2::server::handshake(tls).await.expect("origin h2");

        while let Some(result) = connection.accept().await {
            let (request, mut respond) = result.expect("request");
            let recorded = Arc::clone(&recorded);
            // Handle each stream separately so the connection keeps being
            // driven (needed for flow-control updates on large uploads).
            tokio::spawn(async move {
                let path = request
                    .uri()
                    .path_and_query()
                    .map(|value| value.as_str().to_string())
                    .unwrap_or_default();
                if path == "/trailers" {
                    let recorded = Arc::clone(&recorded);
                    let response = http::Response::builder()
                        .status(200)
                        .header("x-origin", "h2")
                        .body(())
                        .expect("response");
                    let mut send = respond
                        .send_response(response, false)
                        .expect("send response head");
                    send.send_data(bytes::Bytes::from_static(b"{}"), false)
                        .expect("body");
                    let mut trailers = http::HeaderMap::new();
                    trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                    trailers.insert("grpc-message", http::HeaderValue::from_static("OK"));
                    send.send_trailers(trailers).expect("trailers");
                    *recorded.lock().expect("seen") =
                        Some((format!("GET {path}"), String::new(), Vec::new(), Vec::new()));
                    return;
                }
                let line = format!("{} {}", request.method(), path);
                let authority = request
                    .uri()
                    .authority()
                    .map(|value| value.as_str().to_string())
                    .unwrap_or_default();
                let headers: Vec<(String, String)> = request
                    .headers()
                    .iter()
                    .map(|(name, value)| {
                        (
                            name.as_str().to_string(),
                            String::from_utf8_lossy(value.as_bytes()).into_owned(),
                        )
                    })
                    .collect();
                let mut body = Vec::new();
                let mut stream = request.into_body();
                while let Some(chunk) = stream.data().await {
                    let chunk = chunk.expect("body chunk");
                    body.extend_from_slice(&chunk);
                    let _ = stream.flow_control().release_capacity(chunk.len());
                }
                *recorded.lock().expect("seen") = Some((line, authority, headers, body));

                let response = http::Response::builder()
                    .status(200)
                    .header("content-length", 13)
                    .header("x-origin", "h2")
                    .body(())
                    .expect("response");
                let mut send = respond
                    .send_response(response, false)
                    .expect("send response head");
                send.send_data(bytes::Bytes::from_static(b"hello from h2"), true)
                    .expect("send response body");
            });
        }
    });

    let proxy_addr = start_proxy(&dir, trust_origin(&origin_ca), None, None).await;
    let response = http_request(
        proxy_addr,
        format!(
            "GET https://localhost:{}/h2test HTTP/1.1\r\n\
             Host: localhost\r\n\
             X-Trace: abc123\r\n\
             Connection: close\r\n\r\n",
            origin_addr.port()
        ),
    )
    .await;

    assert!(
        response.starts_with("HTTP/1.1 200"),
        "response:\n{response}"
    );
    assert!(response.contains("x-origin: h2"), "response:\n{response}");
    assert!(response.ends_with("hello from h2"), "response:\n{response}");

    let (line, authority, headers, body) = seen.lock().expect("seen").clone().expect("request");
    assert_eq!(line, "GET /h2test");
    assert_eq!(authority, format!("localhost:{}", origin_addr.port()));
    assert_eq!(body, b"");
    assert!(headers
        .iter()
        .any(|(name, value)| name == "x-trace" && value == "abc123"));
    // h2 forbids hop-by-hop headers, and :authority replaces Host.
    assert!(headers
        .iter()
        .all(|(name, _)| name != "host" && name != "connection"));

    // A length-less h2 response with trailers is relayed as chunked h1 with
    // the trailers appended.
    let response = http_request(
        proxy_addr,
        format!(
            "GET https://localhost:{}/trailers HTTP/1.1\r\n\
             Host: localhost\r\n\
             Connection: close\r\n\r\n",
            origin_addr.port()
        ),
    )
    .await;
    assert!(
        response.starts_with("HTTP/1.1 200"),
        "response:\n{response}"
    );
    assert!(
        response.contains("Transfer-Encoding: chunked"),
        "response:\n{response}"
    );
    assert!(response.contains("2\r\n{}\r\n"), "response:\n{response}");
    assert!(response.contains("0\r\n"), "response:\n{response}");
    assert!(
        response.contains("grpc-status: 0\r\n"),
        "response:\n{response}"
    );
    assert!(
        response.contains("grpc-message: OK\r\n"),
        "response:\n{response}"
    );
    assert!(response.ends_with("\r\n\r\n"), "response:\n{response}");
}

#[tokio::test]
async fn request_body_rewrite_reaches_an_h2_origin() {
    init_crypto();
    let dir = temp_dir("h2-upstream-request-body");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("CA"));
    let acceptor = origin_ca.acceptor_with_alpn(&[b"h2"]).expect("h2 acceptor");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen: Arc<Mutex<Option<Vec<u8>>>> = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        let (socket, _) = origin.accept().await.expect("accept origin");
        let tls = acceptor.accept(socket).await.expect("origin TLS");
        let mut connection = h2::server::handshake(tls).await.expect("origin h2");
        while let Some(result) = connection.accept().await {
            let (request, mut respond) = result.expect("request");
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let mut body = Vec::new();
                let mut stream = request.into_body();
                while let Some(chunk) = stream.data().await {
                    let chunk = chunk.expect("body chunk");
                    body.extend_from_slice(&chunk);
                    let _ = stream.flow_control().release_capacity(chunk.len());
                }
                *recorded.lock().expect("seen") = Some(body);
                let response = http::Response::builder()
                    .status(200)
                    .header("content-length", 2)
                    .body(())
                    .expect("response");
                let mut send = respond
                    .send_response(response, false)
                    .expect("send response head");
                send.send_data(bytes::Bytes::from_static(b"ok"), true)
                    .expect("send response body");
            });
        }
    });

    let rules = htk_core::RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            r#"{"rules":[{"name":"upload","path_contains":"/upload",
                "request_body":"h2 body"}]}"#,
        )
        .expect("save rules");
    let proxy_addr = start_proxy(&dir, trust_origin(&origin_ca), Some(Arc::new(rules)), None).await;
    let response = http_request(
        proxy_addr,
        format!(
            "POST https://localhost:{}/upload HTTP/1.1\r\n\
             Host: localhost\r\nContent-Length: 8\r\n\
             Connection: close\r\n\r\noriginal",
            origin_addr.port()
        ),
    )
    .await;

    assert!(
        response.starts_with("HTTP/1.1 200"),
        "response:\n{response}"
    );
    assert!(response.ends_with("ok"), "response:\n{response}");
    let body = seen.lock().expect("seen").clone().expect("h2 request");
    assert_eq!(body, b"h2 body");
}

#[tokio::test]
async fn https_origin_declining_h2_falls_back_to_http11() {
    init_crypto();
    let dir = temp_dir("h1-fallback");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("CA"));
    let acceptor = origin_ca
        .acceptor_with_alpn(&[b"http/1.1"])
        .expect("h1 acceptor");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen = Arc::new(Mutex::new(None::<String>));
    let recorded = Arc::clone(&seen);

    tokio::spawn(async move {
        let (socket, _) = origin.accept().await.expect("accept origin");
        let mut tls = acceptor.accept(socket).await.expect("origin TLS");
        assert_eq!(tls.get_ref().1.alpn_protocol(), Some(&b"http/1.1"[..]));
        *recorded.lock().expect("seen") = Some(read_head(&mut tls).await);
        tls.write_all(
            b"HTTP/1.1 200 OK\r\n\
              Content-Length: 5\r\n\
              Connection: close\r\n\r\nplain",
        )
        .await
        .expect("write response");
        tls.flush().await.expect("flush");
    });

    let proxy_addr = start_proxy(&dir, trust_origin(&origin_ca), None, None).await;
    let response = http_request(
        proxy_addr,
        format!(
            "GET https://localhost:{}/plain HTTP/1.1\r\n\
             Host: localhost\r\n\
             Connection: close\r\n\r\n",
            origin_addr.port()
        ),
    )
    .await;

    assert!(
        response.starts_with("HTTP/1.1 200"),
        "response:\n{response}"
    );
    assert!(response.ends_with("plain"), "response:\n{response}");
    let head = seen.lock().expect("seen").clone().expect("request");
    assert!(head.starts_with("GET /plain HTTP/1.1"), "head:\n{head}");
    assert!(head.contains("Host: localhost"), "head:\n{head}");
}

#[tokio::test]
async fn response_pause_rewrites_an_h2_upstream_response() {
    init_crypto();
    let dir = temp_dir("h2-upstream-pause");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("CA"));
    let acceptor = origin_ca.acceptor_with_alpn(&[b"h2"]).expect("h2 acceptor");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    tokio::spawn(async move {
        let (socket, _) = origin.accept().await.expect("accept origin");
        let tls = acceptor.accept(socket).await.expect("origin TLS");
        let mut connection = h2::server::handshake(tls).await.expect("origin h2");
        while let Some(Ok((request, mut respond))) = connection.accept().await {
            tokio::spawn(async move {
                let mut recv = request.into_body();
                while recv.data().await.is_some() {}
                let response = http::Response::builder()
                    .status(200)
                    .header("content-length", 13)
                    .header("x-origin", "h2")
                    .body(())
                    .expect("response");
                let mut send = respond
                    .send_response(response, false)
                    .expect("response head");
                send.send_data(bytes::Bytes::from_static(b"hello from h2"), true)
                    .expect("body");
            });
        }
    });

    let rules = Arc::new(htk_core::RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[{"name":"pause-h2","path_contains":"/paused",
                 "pause_response":true}]}"#,
        )
        .expect("save rules");
    let pause = Arc::new(htk_core::PauseStore::new(Duration::from_secs(5)));
    let proxy_addr = start_proxy(
        &dir,
        trust_origin(&origin_ca),
        Some(rules),
        Some(Arc::clone(&pause)),
    )
    .await;

    let request = format!(
        "GET https://localhost:{}/paused HTTP/1.1\r\n\
         Host: localhost\r\n\
         Connection: close\r\n\r\n",
        origin_addr.port()
    );
    let task = tokio::spawn(async move { http_request(proxy_addr, request).await });
    let deadline = Instant::now() + Duration::from_secs(5);
    let paused = loop {
        if let Some(paused) = pause
            .list()
            .into_iter()
            .find(|entry| entry.rule_name == "pause-h2")
        {
            break paused;
        }
        assert!(Instant::now() < deadline, "response was not paused");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!(paused.status, Some(200));
    assert_eq!(paused.body, b"hello from h2");
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                status: Some(203),
                body: Some(b"paused h1 body".to_vec()),
                ..Default::default()
            },
        )
        .expect("resolve");
    let response = task.await.expect("task");
    assert!(response.starts_with("HTTP/1.1 203"), "{response}");
    assert!(response.ends_with("paused h1 body"), "{response}");
    assert!(response.to_ascii_lowercase().contains("content-length: 14"));
}

/// Start the proxy with origin TLS trusting `origin_ca` only.
async fn start_proxy(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<htk_core::RuleStore>>,
    pause: Option<Arc<htk_core::PauseStore>>,
) -> SocketAddr {
    let probe = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 1024 * 1024,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: Some(upstream_tls),
            rules,
            pause,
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

async fn http_request(proxy: SocketAddr, request: String) -> String {
    let mut client = TcpStream::connect(proxy).await.expect("connect proxy");
    client
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    client.flush().await.expect("flush");
    let mut response = Vec::new();
    client
        .read_to_end(&mut response)
        .await
        .expect("read response");
    String::from_utf8_lossy(&response).into_owned()
}

/// Read one byte at a time so a response body is not consumed as headers.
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
