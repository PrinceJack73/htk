//! WebSocket stage 2: frames are relayed and their metadata is captured.

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, Store, UpstreamPool};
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
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let dir = std::env::temp_dir().join(format!("htk-ws-{}-{addr}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store_dir = dir.join("store");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let capture =
        CaptureBus::open_with_store(&dir.join("capture.jsonl"), &store_dir).expect("capture");

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 0,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: None,
            rules: None,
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
