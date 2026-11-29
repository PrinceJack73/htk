//! End-to-end Server-Sent Events capture: local h1 and h2 origins stream
//! events slowly, the proxy emits them live on the capture bus while the
//! response is still open, and the final buffered body plus stored event rows
//! survive the close.

use std::{
    net::SocketAddr,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use base64::Engine as _;
use bytes::Bytes;
use htk_core::{
    init_crypto, Ca, CaptureBus, PauseDecision, PauseStore, ProxyConfig, RuleStore, SseEvent,
    UpstreamPool,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_rustls::TlsConnector;

const BODY_EVENTS: &[&str] = &[
    ": keepalive\n\n",
    "event: tick\nid: 7\nretry: 1500\ndata: one\n\n",
    "data: two\ndata: three\n\n",
    "data: final",
];

#[tokio::test]
async fn h1_event_stream_captures_live_events_and_final_body() {
    init_crypto();
    let dir = temp_dir("sse-h1");
    let (origin_addr, expected_body) = start_sse_origin().await;
    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let (proxy_addr, bus) = start_proxy(&dir, ca, None, 1024 * 1024).await;

    let mut live = bus.subscribe_sse();

    let mut client = TcpStream::connect(proxy_addr).await.expect("proxy");
    let request = format!(
        "GET http://127.0.0.1:{}/events HTTP/1.1\r\nHost: 127.0.0.1\r\n\
         Accept: text/event-stream\r\nConnection: close\r\n\r\n",
        origin_addr.port()
    );
    client.write_all(request.as_bytes()).await.expect("request");
    client.flush().await.expect("flush");

    let reader = tokio::spawn(async move {
        let mut response = Vec::new();
        client.read_to_end(&mut response).await.expect("read");
        response
    });

    let mut events: Vec<SseEvent> = Vec::new();
    let mut exchange_id = String::new();
    while events.len() < 3 {
        let envelope = tokio::time::timeout(Duration::from_secs(5), live.recv())
            .await
            .expect("live event timed out")
            .expect("live receiver");
        assert!(
            !reader.is_finished(),
            "events must arrive before the response closes"
        );
        if exchange_id.is_empty() {
            exchange_id = envelope.exchange_id.clone();
        }
        assert_eq!(envelope.exchange_id, exchange_id);
        events.push(envelope.event);
    }

    assert_eq!(events[0].name, "tick");
    assert_eq!(events[0].id, "7");
    assert_eq!(events[0].retry, Some(1500));
    assert_eq!(events[0].data, b"one");
    assert_eq!(events[1].name, "message");
    assert_eq!(events[1].id, "7");
    assert_eq!(events[1].data, b"two\nthree");
    assert_eq!(events[2].data, b"final");

    let response = reader.await.expect("reader task");
    let text = String::from_utf8_lossy(&response);
    assert!(text.starts_with("HTTP/1.1 200"), "{text}");
    assert!(text
        .to_ascii_lowercase()
        .contains("content-type: text/event-stream"));

    bus.flush().await;
    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, &exchange_id).await;
    assert_eq!(exchange.response_body_bytes, expected_body.len());
    let blob = exchange.response_body.as_ref().expect("final body blob");
    let body = store.get_blob(&blob.id).expect("read blob").expect("body");
    assert_eq!(body, expected_body.as_bytes());

    let page = store.sse_events(&exchange_id, 0, 100).expect("events");
    assert_eq!(page.total, 3);
    assert_eq!(page.events[0].event, "tick");
    assert_eq!(page.events[0].id, "7");
    assert_eq!(page.events[0].retry, Some(1500));
    assert_eq!(page.events[1].event, "message");
    assert_eq!(page.events[1].data_bytes, 8);
    assert_eq!(page.events[2].preview, b"final");
    let first_blob = page.events[0].data_blob.as_deref().expect("data blob");
    assert_eq!(
        store.get_blob(first_blob).expect("blob").expect("bytes"),
        b"one"
    );
    assert_eq!(page.events[1].data_size, 9);
}

#[tokio::test]
async fn h2_origin_event_stream_captures_live_events_and_final_body() {
    init_crypto();
    let dir = temp_dir("sse-h2");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin_addr = start_h2_sse_origin(Arc::clone(&origin_ca)).await;
    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let upstream_tls = trust(origin_ca.ca_pem(), &[b"h2"]);
    let (proxy_addr, bus) =
        start_proxy(&dir, Arc::clone(&proxy_ca), Some(upstream_tls), 1024 * 1024).await;

    let mut live = bus.subscribe_sse();

    let mut tcp = TcpStream::connect(proxy_addr).await.expect("proxy");
    tcp.write_all(
        format!(
            "CONNECT localhost:{} HTTP/1.1\r\nHost: localhost:{}\r\n\r\n",
            origin_addr.port(),
            origin_addr.port()
        )
        .as_bytes(),
    )
    .await
    .expect("CONNECT");
    tcp.flush().await.expect("flush");
    assert!(read_head(&mut tcp).await.starts_with("HTTP/1.1 200"));

    let client_tls = trust(proxy_ca.ca_pem(), &[b"h2"]);
    let name = rustls::pki_types::ServerName::try_from("localhost").expect("server name");
    let tls = TlsConnector::from(client_tls)
        .connect(name, tcp)
        .await
        .expect("TLS to proxy");
    let (mut sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let request = http::Request::builder()
        .method("GET")
        .uri(format!("https://localhost:{}/events", origin_addr.port()))
        .header("accept", "text/event-stream")
        .body(())
        .expect("request");
    let (response, _send) = sender.send_request(request, true).expect("send request");
    let response = response.await.expect("response headers");
    assert_eq!(response.status(), 200);
    let mut recv = response.into_body();
    let reader = tokio::spawn(async move {
        let mut body = Vec::new();
        while let Some(chunk) = recv.data().await {
            let chunk = chunk.expect("response chunk");
            body.extend_from_slice(&chunk);
            recv.flow_control()
                .release_capacity(chunk.len())
                .expect("release capacity");
        }
        let _ = recv.trailers().await;
        body
    });

    let mut events: Vec<SseEvent> = Vec::new();
    let mut exchange_id = String::new();
    while events.len() < 3 {
        let envelope = tokio::time::timeout(Duration::from_secs(5), live.recv())
            .await
            .expect("live event timed out")
            .expect("live receiver");
        assert!(
            !reader.is_finished(),
            "h2 events must arrive before the response closes"
        );
        if exchange_id.is_empty() {
            exchange_id = envelope.exchange_id.clone();
        }
        assert_eq!(envelope.exchange_id, exchange_id);
        events.push(envelope.event);
    }

    assert_eq!(events[0].name, "tick");
    assert_eq!(events[0].id, "7");
    assert_eq!(events[0].retry, Some(1500));
    assert_eq!(events[0].data, b"one");
    assert_eq!(events[1].name, "message");
    assert_eq!(events[1].data, b"two\nthree");
    assert_eq!(events[2].data, b"final");

    let body = reader.await.expect("reader task");
    assert_eq!(body, BODY_EVENTS.concat().as_bytes());

    bus.flush().await;
    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, &exchange_id).await;
    assert_eq!(exchange.response_body_bytes, BODY_EVENTS.concat().len());
    let blob = exchange.response_body.as_ref().expect("final body blob");
    assert_eq!(
        store.get_blob(&blob.id).expect("read blob").expect("body"),
        BODY_EVENTS.concat().as_bytes()
    );

    let page = store.sse_events(&exchange_id, 0, 100).expect("events");
    assert_eq!(page.total, 3);
    assert_eq!(page.events[0].event, "tick");
    assert_eq!(page.events[1].event, "message");
    assert_eq!(page.events[2].preview, b"final");
}

/// A response breakpoint buffers the whole event stream before the pause is
/// resolved. No event is emitted while buffering; once the response continues,
/// the buffered body is parsed once and every event reaches the bus/store.
#[tokio::test]
async fn buffered_event_stream_emits_events_when_the_response_continues() {
    init_crypto();
    let dir = temp_dir("sse-buffered");
    let (origin_addr, expected_body) = start_sse_origin().await;

    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [
                    {
                        "name": "sse-pause",
                        "host": "127.0.0.1",
                        "path_contains": "/events",
                        "pause_response": true
                    }
                ]
            })
            .to_string(),
        )
        .expect("save rules");
    let pause = Arc::new(PauseStore::new(Duration::from_secs(10)));
    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let (proxy_addr, bus) = start_proxy_with_control(
        &dir,
        ca,
        None,
        1024 * 1024,
        Some(Arc::new(rules)),
        Some(Arc::clone(&pause)),
    )
    .await;
    let mut live = bus.subscribe_sse();

    let mut client = TcpStream::connect(proxy_addr).await.expect("proxy");
    let request = format!(
        "GET http://127.0.0.1:{}/events HTTP/1.1\r\nHost: 127.0.0.1\r\n\
         Accept: text/event-stream\r\nConnection: close\r\n\r\n",
        origin_addr.port()
    );
    client.write_all(request.as_bytes()).await.expect("request");
    client.flush().await.expect("flush");
    let reader = tokio::spawn(async move {
        let mut response = Vec::new();
        client.read_to_end(&mut response).await.expect("read");
        response
    });

    let paused = wait_for_pause(&pause, "sse-pause").await;
    assert_eq!(paused.direction, htk_core::PauseDirection::Response);
    assert_eq!(paused.body, expected_body.as_bytes());
    assert!(
        tokio::time::timeout(Duration::from_millis(250), live.recv())
            .await
            .is_err(),
        "buffered SSE must not emit while the breakpoint is open"
    );

    pause
        .resolve(
            &paused.id,
            PauseDecision {
                continue_request: true,
                ..Default::default()
            },
        )
        .expect("resolve continue");

    let mut events = Vec::new();
    let mut exchange_id = String::new();
    while events.len() < 3 {
        let envelope = tokio::time::timeout(Duration::from_secs(5), live.recv())
            .await
            .expect("live event after continue")
            .expect("live receiver");
        if exchange_id.is_empty() {
            exchange_id = envelope.exchange_id.clone();
        }
        assert_eq!(envelope.exchange_id, exchange_id);
        events.push(envelope.event);
    }
    assert_eq!(events[0].name, "tick");
    assert_eq!(events[0].data, b"one");
    assert_eq!(events[1].data, b"two\nthree");
    assert_eq!(events[2].data, b"final");

    let response = reader.await.expect("reader task");
    let text = String::from_utf8_lossy(&response);
    assert!(text.starts_with("HTTP/1.1 200"), "{text}");
    assert!(
        text.ends_with(expected_body.as_str()),
        "final body survives"
    );

    bus.flush().await;
    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, &exchange_id).await;
    assert_eq!(exchange.response_body_bytes, expected_body.len());
    let page = store
        .sse_events(&exchange_id, 0, 100)
        .expect("stored events");
    assert_eq!(page.total, 3);
    assert_eq!(page.events[0].event, "tick");
    assert_eq!(page.events[2].preview, b"final");
}

