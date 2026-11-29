//! Client-facing HTTP/3: a local quinn/h3 client talks to the proxy's direct
//! UDP/QUIC listener (trusting the MITM CA) and the proxy fetches from local h1,
//! h2 or Alt-Svc-discovered h3 origins.

use std::{
    net::SocketAddr,
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use base64::Engine;
use bytes::{Buf, Bytes};
use htk_core::{
    init_crypto, Ca, CaptureBus, PauseDecision, PauseStore, ProxyConfig, RuleStore, Store,
    UpstreamPool,
};
use quinn::Endpoint;
use rustls::pki_types::CertificateDer;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpListener,
};

// --- h3 client ------------------------------------------------------------

struct H3Client {
    sender: h3::client::SendRequest<h3_quinn::OpenStreams, Bytes>,
    _endpoint: Endpoint,
}

struct H3Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    trailers: Vec<(String, String)>,
}

/// An RFC 9220 WebSocket tunnel stream (request send side + response recv side).
type WsStream = h3::client::RequestStream<h3_quinn::BidiStream<Bytes>, Bytes>;

impl H3Client {
    async fn connect(addr: SocketAddr, ca_pem: &str) -> Self {
        init_crypto();
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(pem_to_der(ca_pem))
            .expect("trust the MITM CA for h3");
        let mut tls = rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        tls.alpn_protocols = vec![b"h3".to_vec()];
        tls.enable_early_data = false;
        let crypto =
            quinn::crypto::rustls::QuicClientConfig::try_from(tls).expect("QUIC client TLS config");
        let mut client = quinn::ClientConfig::new(Arc::new(crypto));
        let mut transport = quinn::TransportConfig::default();
        transport.keep_alive_interval(Some(Duration::from_secs(5)));
        client.transport_config(Arc::new(transport));

        let mut endpoint =
            Endpoint::client("127.0.0.1:0".parse().expect("bind h3 client")).expect("endpoint");
        endpoint.set_default_client_config(client);
        let connection = endpoint
            .connect(addr, "127.0.0.1")
            .expect("start h3 connection")
            .await
            .expect("h3 handshake with the proxy");
        let mut builder = h3::client::builder();
        builder.enable_extended_connect(true);
        let (mut driver, sender) = builder
            .build(h3_quinn::Connection::new(connection))
            .await
            .expect("h3 client handshake");
        tokio::spawn(async move {
            let _ = driver.wait_idle().await;
        });
        Self {
            sender,
            _endpoint: endpoint,
        }
    }

    /// Open an RFC 9220 extended CONNECT for a WebSocket. The returned stream's
    /// send side carries client frames and its receive side server frames.
    async fn connect_websocket(
        &mut self,
        url: &str,
        headers: &[(&str, &str)],
    ) -> (u16, Vec<(String, String)>, WsStream) {
        let mut builder = http::Request::builder().method("CONNECT").uri(url);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        let mut request = builder.body(()).expect("h3 websocket request");
        request
            .extensions_mut()
            .insert(h3::ext::Protocol::WEBSOCKET);
        let mut stream = self
            .sender
            .send_request(request)
            .await
            .expect("send h3 websocket CONNECT");
        // Do not finish: the request send side is the client half of the tunnel.
        let response = stream
            .recv_response()
            .await
            .expect("h3 websocket response headers");
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect();
        (status, headers, stream)
    }

    async fn get(&mut self, url: &str) -> H3Reply {
        self.request("GET", url, &[], b"", &[]).await
    }

    async fn request(
        &mut self,
        method: &str,
        url: &str,
        headers: &[(&str, &str)],
        body: &[u8],
        trailers: &[(&str, &str)],
    ) -> H3Reply {
        self.request_with_protocol(method, url, headers, body, trailers, None)
            .await
    }

    /// Send a CONNECT with an RFC 8441/9220 `:protocol` extension, when the
    /// crate can represent it.
    async fn request_with_protocol(
        &mut self,
        method: &str,
        url: &str,
        headers: &[(&str, &str)],
        body: &[u8],
        trailers: &[(&str, &str)],
        protocol: Option<h3::ext::Protocol>,
    ) -> H3Reply {
        let mut builder = http::Request::builder().method(method).uri(url);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        if let Some(protocol) = protocol {
            builder = builder.extension(protocol);
        }
        let request = builder.body(()).expect("h3 request");
        let mut stream = self
            .sender
            .send_request(request)
            .await
            .expect("send h3 request");
        if !body.is_empty() {
            stream
                .send_data(Bytes::copy_from_slice(body))
                .await
                .expect("send h3 body");
        }
        if trailers.is_empty() {
            stream.finish().await.expect("finish h3 request");
        } else {
            let mut map = http::HeaderMap::new();
            for (name, value) in trailers {
                map.append(
                    http::HeaderName::from_bytes(name.as_bytes()).expect("trailer name"),
                    http::HeaderValue::from_str(value).expect("trailer value"),
                );
            }
            stream
                .send_trailers(map)
                .await
                .expect("send h3 request trailers");
            stream.finish().await.expect("finish h3 request");
        }

        let response = stream.recv_response().await.expect("h3 response headers");
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect();
        let mut body = Vec::new();
        while let Some(mut chunk) = stream.recv_data().await.expect("h3 response data") {
            let length = chunk.remaining();
            body.extend_from_slice(&chunk.copy_to_bytes(length));
        }
        let trailers = stream
            .recv_trailers()
            .await
            .expect("h3 response trailers")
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
        H3Reply {
            status,
            headers,
            body,
            trailers,
        }
    }
}

// --- tests ---------------------------------------------------------------

#[tokio::test]
async fn h3_client_to_h1_origin_captures_http_1_1() {
    init_crypto();
    let dir = temp_dir("h3-client-h1");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_origin(Arc::clone(&origin_ca), None).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let base = format!("https://127.0.0.1:{}", origin.port());
    let reply = client.get(&format!("{base}/hello")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"hello from origin");
    assert_eq!(header(&reply.headers, "x-origin"), Some("http/1.1"));

    let reply = client
        .request(
            "POST",
            &format!("{base}/post"),
            &[("content-type", "text/plain")],
            b"uploaded text",
            &[],
        )
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"uploaded text");

    // Response trailers come back as h3 trailers, not h1 chunked framing.
    let reply = client.get(&format!("{base}/trailers")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"{}");
    assert_eq!(
        reply.trailers,
        [
            ("grpc-status".to_string(), "0".to_string()),
            ("grpc-message".to_string(), "OK".to_string())
        ]
    );

    // Request trailers reach the h1 origin through chunked re-framing.
    let reply = client
        .request(
            "POST",
            &format!("{base}/trailer-echo"),
            &[],
            b"{}",
            &[("x-req-trailer", "abc")],
        )
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"abc");

    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/hello").await;
    assert_eq!(exchange.protocol, "http/1.1");
    assert_eq!(exchange.status, 200);
    let post = wait_for_exchange(&store, "/post").await;
    assert_eq!(post.request_body_bytes, b"uploaded text".len());
    assert_eq!(post.protocol, "http/1.1");

    let trailer = wait_for_exchange(&store, "/trailer-echo").await;
    assert_eq!(
        trailer.request_trailers,
        [("x-req-trailer".to_string(), "abc".to_string())]
    );
}

