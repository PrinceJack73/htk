//! WebSocket stage 2: frames are relayed and their metadata is captured.

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use base64::Engine as _;
use htk_core::{
    init_crypto, Ca, CaptureBus, CapturedFrame, FrameLimits, ProxyConfig, RuleStore, Store,
    UpstreamPool, WsDirection,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::mpsc,
};
use tokio_rustls::TlsConnector;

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
    assert!(
        !head.to_ascii_lowercase().contains("x-htk-exchange-id"),
        "exchange id must only be returned on opt-in:\n{head}"
    );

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

#[tokio::test]
async fn websocket_upgrade_returns_opted_in_exchange_id_without_capturing_marker() {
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
         Sec-WebSocket-Version: 13\r\n\
         X-Htk-Return-Exchange-Id: 1\r\n\
         X-Custom: yes\r\n\r\n"
    );
    client
        .write_all(request.as_bytes())
        .await
        .expect("handshake");
    client.flush().await.expect("flush");

    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");
    let exchange_id = exchange_id_from_head(&head).expect("returned exchange id");
    assert!(
        exchange_id.starts_with("ex_"),
        "unexpected exchange id: {exchange_id}"
    );
    assert_eq!(read_server_frame(&mut client).await.1, b"hello");
    drop(client);

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange = loop {
        if let Some(exchange) = store
            .recent(5)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.id == exchange_id)
        {
            break exchange;
        }
        assert!(
            Instant::now() < deadline,
            "returned exchange was not captured"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(exchange.status, 101);
    assert!(
        exchange
            .request_headers
            .iter()
            .any(|(name, value)| name.eq_ignore_ascii_case("x-custom") && value == "yes"),
        "custom headers must reach the captured request"
    );
    assert!(
        exchange
            .request_headers
            .iter()
            .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-return-exchange-id")),
        "the opt-in marker must be stripped before capture: {:?}",
        exchange.request_headers
    );
    assert!(
        exchange
            .response_headers
            .iter()
            .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-exchange-id")),
        "the internal response header must not be captured: {:?}",
        exchange.response_headers
    );
}

