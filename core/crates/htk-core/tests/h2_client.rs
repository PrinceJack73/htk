//! HTTP/2 from the client side of the MITM tunnel: a browser-style CONNECT +
//! TLS + h2 client talks to the proxy, which fetches from an h2 or h1 origin.

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use base64::Engine;
use bytes::Bytes;
use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, RuleStore, Store, UpstreamPool};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_rustls::TlsConnector;

#[derive(Clone, Copy, PartialEq, Eq)]
enum OriginKind {
    H1,
    H2,
}

#[tokio::test]
async fn h2_client_to_h2_origin() {
    run(OriginKind::H2, "h2").await;
}

#[tokio::test]
async fn h2_client_streams_large_uploads() {
    large_upload(OriginKind::H1).await;
    large_upload(OriginKind::H2).await;
}

async fn large_upload(kind: OriginKind) {
    init_crypto();
    let dir = temp_dir(match kind {
        OriginKind::H1 => "h2-client-stream-h1",
        OriginKind::H2 => "h2-client-stream-h2",
    });
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin_addr = start_origin(kind, Arc::clone(&origin_ca)).await;

    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);
    let proxy_addr = start_proxy(&dir, Arc::clone(&proxy_ca), origin_tls, None, None).await;

    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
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
    let (sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    const LEN: usize = 3 * 1024 * 1024;
    let body = vec![b'u'; LEN];
    let url = format!("https://localhost:{}/post", origin_addr.port());
    let (status, echoed) = request_with_large_body(&sender, &url, &body).await;
    assert_eq!(status, 200);
    assert_eq!(echoed.len(), LEN, "origin did not echo the whole upload");

    let store = Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(exchange) = store
            .recent(10)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.method == "POST")
        {
            assert_eq!(exchange.request_body_bytes, LEN);
            assert!(
                exchange.request_body.is_none(),
                "a body over max_body_bytes must not be stored"
            );
            return;
        }
        assert!(Instant::now() < deadline, "upload not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Send a large h2 upload with flow-control capacity waits, then read the echo.
async fn request_with_large_body(
    sender: &h2::client::SendRequest<Bytes>,
    url: &str,
    body: &[u8],
) -> (u16, Vec<u8>) {
    let request = http::Request::builder()
        .method("POST")
        .uri(url)
        .body(())
        .expect("request");
    let mut ready = sender.clone().ready().await.expect("h2 ready");
    let (response, mut stream) = ready.send_request(request, false).expect("send");

    let mut offset = 0;
    while offset < body.len() {
        let available = stream.capacity();
        if available == 0 {
            stream.reserve_capacity(64 * 1024);
            std::future::poll_fn(|cx| stream.poll_capacity(cx))
                .await
                .expect("capacity")
                .expect("capacity");
            continue;
        }
        let take = available.min(body.len() - offset);
        let last = offset + take == body.len();
        stream
            .send_data(Bytes::copy_from_slice(&body[offset..offset + take]), last)
            .expect("body chunk");
        offset += take;
    }

    let response = response.await.expect("response");
    let status = response.status().as_u16();
    let mut recv = response.into_body();
    let mut echoed = Vec::new();
    while let Some(chunk) = recv.data().await {
        let chunk = chunk.expect("echo chunk");
        echoed.extend_from_slice(&chunk);
        let _ = recv.flow_control().release_capacity(chunk.len());
    }
    (status, echoed)
}

#[tokio::test]
async fn h2_client_to_h1_origin() {
    run(OriginKind::H1, "http/1.1").await;
}

async fn run(kind: OriginKind, expected_protocol: &str) {
    init_crypto();
    let dir = temp_dir(match kind {
        OriginKind::H1 => "h2-client-h1",
        OriginKind::H2 => "h2-client-h2",
    });
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin_addr = start_origin(kind, Arc::clone(&origin_ca)).await;

    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);
    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[{"name":"override","path_contains":"/override",
                 "response_status":202,"response_body":"rewritten by rule"}]}"#,
        )
        .expect("save rules");
    let proxy_addr = start_proxy(
        &dir,
        Arc::clone(&proxy_ca),
        origin_tls,
        Some(Arc::clone(&rules)),
        None,
    )
    .await;

    // CONNECT to the origin, then TLS with ALPN h2 to the proxy.
    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    let connect = format!(
        "CONNECT localhost:{} HTTP/1.1\r\nHost: localhost:{}\r\n\r\n",
        origin_addr.port(),
        origin_addr.port()
    );
    tcp.write_all(connect.as_bytes())
        .await
        .expect("CONNECT write");
    tcp.flush().await.expect("CONNECT flush");
    let head = read_head(&mut tcp).await;
    assert!(head.starts_with("HTTP/1.1 200"), "CONNECT reply:\n{head}");

    let client_tls = trust(proxy_ca.ca_pem(), &[b"h2"]);
    let name = rustls::pki_types::ServerName::try_from("localhost").expect("server name");
    let tls = TlsConnector::from(client_tls)
        .connect(name, tcp)
        .await
        .expect("TLS to proxy");
    assert_eq!(tls.get_ref().1.alpn_protocol(), Some(&b"h2"[..]));

    let (sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let base = format!("https://localhost:{}", origin_addr.port());
    let (status, _, body, _) = request(&sender, "GET", &format!("{base}/hello"), &[], b"").await;
    assert_eq!(status, 200);
    assert_eq!(body, b"hello from origin");

    let (status, _, body, _) = request(
        &sender,
        "POST",
        &format!("{base}/post"),
        &[("x-trace", "abc123")],
        b"uploaded text",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body, b"uploaded text");

    let (status, headers, body, _) =
        request(&sender, "GET", &format!("{base}/big"), &[], b"").await;
    assert_eq!(status, 200);
    assert_eq!(body.len(), 256 * 1024);
    assert!(headers
        .iter()
        .any(|(name, value)| name == "x-origin" && value == expected_protocol));

    // Trailers (gRPC-style metadata) survive both origin kinds.
    let (status, _, body, trailers) =
        request(&sender, "GET", &format!("{base}/trailers"), &[], b"").await;
    assert_eq!(status, 200);
    assert_eq!(body, b"{}");
    assert_eq!(
        trailers,
        [
            ("grpc-status".to_string(), "0".to_string()),
            ("grpc-message".to_string(), "OK".to_string())
        ]
    );

    // A response override is buffered and rewritten before the h2 HEADERS
    // frame goes out, for both origin kinds.
    let (status, headers, body, _) =
        request(&sender, "GET", &format!("{base}/override"), &[], b"").await;
    assert_eq!(status, 202);
    assert_eq!(body, b"rewritten by rule");
    assert!(
        headers
            .iter()
            .any(|(name, value)| name == "content-length" && value == "17"),
        "{headers:?}"
    );

    // Request trailers go upstream over h2 (skipped for the h1 origin, which
    // is covered by the h2_upstream request-trailer test and proxy units).
    if kind == OriginKind::H2 {
        let (status, _, body, _) = request_with_trailers(
            &sender,
            "POST",
            &format!("{base}/request-trailers"),
            &[],
            b"{}",
            &[("x-req-trailer", "abc")],
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body, b"abc");
    }

    // The whole exchange is captured, including the upstream protocol.
    let store = Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(10).expect("recent");
        if recent.len() >= 3 {
            assert!(recent
                .iter()
                .all(|exchange| exchange.protocol == expected_protocol));
            assert!(recent.iter().any(|exchange| exchange.method == "POST"
                && exchange.request_body_bytes == b"uploaded text".len()));
            return;
        }
        assert!(Instant::now() < deadline, "exchanges not captured yet");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn h2_content_length_body_with_trailers_reaches_h1_origin() {
    init_crypto();
    let dir = temp_dir("h2-client-trailers-h1");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin_addr = start_h1_trailer_origin(Arc::clone(&origin_ca)).await;

    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);
    let proxy_addr = start_proxy(&dir, Arc::clone(&proxy_ca), origin_tls, None, None).await;

    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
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
    let (sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let url = format!("https://localhost:{}/echo", origin_addr.port());

    // A Content-Length body with trailers cannot stay length-framed on h1:
    // the upstream gets chunked framing and the trailer block.
    let body = b"trailer upload";
    let (status, _, reply, _) = request_with_trailers(
        &sender,
        "POST",
        &url,
        &[("content-length", "14"), ("trailer", "x-req-trailer")],
        body,
        &[("x-req-trailer", "abc")],
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        reply, b"chunked|abc|14",
        "trailers must survive a Content-Length h2 body over an h1 upstream"
    );

    // No trailers: the whole body is in the peeked frame with END_STREAM, so
    // Content-Length is kept on the h1 upstream.
    let (status, _, reply, _) = request_with_trailers(
        &sender,
        "POST",
        &url,
        &[("content-length", "4")],
        b"full",
        &[],
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(reply, b"length||4");

    // A body without Content-Length keeps the existing chunked + trailer path.
    let (status, _, reply, _) = request_with_trailers(
        &sender,
        "POST",
        &url,
        &[],
        b"streamed",
        &[("x-req-trailer", "xyz")],
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(reply, b"chunked|xyz|8");
}

/// h1 TLS origin that echoes how the request body was framed and the value of
/// its `x-req-trailer` trailer, so the proxy's re-framing is observable.
async fn start_h1_trailer_origin(ca: Arc<Ca>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("origin addr");
    let acceptor = ca.acceptor_with_alpn(&[b"http/1.1"]).expect("h1 acceptor");

    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(socket).await else {
                    return;
                };
                loop {
                    let head = read_head(&mut tls).await;
                    if head.is_empty() {
                        return;
                    }
                    let lower = head.to_ascii_lowercase();
                    let chunked = lower.contains("transfer-encoding: chunked");
                    let mut body = Vec::new();
                    let mut trailer_value = String::new();

                    if chunked {
                        loop {
                            let line = read_crlf_line(&mut tls).await;
                            let size = usize::from_str_radix(
                                line.trim().split(';').next().unwrap_or(""),
                                16,
                            )
                            .unwrap_or(0);
                            if size == 0 {
                                loop {
                                    let trailer = read_crlf_line(&mut tls).await;
                                    if trailer.trim().is_empty() {
                                        break;
                                    }
                                    if let Some((name, value)) = trailer.split_once(':') {
                                        if name.trim().eq_ignore_ascii_case("x-req-trailer") {
                                            trailer_value = value.trim().to_string();
                                        }
                                    }
                                }
                                break;
                            }
                            let mut chunk = vec![0u8; size + 2];
                            tls.read_exact(&mut chunk).await.expect("origin chunk");
                            chunk.truncate(size);
                            body.extend_from_slice(&chunk);
                        }
                    } else {
                        let length = head
                            .lines()
                            .filter_map(|line| line.split_once(':'))
                            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                            .and_then(|(_, value)| value.trim().parse().ok())
                            .unwrap_or(0);
                        body = vec![0u8; length];
                        if length > 0 {
                            tls.read_exact(&mut body).await.expect("origin body");
                        }
                    }

                    let framing = if chunked { "chunked" } else { "length" };
                    let reply = format!("{framing}|{trailer_value}|{}", body.len());
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\
                         Connection: keep-alive\r\n\r\n{reply}",
                        reply.len()
                    );
                    if tls.write_all(response.as_bytes()).await.is_err()
                        || tls.flush().await.is_err()
                    {
                        return;
                    }
                }
            });
        }
    });

    addr
}

