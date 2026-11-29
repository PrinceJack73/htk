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
                status: None,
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

#[tokio::test]
async fn response_pause_continue_override_abort_and_timeout() {
    init_crypto();
    let dir = temp_dir("response-pause");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = origin.accept().await {
            tokio::spawn(async move {
                let head = read_head(&mut socket).await;
                let path = head
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/")
                    .to_string();
                let (content_type, body): (&str, Vec<u8>) = match path.as_str() {
                    "/multipart" => (
                        "multipart/form-data; boundary=x",
                        b"--x\r\ncontent\r\n--x--\r\n".to_vec(),
                    ),
                    _ => ("text/plain", b"original body".to_vec()),
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.write_all(&body).await;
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
                        "name": "resp-continue",
                        "host": "127.0.0.1",
                        "path_contains": "/continue",
                        "pause_response": true
                    },
                    {
                        "name": "resp-override",
                        "host": "127.0.0.1",
                        "path_contains": "/override",
                        "response_status": 201,
                        "response_body": "rule body",
                        "pause_response": true
                    },
                    {
                        "name": "resp-abort",
                        "host": "127.0.0.1",
                        "path_contains": "/abort",
                        "pause_response": true
                    },
                    {
                        "name": "resp-timeout",
                        "host": "127.0.0.1",
                        "path_contains": "/timeout",
                        "pause_response": true
                    }
                ]
            })
            .to_string(),
        )
        .expect("save rules");
    let pause = Arc::new(PauseStore::new(Duration::from_millis(300)));
    let proxy_addr = start_proxy(&dir, Arc::new(rules), Arc::clone(&pause)).await;
    let base = format!("http://127.0.0.1:{}", origin_addr.port());

    // CONTINUE unchanged: the buffered upstream response is sent as-is.
    let task = tokio::spawn(request_raw(
        proxy_addr,
        format!("GET {base}/continue HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    ));
    let paused = wait_for_pause(&pause, "resp-continue").await;
    assert_eq!(paused.direction, htk_core::PauseDirection::Response);
    assert_eq!(paused.status, Some(200));
    assert_eq!(paused.body, b"original body");
    assert_eq!(paused.method, "GET");
    assert!(paused.url.ends_with("/continue"));
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                ..Default::default()
            },
        )
        .expect("resolve continue");
    let response = task.await.expect("task");
    assert!(
        response.starts_with(b"HTTP/1.1 200"),
        "{}",
        lossy(&response)
    );
    assert!(response.ends_with(b"original body"), "{}", lossy(&response));

    // Rule overrides apply before the pause; CONTINUE then applies the
    // decision's binary body, status and headers.
    let task = tokio::spawn(request_raw(
        proxy_addr,
        format!("GET {base}/override HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    ));
    let paused = wait_for_pause(&pause, "resp-override").await;
    assert_eq!(paused.status, Some(201), "rule status precedes the pause");
    assert_eq!(paused.body, b"rule body", "rule body precedes the pause");
    assert_eq!(paused.body_len, b"rule body".len());
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                status: Some(202),
                headers: Some(vec![
                    (
                        "content-type".to_string(),
                        "application/octet-stream".to_string(),
                    ),
                    ("x-paused".to_string(), "1".to_string()),
                ]),
                body: Some(vec![0x00, 0x01, 0x02, 0xff]),
            },
        )
        .expect("resolve override");
    let response = task.await.expect("task");
    assert!(
        response.starts_with(b"HTTP/1.1 202"),
        "{}",
        lossy(&response)
    );
    let lower = String::from_utf8_lossy(&response).to_ascii_lowercase();
    assert!(lower.contains("x-paused: 1"), "{lower}");
    assert!(lower.contains("content-length: 4"), "{lower}");
    assert!(!lower.contains("transfer-encoding"), "{lower}");
    assert!(
        response.ends_with(&[0x00, 0x01, 0x02, 0xff]),
        "{}",
        lossy(&response)
    );

    // ABORT answers 502 and records the exchange as aborted.
    let task = tokio::spawn(request_raw(
        proxy_addr,
        format!("GET {base}/abort HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    ));
    let paused = wait_for_pause(&pause, "resp-abort").await;
    assert_eq!(paused.body, b"original body");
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
    assert!(
        response.starts_with(b"HTTP/1.1 502"),
        "{}",
        lossy(&response)
    );

    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(10).expect("recent");
        if let Some(exchange) = recent
            .iter()
            .find(|exchange| exchange.protocol == "aborted")
        {
            assert_eq!(exchange.status, 502);
            break;
        }
        assert!(Instant::now() < deadline, "aborted exchange not captured");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // No decision: the short pause timeout sends the buffered response.
    let response = request_raw(
        proxy_addr,
        format!("GET {base}/timeout HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert!(
        response.starts_with(b"HTTP/1.1 200"),
        "{}",
        lossy(&response)
    );
    assert!(response.ends_with(b"original body"), "{}", lossy(&response));
    assert!(pause.list().is_empty(), "timed-out pause was not removed");
}

fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[tokio::test]
async fn response_pause_buffers_only_the_configured_limit() {
    init_crypto();
    let dir = temp_dir("pause-body-limit");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = origin.accept().await {
            tokio::spawn(async move {
                let _ = read_head(&mut socket).await;
                let body = b"original body";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.write_all(body).await;
                let _ = socket.flush().await;
            });
        }
    });

    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [{
                    "name": "resp-cap",
                    "host": "127.0.0.1",
                    "path_contains": "/cap",
                    "pause_response": true
                }]
            })
            .to_string(),
        )
        .expect("save rules");
    // A 5 B cap buffers only "origi" of the 13 B response body.
    let pause = Arc::new(PauseStore::with_body_limit(Duration::from_millis(300), 5));
    let proxy_addr = start_proxy(&dir, Arc::new(rules), Arc::clone(&pause)).await;

    let task = tokio::spawn(request_raw(
        proxy_addr,
        format!(
            "GET http://127.0.0.1:{}/cap HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Connection: close\r\n\r\n",
            origin_addr.port()
        ),
    ));
    let paused = wait_for_pause(&pause, "resp-cap").await;
    assert_eq!(paused.body, b"origi");
    assert_eq!(paused.body_len, b"original body".len());
    assert!(paused.body_truncated, "the panel sees a truncated prefix");
    assert_eq!(pause.body_limit(), 5);

    // Continue without an override releases the already-buffered full body,
    // not the truncated copy the panel displayed.
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                ..Default::default()
            },
        )
        .expect("resolve");
    let response = task.await.expect("task");
    assert!(
        response.ends_with(b"original body"),
        "{}",
        String::from_utf8_lossy(&response)
    );
}

