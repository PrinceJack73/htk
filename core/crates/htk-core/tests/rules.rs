//! Interception rules through the HTTP/1.1 proxy path: mock, redirect,
//! request-header rewrite and response-header rewrite.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, RuleStore, UpstreamPool};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[tokio::test]
async fn rules_mock_redirect_and_rewrite_headers() {
    init_crypto();
    let dir = temp_dir("rules");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen = Arc::new(Mutex::new(Vec::<(String, Vec<(String, String)>)>::new()));
    let recorded = Arc::clone(&seen);

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = origin.accept().await {
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let head = read_head(&mut socket).await;
                let mut lines = head.lines();
                let request_line = lines.next().unwrap_or_default().to_string();
                let headers: Vec<(String, String)> = lines
                    .filter_map(|line| line.split_once(':'))
                    .map(|(name, value)| {
                        (name.trim().to_ascii_lowercase(), value.trim().to_string())
                    })
                    .collect();
                recorded.lock().expect("seen").push((request_line, headers));
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\
                          Content-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
                let _ = socket.flush().await;
            });
        }
    });

    let rules_path = dir.join("rules.json");
    let rules = RuleStore::open(&rules_path).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [
                    {
                        "name": "mock",
                        "host": "mock.test",
                        "mock": {
                            "status": 418,
                            "headers": [{"name": "x-mock", "value": "yes"}],
                            "body": "teapot"
                        }
                    },
                    {
                        "name": "redirect",
                        "host": "*.test",
                        "path_contains": "/original",
                        "set_request_headers": [{"name": "x-debug", "value": "1"}],
                        "remove_request_headers": ["cookie"],
                        "redirect": format!("http://127.0.0.1:{}/rewritten", origin_addr.port()),
                        "set_response_headers": [{"name": "x-rule", "value": "yes"}],
                        "remove_response_headers": ["content-type"]
                    }
                ]
            })
            .to_string(),
        )
        .expect("save rules");

    let proxy_addr = start_proxy(&dir, Arc::new(rules)).await;

    // Mock: never reaches an origin.
    let response = request(
        proxy_addr,
        "GET http://mock.test/anything HTTP/1.1\r\nHost: mock.test\r\n\
         Connection: close\r\n\r\n",
    )
    .await;
    assert!(
        response.starts_with("HTTP/1.1 418 I'm a teapot"),
        "{response}"
    );
    assert!(response.to_ascii_lowercase().contains("x-mock: yes"));
    assert!(response.ends_with("teapot"), "{response}");

    // Redirect + request rewrite + response header rewrite.
    let response = request(
        proxy_addr,
        "GET http://redirect.test/original?x=1 HTTP/1.1\r\nHost: redirect.test\r\n\
         Cookie: secret=1\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(
        response.to_ascii_lowercase().contains("x-rule: yes"),
        "{response}"
    );
    assert!(
        !response.to_ascii_lowercase().contains("content-type"),
        "response header should have been removed:\n{response}"
    );
    assert!(response.ends_with("ok"), "{response}");

    let seen = seen.lock().expect("seen");
    assert_eq!(seen.len(), 1, "only the redirected request hits the origin");
    let (line, headers) = &seen[0];
    assert_eq!(line, "GET /rewritten HTTP/1.1");
    assert!(headers
        .iter()
        .any(|(name, value)| name == "x-debug" && value == "1"));
    assert!(!headers.iter().any(|(name, _)| name == "cookie"));
}

async fn start_proxy(dir: &std::path::Path, rules: Arc<RuleStore>) -> SocketAddr {
    let probe = TcpListener::bind("127.0.0.1:0").await.expect("reserve");
    let addr = probe.local_addr().expect("addr");
    drop(probe);

    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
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
            upstream_tls: None,
            rules: Some(rules),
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

async fn request(proxy: SocketAddr, request: &str) -> String {
    let mut client = TcpStream::connect(proxy).await.expect("connect");
    client.write_all(request.as_bytes()).await.expect("write");
    client.flush().await.expect("flush");
    let mut response = Vec::new();
    client.read_to_end(&mut response).await.expect("read");
    String::from_utf8_lossy(&response).into_owned()
}

async fn read_head<S>(stream: &mut S) -> String
where
    S: tokio::io::AsyncRead + Unpin,
{
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = stream.read(&mut byte).await.expect("read");
        if read == 0 {
            break;
        }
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