async fn wait_for_pause(pause: &PauseStore, rule: &str) -> htk_core::PausedRequest {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(paused) = pause
            .list()
            .into_iter()
            .find(|entry| entry.rule_name == rule)
        {
            return paused;
        }
        assert!(Instant::now() < deadline, "response was not paused");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn start_h2_sse_origin(ca: Arc<Ca>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let acceptor = ca.acceptor_with_alpn(&[b"h2"]).expect("h2 acceptor");
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                let Ok(mut connection) = h2::server::handshake(tls).await else {
                    return;
                };
                while let Some(Ok((request, mut respond))) = connection.accept().await {
                    tokio::spawn(async move {
                        let mut recv = request.into_body();
                        while let Some(chunk) = recv.data().await {
                            if let Ok(chunk) = chunk {
                                let _ = recv.flow_control().release_capacity(chunk.len());
                            }
                        }
                        let response = http::Response::builder()
                            .status(200)
                            .header("content-type", "text/event-stream; charset=utf-8")
                            .header("cache-control", "no-cache")
                            .body(())
                            .expect("response");
                        let Ok(mut send) = respond.send_response(response, false) else {
                            return;
                        };
                        for chunk in BODY_EVENTS {
                            if send
                                .send_data(Bytes::from_static(chunk.as_bytes()), false)
                                .is_err()
                            {
                                return;
                            }
                            tokio::time::sleep(Duration::from_millis(40)).await;
                        }
                        let _ = send.send_data(Bytes::new(), true);
                    });
                }
            });
        }
    });
    addr
}