const H3_SSE_EVENTS: &[&str] = &[
    ": keepalive\n\n",
    "event: tick\nid: 7\nretry: 1500\ndata: one\n\n",
    "data: two\ndata: three\n\n",
    "data: final",
];

/// Client-facing h3 → TLS h1 origin Server-Sent Events: events are emitted on
/// the capture stream while the response is open, then the final body and
/// stored rows survive the close.
#[tokio::test]
async fn h3_client_event_stream_captures_live_events_and_final_body() {
    init_crypto();
    let dir = temp_dir("h3-client-sse");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_sse_origin(Arc::clone(&origin_ca)).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let mut live = proxy.capture.subscribe_sse();

    let request = http::Request::builder()
        .method("GET")
        .uri(format!("https://127.0.0.1:{}/events", origin.port()))
        .header("accept", "text/event-stream")
        .body(())
        .expect("h3 request");
    let mut stream = client
        .sender
        .send_request(request)
        .await
        .expect("send h3 request");
    stream.finish().await.expect("finish h3 request");
    let response = stream.recv_response().await.expect("h3 response headers");
    assert_eq!(response.status().as_u16(), 200);
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    assert!(
        content_type.starts_with("text/event-stream"),
        "{content_type}"
    );

    let mut body = Vec::new();
    let mut events = Vec::new();
    let mut exchange_id = String::new();
    let mut eof = false;
    while !eof {
        tokio::select! {
            envelope = tokio::time::timeout(Duration::from_secs(5), live.recv()) => {
                let envelope = envelope
                    .expect("live SSE event timed out")
                    .expect("live receiver");
                assert!(!eof, "events must arrive before the response closes");
                if exchange_id.is_empty() {
                    exchange_id = envelope.exchange_id.clone();
                }
                assert_eq!(envelope.exchange_id, exchange_id);
                events.push(envelope.event);
            }
            chunk = stream.recv_data() => {
                match chunk.expect("h3 response data") {
                    Some(mut chunk) => {
                        let length = chunk.remaining();
                        body.extend_from_slice(&chunk.copy_to_bytes(length));
                    }
                    None => eof = true,
                }
            }
        }
    }
    let _ = stream.recv_trailers().await;
    assert_eq!(events.len(), 3, "comments do not dispatch an event");
    assert_eq!(events[0].name, "tick");
    assert_eq!(events[0].id, "7");
    assert_eq!(events[0].retry, Some(1500));
    assert_eq!(events[0].data, b"one");
    assert_eq!(events[1].name, "message");
    assert_eq!(events[1].data, b"two\nthree");
    assert_eq!(events[2].data, b"final");
    assert_eq!(body, H3_SSE_EVENTS.concat().as_bytes());

    proxy.capture.flush().await;
    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/events").await;
    assert_eq!(exchange.response_body_bytes, H3_SSE_EVENTS.concat().len());
    let blob = exchange.response_body.as_ref().expect("final body blob");
    assert_eq!(
        store.get_blob(&blob.id).expect("read blob").expect("body"),
        H3_SSE_EVENTS.concat().as_bytes()
    );
    let page = store.sse_events(&exchange_id, 0, 100).expect("events");
    assert_eq!(page.total, 3);
    assert_eq!(page.events[0].event, "tick");
    assert_eq!(page.events[0].retry, Some(1500));
    assert_eq!(page.events[2].preview, b"final");
}

#[tokio::test]
async fn h3_client_supports_a_plaintext_upstream_scheme() {
    init_crypto();
    let dir = temp_dir("h3-client-plain");
    let origin = start_plain_h1_origin().await;
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let base = format!("http://127.0.0.1:{}", origin.port());
    let reply = client.get(&format!("{base}/hello")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"plain hello");
    assert_eq!(header(&reply.headers, "x-origin"), Some("http/1.1"));

    let reply = client
        .request("POST", &format!("{base}/post"), &[], b"plain body", &[])
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"plain body");

    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/hello").await;
    assert_eq!(exchange.protocol, "http/1.1");
    assert!(
        !exchange.tls,
        "an http scheme must use a plaintext upstream"
    );
}

#[tokio::test]
async fn h3_client_to_h2_origin_captures_h2() {
    init_crypto();
    let dir = temp_dir("h3-client-h2");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h2_origin(Arc::clone(&origin_ca), None).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let base = format!("https://127.0.0.1:{}", origin.port());
    let reply = client.get(&format!("{base}/hello")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"hello from origin");
    assert_eq!(header(&reply.headers, "x-origin"), Some("h2"));

    let reply = client
        .request("POST", &format!("{base}/post"), &[], b"h2 upload", &[])
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"h2 upload");

    let reply = client.get(&format!("{base}/trailers")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"{}");
    assert_eq!(
        reply.trailers,
        [
            ("grpc-status".to_string(), "0".to_string()),
            ("grpc-message".to_string(), "OK".to_string())
        ]
    );

    let store = Store::open(&dir.join("store")).expect("store");
    assert_eq!(
        wait_for_exchange(&store, "/hello").await.protocol,
        "h2",
        "h3 client traffic to an h2 origin is captured as h2 upstream"
    );
}

#[tokio::test]
async fn h3_client_uses_alt_svc_discovered_upstream_h3() {
    init_crypto();
    let dir = temp_dir("h3-client-upstream-h3");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let (h3_origin, hits) = start_h3_origin(Arc::clone(&origin_ca)).await;
    let h2_origin = start_h2_origin(Arc::clone(&origin_ca), Some(h3_origin.port())).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let base = format!("https://127.0.0.1:{}", h2_origin.port());
    let first = client.get(&format!("{base}/hello")).await;
    assert_eq!(first.status, 200);
    assert_eq!(header(&first.headers, "x-origin"), Some("h2"));
    assert_eq!(hits.load(Ordering::Relaxed), 0);

    // The h2 response advertised h3, so the next request uses QUIC upstream.
    let second = client.get(&format!("{base}/post")).await;
    assert_eq!(second.status, 200);
    assert_eq!(header(&second.headers, "x-origin"), Some("h3"));
    assert_eq!(hits.load(Ordering::Relaxed), 1);

    // A buffered request body also travels over the pooled h3 connection.
    let third = client
        .request("POST", &format!("{base}/post"), &[], b"h3 upload", &[])
        .await;
    assert_eq!(third.status, 200);
    assert_eq!(third.body, b"h3 upload");
    assert_eq!(header(&third.headers, "x-origin"), Some("h3"));
    assert_eq!(hits.load(Ordering::Relaxed), 2);

    let store = Store::open(&dir.join("store")).expect("store");
    assert_eq!(wait_for_exchange(&store, "/hello").await.protocol, "h2");
    assert_eq!(wait_for_exchange(&store, "/post").await.protocol, "h3");
}

