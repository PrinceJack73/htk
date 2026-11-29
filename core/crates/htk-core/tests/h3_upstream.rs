//! HTTP/3 upstream selection through `Alt-Svc`: an h1/h2 origin advertises
//! `h3=":port"`, the next request is relayed over QUIC/h3 and captured as
//! `protocol="h3"`. Rule matches that need buffering stay on h1/h2.

use std::{
    net::SocketAddr,
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use base64::Engine;
use bytes::Bytes;
use htk_core::{
    init_crypto, Ca, CaptureBus, PauseDecision, PauseStore, ProxyConfig, RuleStore, Store,
    UpstreamPool,
};
use quinn::Endpoint;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    authority: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

#[derive(Default)]
struct State {
    tcp: Mutex<Vec<Seen>>,
    h3: Mutex<Vec<Seen>>,
    h3_connections: AtomicUsize,
}

impl State {
    fn tcp_hits(&self) -> usize {
        self.tcp.lock().expect("tcp").len()
    }

    fn h3_hits(&self) -> usize {
        self.h3.lock().expect("h3").len()
    }

    fn h3_seen(&self) -> Vec<Seen> {
        self.h3.lock().expect("h3").clone()
    }
}

#[tokio::test]
async fn alt_svc_discovery_routes_the_next_request_over_h3() {
    init_crypto();
    let dir = temp_dir("h3-discovery");
    let (origin, state) = start_origins(&dir, 60).await;
    let proxy = start_proxy(&dir, trust_origin(&origin.ca), None).await;

    let first = request(proxy, origin.tcp, "GET", "/one", &[], b"").await;
    assert!(first.starts_with("HTTP/1.1 200"), "{first}");
    assert!(first.ends_with("h2 /one"), "{first}");
    assert_eq!(state.tcp_hits(), 1);
    assert_eq!(state.h3_hits(), 0, "first request must use h1/h2");

    let second = request(proxy, origin.tcp, "GET", "/two", &[], b"").await;
    assert!(second.starts_with("HTTP/1.1 200"), "{second}");
    assert!(
        second.ends_with("h3 /two"),
        "second request should use h3:\n{second}"
    );
    assert!(second.to_ascii_lowercase().contains("x-origin: h3"));
    assert_eq!(state.tcp_hits(), 1);
    assert_eq!(state.h3_hits(), 1);

    // The alternate service is the same origin: authority keeps the TCP port,
    // not the UDP port the advertisement pointed at.
    let seen = state.h3_seen();
    assert_eq!(
        seen[0].authority,
        format!("127.0.0.1:{}", origin.tcp.port())
    );
    assert_eq!(seen[0].method, "GET");

    // A third request reuses the pooled h3 connection (no new QUIC handshake).
    let third = request(proxy, origin.tcp, "GET", "/three", &[], b"").await;
    assert!(third.ends_with("h3 /three"), "{third}");
    assert_eq!(state.h3_hits(), 2);
    assert_eq!(
        state.h3_connections.load(Ordering::Relaxed),
        1,
        "h3 connections should be reused across requests"
    );

    assert_eq!(
        captured_protocol(&dir, "/two").await.as_deref(),
        Some("h3"),
        "the h3 exchange must be captured as h3"
    );
    assert_eq!(captured_protocol(&dir, "/one").await.as_deref(), Some("h2"));
}

#[tokio::test]
async fn h3_post_buffers_the_request_body_and_relays_response_trailers() {
    init_crypto();
    let dir = temp_dir("h3-post");
    let (origin, state) = start_origins(&dir, 60).await;
    let proxy = start_proxy(&dir, trust_origin(&origin.ca), None).await;

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;

    let response = request(
        proxy,
        origin.tcp,
        "POST",
        "/echo",
        &[("content-type", "text/plain")],
        b"payload",
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(
        response.contains("Transfer-Encoding: chunked"),
        "trailers require chunked framing:\n{response}"
    );
    assert!(response.contains("9\r\nh3 body:7\r\n"), "{response}");
    assert!(response.contains("grpc-status: 0"), "{response}");
    assert!(response.contains("grpc-message: OK"), "{response}");
    assert!(response.ends_with("\r\n\r\n"), "{response}");

    let seen = state.h3_seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].method, "POST");
    assert_eq!(seen[0].body, b"payload");
    assert_eq!(
        seen[0]
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
            .map(|(_, value)| value.as_str()),
        Some("7")
    );
    assert!(!seen[0]
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("connection")));
}