#[tokio::test]
async fn request_pause_uses_the_pause_body_limit_but_captures_in_full() {
    init_crypto();
    let dir = temp_dir("request-pause-body-limit");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = origin.accept().await {
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let head = read_head(&mut socket).await;
                let length = head
                    .lines()
                    .skip(1)
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                let mut body = vec![0u8; length];
                if length > 0 {
                    socket.read_exact(&mut body).await.expect("origin body");
                }
                recorded
                    .lock()
                    .expect("seen")
                    .push(String::from_utf8_lossy(&body).into_owned());
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\
                          Connection: close\r\n\r\nok",
                    )
                    .await;
            });
        }
    });

    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [{
                    "name": "req-cap",
                    "host": "127.0.0.1",
                    "path_contains": "/reqcap",
                    "pause_request": true
                }]
            })
            .to_string(),
        )
        .expect("save rules");
    // A 5 B pause budget truncates the preview; capture still allows 1 KiB.
    let pause = Arc::new(PauseStore::with_body_limit(Duration::from_millis(300), 5));
    let proxy_addr =
        start_proxy_with_max_body(&dir, Arc::new(rules), Arc::clone(&pause), 1024).await;

    let task = tokio::spawn(request(
        proxy_addr,
        format!(
            "POST http://127.0.0.1:{}/reqcap HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Content-Length: 13\r\nConnection: close\r\n\r\noriginal body",
            origin_addr.port()
        ),
    ));
    let paused = wait_for_pause(&pause, "req-cap").await;
    assert_eq!(paused.body, b"origi");
    assert_eq!(paused.body_len, b"original body".len());
    assert!(paused.body_truncated, "the panel sees a truncated prefix");

    // Continue without an override releases the full buffered request body.
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                ..Default::default()
            },
        )
        .expect("resolve");
    let response = task.await.expect("task");
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(body) = seen.lock().expect("seen").first() {
            assert_eq!(body, "original body");
            break;
        }
        assert!(Instant::now() < deadline, "origin did not receive the body");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Capture storage still uses `max_body_bytes`, not the pause budget: the
    // stored row keeps the complete 13 B blob.
    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(10).expect("recent");
        if let Some(exchange) = recent
            .iter()
            .find(|exchange| exchange.url.contains("/reqcap"))
        {
            assert_eq!(exchange.request_body_bytes, 13);
            let blob = exchange.request_body.as_ref().expect("stored request body");
            assert_eq!(
                store.get_blob(&blob.id).expect("blob").as_deref(),
                Some(&b"original body"[..])
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "request-pause exchange not captured"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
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
    start_proxy_with_max_body(dir, rules, pause, 1024 * 1024).await
}

async fn start_proxy_with_max_body(
    dir: &std::path::Path,
    rules: Arc<RuleStore>,
    pause: Arc<PauseStore>,
    max_body_bytes: usize,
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
            max_body_bytes,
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
    String::from_utf8_lossy(&request_raw(proxy, request).await).into_owned()
}

async fn request_raw(proxy: SocketAddr, request: String) -> Vec<u8> {
    let mut client = TcpStream::connect(proxy).await.expect("connect");
    client.write_all(request.as_bytes()).await.expect("write");
    client.flush().await.expect("flush");
    let mut response = Vec::new();
    client.read_to_end(&mut response).await.expect("read");
    response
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