#[tokio::test]
async fn h3_client_applies_rules_headers_mock_redirect_and_body_rewrite() {
    init_crypto();
    let dir = temp_dir("h3-client-rules");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_origin(Arc::clone(&origin_ca), None).await;

    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(&format!(
            r#"{{"rules":[
                {{"name":"headers","path_contains":"/header",
                  "set_request_headers":[{{"name":"x-rule","value":"hi"}}],
                  "remove_request_headers":["x-drop"],
                  "set_response_headers":[{{"name":"x-response-rule","value":"1"}}]}},
                {{"name":"mock","host":"mocked.test",
                  "mock":{{"status":201,"headers":[{{"name":"x-rule","value":"mock"}}],"body":"mocked body"}}}},
                {{"name":"redirect","path_contains":"/old",
                  "redirect":"https://127.0.0.1:{}/new"}},
                {{"name":"upload","path_contains":"/upload",
                  "request_body":"rewritten"}},
                {{"name":"override","path_contains":"/override",
                  "response_status":202,"response_body":"rewritten by rule"}}
            ]}}"#,
            origin.port()
        ))
        .expect("save rules");
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), Some(rules)).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let base = format!("https://127.0.0.1:{}", origin.port());

    let reply = client
        .request(
            "GET",
            &format!("{base}/header"),
            &[("x-drop", "yes")],
            b"",
            &[],
        )
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"hi");
    assert_eq!(header(&reply.headers, "x-response-rule"), Some("1"));

    let reply = client.get("https://mocked.test/anything").await;
    assert_eq!(reply.status, 201);
    assert_eq!(reply.body, b"mocked body");
    assert_eq!(header(&reply.headers, "x-rule"), Some("mock"));

    let reply = client.get(&format!("{base}/old")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"http/1.1 /new");

    let reply = client
        .request(
            "POST",
            &format!("{base}/upload"),
            &[],
            b"original bytes",
            &[],
        )
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"rewritten");

    let reply = client.get(&format!("{base}/override")).await;
    assert_eq!(reply.status, 202);
    assert_eq!(reply.body, b"rewritten by rule");
    assert_eq!(header(&reply.headers, "content-length"), Some("17"));

    let store = Store::open(&dir.join("store")).expect("store");
    let mock = wait_for_exchange(&store, "mocked.test").await;
    assert_eq!(mock.protocol, "mock");
    let upload = wait_for_exchange(&store, "/upload").await;
    assert_eq!(upload.request_body_bytes, b"rewritten".len());
}

#[tokio::test]
async fn h3_client_streams_multi_mib_uploads_to_each_upstream() {
    init_crypto();
    let dir = temp_dir("h3-stream-upload");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let h1 = start_h1_origin(Arc::clone(&origin_ca), None).await;
    let h2 = start_h2_origin(Arc::clone(&origin_ca), None).await;
    let (h3_origin, hits) = start_h3_origin(Arc::clone(&origin_ca)).await;
    // A second h2 origin advertises the h3 origin for the Alt-Svc leg.
    let h2_advert = start_h2_origin(Arc::clone(&origin_ca), Some(h3_origin.port())).await;
    // A 64 KiB capture cap forces the tee to drop bytes without dropping data.
    let proxy = start_h3_proxy_with(&dir, trust(origin_ca.ca_pem()), None, None, 64 * 1024).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let body = vec![b'z'; 3 * 1024 * 1024];
    for (label, origin) in [("h1", h1), ("h2", h2)] {
        let reply = client
            .request(
                "POST",
                &format!("https://127.0.0.1:{}/echo?target={label}", origin.port()),
                &[],
                &body,
                &[],
            )
            .await;
        assert_eq!(
            reply.status,
            200,
            "{label}: {}",
            String::from_utf8_lossy(&reply.body)
        );
        assert_eq!(reply.body.len(), body.len(), "{label} body length");
        assert!(reply.body.iter().all(|byte| *byte == b'z'), "{label}");

        let store = Store::open(&dir.join("store")).expect("store");
        let exchange = wait_for_exchange(&store, &format!("target={label}")).await;
        assert_eq!(
            exchange.request_body_bytes,
            body.len(),
            "{label} capture length"
        );
        assert!(
            exchange.request_body.is_none(),
            "{label}: a body over the capture cap is not stored"
        );
    }

    // The same body streams over a discovered h3 upstream.
    let base = format!("https://127.0.0.1:{}", h2_advert.port());
    let warm = client.get(&format!("{base}/warm")).await;
    assert_eq!(header(&warm.headers, "x-origin"), Some("h2"));
    let reply = client
        .request("POST", &format!("{base}/echo?target=h3"), &[], &body, &[])
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(header(&reply.headers, "x-origin"), Some("h3"));
    assert_eq!(reply.body.len(), body.len());
    assert_eq!(hits.load(Ordering::Relaxed), 1);

    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "target=h3").await;
    assert_eq!(exchange.protocol, "h3");
    assert_eq!(exchange.request_body_bytes, body.len());
    assert!(exchange.request_body.is_none());
}

#[tokio::test]
async fn h3_client_preserves_request_trailers_to_h1_and_h3() {
    init_crypto();
    let dir = temp_dir("h3-stream-trailers");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let h1 = start_h1_origin(Arc::clone(&origin_ca), None).await;
    let (h3_origin, _) = start_h3_origin(Arc::clone(&origin_ca)).await;
    let h2 = start_h2_origin(Arc::clone(&origin_ca), Some(h3_origin.port())).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let reply = client
        .request(
            "POST",
            &format!("https://127.0.0.1:{}/trailer-echo", h1.port()),
            &[],
            b"{}",
            &[("x-req-trailer", "abc")],
        )
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"abc");

    // Warm the h2 origin so the next request uses the advertised h3 upstream.
    let base = format!("https://127.0.0.1:{}", h2.port());
    let warm = client.get(&format!("{base}/warm")).await;
    assert_eq!(header(&warm.headers, "x-origin"), Some("h2"));
    let reply = client
        .request(
            "POST",
            &format!("{base}/trailer-echo"),
            &[],
            b"{}",
            &[("x-req-trailer", "xyz")],
        )
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(header(&reply.headers, "x-origin"), Some("h3"));
    assert_eq!(reply.body, b"xyz");

    let store = Store::open(&dir.join("store")).expect("store");
    let h3_exchange = wait_for_exchange(&store, &format!(":{}/trailer-echo", h2.port())).await;
    assert_eq!(
        h3_exchange.request_trailers,
        [("x-req-trailer".to_string(), "xyz".to_string())]
    );
}

#[tokio::test]
async fn h3_client_request_breakpoints_continue_and_abort() {
    init_crypto();
    let dir = temp_dir("h3-pause-request");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h2_origin(Arc::clone(&origin_ca), None).await;

    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[
                {"name":"pause-request","path_contains":"/pause","pause_request":true},
                {"name":"abort-request","path_contains":"/abort","pause_request":true}
            ]}"#,
        )
        .expect("save rules");
    let pause = Arc::new(PauseStore::new(Duration::from_secs(5)));
    let proxy = start_h3_proxy_with(
        &dir,
        trust(origin_ca.ca_pem()),
        Some(rules),
        Some(Arc::clone(&pause)),
        2 * 1024 * 1024,
    )
    .await;
    let base = format!("https://127.0.0.1:{}", origin.port());

    // CONTINUE with an edited body; the h2 origin echoes it.
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let url = format!("{base}/echo/pause");
    let task =
        tokio::spawn(async move { client.request("POST", &url, &[], b"original", &[]).await });
    let paused = wait_for_pause(&pause, "pause-request").await;
    assert_eq!(paused.method, "POST");
    assert_eq!(paused.body, b"original");
    assert_eq!(paused.body_len, 8);
    pause
        .resolve(
            &paused.id,
            PauseDecision {
                continue_request: true,
                body: Some(b"edited".to_vec()),
                ..Default::default()
            },
        )
        .expect("resolve continue");
    let reply = task.await.expect("task");
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"edited");

    // ABORT answers 403 and records the exchange as aborted.
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let url = format!("{base}/abort");
    let task =
        tokio::spawn(async move { client.request("POST", &url, &[], b"dropped", &[]).await });
    let paused = wait_for_pause(&pause, "abort-request").await;
    pause
        .resolve(
            &paused.id,
            PauseDecision {
                continue_request: false,
                ..Default::default()
            },
        )
        .expect("resolve abort");
    let reply = task.await.expect("task");
    assert_eq!(reply.status, 403);

    let store = Store::open(&dir.join("store")).expect("store");
    let aborted = wait_for_exchange(&store, "/abort").await;
    assert_eq!(aborted.status, 403);
    assert_eq!(aborted.protocol, "aborted");
}