/// WSS through a CONNECT tunnel is MITMed by the proxy CA, captured and can
/// return its exchange id to the desktop client.
#[tokio::test]
async fn websocket_connect_tunnel_returns_exchange_id_and_captures_tls_upgrade() {
    init_crypto();
    let dir = temp_dir("ws-connect-exchange");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin_addr = start_tls_ws_origin(Arc::clone(&origin_ca)).await;
    let proxy_ca = Arc::new(Ca::load_or_create(&dir.join("proxy-ca")).expect("proxy CA"));
    let upstream_tls = client_trusting(origin_ca.ca_pem());
    let (proxy_addr, store_dir) =
        start_proxy_with_upstream_tls(&dir, Arc::clone(&proxy_ca), upstream_tls).await;

    let authority = format!("127.0.0.1:{}", origin_addr.port());
    let mut raw = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    raw.write_all(format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n").as_bytes())
        .await
        .expect("CONNECT");
    raw.flush().await.expect("flush");
    let connect_head = read_head(&mut raw).await;
    assert!(
        connect_head.starts_with("HTTP/1.1 200"),
        "CONNECT failed:\n{connect_head}"
    );

    let name = rustls::pki_types::ServerName::try_from("127.0.0.1").expect("server name");
    let mut tls = TlsConnector::from(client_trusting(proxy_ca.ca_pem()))
        .connect(name, raw)
        .await
        .expect("TLS to proxy");
    let request = format!(
        "GET /socket?x=1 HTTP/1.1\r\n\
         Host: {authority}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\
         X-Htk-Return-Exchange-Id: 1\r\n\
         X-Custom: tls\r\n\r\n"
    );
    tls.write_all(request.as_bytes())
        .await
        .expect("upgrade request");
    tls.flush().await.expect("flush");
    let head = read_head(&mut tls).await;
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");
    let exchange_id = exchange_id_from_head(&head).expect("returned exchange id");
    assert_eq!(read_server_frame(&mut tls).await.1, b"hello");
    drop(tls);

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange = loop {
        if let Some(exchange) = store
            .recent(5)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.id == exchange_id)
        {
            break exchange;
        }
        assert!(Instant::now() < deadline, "TLS exchange was not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(exchange.status, 101);
    assert!(
        exchange
            .url
            .starts_with(&format!("https://{authority}/socket?x=1")),
        "unexpected captured url: {}",
        exchange.url
    );
    assert!(exchange
        .request_headers
        .iter()
        .any(|(name, value)| { name.eq_ignore_ascii_case("x-custom") && value == "tls" }));
    assert!(exchange
        .request_headers
        .iter()
        .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-return-exchange-id")));
    assert!(exchange
        .response_headers
        .iter()
        .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-exchange-id")));
}

/// Ordinary HTTP exchanges (used by Engine.IO HTTP polling) can also opt in
/// to receiving their captured exchange id without leaking the marker into
/// the capture itself.
#[tokio::test]
async fn http_exchange_returns_opted_in_exchange_id_without_capturing_marker() {
    init_crypto();
    let origin_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let origin_addr = origin_listener.local_addr().expect("origin addr");
    let origin = tokio::spawn(async move {
        let (mut stream, _) = origin_listener.accept().await.expect("accept origin");
        let head = read_head(&mut stream).await;
        assert!(
            !head
                .to_ascii_lowercase()
                .contains("x-htk-return-exchange-id"),
            "the opt-in marker must be stripped before forwarding: {head}"
        );
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Type: text/plain\r\nX-Origin: yes\r\n\r\nhello",
            )
            .await
            .expect("response");
        stream.flush().await.expect("flush");
    });
    let (proxy_addr, store_dir) = start_proxy().await;

    let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    let request = format!(
        "GET http://{origin_addr}/socket.io/?EIO=4&transport=polling HTTP/1.1\r\n\
         Host: {origin_addr}\r\n\
         X-Htk-Return-Exchange-Id: 1\r\n\
         X-Custom: poll\r\n\r\n"
    );
    client.write_all(request.as_bytes()).await.expect("request");
    client.flush().await.expect("flush");

    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 200"), "expected 200:\n{head}");
    let exchange_id = exchange_id_from_head(&head).expect("returned exchange id");
    assert!(
        exchange_id.starts_with("ex_"),
        "unexpected exchange id: {exchange_id}"
    );
    let mut body = [0u8; 5];
    client.read_exact(&mut body).await.expect("body");
    assert_eq!(&body, b"hello");
    drop(client);
    let _ = origin.await;

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange = loop {
        if let Some(exchange) = store
            .recent(5)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.id == exchange_id)
        {
            break exchange;
        }
        assert!(Instant::now() < deadline, "HTTP exchange was not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(exchange.status, 200);
    assert!(exchange
        .request_headers
        .iter()
        .any(|(name, value)| name.eq_ignore_ascii_case("x-custom") && value == "poll"));
    assert!(exchange
        .request_headers
        .iter()
        .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-return-exchange-id")));
    assert!(exchange
        .response_headers
        .iter()
        .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-exchange-id")));
}

/// A custom payload budget truncates frame payloads without affecting the
/// 256 B preview or the frame metadata.
#[tokio::test]
async fn fragmented_messages_reassemble_and_search_once() {
    init_crypto();
    let (origin_addr, _origin) = start_fragment_origin().await;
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
    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");

    // Fragmented binary message, client -> server (masked).
    let mut wire = client_frame(2, &[0xde, 0xad], false);
    wire.extend_from_slice(&client_frame(0, &[0xbe, 0xef], true));
    client.write_all(&wire).await.expect("binary fragments");
    client.flush().await.expect("flush");

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange_id = loop {
        if let Some(exchange) = store.recent(5).expect("recent").into_iter().next() {
            if exchange.status == 101 {
                break exchange.id;
            }
        }
        assert!(Instant::now() < deadline, "no 101 exchange captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };

    let frames = wait_for_frames(&store, &exchange_id, 6).await;
    assert_eq!(frames.len(), 6, "4 server + 2 client frames");

    let text_start = frames
        .iter()
        .find(|frame| frame.opcode == 1)
        .expect("text message start");
    assert!(text_start.reassembled);
    assert_eq!(text_start.message_first_sequence, text_start.sequence);
    assert_eq!(text_start.message_bytes, 11);
    assert_eq!(text_start.payload_size, 11);
    assert_eq!(
        text_start.preview, b"hello world",
        "the first frame previews the reassembled message start"
    );
    let blob = text_start.payload_blob.as_deref().expect("message blob");
    assert_eq!(
        store.get_blob(blob).expect("blob"),
        Some(b"hello world".to_vec()),
        "the first frame stores the complete message"
    );
    // Interleaved ping is its own frame, not part of the message.
    let ping = frames.iter().find(|frame| frame.opcode == 9).expect("ping");
    assert!(!ping.reassembled);
    assert_eq!(ping.payload_size, 2);
    // Continuations keep metadata/preview only: two for the server text
    // message, one for the client binary message.
    let continuations: Vec<_> = frames.iter().filter(|frame| frame.opcode == 0).collect();
    assert_eq!(continuations.len(), 3);
    for frame in continuations.iter().filter(|frame| !frame.client_to_server) {
        assert!(frame.reassembled);
        assert_eq!(frame.payload_size, 0);
        assert!(frame.payload_blob.is_none());
        assert_eq!(frame.message_first_sequence, text_start.sequence);
    }

    let hit = store
        .search_ws_frames(&exchange_id, "hello world", 100)
        .expect("text search");
    assert_eq!(hit.matched, 1, "the complete message matches exactly once");
    assert_eq!(hit.frames[0].sequence, text_start.sequence);
    assert!(hit.frames[0].reassembled);
    assert_eq!(
        store
            .search_ws_frames(&exchange_id, "world", 100)
            .expect("fragment text")
            .matched,
        1
    );

    let binary = frames
        .iter()
        .find(|frame| frame.opcode == 2)
        .expect("binary message start");
    assert!(binary.reassembled);
    assert_eq!(binary.message_bytes, 4);
    assert_eq!(binary.payload_size, 4);
    let hex_hit = store
        .search_ws_frames(&exchange_id, "deadbeef", 100)
        .expect("hex search");
    assert_eq!(hex_hit.matched, 1);
    assert_eq!(hex_hit.frames[0].sequence, binary.sequence);
    assert_eq!(
        store
            .search_ws_frames(&exchange_id, "beef", 100)
            .expect("hex suffix")
            .matched,
        1
    );
    // Keep the client open until the relayed frames are captured: closing a
    // socket with unread server frames pending resets the connection on Windows.
    drop(client);
}

/// The control plane (daemon `SendWebSocketFrame`) injects through the live
/// tunnel registry: client→server frames reach the origin, server→client frames
/// reach the browser, and both appear in the capture with the injected flag and
/// in wire order.
#[tokio::test]
async fn injected_frames_relay_both_directions_and_are_captured() {
    init_crypto();
    let (origin_addr, mut origin_frames) = start_echo_origin().await;
    let (proxy_addr, store_dir, capture) = start_proxy_capture(None, FrameLimits::default()).await;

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
    assert_eq!((opcode, payload.as_slice()), (1, b"hello".as_slice()));

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange_id = loop {
        if let Some(exchange) = store.recent(5).expect("recent").into_iter().next() {
            if exchange.status == 101 {
                break exchange.id;
            }
        }
        assert!(Instant::now() < deadline, "no 101 exchange captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };

    let registry = capture.ws_tunnels();
    while !registry.is_live(&exchange_id) {
        assert!(Instant::now() < deadline, "tunnel never registered as live");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Client -> server text: masked on the h1 hop, captured as injected.
    let text = inject_frame(
        &registry,
        &exchange_id,
        WsDirection::ClientToServer,
        1,
        b"rpc text",
    )
    .await;
    assert!(text.row.injected);
    assert!(text.row.client_to_server);
    assert_eq!(text.row.opcode, 1);
    assert_eq!(text.payload, b"rpc text");

    let received = tokio::time::timeout(Duration::from_secs(2), origin_frames.recv())
        .await
        .expect("origin frame")
        .expect("origin channel");
    assert_eq!(received, (1, b"rpc text".to_vec()));
    let (opcode, payload) = read_server_frame(&mut client).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"rpc text".as_slice()));

    // Client -> server binary keeps the exact bytes.
    let binary = inject_frame(
        &registry,
        &exchange_id,
        WsDirection::ClientToServer,
        2,
        &[0x00, 0x01, 0x02, 0xff],
    )
    .await;
    assert!(binary.row.injected);
    assert_eq!(binary.row.opcode, 2);
    assert_eq!(binary.payload, [0x00, 0x01, 0x02, 0xff]);
    let received = tokio::time::timeout(Duration::from_secs(2), origin_frames.recv())
        .await
        .expect("origin frame")
        .expect("origin channel");
    assert_eq!(received, (2, vec![0x00, 0x01, 0x02, 0xff]));
    let (opcode, payload) = read_server_frame(&mut client).await;
    assert_eq!(opcode, 2);
    assert_eq!(payload, [0x00, 0x01, 0x02, 0xff]);

    // Server -> client text goes straight to the browser.
    let down = inject_frame(
        &registry,
        &exchange_id,
        WsDirection::ServerToClient,
        1,
        b"injected down",
    )
    .await;
    assert!(down.row.injected);
    assert!(!down.row.client_to_server);
    let (opcode, payload) = read_server_frame(&mut client).await;
    assert_eq!(
        (opcode, payload.as_slice()),
        (1, b"injected down".as_slice())
    );

    // The frozen exchange keeps the injected frames flagged and ordered.
    let frames = wait_for_frames(&store, &exchange_id, 6).await;
    assert!(!frames[0].injected, "the greeting is relayed, not injected");
    let injected: Vec<_> = frames.iter().filter(|frame| frame.injected).collect();
    assert_eq!(injected.len(), 3, "text + binary + server frame");
    assert_eq!(
        injected
            .iter()
            .map(|frame| (frame.client_to_server, frame.opcode))
            .collect::<Vec<_>>(),
        vec![(true, 1), (true, 2), (false, 1)]
    );
    for frame in &injected {
        assert!(
            frame.payload_blob.is_some(),
            "injected payload was stored: {frame:?}"
        );
    }
    let hits = store
        .search_ws_frames(&exchange_id, "rpc text", 10)
        .expect("payload search");
    assert_eq!(hits.matched, 2, "injected text and its echo are indexed");
    assert!(
        hits.frames.iter().any(|frame| frame.injected),
        "the injected frame is searchable"
    );

    drop(client);
    // Closing the socket unregisters the tunnel: injection now fails.
    let closed_deadline = Instant::now() + Duration::from_secs(2);
    while registry.is_live(&exchange_id) {
        assert!(
            Instant::now() < closed_deadline,
            "closed tunnel stayed registered"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(matches!(
        registry.send(&exchange_id, WsDirection::ClientToServer, 1, b"late", true),
        Err(htk_core::InjectError::NotLive)
    ));
    assert!(registry.is_empty(), "no tunnel entries leak");
}

/// A fragmented message is queued and written as one unit: the origin sees the
/// fragments in order and the capture reassembles them into one searchable
/// message.
#[tokio::test]
async fn injected_fragmented_messages_reach_the_origin_and_reassemble() {
    init_crypto();
    let (origin_addr, mut origin_messages) = start_message_origin().await;
    let (proxy_addr, store_dir, capture) = start_proxy_capture(None, FrameLimits::default()).await;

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
    assert_eq!((opcode, payload.as_slice()), (1, b"hello".as_slice()));

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(5);
    let exchange_id = loop {
        if let Some(exchange) = store.recent(5).expect("recent").into_iter().next() {
            if exchange.status == 101 {
                break exchange.id;
            }
        }
        assert!(Instant::now() < deadline, "no 101 exchange captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let registry = capture.ws_tunnels();
    while !registry.is_live(&exchange_id) {
        assert!(Instant::now() < deadline, "tunnel never registered as live");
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
            payload: b"lo ",
            fin: false,
        },
        htk_core::ws::OutgoingFrame {
            opcode: 0,
            payload: b"world",
            fin: true,
        },
    ];
    let captured =
        inject_message(&registry, &exchange_id, WsDirection::ClientToServer, &text).await;
    assert_eq!(captured.len(), 3);
    assert!(captured.iter().all(|frame| frame.row.injected));
    assert_eq!(captured[0].row.opcode, 1);
    assert!(captured[0].row.reassembled);
    assert_eq!(captured[0].payload, b"hello world");
    assert_eq!(captured[0].row.message_bytes, 11);

    let received = tokio::time::timeout(Duration::from_secs(2), origin_messages.recv())
        .await
        .expect("origin message")
        .expect("origin channel");
    assert_eq!(received, (1, b"hello world".to_vec()));
    let (opcode, payload) = read_server_frame(&mut client).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"hello world".as_slice()));

    // Binary fragments keep their exact bytes and reassemble for hex search.
    let binary = [
        htk_core::ws::OutgoingFrame {
            opcode: 2,
            payload: &[0xde, 0xad],
            fin: false,
        },
        htk_core::ws::OutgoingFrame {
            opcode: 0,
            payload: &[0xbe, 0xef],
            fin: true,
        },
    ];
    let captured = inject_message(
        &registry,
        &exchange_id,
        WsDirection::ClientToServer,
        &binary,
    )
    .await;
    assert_eq!(captured.len(), 2);
    assert_eq!(captured[0].payload, [0xde, 0xad, 0xbe, 0xef]);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), origin_messages.recv())
            .await
            .expect("origin binary message")
            .expect("origin channel"),
        (2, vec![0xde, 0xad, 0xbe, 0xef])
    );
    let _ = read_server_frame(&mut client).await;

    // A relayed frame written right after the injection is a separate message,
    // never spliced between the injected fragments.
    client
        .write_all(&client_text_frame(b"after"))
        .await
        .expect("relayed frame");
    client.flush().await.expect("flush");
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), origin_messages.recv())
            .await
            .expect("relayed message")
            .expect("origin channel"),
        (1, b"after".to_vec())
    );
    let _ = read_server_frame(&mut client).await;

    // Every injected fragment is stored and tagged; only message starts own the
    // payload, and the full-payload index sees each message exactly once.
    let frames = wait_for_frames(&store, &exchange_id, 9).await;
    let injected: Vec<_> = frames.iter().filter(|frame| frame.injected).collect();
    assert_eq!(
        injected
            .iter()
            .map(|frame| frame.opcode)
            .collect::<Vec<_>>(),
        vec![1, 0, 0, 2, 0]
    );
    let injected_sequences: Vec<u64> = injected.iter().map(|frame| frame.sequence).collect();
    // Fragments of each message are contiguous; a relayed echo may sit between
    // the two injected messages.
    assert_eq!(
        &injected_sequences[..3],
        &(injected_sequences[0]..injected_sequences[0] + 3).collect::<Vec<_>>()[..],
        "text fragments are contiguous"
    );
    assert_eq!(
        &injected_sequences[3..],
        &(injected_sequences[3]..injected_sequences[3] + 2).collect::<Vec<_>>()[..],
        "binary fragments are contiguous"
    );
    assert_eq!(injected[0].payload_size, 11);
    assert!(injected[0].reassembled);
    assert_eq!(injected[3].payload_size, 4);
    let text_hit = store
        .search_ws_frames(&exchange_id, "hello world", 10)
        .expect("text search");
    // The injected message and the origin's echo each match once.
    assert_eq!(text_hit.matched, 2);
    assert!(text_hit.frames.iter().any(|frame| frame.injected));
    assert!(
        text_hit
            .frames
            .iter()
            .filter(|frame| frame.injected)
            .count()
            == 1,
        "the fragmented message is indexed once, on its first frame"
    );
    let hex_hit = store
        .search_ws_frames(&exchange_id, "deadbeef", 10)
        .expect("hex search");
    assert_eq!(hex_hit.matched, 2);
    assert!(hex_hit.frames.iter().any(|frame| frame.injected));

    drop(client);
}

async fn inject_message(
    registry: &htk_core::WsTunnelRegistry,
    exchange_id: &str,
    direction: WsDirection,
    frames: &[htk_core::ws::OutgoingFrame<'_>],
) -> Vec<CapturedFrame> {
    let receiver = registry
        .send_message(exchange_id, direction, frames)
        .expect("queued message");
    match tokio::time::timeout(Duration::from_secs(5), receiver)
        .await
        .expect("injection reply")
        .expect("pump replied")
    {
        htk_core::InjectionReply::CapturedMessage(frames) => frames,
        other => panic!("expected a captured message, got {other:?}"),
    }
}

async fn inject_frame(
    registry: &htk_core::WsTunnelRegistry,
    exchange_id: &str,
    direction: WsDirection,
    opcode: u8,
    payload: &[u8],
) -> CapturedFrame {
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

/// Origin that greets, reassembles fragmented client messages, reports each
/// complete message and echoes it back as one frame.
async fn start_message_origin() -> (SocketAddr, mpsc::UnboundedReceiver<(u8, Vec<u8>)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("origin addr");
    let (sender, receiver) = mpsc::unbounded_channel();

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let sender = sender.clone();
            tokio::spawn(async move {
                let _ = read_head(&mut stream).await;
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

                let mut buffered = Vec::new();
                let mut chunk = [0u8; 1024];
                let mut message: Option<(u8, Vec<u8>)> = None;
                while let Ok(read) = stream.read(&mut chunk).await {
                    if read == 0 {
                        break;
                    }
                    buffered.extend_from_slice(&chunk[..read]);
                    while let Some((opcode, payload, fin)) =
                        take_masked_frame_with_fin(&mut buffered)
                    {
                        if opcode >= 8 {
                            continue;
                        }
                        if opcode == 0 {
                            if let Some((_, body)) = message.as_mut() {
                                body.extend_from_slice(&payload);
                            }
                        } else {
                            message = Some((opcode, payload));
                        }
                        if fin {
                            if let Some((opcode, body)) = message.take() {
                                let _ = sender.send((opcode, body.clone()));
                                if body.len() < 126 {
                                    let _ =
                                        stream.write_all(&server_frame(opcode, &body, true)).await;
                                    let _ = stream.flush().await;
                                }
                            }
                        }
                    }
                }
            });
        }
    });

    (addr, receiver)
}

/// Origin that greets, echoes every frame back, and reports what it received.
async fn start_echo_origin() -> (SocketAddr, mpsc::UnboundedReceiver<(u8, Vec<u8>)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("origin addr");
    let (sender, receiver) = mpsc::unbounded_channel();

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let sender = sender.clone();
            tokio::spawn(async move {
                let _ = read_head(&mut stream).await;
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

                let mut buffered = Vec::new();
                let mut chunk = [0u8; 1024];
                while let Ok(read) = stream.read(&mut chunk).await {
                    if read == 0 {
                        break;
                    }
                    buffered.extend_from_slice(&chunk[..read]);
                    while let Some((opcode, payload)) = take_masked_frame(&mut buffered) {
                        let _ = sender.send((opcode, payload.clone()));
                        let _ = stream
                            .write_all(&server_frame(opcode, &payload, true))
                            .await;
                        let _ = stream.flush().await;
                    }
                }
            });
        }
    });

    (addr, receiver)
}