#[tokio::test]
async fn h3_relays_a_large_response_and_captures_it() {
    init_crypto();
    let dir = temp_dir("h3-large");
    let (origin, state) = start_origins(&dir, 60).await;
    let proxy = start_proxy(&dir, trust_origin(&origin.ca), None).await;

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;
    let response = request(proxy, origin.tcp, "GET", "/large", &[], b"").await;
    assert!(response.starts_with("HTTP/1.1 200"), "{}", &response[..80]);
    assert!(
        response
            .to_ascii_lowercase()
            .contains("content-length: 1048576"),
        "{}",
        &response[..200]
    );
    let body = response.split_once("\r\n\r\n").expect("body").1;
    assert_eq!(body.len(), 1024 * 1024);
    assert!(body.bytes().all(|byte| byte == b'x'));
    assert_eq!(state.h3_hits(), 1);

    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/large").await;
    assert_eq!(exchange.protocol, "h3");
    assert_eq!(exchange.response_body_bytes, 1024 * 1024);
}

#[tokio::test]
async fn expired_alt_svc_keeps_using_h2() {
    init_crypto();
    let dir = temp_dir("h3-expiry");
    // ma=0 means "do not cache": h3 must never be selected.
    let (origin, state) = start_origins(&dir, 0).await;
    let proxy = start_proxy(&dir, trust_origin(&origin.ca), None).await;

    let first = request(proxy, origin.tcp, "GET", "/a", &[], b"").await;
    assert!(first.ends_with("h2 /a"), "{first}");
    let second = request(proxy, origin.tcp, "GET", "/b", &[], b"").await;
    assert!(second.ends_with("h2 /b"), "{second}");
    assert_eq!(state.h3_hits(), 0);
    assert_eq!(state.tcp_hits(), 2);
    assert_eq!(captured_protocol(&dir, "/b").await.as_deref(), Some("h2"));
}

#[tokio::test]
async fn h3_failure_falls_back_to_h2_once() {
    init_crypto();
    let dir = temp_dir("h3-fallback");
    // Advertise a UDP port with no QUIC listener: the h3 attempt fails before
    // anything is sent and the request is retried over h2.
    let dead_port = unused_udp_port().await;
    let (origin, state) = start_tcp_origin(&dir, dead_port, Some(60)).await;
    let proxy = start_proxy_with_timeout(&dir, trust_origin(&origin.ca), None, 1).await;

    let first = request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;
    assert!(first.ends_with("h2 /warm"), "{first}");

    let second = request(proxy, origin.tcp, "GET", "/after", &[], b"").await;
    assert!(
        second.starts_with("HTTP/1.1 200"),
        "fallback failed:\n{second}"
    );
    assert!(second.ends_with("h2 /after"), "{second}");
    assert_eq!(state.h3_hits(), 0);
    assert_eq!(state.tcp_hits(), 2);

    // The failed advertisement was evicted; a third request still succeeds.
    let third = request(proxy, origin.tcp, "GET", "/third", &[], b"").await;
    assert!(third.ends_with("h2 /third"), "{third}");
    assert_eq!(state.tcp_hits(), 3);
}

#[tokio::test]
async fn rule_matched_uploads_and_overrides_use_h3() {
    init_crypto();
    let dir = temp_dir("h3-rules");
    let (origin, state) = start_origins(&dir, 60).await;

    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[
                {"name":"upload","path_contains":"/upload","request_body":"rewritten"},
                {"name":"override","path_contains":"/override",
                 "response_status":202,"response_body":"overridden"}
            ]}"#,
        )
        .expect("save rules");
    let proxy = start_proxy(&dir, trust_origin(&origin.ca), Some(rules)).await;

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;

    // A request-body rewrite is buffered, but the buffered h3 path can still
    // carry it: only mocks/upgrades stay off h3.
    let upload = request(proxy, origin.tcp, "POST", "/upload", &[], b"original").await;
    assert!(upload.starts_with("HTTP/1.1 200"), "{upload}");
    assert!(upload.ends_with("h3 body:9"), "{upload}");
    assert_eq!(state.h3_hits(), 1, "rule-matched upload should use h3");
    assert_eq!(state.tcp_hits(), 1);
    let seen = state.h3_seen();
    assert_eq!(seen[0].body, b"rewritten");
    assert_eq!(
        seen[0]
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
            .map(|(_, value)| value.as_str()),
        Some("9")
    );
    assert_eq!(
        captured_protocol(&dir, "/upload").await.as_deref(),
        Some("h3")
    );

    // A response status/body override needs a buffered response, and applies
    // after the h3 response headers arrive.
    let override_response = request(proxy, origin.tcp, "GET", "/override", &[], b"").await;
    assert!(
        override_response.starts_with("HTTP/1.1 202"),
        "{override_response}"
    );
    assert!(
        override_response.ends_with("overridden"),
        "{override_response}"
    );
    assert_eq!(state.h3_hits(), 2);
    assert_eq!(
        captured_protocol(&dir, "/override").await.as_deref(),
        Some("h3")
    );
}