#[tokio::test]
async fn h3_client_response_breakpoints_override_and_abort() {
    init_crypto();
    let dir = temp_dir("h3-pause-response");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h2_origin(Arc::clone(&origin_ca), None).await;

    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[
                {"name":"pause-response","path_contains":"/pause-response","pause_response":true},
                {"name":"abort-response","path_contains":"/abort-response","pause_response":true}
            ]}"#,
        )
        .expect("save rules");
    let pause = Arc::new(PauseStore::new(Duration::from_secs(5)));
    let proxy = start_h3_proxy_with(
        &dir,
        trust(origin_ca.ca_pem()),
        Some(rules),
        Some(Arc::clone(&pause)),
        2 * 1024 * 1024,
    )
    .await;
    let base = format!("https://127.0.0.1:{}", origin.port());

    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let url = format!("{base}/pause-response");
    let task = tokio::spawn(async move { client.get(&url).await });
    let paused = wait_for_pause(&pause, "pause-response").await;
    assert_eq!(paused.status, Some(200));
    assert_eq!(paused.body, b"hello from origin");
    pause
        .resolve(
            &paused.id,
            PauseDecision {
                continue_request: true,
                status: Some(201),
                body: Some(b"edited response".to_vec()),
                ..Default::default()
            },
        )
        .expect("resolve response");
    let reply = task.await.expect("task");
    assert_eq!(reply.status, 201);
    assert_eq!(reply.body, b"edited response");
    assert_eq!(header(&reply.headers, "content-length"), Some("15"));

    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let url = format!("{base}/abort-response");
    let task = tokio::spawn(async move { client.get(&url).await });
    let paused = wait_for_pause(&pause, "abort-response").await;
    pause
        .resolve(
            &paused.id,
            PauseDecision {
                continue_request: false,
                ..Default::default()
            },
        )
        .expect("resolve abort");
    let reply = task.await.expect("task");
    assert_eq!(reply.status, 502);

    let store = Store::open(&dir.join("store")).expect("store");
    let aborted = wait_for_exchange(&store, "/abort-response").await;
    assert_eq!(aborted.status, 502);
    assert_eq!(aborted.protocol, "aborted");
}

#[tokio::test]
async fn h3_client_rejects_plain_connect_unknown_protocols_and_upgrade_tokens() {
    init_crypto();
    let dir = temp_dir("h3-websocket");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_origin(Arc::clone(&origin_ca), None).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let base = format!("https://127.0.0.1:{}", origin.port());

    // A plain CONNECT has no `:protocol`; HTTP/3 tunnels are not offered.
    let reply = client
        .request("CONNECT", &format!("{base}/socket"), &[], b"", &[])
        .await;
    assert_eq!(reply.status, 501);
    assert!(String::from_utf8_lossy(&reply.body).contains("CONNECT tunnels"));

    // Only `:protocol=websocket` is implemented; other extended protocols are
    // reported rather than half-implemented.
    let reply = client
        .request_with_protocol(
            "CONNECT",
            &format!("{base}/socket"),
            &[],
            b"",
            &[],
            Some(h3::ext::Protocol::WEB_TRANSPORT),
        )
        .await;
    assert_eq!(reply.status, 501);
    assert!(
        String::from_utf8_lossy(&reply.body).contains(":protocol=webtransport"),
        "{:?}",
        String::from_utf8_lossy(&reply.body)
    );

    // Upgrade/Connection tokens are not valid in HTTP/3; the client must use
    // extended CONNECT instead.
    let reply = client
        .request(
            "GET",
            &format!("{base}/socket"),
            &[("upgrade", "websocket"), ("connection", "upgrade")],
            b"",
            &[],
        )
        .await;
    assert_eq!(reply.status, 501);
    assert!(String::from_utf8_lossy(&reply.body).contains("extended CONNECT"));
}

/// RFC 9220 injection: client→server frames reach the h1 origin (masked on the
/// origin hop), server→client frames reach the h3 client, and both are stored
/// with the injected flag.
#[tokio::test]
async fn h3_client_extended_connect_injects_frames_both_ways() {
    init_crypto();
    let dir = temp_dir("h3-client-ws-inject");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_websocket_origin(Arc::clone(&origin_ca), None).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let base = format!("https://127.0.0.1:{}", origin.port());

    let (status, _headers, mut stream) = client
        .connect_websocket(&format!("{base}/socket"), &[("origin", "https://app.test")])
        .await;
    assert_eq!(status, 200);

    let mut buffered = Vec::new();
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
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
        assert!(Instant::now() < deadline, "h3 websocket not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let registry = proxy.capture.ws_tunnels();
    while !registry.is_live(&exchange_id) {
        assert!(Instant::now() < deadline, "h3 tunnel never registered");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let frame = inject_tunnel_frame(
        &registry,
        &exchange_id,
        htk_core::WsDirection::ClientToServer,
        1,
        b"rpc h3",
    )
    .await;
    assert!(frame.row.injected);
    assert!(frame.row.client_to_server);
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"rpc h3".as_slice()));

    let frame = inject_tunnel_frame(
        &registry,
        &exchange_id,
        htk_core::WsDirection::ServerToClient,
        2,
        &[4, 5, 6],
    )
    .await;
    assert!(frame.row.injected);
    assert!(!frame.row.client_to_server);
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!(opcode, 2);
    assert_eq!(payload, [4, 5, 6]);

    let frames = wait_for_injected(&store, &exchange_id, 2).await;
    let injected: Vec<_> = frames.iter().filter(|frame| frame.injected).collect();
    assert_eq!(
        injected
            .iter()
            .map(|frame| (frame.client_to_server, frame.opcode))
            .collect::<Vec<_>>(),
        vec![(true, 1), (false, 2)]
    );
}