#[tokio::test]
async fn h2_client_rules_can_mock_a_response() {
    init_crypto();
    let dir = temp_dir("h2-client-rules");
    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[{"name":"mock","host":"mocked.test","mock":{"status":201,"headers":[{"name":"x-rule","value":"mock"}],"body":"mocked body"}}]}"#,
        )
        .expect("save rules");
    let proxy_addr = start_proxy(
        &dir,
        Arc::clone(&proxy_ca),
        trust(proxy_ca.ca_pem(), &[b"h2", b"http/1.1"]),
        Some(rules),
        None,
    )
    .await;

    // CONNECT target is only an authority for the tunnel; the mock answers
    // before any origin connection is made.
    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    tcp.write_all(b"CONNECT mocked.test:443 HTTP/1.1\r\nHost: mocked.test:443\r\n\r\n")
        .await
        .expect("CONNECT");
    tcp.flush().await.expect("flush");
    assert!(read_head(&mut tcp).await.starts_with("HTTP/1.1 200"));

    let client_tls = trust(proxy_ca.ca_pem(), &[b"h2"]);
    let name = rustls::pki_types::ServerName::try_from("mocked.test").expect("name");
    let tls = TlsConnector::from(client_tls)
        .connect(name, tcp)
        .await
        .expect("TLS");
    let (sender, connection) = h2::client::handshake(tls).await.expect("h2");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let (status, headers, body, _) =
        request(&sender, "GET", "https://mocked.test/anything", &[], b"").await;
    assert_eq!(status, 201);
    assert_eq!(body, b"mocked body");
    assert!(headers
        .iter()
        .any(|(name, value)| name == "x-rule" && value == "mock"));
}

