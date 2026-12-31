//! Keep-alive: one client connection and one upstream connection must carry
//! several exchanges.

use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, UpstreamPool};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[tokio::test]
async fn reuses_client_and_upstream_connections() {
    init_crypto();
    let (origin_addr, accepts) = start_origin().await;
    let proxy_addr = start_proxy().await;

    let mut client = TcpStream::connect(proxy_addr).await.expect("proxy connect");

    for _ in 0..2 {
        send_request(&mut client, origin_addr, false).await;
        let (status, body) = read_response(&mut client).await;
        assert_eq!(status, 200);
        assert_eq!(body, b"ok");
    }

    assert_eq!(
        accepts.load(Ordering::Relaxed),
        1,
        "origin saw more than one connection; upstream pooling failed"
    );

    // A close request must end the client connection.
    send_request(&mut client, origin_addr, true).await;
    let (status, body) = read_response(&mut client).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"ok");

    let mut byte = [0u8; 1];
    let eof = tokio::time::timeout(Duration::from_secs(2), client.read(&mut byte)).await;
    match eof {
        Ok(Ok(0)) | Ok(Err(_)) => {}
        Ok(Ok(_)) => panic!("server sent unexpected data after close"),
        Err(_) => panic!("client connection stayed open after Connection: close"),
    }
}

async fn send_request(client: &mut TcpStream, origin: SocketAddr, close: bool) {
    let connection = if close { "Connection: close\r\n" } else { "" };
    let request = format!("GET http://{origin}/ka HTTP/1.1\r\nHost: {origin}\r\n{connection}\r\n");
    client.write_all(request.as_bytes()).await.expect("write");
    client.flush().await.expect("flush");
}

async fn read_response(client: &mut TcpStream) -> (u16, Vec<u8>) {
    let head = read_head(client).await;
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);
    let length = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; length];
    if length > 0 {
        client.read_exact(&mut body).await.expect("read body");
    }
    (status, body)
}

async fn start_origin() -> (SocketAddr, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("addr");
    let accepts = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&accepts);

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            counter.fetch_add(1, Ordering::Relaxed);
            tokio::spawn(async move {
                loop {
                    let head = read_head_opt(&mut stream).await;
                    let Some(head) = head else { break };
                    if head.is_empty() {
                        break;
                    }
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                        .await;
                    let _ = stream.flush().await;
                }
            });
        }
    });

    (addr, accepts)
}

async fn start_proxy() -> SocketAddr {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve");
    let addr = probe.local_addr().expect("addr");
    drop(probe);

    let dir = std::env::temp_dir().join(format!("htk-ka-{}-{}", std::process::id(), addr.port()));
    let _ = std::fs::remove_dir_all(&dir);
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let capture = CaptureBus::open(&dir.join("capture.jsonl")).expect("capture");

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
            return addr;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

async fn read_head(stream: &mut TcpStream) -> String {
    read_head_opt(stream).await.expect("headers")
}

/// Byte-wise so no body bytes are consumed as headers.
async fn read_head_opt(stream: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        match stream.read(&mut byte).await {
            Ok(0) | Err(_) => return None,
            Ok(_) => {
                head.push(byte[0]);
                if head.ends_with(b"\r\n\r\n") {
                    return Some(String::from_utf8_lossy(&head).to_string());
                }
            }
        }
    }
}
