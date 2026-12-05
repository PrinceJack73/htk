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

#[tokio::test]
async fn mock_sequence_cycles_over_http() {
    init_crypto();
    let dir = temp_dir("rules-sequence");

    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [{
                    "name": "sequence",
                    "host": "sequence.test",
                    "mock": {"status": 500, "body": "fallback"},
                    "mock_sequence": [
                        {
                            "status": 201,
                            "headers": [{"name": "x-step", "value": "1"}],
                            "body": "one"
                        },
                        {"status": 202, "body": "two"},
                        {"status": 203, "body": "three"}
                    ]
                }]
            })
            .to_string(),
        )
        .expect("save sequence rules");
    let proxy_addr = start_proxy(&dir, Arc::new(rules)).await;

    for (status, body, step) in [
        (201, "one", Some("1")),
        (202, "two", None),
        (203, "three", None),
        (201, "one", Some("1")),
    ] {
        let response = request(
            proxy_addr,
            "GET http://sequence.test/x HTTP/1.1\r\nHost: sequence.test\r\n\
             Connection: close\r\n\r\n",
        )
        .await;
        assert!(
            response.starts_with(&format!("HTTP/1.1 {status}")),
            "{response}"
        );
        assert!(response.ends_with(body), "{response}");
        if let Some(step) = step {
            assert!(
                response
                    .to_ascii_lowercase()
                    .contains(&format!("x-step: {step}")),
                "{response}"
            );
        }
    }
}

#[tokio::test]
async fn cumulative_rules_apply_headers_in_order() {
    init_crypto();
    let dir = temp_dir("rules-cumulative");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = origin.accept().await {
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let head = read_head(&mut socket).await;
                recorded.lock().expect("seen").push(head.clone());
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
                        "name": "one",
                        "host": "api.test",
                        "set_request_headers": [{"name": "x-order", "value": "1"}]
                    },
                    {
                        "name": "two",
                        "host": "api.test",
                        "set_request_headers": [
                            {"name": "x-order", "value": "2"},
                            {"name": "x-second", "value": "yes"}
                        ],
                        "remove_request_headers": ["x-drop"],
                        "redirect": format!("http://127.0.0.1:{}/rewritten", origin_addr.port())
                    },
                    {
                        "name": "mock",
                        "host": "mock.test",
                        "mock": {"status": 418, "headers": [{"name": "x-mock", "value": "1"}], "body": "teapot"}
                    },
                    {
                        "name": "after-mock",
                        "host": "mock.test",
                        "set_response_headers": [{"name": "x-after", "value": "1"}]
                    }
                ]
            })
            .to_string(),
        )
        .expect("save rules");
    let proxy_addr = start_proxy(&dir, Arc::new(rules)).await;

    let response = request(
        proxy_addr,
        "GET http://api.test/anything HTTP/1.1\r\nHost: api.test\r\n\
         X-Drop: yes\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    {
        let seen = seen.lock().expect("seen");
        let head = seen.first().expect("origin saw the request");
        let lower = head.to_ascii_lowercase();
        assert!(head.starts_with("GET /rewritten HTTP/1.1"), "{head}");
        assert!(lower.contains("x-order: 2"), "{head}");
        assert!(lower.contains("x-second: yes"), "{head}");
        assert!(!lower.contains("x-drop"), "{head}");
    }

    // A mock stops later rules: the response action after it must not apply.
    let response = request(
        proxy_addr,
        "GET http://mock.test/anything HTTP/1.1\r\nHost: mock.test\r\n\
         Connection: close\r\n\r\n",
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 418"), "{response}");
    assert!(response.to_ascii_lowercase().contains("x-mock: 1"));
    assert!(
        !response.to_ascii_lowercase().contains("x-after"),
        "rules after the mock must not apply:\n{response}"
    );
}