#[tokio::test]
async fn h2_client_extended_connect_carries_websocket_frames() {
    init_crypto();
    let dir = temp_dir("h2-client-ws");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));

    // Minimal h1 WebSocket origin: upgrade, greet, then echo one frame.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = listener.local_addr().expect("origin addr");
    let acceptor = origin_ca
        .acceptor_with_alpn(&[b"http/1.1"])
        .expect("h1 acceptor");
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.expect("accept");
        let mut tls = acceptor.accept(socket).await.expect("origin TLS");
        let head = read_head(&mut tls).await;
        assert!(
            head.starts_with("GET /ws-redirected HTTP/1.1"),
            "handshake:\n{head}"
        );
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("upgrade: websocket"));
        assert!(lower.contains("sec-websocket-key:"));
        assert!(lower.contains("x-rule: ws"), "rule header missing:\n{head}");
        assert!(!lower.contains("x-drop"), "removed header present:\n{head}");
        tls.write_all(
            b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
              Connection: Upgrade\r\nSec-WebSocket-Accept: test-accept\r\n\r\n",
        )
        .await
        .expect("101");
        tls.write_all(&[0x81, 8]).await.expect("head");
        tls.write_all(b"hello ws").await.expect("greeting");
        tls.flush().await.expect("flush");

        let mut header = [0u8; 2];
        tls.read_exact(&mut header).await.expect("client frame");
        let length = (header[1] & 0x7f) as usize;
        let mut mask = [0u8; 4];
        tls.read_exact(&mut mask).await.expect("mask");
        let mut payload = vec![0u8; length];
        tls.read_exact(&mut payload).await.expect("payload");
        for (index, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
        let mut echo = vec![0x81, payload.len() as u8];
        echo.extend_from_slice(&payload);
        tls.write_all(&echo).await.expect("echo");
        tls.flush().await.expect("flush");
    });

    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);
    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [{
                    "name": "ws",
                    "host": "localhost",
                    "method": "GET",
                    "set_request_headers": [{"name": "x-rule", "value": "ws"}],
                    "remove_request_headers": ["x-drop"],
                    "redirect": format!("https://localhost:{}/ws-redirected", origin_addr.port()),
                    "set_response_headers": [{"name": "x-response-rule", "value": "1"}]
                }]
            })
            .to_string(),
        )
        .expect("save rules");
    let proxy_addr = start_proxy(
        &dir,
        Arc::clone(&proxy_ca),
        origin_tls,
        Some(Arc::clone(&rules)),
        None,
    )
    .await;

    // CONNECT + TLS + h2 with RFC 8441 enabled.
    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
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

    let (sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let uri = format!("https://localhost:{}/ws", origin_addr.port());
    let mut request = http::Request::builder()
        .method("CONNECT")
        .uri(uri)
        .header("x-drop", "yes")
        .body(())
        .expect("request");
    request
        .extensions_mut()
        .insert(h2::ext::Protocol::from_static("websocket"));
    let mut ready = sender.clone().ready().await.expect("h2 ready");
    let (response, mut stream) = ready.send_request(request, false).expect("CONNECT sent");
    let response = response.await.expect("upgrade response");
    assert_eq!(response.status().as_u16(), 200);
    let mut recv = response.into_body();

    // Origin greeting arrives as DATA frame(s) carrying a WebSocket frame.
    let mut greeting = Vec::new();
    while greeting.len() < 10 {
        let chunk = recv
            .data()
            .await
            .expect("greeting data")
            .expect("greeting chunk");
        let _ = recv.flow_control().release_capacity(chunk.len());
        greeting.extend_from_slice(&chunk);
    }
    assert_eq!(&greeting[..2], &[0x81, 8]);
    assert_eq!(&greeting[2..10], b"hello ws");

    // Client -> origin masked frame, echoed back unmasked.
    let mask = [1u8, 2, 3, 4];
    let mut frame = vec![0x81, 0x80 | 4, 1, 2, 3, 4];
    for (index, byte) in b"ping".iter().enumerate() {
        frame.push(byte ^ mask[index % 4]);
    }
    stream
        .send_data(Bytes::from(frame), false)
        .expect("client frame");

    let mut echo = Vec::new();
    while echo.len() < 6 {
        let chunk = recv.data().await.expect("echo data").expect("echo chunk");
        let _ = recv.flow_control().release_capacity(chunk.len());
        echo.extend_from_slice(&chunk);
    }
    assert_eq!(&echo[..2], &[0x81, 4]);
    assert_eq!(&echo[2..6], b"ping");

    // The upgrade is captured as a WebSocket exchange with frames.
    let store = Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let recent = store.recent(10).expect("recent");
        if let Some(exchange) = recent.iter().find(|exchange| exchange.status == 101) {
            assert!(
                exchange
                    .response_headers
                    .iter()
                    .any(|(name, value)| name.eq_ignore_ascii_case("x-response-rule")
                        && value == "1"),
                "response header rule missing: {:?}",
                exchange.response_headers
            );
            let frames = store.ws_frames(&exchange.id, 10).expect("frames");
            if frames.len() >= 2 {
                assert_eq!(frames[0].preview, b"hello ws");
                assert_eq!(frames[1].preview, b"ping");
                let greeting_blob = frames[0]
                    .payload_blob
                    .as_deref()
                    .expect("greeting payload blob");
                let ping_blob = frames[1]
                    .payload_blob
                    .as_deref()
                    .expect("ping payload blob");
                assert!(!greeting_blob.is_empty());
                assert!(!ping_blob.is_empty());
                assert_eq!(
                    store.get_blob(greeting_blob).expect("greeting blob"),
                    Some(b"hello ws".to_vec())
                );
                assert_eq!(
                    store.get_blob(ping_blob).expect("ping blob"),
                    Some(b"ping".to_vec())
                );
                return;
            }
        }
        assert!(Instant::now() < deadline, "websocket exchange not captured");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// RFC 8441 injection: both directions reach the right peer and are captured
/// with the injected flag. The origin is h1, so client→server frames are
/// masked on the origin hop even though they travel in DATA.
#[tokio::test]
async fn h2_client_extended_connect_injects_frames_both_ways() {
    init_crypto();
    let dir = temp_dir("h2-client-ws-inject");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = listener.local_addr().expect("origin addr");
    let acceptor = origin_ca
        .acceptor_with_alpn(&[b"http/1.1"])
        .expect("h1 acceptor");
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.expect("accept");
        let mut tls = acceptor.accept(socket).await.expect("origin TLS");
        let head = read_head(&mut tls).await;
        assert!(head.starts_with("GET /ws HTTP/1.1"), "handshake:\n{head}");
        tls.write_all(
            b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
              Connection: Upgrade\r\nSec-WebSocket-Accept: test-accept\r\n\r\n",
        )
        .await
        .expect("101");
        tls.write_all(&ws_frame_bytes(1, b"hello ws"))
            .await
            .expect("greeting");
        tls.flush().await.expect("flush");

        let mut buffered = Vec::new();
        let mut chunk = [0u8; 1024];
        while let Ok(read) = tls.read(&mut chunk).await {
            if read == 0 {
                break;
            }
            buffered.extend_from_slice(&chunk[..read]);
            while let Some((opcode, payload)) = take_ws_frame(&mut buffered) {
                tls.write_all(&ws_frame_bytes(opcode, &payload))
                    .await
                    .expect("echo");
                tls.flush().await.expect("flush");
            }
        }
    });

    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);
    let (proxy_addr, capture) =
        start_proxy_capture(&dir, Arc::clone(&proxy_ca), origin_tls, None, None).await;

    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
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
    let (sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let uri = format!("https://localhost:{}/ws", origin_addr.port());
    let mut request = http::Request::builder()
        .method("CONNECT")
        .uri(uri)
        .body(())
        .expect("request");
    request
        .extensions_mut()
        .insert(h2::ext::Protocol::from_static("websocket"));
    let mut ready = sender.clone().ready().await.expect("h2 ready");
    let (response, _stream) = ready.send_request(request, false).expect("CONNECT sent");
    let response = response.await.expect("upgrade response");
    assert_eq!(response.status().as_u16(), 200);
    let mut recv = response.into_body();

    let mut buffered = Vec::new();
    let (opcode, payload) = recv_ws_frame(&mut recv, &mut buffered).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"hello ws".as_slice()));

    let store = Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange_id = loop {
        if let Some(exchange) = store
            .recent(10)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.status == 101)
        {
            break exchange.id;
        }
        assert!(Instant::now() < deadline, "websocket exchange not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let registry = capture.ws_tunnels();
    while !registry.is_live(&exchange_id) {
        assert!(
            Instant::now() < deadline,
            "h2 tunnel never registered as live"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let frame = inject_tunnel_frame(
        &registry,
        &exchange_id,
        htk_core::WsDirection::ClientToServer,
        1,
        b"rpc h2",
    )
    .await;
    assert!(frame.row.injected);
    assert!(frame.row.client_to_server);
    let (opcode, payload) = recv_ws_frame(&mut recv, &mut buffered).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"rpc h2".as_slice()));

    let frame = inject_tunnel_frame(
        &registry,
        &exchange_id,
        htk_core::WsDirection::ServerToClient,
        2,
        &[9, 8, 7],
    )
    .await;
    assert!(frame.row.injected);
    assert!(!frame.row.client_to_server);
    let (opcode, payload) = recv_ws_frame(&mut recv, &mut buffered).await;
    assert_eq!(opcode, 2);
    assert_eq!(payload, [9, 8, 7]);

    // Both injected frames are stored with the flag, in send order.
    let frames = wait_for_injected(&store, &exchange_id, 2).await;
    let injected: Vec<_> = frames.iter().filter(|frame| frame.injected).collect();
    assert_eq!(injected.len(), 2);
    assert_eq!(
        injected
            .iter()
            .map(|frame| (frame.client_to_server, frame.opcode))
            .collect::<Vec<_>>(),
        vec![(true, 1), (false, 2)]
    );
}