/// A fragmented server→client message is written as one h3 DATA unit, arrives
/// as fragments at the client and is stored reassembled with every frame tagged
/// injected.
#[tokio::test]
async fn h3_client_extended_connect_injects_a_fragmented_message() {
    init_crypto();
    let dir = temp_dir("h3-client-ws-fragments");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_websocket_origin(Arc::clone(&origin_ca), None).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let base = format!("https://127.0.0.1:{}", origin.port());

    let (status, _headers, mut stream) = client
        .connect_websocket(&format!("{base}/socket"), &[("origin", "https://app.test")])
        .await;
    assert_eq!(status, 200);
    let mut buffered = Vec::new();
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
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
        assert!(Instant::now() < deadline, "h3 websocket not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let registry = proxy.capture.ws_tunnels();
    while !registry.is_live(&exchange_id) {
        assert!(Instant::now() < deadline, "h3 tunnel never registered");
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

    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!((opcode, payload.as_slice()), (1, b"hel".as_slice()));
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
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
async fn h3_client_extended_connect_tunnels_websocket_and_captures_frames() {
    init_crypto();
    let dir = temp_dir("h3-client-ws");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_websocket_origin(Arc::clone(&origin_ca), Some("chat")).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let base = format!("https://127.0.0.1:{}", origin.port());

    let (status, headers, mut stream) = client
        .connect_websocket(
            &format!("{base}/socket"),
            &[
                ("sec-websocket-protocol", "chat"),
                ("origin", "https://app.test"),
            ],
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "sec-websocket-protocol"), Some("chat"));
    assert!(
        header(&headers, "sec-websocket-accept").is_none(),
        "RFC 9220 never carries Sec-WebSocket-Accept"
    );

    // Server greeting arrives as WebSocket frame bytes in a DATA frame.
    let mut buffered = Vec::new();
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!(opcode, 1);
    assert_eq!(payload, b"hello ws");

    // Client frame is forwarded to the h1 origin, echoed, and relayed back.
    stream
        .send_data(Bytes::from(ws_client_frame(1, b"ping")))
        .await
        .expect("send client frame");
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!(opcode, 1);
    assert_eq!(payload, b"ping");

    // Closing the client half is an orderly stream FIN; the origin replies with
    // its close frame, which is relayed before the response stream ends.
    stream
        .send_data(Bytes::from(ws_client_frame(8, &1000u16.to_be_bytes())))
        .await
        .expect("send close");
    stream.finish().await.expect("finish client half");
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!(opcode, 8);
    assert_eq!(payload, 1000u16.to_be_bytes());

    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/socket").await;
    assert_eq!(exchange.status, 101);
    assert_eq!(exchange.protocol, "http/1.1");
    assert_eq!(exchange.method, "GET");
    assert!(
        exchange.response_headers.iter().any(|(name, value)| name
            .eq_ignore_ascii_case("sec-websocket-protocol")
            && value == "chat"),
        "{:?}",
        exchange.response_headers
    );

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let frames = store.ws_frames(&exchange.id, 20).expect("frames");
        if frames.len() >= 3 {
            assert!(!frames[0].client_to_server);
            assert_eq!(frames[0].preview, b"hello ws");
            assert_eq!(frames[1].preview, b"ping");
            assert!(frames[1].client_to_server);
            assert!(frames.iter().any(|frame| frame.opcode == 8));
            // Payloads flow through the normal blob store.
            let ping = frames[1].payload_blob.as_deref().expect("ping blob");
            assert_eq!(store.get_blob(ping).expect("blob"), Some(b"ping".to_vec()));
            return;
        }
        assert!(
            Instant::now() < deadline,
            "websocket frames not captured: {:?}",
            store.ws_frames(&exchange.id, 20).expect("frames")
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn h3_client_extended_connect_websocket_mock() {
    init_crypto();
    let dir = temp_dir("h3-client-ws-mock");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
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
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), Some(rules)).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let (status, headers, mut stream) = client
        .connect_websocket("https://mockws.test/socket", &[])
        .await;
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "sec-websocket-protocol"), Some("chat"));

    let mut data = Vec::new();
    let mut buffered = Vec::new();
    loop {
        let Some((opcode, payload)) = read_ws_frame_or_end(&mut stream, &mut buffered).await else {
            break;
        };
        data.extend_from_slice(&ws_server_frame(opcode, &payload));
        if opcode == 8 {
            break;
        }
    }
    assert_eq!(
        data,
        [
            ws_server_frame(1, b"hello"),
            ws_server_frame(2, &[0x00, 0x01, 0x02]),
            ws_server_frame(8, &1000u16.to_be_bytes())
        ]
        .concat(),
        "scripted frames plus close"
    );

    let store = Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let recent = store.recent(20).expect("recent");
        if let Some(exchange) = recent
            .iter()
            .find(|exchange| exchange.url.ends_with("/socket"))
        {
            assert_eq!(exchange.status, 101);
            assert_eq!(exchange.protocol, "mock");
            assert!(exchange
                .response_headers
                .iter()
                .any(|(name, value)| name.eq_ignore_ascii_case("upgrade") && value == "websocket"));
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
async fn h3_client_websocket_uses_alt_svc_upstream_h3_origin() {
    init_crypto();
    let dir = temp_dir("h3-client-ws-upstream");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let (h3_origin, hits) = start_h3_origin(Arc::clone(&origin_ca)).await;
    let h1_origin = start_h2_origin(Arc::clone(&origin_ca), Some(h3_origin.port())).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;
    let base = format!("https://127.0.0.1:{}", h1_origin.port());

    // Warm the Alt-Svc cache over TCP first.
    let reply = client.get(&format!("{base}/hello")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(hits.load(Ordering::Relaxed), 0);

    let (status, headers, mut stream) = client
        .connect_websocket(
            &format!("{base}/socket"),
            &[("sec-websocket-protocol", "chat")],
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "sec-websocket-protocol"), Some("chat"));
    assert_eq!(
        hits.load(Ordering::Relaxed),
        1,
        "the WebSocket CONNECT must reach the h3 origin over QUIC"
    );

    let mut buffered = Vec::new();
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!(opcode, 1);
    assert_eq!(payload, b"hello h3 ws");

    stream
        .send_data(Bytes::from(ws_client_frame(1, b"ping")))
        .await
        .expect("send client frame");
    let (opcode, payload) = read_ws_frame(&mut stream, &mut buffered).await;
    assert_eq!(opcode, 1);
    assert_eq!(payload, b"ping");

    stream.finish().await.expect("finish client half");
    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/socket").await;
    assert_eq!(exchange.status, 101);
    assert_eq!(exchange.protocol, "h3");
}

#[tokio::test]
async fn h3_client_relays_large_bodies_and_reports_errors_without_panicking() {
    init_crypto();
    let dir = temp_dir("h3-client-errors");
    let origin_ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let origin = start_h1_origin(Arc::clone(&origin_ca), None).await;
    let proxy = start_h3_proxy(&dir, trust(origin_ca.ca_pem()), None).await;
    let mut client = H3Client::connect(proxy.h3, proxy.ca_pem()).await;

    let base = format!("https://127.0.0.1:{}", origin.port());
    let reply = client.get(&format!("{base}/large")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body.len(), 1024 * 1024);
    assert!(reply.body.iter().all(|byte| *byte == b'x'));

    let store = Store::open(&dir.join("store")).expect("store");
    let large = wait_for_exchange(&store, "/large").await;
    assert_eq!(large.response_body_bytes, 1024 * 1024);

    // A closed origin port is a 502, not a dropped connection or a panic.
    let dead = unused_tcp_port().await;
    let reply = client
        .get(&format!("https://127.0.0.1:{dead}/refused"))
        .await;
    assert_eq!(reply.status, 502);
    assert!(
        String::from_utf8_lossy(&reply.body).contains("HTK2 upstream error"),
        "{:?}",
        String::from_utf8_lossy(&reply.body)
    );

    // An unknown authority fails resolution and still gets a clean 502.
    let reply = client.get("https://unknown.invalid/anything").await;
    assert_eq!(reply.status, 502);

    // A plain CONNECT (no `:protocol=websocket`) is still a clear 501.
    let reply = client
        .request("CONNECT", &format!("{base}/socket"), &[], b"", &[])
        .await;
    assert_eq!(reply.status, 501);
    assert!(String::from_utf8_lossy(&reply.body).contains("CONNECT"));

    // The same h3 connection still works after those failures.
    let reply = client.get(&format!("{base}/hello")).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, b"hello from origin");
}

#[tokio::test]
async fn h3_listener_bind_failure_is_reported() {
    init_crypto();
    let dir = temp_dir("h3-client-bind");
    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("CA"));
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");
    let config = ProxyConfig {
        listen: "127.0.0.1:0".parse().expect("listen"),
        ca,
        capture,
        timeout: Duration::from_secs(5),
        max_body_bytes: 1024 * 1024,
        pool: Arc::new(UpstreamPool::default()),
        upstream_tls: None,
        rules: None,
        pause: None,
    };
    // Hold a TCP port with the same number but different transport: UDP bind
    // must still work. Then bind twice and require the second to fail cleanly.
    let endpoint = htk_core::h3_server::bind(&config, "127.0.0.1:0".parse().expect("addr"))
        .expect("first h3 bind");
    let addr = endpoint.local_addr().expect("addr");
    assert!(
        htk_core::h3_server::bind(&config, addr).is_err(),
        "a second bind on the same UDP address must fail"
    );
}