/// Remove one complete client frame from `buffer`, unmasking its payload.
fn take_masked_frame(buffer: &mut Vec<u8>) -> Option<(u8, Vec<u8>)> {
    take_masked_frame_with_fin(buffer).map(|(opcode, payload, _)| (opcode, payload))
}

/// Like [`take_masked_frame`] but keeps the FIN bit for fragmentation tests.
fn take_masked_frame_with_fin(buffer: &mut Vec<u8>) -> Option<(u8, Vec<u8>, bool)> {
    if buffer.len() < 2 {
        return None;
    }
    let masked = buffer[1] & 0x80 != 0;
    let len7 = buffer[1] & 0x7f;
    let extended = match len7 {
        126 => 2,
        127 => 8,
        _ => 0,
    };
    let header = 2 + extended + if masked { 4 } else { 0 };
    if buffer.len() < header {
        return None;
    }
    let length = match len7 {
        126 => u16::from_be_bytes([buffer[2], buffer[3]]) as usize,
        127 => {
            let mut raw = [0u8; 8];
            raw.copy_from_slice(&buffer[2..10]);
            u64::from_be_bytes(raw) as usize
        }
        other => other as usize,
    };
    if buffer.len() < header + length {
        return None;
    }
    let mut mask = [0u8; 4];
    if masked {
        mask.copy_from_slice(&buffer[2 + extended..2 + extended + 4]);
    }
    let opcode = buffer[0] & 0x0f;
    let fin = buffer[0] & 0x80 != 0;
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
    Some((opcode, payload, fin))
}

