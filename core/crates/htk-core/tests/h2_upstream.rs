//! HTTP/2 upstream: an HTTPS origin that negotiates h2 is reached over a
//! multiplexed connection and relayed back to an HTTP/1.1 proxy client.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::Engine;
use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, UpstreamPool};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

/// What the h2 origin saw: request line, :authority, headers and body.
type Seen = Arc<Mutex<Option<(String, String, Vec<(String, String)>, Vec<u8>)>>>;

#[tokio::test]
async fn https_origin_on_h2_is_relayed_to_an_http11_client() {
    init_crypto();
    let dir = temp_dir("h2-upstream");
    let ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("CA"));
    let acceptor = ca.acceptor_with_alpn(&[b"h2"]).expect("acceptor");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen: Seen = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&seen);

    tokio::spawn(async move {
        let (socket, _) = origin.accept().await.expect("accept origin");
        let tls = acceptor.accept(socket).await.expect("origin TLS");
        assert_eq!(tls.get_ref().1.alpn_protocol(), Some(&b"h2"[..]));
        let mut connection = h2::server::handshake(tls).await.expect("origin h2");

        while let Some(result) = connection.accept().await {
            let (request, mut respond) = result.expect("request");
            let line = format!(
                "{} {}",
                request.method(),
                request
                    .uri()
                    .path_and_query()
                    .map(|value| value.as_str())
                    .unwrap_or_default()
            );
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
        }
    });

    let proxy_addr = reserve_port().await;
    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("CA"));
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");

    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(pem_to_der(ca.ca_pem()))
        .expect("trust the origin CA");
    let mut upstream_tls = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    upstream_tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: proxy_addr,
            ca: proxy_ca,
            capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 1024 * 1024,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: Some(Arc::new(upstream_tls)),
        })
        .await;
    });

    for _ in 0..200 {
        if TcpStream::connect(proxy_addr).await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    let request = format!(
        "GET https://localhost:{}/h2test HTTP/1.1\r\n\
         Host: localhost\r\n\
         X-Trace: abc123\r\n\
         Connection: close\r\n\r\n",
        origin_addr.port()
    );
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
    let response = String::from_utf8_lossy(&response);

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

async fn reserve_port() -> SocketAddr {
    let probe = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("reserve port");
    let addr = probe.local_addr().expect("probe addr");
    drop(probe);
    addr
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
