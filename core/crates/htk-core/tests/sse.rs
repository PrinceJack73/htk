//! End-to-end Server-Sent Events capture: a local h1 origin streams events
//! slowly, the proxy emits them live on the capture bus while the response is
//! still open, and the final buffered body plus stored event rows survive the
//! close.

use std::{
    net::SocketAddr,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, SseEvent, UpstreamPool};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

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
    let (proxy_addr, bus) = start_proxy(&dir, 1024 * 1024).await;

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

async fn start_proxy(dir: &Path, max_body_bytes: usize) -> (SocketAddr, CaptureBus) {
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
            upstream_tls: None,
            rules: None,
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

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "htk-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}