#[tokio::test]
async fn frames_flush_before_the_socket_closes() {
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
    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");
    // Read the greeting so the tunnel is fully established.
    let (opcode, payload) = read_server_frame(&mut client).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"hello".as_slice()));

    client
        .write_all(&client_text_frame(b"ping"))
        .await
        .expect("client frame");
    client.flush().await.expect("flush");

    let store = Store::open(&store_dir).expect("open store");
    let deadline = Instant::now() + Duration::from_secs(2);
    let exchange_id = loop {
        if let Some(exchange) = store.recent(5).expect("recent").into_iter().next() {
            if exchange.status == 101 {
                break exchange.id;
            }
        }
        assert!(Instant::now() < deadline, "no 101 exchange captured");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };

    // The socket is still open; the idle flush interval must surface the frame.
    loop {
        let frames = store.ws_frames(&exchange_id, 10).expect("frames");
        if frames
            .iter()
            .any(|frame| frame.client_to_server && frame.preview == b"ping")
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "frame did not flush while the socket stayed open"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    drop(client);
}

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
              Sec-WebSocket-Version: 13\r\n\
              X-Htk-Return-Exchange-Id: 1\r\n\r\n",
        )
        .await
        .expect("handshake");
    client.flush().await.expect("flush");

    let head = read_head(&mut client).await;
    let lower = head.to_ascii_lowercase();
    assert!(head.starts_with("HTTP/1.1 101"), "expected 101:\n{head}");
    let returned_id = exchange_id_from_head(&head).expect("mock exchange id");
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
            assert_eq!(exchange.id, returned_id);
            assert!(exchange
                .request_headers
                .iter()
                .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-return-exchange-id")));
            assert!(exchange
                .response_headers
                .iter()
                .all(|(name, _)| !name.eq_ignore_ascii_case("x-htk-exchange-id")));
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

async fn read_server_frame<S: AsyncRead + Unpin>(client: &mut S) -> (u8, Vec<u8>) {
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
    server_frame(1, payload, true)
}

fn server_frame(opcode: u8, payload: &[u8], fin: bool) -> Vec<u8> {
    assert!(payload.len() < 126);
    let mut out = vec![if fin { 0x80 } else { 0 } | opcode, payload.len() as u8];
    out.extend_from_slice(payload);
    out
}

fn client_frame(opcode: u8, payload: &[u8], fin: bool) -> Vec<u8> {
    assert!(payload.len() < 126);
    let mask = [1u8, 2, 3, 4];
    let mut out = vec![
        if fin { 0x80 } else { 0 } | opcode,
        0x80 | payload.len() as u8,
    ];
    out.extend_from_slice(&mask);
    for (index, byte) in payload.iter().enumerate() {
        out.push(byte ^ mask[index % 4]);
    }
    out
}

/// Origin that greets with a fragmented text message containing an interleaved
/// ping, then discards whatever the client sends.
async fn start_fragment_origin() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
    let addr = listener.local_addr().expect("origin addr");

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let _ = read_head(&mut stream).await;
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 101 Switching Protocols\r\n\
                          Upgrade: websocket\r\n\
                          Connection: Upgrade\r\n\
                          Sec-WebSocket-Accept: test-accept\r\n\r\n",
                    )
                    .await;
                let mut wire = server_frame(1, b"hel", false);
                wire.extend_from_slice(&server_frame(0, b"lo ", false));
                wire.extend_from_slice(&server_frame(9, b"hb", true));
                wire.extend_from_slice(&server_frame(0, b"world", true));
                let _ = stream.write_all(&wire).await;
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