#[tokio::test]
async fn h1_client_streams_a_large_upload_to_discovered_h3() {
    init_crypto();
    let dir = temp_dir("h3-upstream-stream");
    let (origin, state) = start_origins(&dir, 60).await;
    let proxy = start_proxy(&dir, trust_origin(&origin.ca), None).await;

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;

    let body = vec![b'u'; 3 * 1024 * 1024];
    let response = request(proxy, origin.tcp, "POST", "/echo", &[], &body).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{}", &response[..80]);
    assert!(
        response.contains(&format!("h3 body:{}", body.len())),
        "{}",
        &response[response.len().saturating_sub(160)..]
    );
    assert_eq!(state.h3_hits(), 1, "the upload must travel over h3");
    assert_eq!(state.h3_seen()[0].body.len(), body.len());

    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/echo").await;
    assert_eq!(exchange.protocol, "h3");
    assert_eq!(exchange.request_body_bytes, body.len());
    assert!(
        exchange.request_body.is_none(),
        "the capture tee drops bodies over max_body_bytes"
    );
}

#[tokio::test]
async fn h3_upstream_response_breakpoint_overrides_the_response() {
    init_crypto();
    let dir = temp_dir("h3-upstream-pause");
    let (origin, state) = start_origins(&dir, 60).await;

    let rules = Arc::new(RuleStore::open(&dir.join("rules.json")).expect("rules"));
    rules
        .replace_json(
            r#"{"rules":[{"name":"pause-response","path_contains":"/paused",
                "pause_response":true}]}"#,
        )
        .expect("save rules");
    let pause = Arc::new(PauseStore::new(Duration::from_secs(5)));
    let proxy = start_proxy_with_pause(
        &dir,
        trust_origin(&origin.ca),
        Some(rules),
        Arc::clone(&pause),
    )
    .await;

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;

    let task = tokio::spawn(request(proxy, origin.tcp, "GET", "/paused", &[], b""));
    let paused = wait_for_pause(&pause, "pause-response").await;
    assert_eq!(paused.status, Some(200));
    assert_eq!(paused.body, b"h3 /paused");
    pause
        .resolve(
            &paused.id,
            PauseDecision {
                continue_request: true,
                status: Some(202),
                body: Some(b"paused override".to_vec()),
                ..Default::default()
            },
        )
        .expect("resolve");
    let response = task.await.expect("task");
    assert!(response.starts_with("HTTP/1.1 202"), "{response}");
    assert!(response.ends_with("paused override"), "{response}");
    assert_eq!(state.h3_hits(), 1);

    let store = Store::open(&dir.join("store")).expect("store");
    let exchange = wait_for_exchange(&store, "/paused").await;
    assert_eq!(exchange.protocol, "h3");
    assert_eq!(exchange.status, 202);
}

// --- origin harness -------------------------------------------------------

struct Origin {
    ca: Arc<Ca>,
    tcp: SocketAddr,
}

/// Start an h2 TCP origin that advertises `h3=":quic_port"` with `max_age`,
/// plus a QUIC/h3 origin on that port.
async fn start_origins(dir: &Path, max_age: u64) -> (Origin, Arc<State>) {
    let ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let endpoint = Endpoint::server(
        quic_server_config(&ca),
        "127.0.0.1:0".parse().expect("bind"),
    )
    .expect("QUIC endpoint");
    let quic_port = endpoint.local_addr().expect("quic addr").port();
    let state = Arc::new(State::default());

    let h3_state = Arc::clone(&state);
    tokio::spawn(async move {
        accept_h3(endpoint, h3_state).await;
    });

    let tcp = start_h2(&ca, Some((quic_port, Some(max_age))), Arc::clone(&state)).await;
    (Origin { ca, tcp }, state)
}

