//! WebSocket stage 1: the proxy must preserve the upgrade, relay the 101, and
//! tunnel bytes in both directions.

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[tokio::test]
async fn websocket_upgrade_is_tunnelled_and_captured() {
    init_crypto();
    let (origin_addr, _origin) = start_echo_origin().await;
    let (proxy_addr, capture_path) = start_proxy().await;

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
        .expect("write handshake");
    client.flush().await.expect("flush");

    let head = read_head(&mut client).await;
    assert!(
        head.starts_with("HTTP/1.1 101"),
        "expected 101, got:\n{head}"
    );
    assert!(
        head.to_ascii_lowercase().contains("upgrade: websocket"),
        "101 missing Upgrade header:\n{head}"
    );

    client.write_all(b"ping").await.expect("write frame");
    let mut echoed = [0u8; 4];
    client.read_exact(&mut echoed).await.expect("read echo");
    assert_eq!(&echoed, b"ping", "tunnel did not echo");

    drop(client);

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(text) = std::fs::read_to_string(&capture_path) {
            if let Some(line) = text.lines().find(|line| line.contains("\"status\":101")) {
                assert!(line.contains("/socket"), "capture line: {line}");
                return;
            }
        }
        assert!(Instant::now() < deadline, "no 101 capture record appeared");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn start_echo_origin() -> (SocketAddr, tokio::task::JoinHandle<()>) {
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
                let _ = stream.flush().await;

                let mut buffer = [0u8; 1024];
                loop {
                    match stream.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            if stream.write_all(&buffer[..read]).await.is_err() {
                                break;
                            }
                        }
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
    let capture_path = dir.join("capture.jsonl");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let capture = CaptureBus::open(&capture_path).expect("capture");

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 0,
            pool: std::sync::Arc::new(htk_core::UpstreamPool::default()),
        })
        .await;
    });

    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return (addr, capture_path);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

/// Read one byte at a time so no tunnel payload is consumed as headers.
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