/// RFC 8441 fragmented injection: the message is written as one DATA unit and
/// captured as one reassembled message with every fragment tagged injected.
#[tokio::test]
async fn h2_client_extended_connect_injects_a_fragmented_message() {
    init_crypto();
    let dir = temp_dir("h2-client-ws-fragments");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = listener.local_addr().expect("origin addr");
    let acceptor = origin_ca
        .acceptor_with_alpn(&[b"http/1.1"])
        .expect("h1 acceptor");
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.expect("accept");
        let mut tls = acceptor.accept(socket).await.expect("origin TLS");
        let head = read_head(&mut tls).await;
        assert!(head.starts_with("GET /ws HTTP/1.1"), "handshake:\n{head}");
        tls.write_all(
            b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
              Connection: Upgrade\r\nSec-WebSocket-Accept: test-accept\r\n\r\n",
        )
        .await
        .expect("101");
        tls.write_all(&ws_frame_bytes(1, b"hello ws"))
            .await
            .expect("greeting");
        tls.flush().await.expect("flush");
        let mut chunk = [0u8; 1024];
        while let Ok(read) = tls.read(&mut chunk).await {
            if read == 0 {
                break;
            }
        }
    });

    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);
    let (proxy_addr, capture) =
        start_proxy_capture(&dir, Arc::clone(&proxy_ca), origin_tls, None, None).await;

    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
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
    let (sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let uri = format!("https://localhost:{}/ws", origin_addr.port());
    let mut request = http::Request::builder()
        .method("CONNECT")
        .uri(uri)
        .body(())
        .expect("request");
    request
        .extensions_mut()
        .insert(h2::ext::Protocol::from_static("websocket"));
    let mut ready = sender.clone().ready().await.expect("h2 ready");
    let (response, _stream) = ready.send_request(request, false).expect("CONNECT sent");
    let response = response.await.expect("upgrade response");
    assert_eq!(response.status().as_u16(), 200);
    let mut recv = response.into_body();

    let mut buffered = Vec::new();
    let (opcode, payload) = recv_ws_frame(&mut recv, &mut buffered).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"hello ws".as_slice()));

    let store = Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange_id = loop {
        if let Some(exchange) = store
            .recent(10)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.status == 101)
        {
            break exchange.id;
        }
        assert!(Instant::now() < deadline, "websocket exchange not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let registry = capture.ws_tunnels();
    while !registry.is_live(&exchange_id) {
        assert!(
            Instant::now() < deadline,
            "h2 tunnel never registered as live"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let text = [
        htk_core::ws::OutgoingFrame {
            opcode: 1,
            payload: b"hel",
            fin: false,
        },
        htk_core::ws::OutgoingFrame {
            opcode: 0,
            payload: b"lo",
            fin: true,
        },
    ];
    let receiver = registry
        .send_message(&exchange_id, htk_core::WsDirection::ServerToClient, &text)
        .expect("queued message");
    let captured = match tokio::time::timeout(Duration::from_secs(5), receiver)
        .await
        .expect("injection reply")
        .expect("pump replied")
    {
        htk_core::InjectionReply::CapturedMessage(frames) => frames,
        other => panic!("expected a captured message, got {other:?}"),
    };
    assert_eq!(captured.len(), 2);
    assert!(captured.iter().all(|frame| frame.row.injected));
    assert_eq!(captured[0].payload, b"hello");
    assert!(captured[0].row.reassembled);

    let (opcode, payload) = recv_ws_frame(&mut recv, &mut buffered).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"hel".as_slice()));
    let (opcode, payload) = recv_ws_frame(&mut recv, &mut buffered).await;
    assert_eq!((opcode, payload.as_slice()), (0, b"lo".as_slice()));

    let frames = wait_for_injected(&store, &exchange_id, 2).await;
    let injected: Vec<_> = frames.iter().filter(|frame| frame.injected).collect();
    assert_eq!(
        injected
            .iter()
            .map(|frame| (frame.opcode, frame.payload_size))
            .collect::<Vec<_>>(),
        vec![(1, 5), (0, 0)]
    );
    // The greeting also matches; the injected message is indexed once.
    let hit = store
        .search_ws_frames(&exchange_id, "hello", 10)
        .expect("search");
    assert_eq!(hit.matched, 2);
    assert_eq!(hit.frames.iter().filter(|frame| frame.injected).count(), 1);
}