async fn wait_for_frames(
    store: &Store,
    exchange_id: &str,
    count: usize,
) -> Vec<htk_core::WsFrameRow> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let frames = store.ws_frames(exchange_id, count + 10).expect("frames");
        if frames.len() >= count {
            return frames;
        }
        assert!(
            Instant::now() < deadline,
            "only {} of {count} frames captured",
            frames.len()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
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

fn exchange_id_from_head(head: &str) -> Option<String> {
    head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("x-htk-exchange-id")
            .then(|| value.trim().to_string())
    })
}

fn client_trusting(pem: &str) -> Arc<rustls::ClientConfig> {
    let body: String = pem
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(body)
        .expect("decode CA PEM");
    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(rustls::pki_types::CertificateDer::from(der))
        .expect("trust CA");
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Arc::new(config)
}

async fn start_tls_ws_origin(ca: Arc<Ca>) -> SocketAddr {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"http/1.1"])
        .expect("TLS origin acceptor");
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind TLS origin");
    let addr = listener.local_addr().expect("TLS origin addr");
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut stream) = acceptor.accept(socket).await else {
                    return;
                };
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
    addr
}

async fn start_proxy_with_upstream_tls(
    dir: &std::path::Path,
    ca: Arc<Ca>,
    upstream_tls: Arc<rustls::ClientConfig>,
) -> (SocketAddr, std::path::PathBuf) {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve proxy port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);
    let store_dir = dir.join("store");
    let capture =
        CaptureBus::open_with_store(&dir.join("capture.jsonl"), &store_dir).expect("capture");
    let proxy_capture = capture.clone();
    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture: proxy_capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 0,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: Some(upstream_tls),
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
    let (addr, dir, _capture) = start_proxy_capture(rules, limits).await;
    (addr, dir)
}

/// Like [`start_proxy_with`] but hands back the capture bus, which owns the
/// live WebSocket tunnel registry the control plane injects through.
async fn start_proxy_capture(
    rules: Option<Arc<RuleStore>>,
    limits: FrameLimits,
) -> (SocketAddr, std::path::PathBuf, CaptureBus) {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let dir = std::env::temp_dir().join(format!("htk-ws-{}-{}", std::process::id(), addr.port()));
    let _ = std::fs::remove_dir_all(&dir);
    let store_dir = dir.join("store");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let capture =
        CaptureBus::open_with_store_and_limits(&dir.join("capture.jsonl"), &store_dir, limits)
            .expect("capture");

    let proxy_capture = capture.clone();
    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture: proxy_capture,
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
            return (addr, store_dir, capture);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

/// Read one byte at a time so tunnel payload is not consumed as headers.
async fn read_head<S: AsyncRead + Unpin>(stream: &mut S) -> String {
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