// --- proxy harness -------------------------------------------------------

struct Proxy {
    h3: SocketAddr,
    ca_pem: String,
    /// The proxy's capture bus, which owns the live WebSocket tunnel registry.
    capture: CaptureBus,
}

impl Proxy {
    fn ca_pem(&self) -> &str {
        &self.ca_pem
    }
}

async fn start_h3_proxy(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
) -> Proxy {
    start_h3_proxy_with(dir, upstream_tls, rules, None, 2 * 1024 * 1024).await
}

async fn start_h3_proxy_with(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    pause: Option<Arc<PauseStore>>,
    max_body_bytes: usize,
) -> Proxy {
    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let ca_path = dir.join("mitm-ca").join("ca.pem");
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");
    let proxy_capture = capture.clone();
    let config = Arc::new(ProxyConfig {
        listen: "127.0.0.1:0".parse().expect("listen"),
        ca,
        capture: proxy_capture,
        timeout: Duration::from_secs(10),
        max_body_bytes,
        pool: Arc::new(UpstreamPool::default()),
        upstream_tls: Some(upstream_tls),
        rules,
        pause,
    });
    let endpoint = htk_core::h3_server::bind(&config, "127.0.0.1:0".parse().expect("addr"))
        .expect("bind h3 listener");
    let h3 = endpoint.local_addr().expect("h3 addr");
    tokio::spawn(async move {
        let _ = htk_core::h3_server::serve(endpoint, config).await;
    });
    let pem = std::fs::read_to_string(&ca_path).expect("read MITM CA");
    Proxy {
        h3,
        ca_pem: pem,
        capture,
    }
}

// --- origins -------------------------------------------------------------

/// Start a TLS h1 origin. `advertised_h3` adds an Alt-Svc header pointing at
/// that UDP port (used only by the h2 origin in the upstream test).
async fn start_h1_origin(ca: Arc<Ca>, advertised_h3: Option<u16>) -> SocketAddr {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"http/1.1"])
        .expect("h1 acceptor");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind h1");
    let addr = listener.local_addr().expect("h1 addr");
    let alt_svc = advertised_h3.map(|port| format!(r#"h3=":{port}"; ma=60"#));

    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            let alt_svc = alt_svc.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(socket).await else {
                    return;
                };
                loop {
                    let head = match read_head(&mut tls).await {
                        head if head.is_empty() => return,
                        head => head,
                    };
                    let path = head
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    let lower = head.to_ascii_lowercase();
                    let mut body = Vec::new();
                    let mut trailer_value = String::new();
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
                            if tls.read_exact(&mut chunk).await.is_err() {
                                return;
                            }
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
                        if length > 0 && tls.read_exact(&mut body).await.is_err() {
                            return;
                        }
                    }

                    if path == "/trailers" {
                        let response = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\
                                         X-Origin: http/1.1\r\nConnection: keep-alive\r\n\r\n\
                                         2\r\n{}\r\n0\r\ngrpc-status: 0\r\ngrpc-message: OK\r\n\r\n";
                        if tls.write_all(response).await.is_err() || tls.flush().await.is_err() {
                            return;
                        }
                        continue;
                    }

                    let payload = match path.as_str() {
                        "/hello" => b"hello from origin".to_vec(),
                        "/post" | "/upload" => body.clone(),
                        "/header" => header_value(&head, "x-rule").into_bytes(),
                        "/trailer-echo" => trailer_value.into_bytes(),
                        "/big" => vec![b'x'; 256 * 1024],
                        "/large" => vec![b'x'; 1024 * 1024],
                        path if path.starts_with("/echo") => body.clone(),
                        _ => format!("http/1.1 {path}").into_bytes(),
                    };
                    let mut head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-Origin: http/1.1\r\n\
                         Connection: keep-alive\r\n",
                        payload.len()
                    );
                    if let Some(alt_svc) = alt_svc.as_deref() {
                        head.push_str(&format!("Alt-Svc: {alt_svc}\r\n"));
                    }
                    head.push_str("\r\n");
                    if tls.write_all(head.as_bytes()).await.is_err()
                        || tls.write_all(&payload).await.is_err()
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

/// Start a TLS h1 WebSocket origin: accepts the upgrade, greets, then echoes
/// every client frame (including a close frame, which is echoed verbatim).
async fn start_h1_websocket_origin(ca: Arc<Ca>, subprotocol: Option<&'static str>) -> SocketAddr {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"http/1.1"])
        .expect("h1 ws acceptor");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind h1 ws");
    let addr = listener.local_addr().expect("h1 ws addr");
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(socket).await else {
                    return;
                };
                let head = read_head(&mut tls).await;
                let lower = head.to_ascii_lowercase();
                if !lower.contains("upgrade: websocket") || !lower.contains("sec-websocket-key:") {
                    return;
                }
                if !head.starts_with("GET /socket HTTP/1.1") {
                    return;
                }
                if !lower.contains("origin: https://app.test") {
                    return;
                }
                let mut response = String::from(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
                     Connection: Upgrade\r\nSec-WebSocket-Accept: htk-test-accept\r\n",
                );
                if let Some(subprotocol) = subprotocol {
                    response.push_str(&format!("Sec-WebSocket-Protocol: {subprotocol}\r\n"));
                }
                response.push_str("\r\n");
                if tls.write_all(response.as_bytes()).await.is_err()
                    || tls
                        .write_all(&ws_server_frame(1, b"hello ws"))
                        .await
                        .is_err()
                    || tls.flush().await.is_err()
                {
                    return;
                }

                let mut buffered = Vec::new();
                while let Some((opcode, payload)) = read_ws_frame_io(&mut tls, &mut buffered).await
                {
                    if tls
                        .write_all(&ws_server_frame(opcode, &payload))
                        .await
                        .is_err()
                        || tls.flush().await.is_err()
                    {
                        return;
                    }
                    if opcode == 8 {
                        return;
                    }
                }
            });
        }
    });
    addr
}