async fn inject_tunnel_frame(
    registry: &htk_core::WsTunnelRegistry,
    exchange_id: &str,
    direction: htk_core::WsDirection,
    opcode: u8,
    payload: &[u8],
) -> htk_core::CapturedFrame {
    let receiver = registry
        .send(exchange_id, direction, opcode, payload, true)
        .expect("queued injection");
    match tokio::time::timeout(Duration::from_secs(5), receiver)
        .await
        .expect("injection reply")
        .expect("pump replied")
    {
        htk_core::InjectionReply::Captured(Some(frame)) => frame,
        other => panic!("expected a captured frame, got {other:?}"),
    }
}

async fn recv_ws_frame(recv: &mut h2::RecvStream, buffered: &mut Vec<u8>) -> (u8, Vec<u8>) {
    loop {
        if let Some(frame) = take_ws_frame(buffered) {
            return frame;
        }
        let chunk = recv.data().await.expect("data").expect("chunk");
        let _ = recv.flow_control().release_capacity(chunk.len());
        buffered.extend_from_slice(&chunk);
    }
}

/// One unmasked frame as an origin sends it.
fn ws_frame_bytes(opcode: u8, payload: &[u8]) -> Vec<u8> {
    assert!(payload.len() < 126);
    let mut out = vec![0x80 | (opcode & 0x0f), payload.len() as u8];
    out.extend_from_slice(payload);
    out
}