/// Start only the h2 TCP origin, advertising an arbitrary (dead) UDP port.
async fn start_tcp_origin(
    dir: &Path,
    advertised_port: u16,
    max_age: Option<u64>,
) -> (Origin, Arc<State>) {
    let ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let state = Arc::new(State::default());
    let tcp = start_h2(&ca, Some((advertised_port, max_age)), Arc::clone(&state)).await;
    (Origin { ca, tcp }, state)
}

async fn start_h2(
    ca: &Arc<Ca>,
    advert: Option<(u16, Option<u64>)>,
    state: Arc<State>,
) -> SocketAddr {
    // IP-literal clients send no SNI, so resolve the leaf from the fallback.
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
        .expect("h2 acceptor");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind h2");
    let addr = listener.local_addr().expect("h2 addr");
    let alt_svc = advert.map(|(port, max_age)| match max_age {
        Some(max_age) => format!(r#"h3=":{port}"; ma={max_age}"#),
        None => format!(r#"h3=":{port}""#),
    });

    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                return;
            };
            let acceptor = acceptor.clone();
            let state = Arc::clone(&state);
            let alt_svc = alt_svc.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                let Ok(mut connection) = h2::server::handshake(tls).await else {
                    return;
                };
                while let Some(Ok((request, mut respond))) = connection.accept().await {
                    let state = Arc::clone(&state);
                    let alt_svc = alt_svc.clone();
                    tokio::spawn(async move {
                        let seen = read_h2_request(request).await;
                        let path = seen.path.clone();
                        let body_len = seen.body.len();
                        state.tcp.lock().expect("tcp").push(seen);

                        let payload = Bytes::from(match body_len {
                            0 => format!("h2 {path}"),
                            length => format!("h2 body:{length}"),
                        });
                        let mut response = http::Response::builder()
                            .status(200)
                            .header("x-origin", "h2")
                            .header("content-length", payload.len());
                        if let Some(alt_svc) = alt_svc.as_deref() {
                            response = response.header("alt-svc", alt_svc);
                        }
                        let response = response.body(()).expect("response");
                        let mut send = match respond.send_response(response, false) {
                            Ok(send) => send,
                            Err(_) => return,
                        };
                        let _ = send.send_data(payload, true);
                    });
                }
            });
        }
    });
    addr
}

async fn read_h2_request(request: http::Request<h2::RecvStream>) -> Seen {
    let method = request.method().to_string();
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .unwrap_or_default();
    let authority = request
        .uri()
        .authority()
        .map(|value| value.as_str().to_string())
        .unwrap_or_default();
    let headers = request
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
    let mut stream = request.into_body();
    while let Some(chunk) = stream.data().await {
        let Ok(chunk) = chunk else {
            break;
        };
        body.extend_from_slice(&chunk);
        let _ = stream.flow_control().release_capacity(chunk.len());
    }
    Seen {
        method,
        path,
        authority,
        headers,
        body,
    }
}

fn quic_server_config(ca: &Ca) -> quinn::ServerConfig {
    let (certificate, key) = ca.issue_leaf("127.0.0.1").expect("leaf");
    let mut tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], PrivateKeyDer::Pkcs8(key))
        .expect("server cert");
    tls.alpn_protocols = vec![b"h3".to_vec()];
    let crypto =
        quinn::crypto::rustls::QuicServerConfig::try_from(tls).expect("QUIC server config");
    quinn::ServerConfig::with_crypto(Arc::new(crypto))
}

async fn accept_h3(endpoint: Endpoint, state: Arc<State>) {
    while let Some(incoming) = endpoint.accept().await {
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            let Ok(connection) = incoming.await else {
                return;
            };
            state.h3_connections.fetch_add(1, Ordering::Relaxed);
            let Ok(mut connection) =
                h3::server::Connection::new(h3_quinn::Connection::new(connection)).await
            else {
                return;
            };
            loop {
                match connection.accept().await {
                    Ok(Some(resolver)) => {
                        let state = Arc::clone(&state);
                        tokio::spawn(async move {
                            let Ok((request, stream)) = resolver.resolve_request().await else {
                                return;
                            };
                            serve_h3(request, stream, state).await;
                        });
                    }
                    Ok(None) => return,
                    Err(_) => return,
                }
            }
        });
    }
}