/// TLS h1 origin that streams a chunked `text/event-stream` slowly and closes.
async fn start_h1_sse_origin(ca: Arc<Ca>) -> SocketAddr {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"http/1.1"])
        .expect("h1 sse acceptor");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind h1 sse");
    let addr = listener.local_addr().expect("h1 sse addr");
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(socket).await else {
                    return;
                };
                let head = read_head(&mut tls).await;
                if !head.starts_with("GET /events HTTP/1.1") {
                    return;
                }
                if tls
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\
                          Cache-Control: no-cache\r\nTransfer-Encoding: chunked\r\n\
                          Connection: close\r\n\r\n",
                    )
                    .await
                    .is_err()
                {
                    return;
                }
                for chunk in H3_SSE_EVENTS {
                    let framed = format!("{:x}\r\n{chunk}\r\n", chunk.len());
                    if tls.write_all(framed.as_bytes()).await.is_err() || tls.flush().await.is_err()
                    {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(40)).await;
                }
                let _ = tls.write_all(b"0\r\n\r\n").await;
                let _ = tls.flush().await;
            });
        }
    });
    addr
}

/// One unmasked frame, as an origin or mock sends it.
fn ws_server_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![0x80 | (opcode & 0x0f)];
    match payload.len() {
        length @ 0..=125 => out.push(length as u8),
        length @ 126..=65_535 => {
            out.push(126);
            out.extend_from_slice(&(length as u16).to_be_bytes());
        }
        length => {
            out.push(127);
            out.extend_from_slice(&(length as u64).to_be_bytes());
        }
    }
    out.extend_from_slice(payload);
    out
}

/// One masked client frame.
fn ws_client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mask = [1u8, 2, 3, 4];
    let mut out = vec![0x80 | (opcode & 0x0f)];
    match payload.len() {
        length @ 0..=125 => out.push(0x80 | length as u8),
        length @ 126..=65_535 => {
            out.push(0x80 | 126);
            out.extend_from_slice(&(length as u16).to_be_bytes());
        }
        length => {
            out.push(0x80 | 127);
            out.extend_from_slice(&(length as u64).to_be_bytes());
        }
    }
    out.extend_from_slice(&mask);
    for (index, byte) in payload.iter().enumerate() {
        out.push(byte ^ mask[index % 4]);
    }
    out
}

/// Remove one complete frame from `buffer`, unmasking client frames.
fn take_ws_frame(buffer: &mut Vec<u8>) -> Option<(u8, Vec<u8>)> {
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
    let header_len = 2 + extended + if masked { 4 } else { 0 };
    if buffer.len() < header_len {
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
    if buffer.len() < header_len + length {
        return None;
    }
    let opcode = buffer[0] & 0x0f;
    let mut payload = buffer[header_len..header_len + length].to_vec();
    if masked {
        let start = 2 + extended;
        let mask = [
            buffer[start],
            buffer[start + 1],
            buffer[start + 2],
            buffer[start + 3],
        ];
        for (index, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
    }
    buffer.drain(..header_len + length);
    Some((opcode, payload))
}

async fn read_ws_frame_io<R>(read: &mut R, buffer: &mut Vec<u8>) -> Option<(u8, Vec<u8>)>
where
    R: AsyncRead + Unpin,
{
    loop {
        if let Some(frame) = take_ws_frame(buffer) {
            return Some(frame);
        }
        let mut chunk = [0u8; 4096];
        match read.read(&mut chunk).await {
            Ok(0) | Err(_) => return None,
            Ok(read) => buffer.extend_from_slice(&chunk[..read]),
        }
    }
}

/// Read one frame from an h3 WebSocket stream, panicking if it ends.
async fn read_ws_frame(stream: &mut WsStream, buffer: &mut Vec<u8>) -> (u8, Vec<u8>) {
    loop {
        if let Some(frame) = take_ws_frame(buffer) {
            return frame;
        }
        let Some(mut chunk) = stream.recv_data().await.expect("h3 websocket data") else {
            panic!("h3 websocket stream ended before a complete frame");
        };
        let length = chunk.remaining();
        buffer.extend_from_slice(&chunk.copy_to_bytes(length));
    }
}

async fn read_ws_frame_or_end(
    stream: &mut WsStream,
    buffer: &mut Vec<u8>,
) -> Option<(u8, Vec<u8>)> {
    loop {
        if let Some(frame) = take_ws_frame(buffer) {
            return Some(frame);
        }
        let mut chunk = stream.recv_data().await.ok()??;
        let length = chunk.remaining();
        buffer.extend_from_slice(&chunk.copy_to_bytes(length));
    }
}

/// Start a TLS h2 origin. `advertised_h3` adds an Alt-Svc header.
async fn start_h2_origin(ca: Arc<Ca>, advertised_h3: Option<u16>) -> SocketAddr {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
        .expect("h2 acceptor");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind h2");
    let addr = listener.local_addr().expect("h2 addr");
    let alt_svc = advertised_h3.map(|port| format!(r#"h3=":{port}"; ma=60"#));

    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            let alt_svc = alt_svc.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                let Ok(mut connection) = h2::server::handshake(tls).await else {
                    return;
                };
                while let Some(Ok((request, mut respond))) = connection.accept().await {
                    let alt_svc = alt_svc.clone();
                    tokio::spawn(async move {
                        let path = request
                            .uri()
                            .path_and_query()
                            .map(|value| value.as_str().to_string())
                            .unwrap_or_default();
                        let mut body = Vec::new();
                        let mut recv = request.into_body();
                        while let Some(chunk) = recv.data().await {
                            let Ok(chunk) = chunk else { return };
                            body.extend_from_slice(&chunk);
                            let _ = recv.flow_control().release_capacity(chunk.len());
                        }
                        if path == "/trailers" {
                            let response = http::Response::builder()
                                .status(200)
                                .header("x-origin", "h2")
                                .body(())
                                .expect("response");
                            let Ok(mut send) = respond.send_response(response, false) else {
                                return;
                            };
                            let _ = send.send_data(Bytes::from_static(b"{}"), false);
                            let mut trailers = http::HeaderMap::new();
                            trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                            trailers.insert("grpc-message", http::HeaderValue::from_static("OK"));
                            let _ = send.send_trailers(trailers);
                            return;
                        }
                        let payload = match path.as_str() {
                            "/post" => body,
                            "/big" => vec![b'x'; 256 * 1024],
                            path if path.starts_with("/echo") => body,
                            _ => b"hello from origin".to_vec(),
                        };
                        let mut response = http::Response::builder()
                            .status(200)
                            .header("content-length", payload.len())
                            .header("x-origin", "h2");
                        if let Some(alt_svc) = alt_svc.as_deref() {
                            response = response.header("alt-svc", alt_svc);
                        }
                        let Ok(mut send) =
                            respond.send_response(response.body(()).expect("response"), false)
                        else {
                            return;
                        };
                        let _ = send.send_data(Bytes::from(payload), true);
                    });
                }
            });
        }
    });
    addr
}