/// Remove one complete frame from `buffer`, unmasking client frames.
fn take_ws_frame(buffer: &mut Vec<u8>) -> Option<(u8, Vec<u8>)> {
    if buffer.len() < 2 {
        return None;
    }
    let masked = buffer[1] & 0x80 != 0;
    let length = (buffer[1] & 0x7f) as usize;
    let header = 2 + if masked { 4 } else { 0 };
    if buffer.len() < header + length {
        return None;
    }
    let mut mask = [0u8; 4];
    if masked {
        mask.copy_from_slice(&buffer[2..6]);
    }
    let opcode = buffer[0] & 0x0f;
    let payload = buffer[header..header + length]
        .iter()
        .enumerate()
        .map(|(index, byte)| {
            if masked {
                byte ^ mask[index % 4]
            } else {
                *byte
            }
        })
        .collect();
    buffer.drain(..header + length);
    Some((opcode, payload))
}

async fn wait_for_injected(
    store: &Store,
    exchange_id: &str,
    count: usize,
) -> Vec<htk_core::WsFrameRow> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let frames = store.ws_frames(exchange_id, count + 10).expect("frames");
        if frames.iter().filter(|frame| frame.injected).count() >= count {
            return frames;
        }
        assert!(
            Instant::now() < deadline,
            "injected frames did not reach the store"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn h2_client_extended_connect_websocket_mock() {
    init_crypto();
    let dir = temp_dir("h2-client-ws-mock");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);

    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            &serde_json::json!({
                "rules": [{
                    "name": "ws-mock",
                    "host": "mockws.test",
                    "path_regex": "^/socket$",
                    "mock_websocket": {
                        "subprotocol": "chat",
                        "frames": [{"text": "hello"}, {"binary_base64": "AAEC"}]
                    }
                }]
            })
            .to_string(),
        )
        .expect("save rules");
    let proxy_addr = start_proxy(&dir, proxy_ca.clone(), origin_tls, Some(rules), None).await;

    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    tcp.write_all(b"CONNECT mockws.test:443 HTTP/1.1\r\nHost: mockws.test:443\r\n\r\n")
        .await
        .expect("CONNECT");
    tcp.flush().await.expect("flush");
    assert!(read_head(&mut tcp).await.starts_with("HTTP/1.1 200"));

    let client_tls = trust(proxy_ca.ca_pem(), &[b"h2"]);
    let name = rustls::pki_types::ServerName::try_from("mockws.test").expect("server name");
    let tls = TlsConnector::from(client_tls)
        .connect(name, tcp)
        .await
        .expect("TLS to proxy");
    let (sender, connection) = h2::client::handshake(tls).await.expect("h2 handshake");
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let mut request = http::Request::builder()
        .method("CONNECT")
        .uri("https://mockws.test/socket")
        .body(())
        .expect("request");
    request
        .extensions_mut()
        .insert(h2::ext::Protocol::from_static("websocket"));
    let mut ready = sender.clone().ready().await.expect("h2 ready");
    let (response, _stream) = ready.send_request(request, false).expect("CONNECT sent");
    let response = response.await.expect("mock upgrade response");
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|value| value.to_str().ok()),
        Some("chat")
    );
    let mut recv = response.into_body();
    let mut data = Vec::new();
    loop {
        let Some(chunk) = recv.data().await else {
            break;
        };
        let chunk = chunk.expect("mock chunk");
        let _ = recv.flow_control().release_capacity(chunk.len());
        data.extend_from_slice(&chunk);
        if data.len() >= 12 {
            break;
        }
    }
    let mut expected = vec![0x81, 5];
    expected.extend_from_slice(b"hello");
    expected.extend_from_slice(&[0x82, 3, 0x00, 0x01, 0x02]);
    expected.extend_from_slice(&[0x88, 2, 0x03, 0xe8]);
    assert_eq!(data, expected, "scripted frames plus close");

    let store = Store::open(&dir.join("store")).expect("store");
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
                assert_eq!(frames[0].preview, b"hello");
                assert_eq!(frames[1].opcode, 2);
                assert_eq!(frames[1].preview, &[0x00, 0x01, 0x02]);
                assert_eq!(frames[2].opcode, 8);
                return;
            }
        }
        assert!(Instant::now() < deadline, "mock websocket not captured");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn h2_client_response_pause_to_h2_origin() {
    response_pause(OriginKind::H2).await;
}

#[tokio::test]
async fn h2_client_response_pause_to_h1_origin() {
    response_pause(OriginKind::H1).await;
}