async fn serve_h3(
    request: http::Request<()>,
    mut stream: h3::server::RequestStream<h3_quinn::BidiStream<Bytes>, Bytes>,
    state: Arc<State>,
) {
    use bytes::Buf;

    let method = request.method().to_string();
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .unwrap_or_default();
    let authority = request
        .uri()
        .authority()
        .map(|value| value.as_str().to_string())
        .unwrap_or_default();
    let headers = request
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
    while let Ok(Some(mut chunk)) = stream.recv_data().await {
        let length = chunk.remaining();
        body.extend_from_slice(&chunk.copy_to_bytes(length));
    }
    state.h3.lock().expect("h3").push(Seen {
        method: method.clone(),
        path: path.clone(),
        authority,
        headers,
        body: body.clone(),
    });

    if path == "/echo" {
        let payload = Bytes::from(format!("h3 body:{}", body.len()));
        let response = http::Response::builder()
            .status(200)
            .header("x-origin", "h3")
            .body(())
            .expect("response");
        if stream.send_response(response).await.is_err() {
            return;
        }
        if stream.send_data(payload).await.is_err() {
            return;
        }
        let mut trailers = http::HeaderMap::new();
        trailers.insert("grpc-status", "0".parse().expect("status"));
        trailers.insert("grpc-message", "OK".parse().expect("message"));
        let _ = stream.send_trailers(trailers).await;
        return;
    }

    let payload = if path == "/large" {
        Bytes::from(vec![b'x'; 1024 * 1024])
    } else {
        Bytes::from(match body.is_empty() {
            true => format!("h3 {path}"),
            false => format!("h3 body:{}", body.len()),
        })
    };
    let response = http::Response::builder()
        .status(200)
        .header("x-origin", "h3")
        .header("content-length", payload.len())
        .body(())
        .expect("response");
    if stream.send_response(response).await.is_err() {
        return;
    }
    let _ = stream.send_data(payload).await;
    let _ = stream.finish().await;
}

// --- proxy/client helpers -------------------------------------------------

async fn start_proxy(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
) -> SocketAddr {
    start_proxy_with_timeout(dir, upstream_tls, rules, 10).await
}

async fn start_proxy_with_timeout(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    timeout_secs: u64,
) -> SocketAddr {
    let probe = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(timeout_secs),
            max_body_bytes: 2 * 1024 * 1024,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: Some(upstream_tls),
            rules,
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

async fn start_proxy_with_pause(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    pause: Arc<PauseStore>,
) -> SocketAddr {
    let probe = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");

    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 2 * 1024 * 1024,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: Some(upstream_tls),
            rules,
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

fn trust_origin(ca: &Ca) -> Arc<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(pem_to_der(ca.ca_pem()))
        .expect("trust the origin CA");
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Arc::new(config)
}

async fn request(
    proxy: SocketAddr,
    origin: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> String {
    let mut extra = String::new();
    for (name, value) in headers {
        extra.push_str(&format!("{name}: {value}\r\n"));
    }
    if !body.is_empty() {
        extra.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    let request = format!(
        "{method} https://127.0.0.1:{}{path} HTTP/1.1\r\n\
         Host: 127.0.0.1\r\n{extra}Connection: close\r\n\r\n",
        origin.port()
    );
    let mut wire = request.into_bytes();
    wire.extend_from_slice(body);

    let mut client = TcpStream::connect(proxy).await.expect("connect proxy");
    client.write_all(&wire).await.expect("write request");
    client.flush().await.expect("flush");
    let mut response = Vec::new();
    client
        .read_to_end(&mut response)
        .await
        .expect("read response");
    String::from_utf8_lossy(&response).into_owned()
}

async fn captured_protocol(dir: &Path, path: &str) -> Option<String> {
    let store = Store::open(&dir.join("store")).expect("store");
    Some(wait_for_exchange(&store, path).await.protocol)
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

async fn unused_udp_port() -> u16 {
    let socket = tokio::net::UdpSocket::bind("127.0.0.1:0")
        .await
        .expect("udp bind");
    let port = socket.local_addr().expect("udp addr").port();
    drop(socket);
    port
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