/// Start a plaintext h1 origin (the `http` scheme uses no upstream TLS).
async fn start_plain_h1_origin() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind plain h1");
    let addr = listener.local_addr().expect("plain h1 addr");
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                loop {
                    let head = read_head(&mut socket).await;
                    if head.is_empty() {
                        return;
                    }
                    let path = head
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    let lower = head.to_ascii_lowercase();
                    let mut request_body = Vec::new();
                    if lower.contains("transfer-encoding: chunked") {
                        loop {
                            let line = read_crlf_line(&mut socket).await;
                            let size = usize::from_str_radix(
                                line.trim().split(';').next().unwrap_or(""),
                                16,
                            )
                            .unwrap_or(0);
                            if size == 0 {
                                loop {
                                    let trailer = read_crlf_line(&mut socket).await;
                                    if trailer.trim().is_empty() {
                                        break;
                                    }
                                }
                                break;
                            }
                            let mut chunk = vec![0u8; size + 2];
                            if socket.read_exact(&mut chunk).await.is_err() {
                                return;
                            }
                            chunk.truncate(size);
                            request_body.extend_from_slice(&chunk);
                        }
                    } else {
                        let length = head
                            .lines()
                            .filter_map(|line| line.split_once(':'))
                            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                            .and_then(|(_, value)| value.trim().parse().ok())
                            .unwrap_or(0);
                        request_body = vec![0u8; length];
                        if length > 0 && socket.read_exact(&mut request_body).await.is_err() {
                            return;
                        }
                    }
                    let payload = match path.as_str() {
                        "/post" => request_body,
                        _ => b"plain hello".to_vec(),
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-Origin: http/1.1\r\n\
                         Connection: keep-alive\r\n\r\n",
                        payload.len()
                    );
                    if socket.write_all(response.as_bytes()).await.is_err()
                        || socket.write_all(&payload).await.is_err()
                        || socket.flush().await.is_err()
                    {
                        return;
                    }
                }
            });
        }
    });
    addr
}

/// Start a QUIC/h3 origin and count requests.
async fn start_h3_origin(ca: Arc<Ca>) -> (SocketAddr, Arc<AtomicUsize>) {
    let endpoint = Endpoint::server(
        ca.quic_server_config(Some("127.0.0.1"))
            .expect("origin QUIC config"),
        "127.0.0.1:0".parse().expect("bind h3 origin"),
    )
    .expect("h3 origin endpoint");
    let addr = endpoint.local_addr().expect("h3 origin addr");
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&hits);

    tokio::spawn(async move {
        while let Some(incoming) = endpoint.accept().await {
            let counter = Arc::clone(&counter);
            tokio::spawn(async move {
                let Ok(connection) = incoming.await else {
                    return;
                };
                let mut builder = h3::server::builder();
                builder.enable_extended_connect(true);
                let Ok(mut connection) = builder.build(h3_quinn::Connection::new(connection)).await
                else {
                    return;
                };
                while let Ok(Some(resolver)) = connection.accept().await {
                    let counter = Arc::clone(&counter);
                    tokio::spawn(async move {
                        let Ok((request, mut stream)) = resolver.resolve_request().await else {
                            return;
                        };
                        counter.fetch_add(1, Ordering::Relaxed);
                        let path = request
                            .uri()
                            .path_and_query()
                            .map(|value| value.as_str().to_string())
                            .unwrap_or_default();

                        // RFC 9220: echo WebSocket DATA instead of an HTTP body.
                        if request.method() == http::Method::CONNECT
                            && request.extensions().get::<h3::ext::Protocol>()
                                == Some(&h3::ext::Protocol::WEBSOCKET)
                        {
                            let response = http::Response::builder()
                                .status(200)
                                .header("sec-websocket-protocol", "chat")
                                .body(())
                                .expect("ws response");
                            if stream.send_response(response).await.is_err() {
                                return;
                            }
                            if stream
                                .send_data(Bytes::from(ws_server_frame(1, b"hello h3 ws")))
                                .await
                                .is_err()
                            {
                                return;
                            }
                            let mut buffered = Vec::new();
                            while let Ok(Some(mut chunk)) = stream.recv_data().await {
                                let length = chunk.remaining();
                                buffered.extend_from_slice(&chunk.copy_to_bytes(length));
                                while let Some((opcode, payload)) = take_ws_frame(&mut buffered) {
                                    if stream
                                        .send_data(Bytes::from(ws_server_frame(opcode, &payload)))
                                        .await
                                        .is_err()
                                    {
                                        return;
                                    }
                                    if opcode == 8 {
                                        let _ = stream.finish().await;
                                        return;
                                    }
                                }
                            }
                            let _ = stream.finish().await;
                            return;
                        }

                        let mut body = Vec::new();
                        while let Ok(Some(mut chunk)) = stream.recv_data().await {
                            let length = chunk.remaining();
                            body.extend_from_slice(&chunk.copy_to_bytes(length));
                        }
                        let trailers = stream
                            .recv_trailers()
                            .await
                            .ok()
                            .flatten()
                            .unwrap_or_default();
                        let trailer_value = trailers
                            .get("x-req-trailer")
                            .map(|value| value.as_bytes().to_vec())
                            .unwrap_or_default();
                        let payload = match path.as_str() {
                            "/post" => body,
                            path if path.starts_with("/echo") => body,
                            "/trailer-echo" => trailer_value,
                            _ => b"hello from origin".to_vec(),
                        };
                        let response = http::Response::builder()
                            .status(200)
                            .header("content-length", payload.len())
                            .header("x-origin", "h3")
                            .body(())
                            .expect("response");
                        if stream.send_response(response).await.is_err() {
                            return;
                        }
                        if stream.send_data(Bytes::from(payload)).await.is_err() {
                            return;
                        }
                        let _ = stream.finish().await;
                    });
                }
            });
        }
    });
    (addr, hits)
}

// --- helpers -------------------------------------------------------------

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

fn header_value(head: &str, name: &str) -> String {
    head.lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.trim().eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim().to_string())
        .unwrap_or_default()
}

async fn wait_for_exchange(store: &Store, path: &str) -> htk_core::Exchange {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(exchange) = store
            .recent(50)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.url.contains(path))
        {
            return exchange;
        }
        assert!(Instant::now() < deadline, "exchange {path} not captured");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_for_pause(pause: &PauseStore, rule: &str) -> htk_core::PausedRequest {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(paused) = pause
            .list()
            .into_iter()
            .find(|paused| paused.rule_name == rule)
        {
            return paused;
        }
        assert!(Instant::now() < deadline, "pause {rule} did not appear");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn unused_tcp_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("reserve port");
    let port = listener.local_addr().expect("addr").port();
    drop(listener);
    port
}

fn trust(pem: &str) -> Arc<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(pem_to_der(pem)).expect("trust origin CA");
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Arc::new(config)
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

fn pem_to_der(pem: &str) -> CertificateDer<'static> {
    let body: String = pem
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(body)
        .expect("decode CA PEM");
    CertificateDer::from(der)
}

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

async fn read_crlf_line<S>(stream: &mut S) -> String
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        match stream.read(&mut byte).await {
            Ok(0) | Err(_) => break,
            Ok(_) => line.push(byte[0]),
        }
        if line.ends_with(b"\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&line).into_owned()
}