async fn response_pause(kind: OriginKind) {
    init_crypto();
    let dir = temp_dir(match kind {
        OriginKind::H1 => "h2-client-pause-h1",
        OriginKind::H2 => "h2-client-pause-h2",
    });
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin_addr = start_origin(kind, Arc::clone(&origin_ca)).await;

    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let origin_tls = trust(origin_ca.ca_pem(), &[b"h2", b"http/1.1"]);
    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[{"name":"pause-response","path_contains":"/paused",
                 "pause_response":true}]}"#,
        )
        .expect("save rules");
    let pause = Arc::new(htk_core::PauseStore::new(Duration::from_secs(5)));
    let proxy_addr = start_proxy(
        &dir,
        Arc::clone(&proxy_ca),
        origin_tls,
        Some(Arc::clone(&rules)),
        Some(Arc::clone(&pause)),
    )
    .await;

    let mut tcp = TcpStream::connect(proxy_addr).await.expect("connect proxy");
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
    let name = rustls::pki_types::ServerName::try_from("localhost").expect("name");
    let tls = TlsConnector::from(client_tls)
        .connect(name, tcp)
        .await
        .expect("TLS");
    let (sender, connection) = h2::client::handshake(tls).await.expect("h2");
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let url = format!("https://localhost:{}/paused", origin_addr.port());

    // CONTINUE unchanged.
    let request_sender = sender.clone();
    let request_url = url.clone();
    let task =
        tokio::spawn(async move { request(&request_sender, "GET", &request_url, &[], b"").await });
    let paused = wait_for_response_pause(&pause).await;
    assert_eq!(paused.direction, htk_core::PauseDirection::Response);
    assert_eq!(paused.status, Some(200));
    assert_eq!(paused.body, b"hello from origin");
    assert_eq!(paused.url, url);
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                ..Default::default()
            },
        )
        .expect("resolve continue");
    let (status, _, body, _) = task.await.expect("task");
    assert_eq!(status, 200);
    assert_eq!(body, b"hello from origin");

    // CONTINUE with status, headers and a binary body.
    let request_sender = sender.clone();
    let request_url = url.clone();
    let task =
        tokio::spawn(async move { request(&request_sender, "GET", &request_url, &[], b"").await });
    let paused = wait_for_response_pause(&pause).await;
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: true,
                status: Some(202),
                headers: Some(vec![(
                    "content-type".to_string(),
                    "application/octet-stream".to_string(),
                )]),
                body: Some(vec![0x00, 0x01, 0x02, 0xff]),
            },
        )
        .expect("resolve override");
    let (status, headers, body, _) = task.await.expect("task");
    assert_eq!(status, 202);
    assert_eq!(body, vec![0x00, 0x01, 0x02, 0xff]);
    assert!(
        headers
            .iter()
            .any(|(name, value)| name == "content-length" && value == "4"),
        "{headers:?}"
    );

    // ABORT answers 502.
    let request_sender = sender.clone();
    let request_url = url.clone();
    let task =
        tokio::spawn(async move { request(&request_sender, "GET", &request_url, &[], b"").await });
    let paused = wait_for_response_pause(&pause).await;
    pause
        .resolve(
            &paused.id,
            htk_core::PauseDecision {
                continue_request: false,
                ..Default::default()
            },
        )
        .expect("resolve abort");
    let (status, _, body, _) = task.await.expect("task");
    assert_eq!(status, 502);
    assert!(body.is_empty());
    assert!(pause.list().is_empty());
}

