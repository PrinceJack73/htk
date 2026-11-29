//! WebSocket stage 2: frames are relayed and their metadata is captured.

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use htk_core::{
    init_crypto, Ca, CaptureBus, FrameLimits, ProxyConfig, RuleStore, Store, UpstreamPool,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[tokio::test]
async fn websocket_upgrade_tunnels_frames_and_captures_them() {
    init_crypto();
    let (origin_addr, _origin) = start_origin().await;
    let (proxy_addr, store_dir) = start_proxy().await;

    let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    let request = format!(
        "GET http://{origin_addr}/socket HTTP/1.1\r\n\
         Host: {origin_addr}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    );
    client
        .write_all(request.as_bytes())
        .await
        .expect("handshake");
    client.flush().await.expect("flush");

    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");

    // Server -> client frame arrives through the tunnel.
    let mut header = [0u8; 2];
    client.read_exact(&mut header).await.expect("frame header");
    assert_eq!(header[0] & 0x0f, 0x1, "expected a text frame");
    let length = (header[1] & 0x7f) as usize;
    let mut payload = vec![0u8; length];
    client
        .read_exact(&mut payload)
        .await
        .expect("frame payload");
    assert_eq!(&payload, b"hello");

    // Client -> server masked frame.
    client
        .write_all(&client_text_frame(b"ping"))
        .await
        .expect("client frame");
    client.flush().await.expect("flush");
    drop(client);

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);

    let exchange_id = loop {
        if let Some(exchange) = store.recent(5).expect("recent").into_iter().next() {
            if exchange.status == 101 {
                break exchange.id;
            }
        }
        assert!(Instant::now() < deadline, "no 101 exchange captured");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    loop {
        let frames = store.ws_frames(&exchange_id, 10).expect("frames");
        if frames.len() >= 2 {
            let client_frame = frames
                .iter()
                .find(|frame| frame.client_to_server)
                .expect("client frame");
            let server_frame = frames
                .iter()
                .find(|frame| !frame.client_to_server)
                .expect("server frame");
            assert_eq!(client_frame.opcode, 1);
            assert_eq!(client_frame.preview, b"ping");
            assert_eq!(server_frame.preview, b"hello");
            assert_eq!(client_frame.payload_size, 4);
            assert!(!client_frame.payload_truncated);
            assert_eq!(server_frame.payload_size, 5);
            assert!(!server_frame.payload_truncated);

            let client_blob = client_frame
                .payload_blob
                .as_deref()
                .expect("client payload blob");
            let server_blob = server_frame
                .payload_blob
                .as_deref()
                .expect("server payload blob");
            assert_eq!(
                store.get_blob(client_blob).expect("client blob"),
                Some(b"ping".to_vec())
            );
            assert_eq!(
                store.get_blob(server_blob).expect("server blob"),
                Some(b"hello".to_vec())
            );
            // Text payloads are indexed for full-payload search.
            let hits = store
                .search_ws_frames(&exchange_id, "HELLO", 10)
                .expect("payload search");
            assert_eq!(hits.total, 2);
            assert_eq!(hits.matched, 1);
            assert_eq!(hits.frames[0].sequence, server_frame.sequence);
            return;
        }
        if Instant::now() >= deadline {
            let summary: Vec<_> = frames
                .iter()
                .map(|frame| (frame.client_to_server, frame.opcode, frame.preview.clone()))
                .collect();
            panic!("expected two captured frames, got {summary:?}");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A custom payload budget truncates frame payloads without affecting the
/// 256 B preview or the frame metadata.
#[tokio::test]
async fn websocket_frame_budget_truncates_captured_payloads() {
    init_crypto();
    let (origin_addr, _origin) = start_origin().await;
    // 2 B per frame, 4 B per exchange: each direction stores a 2 B prefix.
    let limits = FrameLimits::new(2, 4);
    let (proxy_addr, store_dir) = start_proxy_with(None, limits).await;

    let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    let request = format!(
        "GET http://{origin_addr}/socket HTTP/1.1\r\n\
         Host: {origin_addr}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    );
    client
        .write_all(request.as_bytes())
        .await
        .expect("handshake");
    client.flush().await.expect("flush");
    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");

    let (opcode, payload) = read_server_frame(&mut client).await;
    assert_eq!((opcode, payload.as_slice()), (0x1, b"hello".as_slice()));
    client
        .write_all(&client_text_frame(b"ping"))
        .await
        .expect("client frame");
    client.flush().await.expect("flush");
    drop(client);

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let exchange_id = store
            .recent(5)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.status == 101)
            .map(|exchange| exchange.id);
        if let Some(exchange_id) = exchange_id {
            let frames = store.ws_frames(&exchange_id, 10).expect("frames");
            if frames.len() >= 2 {
                let server = frames
                    .iter()
                    .find(|frame| !frame.client_to_server)
                    .expect("server frame");
                let client = frames
                    .iter()
                    .find(|frame| frame.client_to_server)
                    .expect("client frame");
                // Previews and lengths are untouched by the budget.
                assert_eq!(server.preview, b"hello");
                assert_eq!(server.length, 5);
                assert_eq!(client.preview, b"ping");
                // Payloads hold the configured 2 B prefix and are flagged.
                assert_eq!(server.payload_size, 2);
                assert!(server.payload_truncated);
                assert_eq!(client.payload_size, 2);
                assert!(client.payload_truncated);
                let blob = server.payload_blob.as_deref().expect("server payload blob");
                assert_eq!(store.get_blob(blob).expect("payload"), Some(b"he".to_vec()));
                return;
            }
        }
        assert!(Instant::now() < deadline, "frames were not captured");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn websocket_mock_handshakes_plays_frames_and_is_captured() {
    init_crypto();
    let dir = temp_dir("ws-mock");
    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [{
                    "name": "ws-mock",
                    "host": "mockws.test",
                    "mock_websocket": {
                        "subprotocol": "chat",
                        "frames": [{"text": "hello"}, {"binary_base64": "AAEC"}]
                    }
                }]
            })
            .to_string(),
        )
        .expect("save rules");
    let (proxy_addr, store_dir) = start_proxy_with_rules(Some(Arc::new(rules))).await;

    let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    client
        .write_all(
            b"GET http://mockws.test/socket HTTP/1.1\r\n\
              Host: mockws.test\r\n\
              Upgrade: websocket\r\n\
              Connection: Upgrade\r\n\
              Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
              Sec-WebSocket-Version: 13\r\n\r\n",
        )
        .await
        .expect("handshake");
    client.flush().await.expect("flush");

    let head = read_head(&mut client).await;
    let lower = head.to_ascii_lowercase();
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");
    assert!(lower.contains("upgrade: websocket"), "{head}");
    assert!(lower.contains("connection: upgrade"), "{head}");
    assert!(
        lower.contains("sec-websocket-accept: s3pplmbitxaq9kygzzhzrbk+xoo="),
        "accept must be derived from the client key:\n{head}"
    );
    assert!(lower.contains("sec-websocket-protocol: chat"), "{head}");

    assert_eq!(
        read_server_frame(&mut client).await,
        (0x1, b"hello".to_vec())
    );
    assert_eq!(
        read_server_frame(&mut client).await,
        (0x2, vec![0x00, 0x01, 0x02])
    );
    assert_eq!(
        read_server_frame(&mut client).await,
        (0x8, 1000u16.to_be_bytes().to_vec()),
        "close_after defaults to true"
    );

    let store = Store::open(&store_dir).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(5).expect("recent");
        if let Some(exchange) = recent
            .iter()
            .find(|exchange| exchange.url.contains("mockws.test"))
        {
            assert_eq!(exchange.status, 101);
            assert!(
                exchange
                    .response_headers
                    .iter()
                    .any(|(name, value)| name.eq_ignore_ascii_case("upgrade")
                        && value.eq_ignore_ascii_case("websocket")),
                "captured upgrade header missing: {:?}",
                exchange.response_headers
            );
            let frames = store.ws_frames(&exchange.id, 10).expect("frames");
            if frames.len() >= 3 {
                assert!(frames.iter().all(|frame| !frame.client_to_server));
                assert_eq!(frames[0].opcode, 1);
                assert_eq!(frames[0].preview, b"hello");
                assert_eq!(frames[1].opcode, 2);
                assert_eq!(frames[1].preview, &[0x00, 0x01, 0x02]);
                assert_eq!(frames[2].opcode, 8);
                let blob = frames[1]
                    .payload_blob
                    .as_deref()
                    .expect("binary payload blob");
                assert_eq!(
                    store.get_blob(blob).expect("blob"),
                    Some(vec![0x00, 0x01, 0x02])
                );
                return;
            }
        }
        assert!(Instant::now() < deadline, "mock websocket not captured");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn websocket_mock_can_stay_open_after_frames() {
    init_crypto();
    let dir = temp_dir("ws-mock-open");
    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [{
                    "name": "ws-open",
                    "host": "mockws.test",
                    "mock_websocket": {
                        "frames": [{"text": "stay"}],
                        "close_after": false
                    }
                }]
            })
            .to_string(),
        )
        .expect("save rules");
    let (proxy_addr, _store_dir) = start_proxy_with_rules(Some(Arc::new(rules))).await;

    let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    client
        .write_all(
            b"GET http://mockws.test/socket HTTP/1.1\r\n\
              Host: mockws.test\r\n\
              Upgrade: websocket\r\n\
              Connection: Upgrade\r\n\
              Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
              Sec-WebSocket-Version: 13\r\n\r\n",
        )
        .await
        .expect("handshake");
    client.flush().await.expect("flush");
    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 101"), "{head}");
    assert_eq!(
        read_server_frame(&mut client).await,
        (0x1, b"stay".to_vec())
    );

    // No close frame (or EOF) follows on its own.
    assert!(
        tokio::time::timeout(Duration::from_millis(250), client.read_u8())
            .await
            .is_err(),
        "close_after=false must leave the socket open"
    );

    // Client frames are accepted and discarded without a reply.
    client
        .write_all(&client_text_frame(b"ping"))
        .await
        .expect("client frame");
    client.flush().await.expect("flush");
    assert!(
        tokio::time::timeout(Duration::from_millis(250), client.read_u8())
            .await
            .is_err(),
        "the mock must not answer client frames"
    );
}

async fn read_server_frame(client: &mut TcpStream) -> (u8, Vec<u8>) {
    let mut header = [0u8; 2];
    client.read_exact(&mut header).await.expect("frame header");
    assert_eq!(header[1] & 0x80, 0, "server frames are unmasked");
    assert_eq!(header[0] & 0x80, 0x80, "FIN expected");
    let opcode = header[0] & 0x0f;
    let length = match header[1] & 0x7f {
        126 => {
            let mut extended = [0u8; 2];
            client
                .read_exact(&mut extended)
                .await
                .expect("extended length");
            u16::from_be_bytes(extended) as usize
        }
        length => length as usize,
    };
    let mut payload = vec![0u8; length];
    if length > 0 {
        client
            .read_exact(&mut payload)
            .await
            .expect("frame payload");
    }
    (opcode, payload)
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

fn client_text_frame(payload: &[u8]) -> Vec<u8> {
    assert!(payload.len() < 126);
    let mask = [1u8, 2, 3, 4];
    let mut out = vec![0x81, 0x80 | payload.len() as u8];
    out.extend_from_slice(&mask);
    for (index, byte) in payload.iter().enumerate() {
        out.push(byte ^ mask[index % 4]);
    }
    out
}

fn server_text_frame(payload: &[u8]) -> Vec<u8> {
    assert!(payload.len() < 126);
    let mut out = vec![0x81, payload.len() as u8];
    out.extend_from_slice(payload);
    out
}

async fn start_origin() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("origin addr");

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let head = read_head(&mut stream).await;
                let lower = head.to_ascii_lowercase();
                if !lower.contains("upgrade: websocket") || !lower.contains("connection: upgrade") {
                    let _ = stream
                        .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                        .await;
                    return;
                }
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 101 Switching Protocols\r\n\
                          Upgrade: websocket\r\n\
                          Connection: Upgrade\r\n\
                          Sec-WebSocket-Accept: test-accept\r\n\r\n",
                    )
                    .await;
                let _ = stream.write_all(&server_text_frame(b"hello")).await;
                let _ = stream.flush().await;

                let mut buffer = [0u8; 1024];
                while let Ok(read) = stream.read(&mut buffer).await {
                    if read == 0 {
                        break;
                    }
                }
            });
        }
    });

    (addr, handle)
}

async fn start_proxy() -> (SocketAddr, std::path::PathBuf) {
    start_proxy_with_rules(None).await
}

async fn start_proxy_with_rules(rules: Option<Arc<RuleStore>>) -> (SocketAddr, std::path::PathBuf) {
    start_proxy_with(rules, FrameLimits::default()).await
}

async fn start_proxy_with(
    rules: Option<Arc<RuleStore>>,
    limits: FrameLimits,
) -> (SocketAddr, std::path::PathBuf) {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let dir = std::env::temp_dir().join(format!("htk-ws-{}-{addr}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store_dir = dir.join("store");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let capture =
        CaptureBus::open_with_store_and_limits(&dir.join("capture.jsonl"), &store_dir, limits)
            .expect("capture");

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 0,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: None,
            rules,
            pause: None,
        })
        .await;
    });

    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return (addr, store_dir);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

/// Read one byte at a time so tunnel payload is not consumed as headers.
async fn read_head(stream: &mut TcpStream) -> String {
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
    String::from_utf8_lossy(&head).to_string()
}
