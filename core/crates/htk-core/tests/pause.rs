//! Request breakpoints through the HTTP/1.1 proxy: continue with overrides,
//! abort, and timeout.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use htk_core::{init_crypto, Ca, CaptureBus, PauseStore, ProxyConfig, RuleStore, UpstreamPool};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[tokio::test]
async fn pause_continue_abort_and_timeout() {
    init_crypto();
    let dir = temp_dir("pause");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen = Arc::new(Mutex::new(
        Vec::<(String, Vec<(String, String)>, String)>::new(),
    ));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = origin.accept().await {
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let head = read_head(&mut socket).await;
                let request_line = head.lines().next().unwrap_or_default().to_string();
                let headers: Vec<(String, String)> = head
                    .lines()
                    .skip(1)
                    .filter_map(|line| line.split_once(':'))
                    .map(|(name, value)| {
                        (name.trim().to_ascii_lowercase(), value.trim().to_string())
                    })
                    .collect();
                let length = headers
                    .iter()
                    .find(|(name, _)| name == "content-length")
                    .and_then(|(_, value)| value.parse::<usize>().ok())
                    .unwrap_or(0);
                let mut body = vec![0u8; length];
                if length > 0 {
                    socket.read_exact(&mut body).await.expect("origin body");
                }
                recorded.lock().expect("seen").push((
                    request_line,
                    headers,
                    String::from_utf8_lossy(&body).into_owned(),
                ));
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\
                          Connection: close\r\n\r\nok",
                    )
                    .await;
                let _ = socket.flush().await;
            });
        }
    });

    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [
                    {
                        "name": "continue",
                        "host": "pause.test",
                        "method": "POST",
                        "path_contains": "/pause",
                        "redirect": format!("http://127.0.0.1:{}/rewritten", origin_addr.port()),
                        "pause_request": true
                    },
                    {
                        "name": "abort",
                        "host": "abort.test",
                        "pause_request": true
                    },
                    {
                        "name": "timeout",
                        "host": "slow.test",
                        "redirect": format!("http://127.0.0.1:{}/timeout", origin_addr.port()),
                        "pause_request": true
                    }
                ]
            })
            .to_string(),
        )
        .expect("save rules");
    let pause = Arc::new(PauseStore::new(Duration::from_millis(200)));
    let proxy_addr = start_proxy(&dir, Arc::new(rules), Arc::clone(&pause)).await;

    // CONTINUE with a header and body override.
    let task = tokio::spawn(request(
        proxy_addr,
        "POST http://pause.test/pause HTTP/1.1\r\nHost: pause.test\r\n\
         Content-Length: 8\r\nConnection: close\r\n\r\noriginal"
            .to_string(),
    ));
    let paused = wait_for_pause(&pause, "continue").await;
    assert_eq!(paused.method, "POST");
    assert_eq!(paused.body, b"original");
    assert_eq!(paused.body_len, 8);
    assert!(paused.url.ends_with("/rewritten"));
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                headers: Some(vec![
                    ("host".to_string(), "pause.test".to_string()),
                    ("x-edited".to_string(), "1".to_string()),
                    ("content-length".to_string(), "6".to_string()),
                ]),
                body: Some(b"edited".to_vec()),
            },
        )
        .expect("resolve continue");
    let response = task.await.expect("task");
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    {
        let seen = seen.lock().expect("seen");
        let (line, headers, body) = seen.first().expect("origin saw the request");
        assert_eq!(line, "POST /rewritten HTTP/1.1");
        assert!(headers
            .iter()
            .any(|(name, value)| name == "x-edited" && value == "1"));
        assert_eq!(body, "edited");
    }

    // ABORT answers 403 and records the exchange as aborted.
    let task = tokio::spawn(request(
        proxy_addr,
        "GET http://abort.test/thing HTTP/1.1\r\nHost: abort.test\r\n\
         Connection: close\r\n\r\n"
            .to_string(),
    ));
    let paused = wait_for_pause(&pause, "abort").await;
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: false,
                ..Default::default()
            },
        )
        .expect("resolve abort");
    let response = task.await.expect("task");
    assert!(response.starts_with("HTTP/1.1 403"), "{response}");

    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(10).expect("recent");
        if let Some(exchange) = recent.iter().find(|exchange| exchange.status == 403) {
            assert_eq!(exchange.protocol, "aborted");
            break;
        }
        assert!(Instant::now() < deadline, "aborted exchange not captured");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // No decision: the short pause timeout continues the request unchanged.
    let response = request(
        proxy_addr,
        "GET http://slow.test/slow HTTP/1.1\r\nHost: slow.test\r\n\
         Connection: close\r\n\r\n"
            .to_string(),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(pause.list().is_empty(), "timed-out pause was not removed");
}

async fn wait_for_pause(pause: &PauseStore, rule: &str) -> htk_core::PausedRequest {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(paused) = pause
            .list()
            .into_iter()
            .find(|entry| entry.rule_name == rule)
        {
            return paused;
        }
        assert!(Instant::now() < deadline, "request was not paused");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn start_proxy(
    dir: &std::path::Path,
    rules: Arc<RuleStore>,
    pause: Arc<PauseStore>,
) -> SocketAddr {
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
            pause: Some(pause),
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

async fn request(proxy: SocketAddr, request: String) -> String {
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