async fn wait_for_response_pause(pause: &htk_core::PauseStore) -> htk_core::PausedRequest {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(paused) = pause
            .list()
            .into_iter()
            .find(|entry| entry.rule_name == "pause-response")
        {
            return paused;
        }
        assert!(Instant::now() < deadline, "response was not paused");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// One h2 request; returns status, headers and the full body.
async fn request(
    sender: &h2::client::SendRequest<Bytes>,
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, Vec<(String, String)>, Vec<u8>, Vec<(String, String)>) {
    request_with_trailers(sender, method, url, headers, body, &[]).await
}

async fn request_with_trailers(
    sender: &h2::client::SendRequest<Bytes>,
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: &[u8],
    trailers: &[(&str, &str)],
) -> (u16, Vec<(String, String)>, Vec<u8>, Vec<(String, String)>) {
    let mut builder = http::Request::builder().method(method).uri(url);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let request = builder.body(()).expect("request");
    let mut ready = sender.clone().ready().await.expect("h2 ready");
    let end = body.is_empty() && trailers.is_empty();
    let (response, mut stream) = ready.send_request(request, end).expect("send");
    if !body.is_empty() {
        stream
            .send_data(Bytes::copy_from_slice(body), trailers.is_empty())
            .expect("send body");
    }
    if !trailers.is_empty() {
        let mut map = http::HeaderMap::new();
        for (name, value) in trailers {
            map.append(
                http::HeaderName::from_bytes(name.as_bytes()).expect("trailer name"),
                http::HeaderValue::from_str(value).expect("trailer value"),
            );
        }
        stream.send_trailers(map).expect("send trailers");
    }

    let response = response.await.expect("response");
    let status = response.status().as_u16();
    let headers: Vec<(String, String)> = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();
    let mut recv = response.into_body();
    let mut body = Vec::new();
    while let Some(chunk) = recv.data().await {
        let chunk = chunk.expect("body chunk");
        body.extend_from_slice(&chunk);
        let _ = recv.flow_control().release_capacity(chunk.len());
    }
    let trailers = recv
        .trailers()
        .await
        .expect("trailers")
        .map(|headers| {
            headers
                .iter()
                .map(|(name, value)| {
                    (
                        name.as_str().to_string(),
                        String::from_utf8_lossy(value.as_bytes()).into_owned(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    (status, headers, body, trailers)
}

async fn start_origin(kind: OriginKind, ca: Arc<Ca>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("origin addr");
    match kind {
        OriginKind::H1 => {
            let acceptor = ca.acceptor_with_alpn(&[b"http/1.1"]).expect("h1 acceptor");
            tokio::spawn(async move {
                while let Ok((socket, _)) = listener.accept().await {
                    let acceptor = acceptor.clone();
                    tokio::spawn(async move {
                        let Ok(mut tls) = acceptor.accept(socket).await else {
                            return;
                        };
                        loop {
                            let head = read_head(&mut tls).await;
                            if head.is_empty() {
                                return;
                            }
                            let mut lines = head.lines();
                            let line = lines.next().unwrap_or_default();
                            let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                            let lower = head.to_ascii_lowercase();
                            let mut body = Vec::new();
                            if lower.contains("transfer-encoding: chunked") {
                                loop {
                                    let line = read_crlf_line(&mut tls).await;
                                    let size = usize::from_str_radix(
                                        line.trim().split(';').next().unwrap_or(""),
                                        16,
                                    )
                                    .unwrap_or(0);
                                    if size == 0 {
                                        loop {
                                            if read_crlf_line(&mut tls).await.trim().is_empty() {
                                                break;
                                            }
                                        }
                                        break;
                                    }
                                    let mut chunk = vec![0u8; size + 2];
                                    tls.read_exact(&mut chunk).await.expect("origin chunk");
                                    chunk.truncate(size);
                                    body.extend_from_slice(&chunk);
                                }
                            } else {
                                let length = lines
                                    .filter_map(|line| line.split_once(':'))
                                    .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                                    .and_then(|(_, value)| value.trim().parse().ok())
                                    .unwrap_or(0);
                                body = vec![0u8; length];
                                if length > 0 {
                                    tls.read_exact(&mut body).await.expect("origin body");
                                }
                            }
                            if path == "/trailers" {
                                if tls
                                    .write_all(
                                        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\
                                          X-Origin: http/1.1\r\nConnection: keep-alive\r\n\r\n\
                                          2\r\n{}\r\n0\r\ngrpc-status: 0\r\ngrpc-message: OK\r\n\r\n",
                                    )
                                    .await
                                    .is_err()
                                    || tls.flush().await.is_err()
                                {
                                    return;
                                }
                                continue;
                            }
                            let (status, response_body) = match path.as_str() {
                                "/big" => (200, vec![b'x'; 256 * 1024]),
                                "/post" => (200, body),
                                _ => (200, b"hello from origin".to_vec()),
                            };
                            let head = format!(
                                "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\n\
                                 X-Origin: http/1.1\r\nConnection: keep-alive\r\n\r\n",
                                response_body.len()
                            );
                            if tls.write_all(head.as_bytes()).await.is_err()
                                || tls.write_all(&response_body).await.is_err()
                                || tls.flush().await.is_err()
                            {
                                return;
                            }
                        }
                    });
                }
            });
        }
        OriginKind::H2 => {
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
                                let path = request
                                    .uri()
                                    .path_and_query()
                                    .map(|value| value.as_str().to_string())
                                    .unwrap_or_default();
                                let mut body = Vec::new();
                                let mut recv = request.into_body();
                                while let Some(chunk) = recv.data().await {
                                    let chunk = chunk.expect("origin body");
                                    body.extend_from_slice(&chunk);
                                    let _ = recv.flow_control().release_capacity(chunk.len());
                                }
                                let request_trailers =
                                    recv.trailers().await.ok().flatten().unwrap_or_default();
                                if path == "/request-trailers" {
                                    let value = request_trailers
                                        .get("x-req-trailer")
                                        .map(|value| value.as_bytes().to_vec())
                                        .unwrap_or_default();
                                    let response = http::Response::builder()
                                        .status(200)
                                        .header("content-length", value.len())
                                        .header("x-origin", "h2")
                                        .body(())
                                        .expect("response");
                                    let mut send = respond
                                        .send_response(response, false)
                                        .expect("response head");
                                    let _ = send.send_data(Bytes::from(value), true);
                                    return;
                                }
                                if path == "/trailers" {
                                    let response = http::Response::builder()
                                        .status(200)
                                        .header("x-origin", "h2")
                                        .body(())
                                        .expect("response");
                                    let mut send = respond
                                        .send_response(response, false)
                                        .expect("response head");
                                    let _ = send.send_data(Bytes::from_static(b"{}"), false);
                                    let mut trailers = http::HeaderMap::new();
                                    trailers
                                        .insert("grpc-status", http::HeaderValue::from_static("0"));
                                    trailers.insert(
                                        "grpc-message",
                                        http::HeaderValue::from_static("OK"),
                                    );
                                    let _ = send.send_trailers(trailers);
                                    return;
                                }
                                let (status, response_body) = match path.as_str() {
                                    "/big" => (200u16, vec![b'x'; 256 * 1024]),
                                    "/post" => (200, body),
                                    _ => (200, b"hello from origin".to_vec()),
                                };
                                let response = http::Response::builder()
                                    .status(status)
                                    .header("content-length", response_body.len())
                                    .header("x-origin", "h2")
                                    .body(())
                                    .expect("response");
                                let mut send = respond
                                    .send_response(response, false)
                                    .expect("response head");
                                let _ = send.send_data(Bytes::from(response_body), true);
                            });
                        }
                    });
                }
            });
        }
    }
    addr
}

async fn start_proxy(
    dir: &std::path::Path,
    ca: Arc<Ca>,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    pause: Option<Arc<htk_core::PauseStore>>,
) -> SocketAddr {
    start_proxy_capture(dir, ca, upstream_tls, rules, pause)
        .await
        .0
}

/// Like [`start_proxy`] but also returns the capture bus, which owns the live
/// WebSocket tunnel registry.
async fn start_proxy_capture(
    dir: &std::path::Path,
    ca: Arc<Ca>,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    pause: Option<Arc<htk_core::PauseStore>>,
) -> (SocketAddr, CaptureBus) {
    let probe = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");
    let proxy_capture = capture.clone();
    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture: proxy_capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 1024 * 1024,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: Some(upstream_tls),
            rules,
            pause,
        })
        .await;
    });

    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return (addr, capture);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

fn trust(pem: &str, alpn: &[&[u8]]) -> Arc<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(pem_to_der(pem)).expect("trust CA");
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

/// Read one CRLF-terminated line (including the CRLF) from a test stream.
async fn read_crlf_line<S>(stream: &mut S) -> String
where
    S: AsyncRead + Unpin,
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

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "htk-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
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