#[tokio::test]
async fn response_overrides_rewrite_status_and_body() {
    init_crypto();
    let dir = temp_dir("rules-response");
    let huge_len = 10 * 1024 * 1024 + 1;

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
                match path.as_str() {
                    "/huge" => {
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {huge_len}\r\n\
                             Connection: close\r\n\r\n"
                        );
                        let _ = socket.write_all(head.as_bytes()).await;
                        let chunk = vec![b'x'; 64 * 1024];
                        let mut sent = 0;
                        while sent < huge_len {
                            let take = (huge_len - sent).min(chunk.len());
                            if socket.write_all(&chunk[..take]).await.is_err() {
                                return;
                            }
                            sent += take;
                        }
                    }
                    _ => {
                        let body = if path == "/status" {
                            "original"
                        } else {
                            "original body"
                        };
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\
                             Content-Encoding: identity\r\nContent-Length: {}\r\n\
                             Connection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = socket.write_all(head.as_bytes()).await;
                        let _ = socket.write_all(body.as_bytes()).await;
                    }
                }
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
                        "name": "status",
                        "path_contains": "/status",
                        "response_status": 404
                    },
                    {
                        "name": "body",
                        "path_contains": "/body",
                        "response_status": 201,
                        "response_body": "replaced body"
                    },
                    {
                        "name": "huge",
                        "path_contains": "/huge",
                        "response_status": 500
                    }
                ]
            })
            .to_string(),
        )
        .expect("save rules");
    let proxy_addr = start_proxy(&dir, Arc::new(rules)).await;

    // Status-only override keeps the upstream body and its length.
    let response = request(
        proxy_addr,
        &format!(
            "GET http://127.0.0.1:{}/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Connection: close\r\n\r\n",
            origin_addr.port()
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 404"), "{response}");
    assert!(response.ends_with("original"), "{response}");
    assert!(response.to_ascii_lowercase().contains("content-length: 8"));

    // Body + status override drops Content-Encoding and sets a fresh length.
    let response = request(
        proxy_addr,
        &format!(
            "GET http://127.0.0.1:{}/body HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Connection: close\r\n\r\n",
            origin_addr.port()
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 201"), "{response}");
    assert!(response.ends_with("replaced body"), "{response}");
    let lower = response.to_ascii_lowercase();
    assert!(!lower.contains("content-encoding"), "{response}");
    assert!(lower.contains("content-length: 13"), "{response}");

    // Oversized bodies skip the override and relay untouched.
    let response = request(
        proxy_addr,
        &format!(
            "GET http://127.0.0.1:{}/huge HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Connection: close\r\n\r\n",
            origin_addr.port()
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(
        response.len() > huge_len,
        "short huge response: {}",
        response.len()
    );

    // The replaced body is captured as the response body.
    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(10).expect("recent");
        if let Some(exchange) = recent
            .iter()
            .find(|exchange| exchange.url.ends_with("/body"))
        {
            let body = exchange.response_body.as_ref().expect("captured body");
            let bytes = store
                .get_blob(&body.id)
                .expect("read blob")
                .expect("blob exists");
            assert_eq!(bytes, b"replaced body");
            assert_eq!(exchange.response_body_bytes, bytes.len());
            break;
        }
        assert!(std::time::Instant::now() < deadline, "capture not written");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn base64_body_rewrites_binary_and_retags_multipart() {
    init_crypto();
    let dir = temp_dir("rules-base64");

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
                let content_type = if path == "/multipart" {
                    "multipart/form-data; boundary=x"
                } else {
                    "text/plain"
                };
                let body = b"original";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\n\
                     Content-Encoding: identity\r\nContent-Length: {}\r\n\
                     Connection: close\r\n\r\n",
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
                "rules": [
                    {
                        "name": "binary",
                        "path_contains": "/multipart",
                        "response_body_base64": "AAEC/w=="
                    },
                    {
                        "name": "typed",
                        "path_contains": "/typed",
                        "response_body": "ignored",
                        "response_body_base64": "AAEC/w==",
                        "set_response_headers": [
                            {"name": "Content-Type", "value": "application/x-custom"}
                        ]
                    }
                ]
            })
            .to_string(),
        )
        .expect("save binary base64 rules");
    let proxy_addr = start_proxy(&dir, Arc::new(rules)).await;
    let base = format!("http://127.0.0.1:{}", origin_addr.port());

    let response = request_raw(
        proxy_addr,
        format!("GET {base}/multipart HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    )
    .await;
    let lower = String::from_utf8_lossy(&response).to_ascii_lowercase();
    assert!(lower.starts_with("http/1.1 200"), "{lower}");
    assert!(
        lower.contains("content-type: application/octet-stream"),
        "multipart body replacement must retag as octet-stream:\n{lower}"
    );
    assert!(lower.contains("content-length: 4"), "{lower}");
    assert!(!lower.contains("transfer-encoding"), "{lower}");
    assert!(!lower.contains("content-encoding"), "{lower}");
    assert!(response.ends_with(&[0x00, 0x01, 0x02, 0xff]), "{lower}");

    let response = request_raw(
        proxy_addr,
        format!("GET {base}/typed HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    )
    .await;
    let lower = String::from_utf8_lossy(&response).to_ascii_lowercase();
    assert!(
        lower.contains("content-type: application/x-custom"),
        "an explicit content-type wins:\n{lower}"
    );
    // base64 takes precedence over the UTF-8 body.
    assert!(response.ends_with(&[0x00, 0x01, 0x02, 0xff]), "{lower}");
}

#[tokio::test]
async fn regex_rules_match_host_and_path() {
    init_crypto();
    let dir = temp_dir("rules-regex");

    let origin = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin.local_addr().expect("origin addr");
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = origin.accept().await {
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let head = read_head(&mut socket).await;
                recorded.lock().expect("seen").push(head);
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
                "rules": [{
                    "name": "regex",
                    "host_regex": r"^127\.0\.0\.1$",
                    "path_regex": r"^/api/\d+\?v=2$",
                    "method": "POST",
                    "set_request_headers": [{"name": "x-regex", "value": "hit"}]
                }]
            })
            .to_string(),
        )
        .expect("save rules");
    let proxy_addr = start_proxy(&dir, Arc::new(rules)).await;
    let base = format!("http://127.0.0.1:{}", origin_addr.port());

    let response = request(
        proxy_addr,
        &format!(
            "POST {base}/api/42?v=2 HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Content-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    // Query string, non-numeric path, wrong method and wrong host all miss.
    for (method, path) in [
        ("POST", "/api/x?v=2"),
        ("POST", "/api/42?v=3"),
        ("GET", "/api/42?v=2"),
    ] {
        let response = request(
            proxy_addr,
            &format!(
                "{method} {base}{path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\
                 Content-Length: 0\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    }

    let seen = seen.lock().expect("seen");
    assert_eq!(seen.len(), 4);
    assert!(seen[0].to_ascii_lowercase().contains("x-regex: hit"));
    for head in &seen[1..] {
        assert!(
            !head.to_ascii_lowercase().contains("x-regex"),
            "regex rule must not match:\n{head}"
        );
    }
}

#[tokio::test]
async fn request_body_rewrite_reaches_h1_origin_and_is_captured() {
    init_crypto();
    let dir = temp_dir("rules-request-body");
    let (origin_addr, seen) = start_body_origin().await;

    let rules = RuleStore::open(&dir.join("rules.json")).expect("rules");
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [
                    {"name": "text", "path_contains": "/rewrite", "request_body": "replaced body"},
                    {"name": "binary", "path_contains": "/binary",
                     "request_body": "ignored", "request_body_base64": "AAEC/w=="},
                    {"name": "trailers", "path_contains": "/trailers", "request_body": "x"}
                ]
            })
            .to_string(),
        )
        .expect("save rules");
    let proxy_addr = start_proxy(&dir, Arc::new(rules)).await;
    let base = format!("http://127.0.0.1:{}", origin_addr.port());

    let response = request(
        proxy_addr,
        &format!(
            "POST {base}/rewrite HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Content-Type: text/plain\r\nContent-Length: 8\r\n\
             Connection: close\r\n\r\noriginal"
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    let response = request_raw(
        proxy_addr,
        format!(
            "POST {base}/binary HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Content-Type: application/octet-stream\r\nContent-Length: 8\r\n\
             Connection: close\r\n\r\noriginal"
        ),
    )
    .await;
    assert!(
        String::from_utf8_lossy(&response).starts_with("HTTP/1.1 200"),
        "{}",
        String::from_utf8_lossy(&response)
    );

    // A chunked body with a trailer is re-framed as a plain content length.
    let response = request(
        proxy_addr,
        &format!(
            "POST {base}/trailers HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Transfer-Encoding: chunked\r\nTrailer: grpc-status\r\n\
             Connection: close\r\n\r\n8\r\noriginal\r\n0\r\ngrpc-status: 0\r\n\r\n"
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");

    {
        let seen = seen.lock().expect("seen");
        assert_eq!(seen.len(), 3);
        let (head, body) = &seen[0];
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("content-length: 13"), "{head}");
        assert_eq!(body, b"replaced body");

        let (head, body) = &seen[1];
        assert!(
            head.to_ascii_lowercase().contains("content-length: 4"),
            "{head}"
        );
        assert_eq!(body, &[0, 0x01, 0x02, 0xff]);

        let (head, body) = &seen[2];
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("content-length: 1"), "{head}");
        assert!(
            !lower.contains("transfer-encoding"),
            "replacement must not stay chunked:\n{head}"
        );
        assert!(!lower.contains("grpc-status"), "trailer leaked:\n{head}");
        assert_eq!(body, b"x");
    }

    // Capture reflects the body that was actually sent.
    let store = htk_core::Store::open(&dir.join("store")).expect("store");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(10).expect("recent");
        let rewrite = recent
            .iter()
            .find(|exchange| exchange.url.ends_with("/rewrite"));
        let binary = recent
            .iter()
            .find(|exchange| exchange.url.ends_with("/binary"));
        if let (Some(rewrite), Some(binary)) = (rewrite, binary) {
            let body = store
                .get_blob(&rewrite.request_body.as_ref().expect("text body").id)
                .expect("blob")
                .expect("blob exists");
            assert_eq!(body, b"replaced body");
            assert_eq!(rewrite.request_body_bytes, 13);
            let body = store
                .get_blob(&binary.request_body.as_ref().expect("binary body").id)
                .expect("blob")
                .expect("blob exists");
            assert_eq!(body, vec![0, 0x01, 0x02, 0xff]);
            assert_eq!(binary.request_body_bytes, 4);
            break;
        }
        assert!(std::time::Instant::now() < deadline, "capture not written");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Read heads and bodies from accepted requests, tolerating both framing
/// styles, and answer `200 ok`.
async fn start_body_origin() -> (SocketAddr, Arc<Mutex<Vec<(String, Vec<u8>)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("origin addr");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let head = read_head(&mut socket).await;
                let lower = head.to_ascii_lowercase();
                let mut body = Vec::new();
                if lower.contains("transfer-encoding: chunked") {
                    loop {
                        let line = read_line(&mut socket).await;
                        let size = usize::from_str_radix(line.trim(), 16).unwrap_or(0);
                        if size == 0 {
                            // Drain trailers up to the blank line.
                            loop {
                                if read_line(&mut socket).await.trim().is_empty() {
                                    break;
                                }
                            }
                            break;
                        }
                        let mut chunk = vec![0u8; size + 2];
                        socket.read_exact(&mut chunk).await.expect("chunk");
                        chunk.truncate(size);
                        body.extend_from_slice(&chunk);
                    }
                } else if let Some(length) = lower
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                {
                    let length = length.trim().parse::<usize>().unwrap_or(0);
                    body = vec![0u8; length];
                    socket.read_exact(&mut body).await.expect("body");
                }
                recorded.lock().expect("seen").push((head, body));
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
    (addr, seen)
}

async fn read_line<S>(stream: &mut S) -> String
where
    S: tokio::io::AsyncRead + Unpin,
{
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = stream.read(&mut byte).await.expect("read line");
        assert!(read > 0, "EOF in line");
        line.push(byte[0]);
        if line.ends_with(b"\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&line).into_owned()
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

async fn request(proxy: SocketAddr, request: &str) -> String {
    String::from_utf8_lossy(&request_raw(proxy, request.to_string()).await).into_owned()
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