async fn start_sse_origin() -> (SocketAddr, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept");
        let mut request = vec![0u8; 4096];
        let _ = socket.read(&mut request).await;
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\
                  Cache-Control: no-cache\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("head");
        for chunk in BODY_EVENTS {
            socket.write_all(chunk.as_bytes()).await.expect("chunk");
            socket.flush().await.expect("flush");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        let _ = socket.shutdown().await;
    });
    (addr, BODY_EVENTS.concat())
}

async fn wait_for_exchange(store: &htk_core::Store, id: &str) -> htk_core::Exchange {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(exchange) = store.exchange(id).expect("exchange") {
            return exchange;
        }
        assert!(Instant::now() < deadline, "exchange not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn start_proxy(
    dir: &Path,
    ca: Arc<Ca>,
    upstream_tls: Option<Arc<rustls::ClientConfig>>,
    max_body_bytes: usize,
) -> (SocketAddr, CaptureBus) {
    start_proxy_with_control(dir, ca, upstream_tls, max_body_bytes, None, None).await
}

async fn start_proxy_with_control(
    dir: &Path,
    ca: Arc<Ca>,
    upstream_tls: Option<Arc<rustls::ClientConfig>>,
    max_body_bytes: usize,
    rules: Option<Arc<RuleStore>>,
    pause: Option<Arc<PauseStore>>,
) -> (SocketAddr, CaptureBus) {
    let probe = TcpListener::bind("127.0.0.1:0").await.expect("reserve");
    let addr = probe.local_addr().expect("addr");
    drop(probe);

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
            pause,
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

fn trust(pem: &str, alpn: &[&[u8]]) -> Arc<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(pem_to_der(pem)).expect("trust the generated CA");
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = alpn.iter().map(|value| value.to_vec()).collect();
    Arc::new(config)
}

/// Read one byte at a time so tunnel payload is not consumed as headers.
async fn read_head<S>(stream: &mut S) -> String
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        match stream.read(&mut byte).await {
            Ok(0) | Err(_) => break,
            Ok(_) => head.push(byte[0]),
        }
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&head).into_owned()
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

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "htk-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}
