//! HTTP/3 upstream selection through `Alt-Svc`: an h1/h2 origin advertises
//! `h3=":port"`, the next request is relayed over QUIC/h3 and captured as
//! `protocol="h3"`. Rule matches that need buffering stay on h1/h2.

use std::{
    future::Future,
    net::SocketAddr,
    path::Path,
    pin::Pin,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use base64::Engine;
use bytes::Bytes;
use htk_core::{
    h3_discovery::{DiscoveryError, DnsRecords, HttpsResolver, RecordKind, SvcRecord},
    h3_upstream::{H3Options, H3Pool, H3Request, H3_MAX_PUSH_ID},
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
    /// Last MAX_PUSH_ID advertised by the proxy (None when push is off).
    max_push_id: Mutex<Option<u64>>,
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

    fn max_push_id(&self) -> Option<u64> {
        *self.max_push_id.lock().expect("max push id")
    }
}

/// Canned DNS answers; every lookup is counted so tests can prove negative
/// caching and fallback ordering without touching a real resolver.
struct FakeResolver {
    https: Vec<SvcRecord>,
    svcb: Vec<SvcRecord>,
    calls: AtomicUsize,
}

impl FakeResolver {
    fn new(https: Vec<SvcRecord>, svcb: Vec<SvcRecord>) -> Arc<Self> {
        Arc::new(Self {
            https,
            svcb,
            calls: AtomicUsize::new(0),
        })
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::Relaxed)
    }
}

impl HttpsResolver for FakeResolver {
    fn lookup<'a>(
        &'a self,
        _name: &'a str,
        kind: RecordKind,
    ) -> Pin<Box<dyn Future<Output = Result<DnsRecords, DiscoveryError>> + Send + 'a>> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        let records = match kind {
            RecordKind::Https => self.https.clone(),
            RecordKind::Svcb => self.svcb.clone(),
        };
        Box::pin(async move { Ok(DnsRecords::new(records)) })
    }
}

fn svcb_record(target: &str, port: u16, hints: &[&str]) -> SvcRecord {
    let mut record = SvcRecord::h3(target, port, Duration::from_secs(120));
    for hint in hints {
        if let Ok(address) = hint.parse() {
            record.ipv4_hints.push(address);
        }
    }
    record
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

#[tokio::test]
async fn svcb_discovery_routes_the_first_request_over_h3() {
    init_crypto();
    let dir = temp_dir("h3-svcb");
    // The TCP fallback is `localhost`; the QUIC certificate covers the SVCB
    // target name and the hint supplies the address, so no A/AAAA query runs.
    let (origin, state) = start_origins_split(&dir, 60, "localhost", "svc.invalid").await;
    let resolver = FakeResolver::new(
        vec![svcb_record("svc.invalid", origin.quic_port, &["127.0.0.1"])],
        Vec::new(),
    );
    let proxy = start_proxy_with_resolver(
        &dir,
        trust_origin(&origin.ca),
        resolver.clone(),
        H3Options::default(),
    )
    .await;

    let response = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/svcb",
        &[],
        b"",
    )
    .await;
    assert!(response.ends_with("h3 /svcb"), "{response}");
    assert_eq!(state.h3_hits(), 1, "the first request must use SVCB h3");
    assert_eq!(state.tcp_hits(), 0, "h1/h2 must be bypassed");
    assert_eq!(resolver.calls(), 1, "HTTPS is queried once, not SVCB");
    let seen = state.h3_seen();
    assert_eq!(
        seen[0].authority,
        format!("localhost:{}", origin.tcp.port()),
        "the request authority stays the origin, not the SVCB target"
    );
    assert_eq!(
        captured_protocol(&dir, "/svcb").await.as_deref(),
        Some("h3")
    );
}

#[tokio::test]
async fn svcb_is_preferred_over_a_fresh_alt_svc() {
    init_crypto();
    let dir = temp_dir("h3-svcb-priority");
    let ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let (live_quic, live_state) = start_quic(&ca, "localhost");
    // The TCP origin advertises a dead UDP port; only SVCB points at the live
    // QUIC endpoint.
    let dead_port = unused_udp_port().await;
    let tcp = start_h2(
        &ca,
        "localhost",
        Some((dead_port, Some(60))),
        Arc::new(State::default()),
    )
    .await;
    let resolver = FakeResolver::new(
        vec![svcb_record("localhost", live_quic, &["127.0.0.1"])],
        Vec::new(),
    );
    let proxy = start_proxy_with_resolver(
        &dir,
        trust_origin(&ca),
        resolver.clone(),
        H3Options::default(),
    )
    .await;

    let response = request_to(proxy, "localhost", tcp.port(), "GET", "/prefer", &[], b"").await;
    assert!(response.ends_with("h3 /prefer"), "{response}");
    assert_eq!(live_state.h3_hits(), 1);
    assert_eq!(resolver.calls(), 1);
}

#[tokio::test]
async fn svcb_miss_falls_back_to_alt_svc_and_caches_the_negative_answer() {
    init_crypto();
    let dir = temp_dir("h3-svcb-miss");
    let (origin, state) = start_origins_named(&dir, 60, "localhost").await;
    let resolver = FakeResolver::new(Vec::new(), Vec::new());
    let proxy = start_proxy_with_resolver(
        &dir,
        trust_origin(&origin.ca),
        resolver.clone(),
        H3Options::default(),
    )
    .await;

    let first = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/one",
        &[],
        b"",
    )
    .await;
    assert!(first.ends_with("h2 /one"), "{first}");
    let second = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/two",
        &[],
        b"",
    )
    .await;
    assert!(second.ends_with("h3 /two"), "{second}");
    assert_eq!(state.tcp_hits(), 1);
    assert_eq!(state.h3_hits(), 1);
    // HTTPS + SVCB for the first origin, then the negative cache suppresses
    // further lookups.
    assert_eq!(resolver.calls(), 2);
}

#[tokio::test]
async fn failed_svcb_target_evicts_and_uses_alt_svc_next_time() {
    init_crypto();
    let dir = temp_dir("h3-svcb-failure");
    let (origin, state) = start_origins_named(&dir, 60, "localhost").await;
    let dead_port = unused_udp_port().await;
    let resolver = FakeResolver::new(
        vec![svcb_record("localhost", dead_port, &["127.0.0.1"])],
        Vec::new(),
    );
    let proxy = start_proxy_with_resolver(
        &dir,
        trust_origin(&origin.ca),
        resolver.clone(),
        H3Options::default(),
    )
    .await;

    let first = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/dead",
        &[],
        b"",
    )
    .await;
    assert!(first.ends_with("h2 /dead"), "fallback failed:\n{first}");
    assert_eq!(state.h3_hits(), 0);

    // The dead SVCB target is negative-cached, so the fresh Alt-Svc entry from
    // the h1/h2 response wins without another DNS query.
    let second = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/alive",
        &[],
        b"",
    )
    .await;
    assert!(second.ends_with("h3 /alive"), "{second}");
    assert_eq!(state.h3_hits(), 1);
    assert_eq!(resolver.calls(), 1, "failure suppression skips DNS");
}

#[tokio::test]
async fn svcb_answers_expire_after_their_ttl() {
    init_crypto();
    let dir = temp_dir("h3-svcb-ttl");
    let (origin, _state) = start_origins_split(&dir, 60, "localhost", "svc.invalid").await;
    let mut record = svcb_record("svc.invalid", origin.quic_port, &["127.0.0.1"]);
    record.ttl = Duration::from_millis(50);
    let resolver = FakeResolver::new(vec![record], Vec::new());
    let proxy = start_proxy_with_resolver(
        &dir,
        trust_origin(&origin.ca),
        resolver.clone(),
        H3Options::default(),
    )
    .await;

    let first = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/ttl1",
        &[],
        b"",
    )
    .await;
    assert!(first.ends_with("h3 /ttl1"), "{first}");
    assert_eq!(resolver.calls(), 1);

    tokio::time::sleep(Duration::from_millis(120)).await;
    let second = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/ttl2",
        &[],
        b"",
    )
    .await;
    assert!(second.ends_with("h3 /ttl2"), "{second}");
    assert_eq!(
        resolver.calls(),
        2,
        "the expired positive entry is requeried"
    );
}

#[tokio::test]
async fn svcb_switch_off_uses_alt_svc_only() {
    init_crypto();
    let dir = temp_dir("h3-svcb-off");
    let (origin, state) = start_origins_named(&dir, 60, "localhost").await;
    let resolver = FakeResolver::new(
        vec![svcb_record("localhost", origin.quic_port, &["127.0.0.1"])],
        Vec::new(),
    );
    let proxy = start_proxy_with_resolver(
        &dir,
        trust_origin(&origin.ca),
        resolver.clone(),
        H3Options {
            svcb: false,
            zero_rtt: true,
            push: true,
        },
    )
    .await;

    let first = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/off1",
        &[],
        b"",
    )
    .await;
    assert!(first.ends_with("h2 /off1"), "{first}");
    let second = request_to(
        proxy,
        "localhost",
        origin.tcp.port(),
        "GET",
        "/off2",
        &[],
        b"",
    )
    .await;
    assert!(second.ends_with("h3 /off2"), "{second}");
    assert_eq!(resolver.calls(), 0, "SVCB is disabled");
    assert_eq!(state.tcp_hits(), 1);
}

#[tokio::test]
async fn pushed_responses_become_child_exchanges() {
    init_crypto();
    let dir = temp_dir("h3-push");
    let (origin, state) = start_origins(&dir, 60).await;
    let (proxy, capture) = start_proxy_with_capture(
        &dir,
        trust_origin(&origin.ca),
        None,
        None,
        H3Options::default(),
        10,
    )
    .await;
    let session = capture.start_session("push").expect("session");

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;

    let pushed = request(proxy, origin.tcp, "GET", "/push", &[], b"").await;
    assert!(pushed.starts_with("HTTP/1.1 200"), "{pushed}");
    assert!(
        pushed.ends_with("h3 /push"),
        "the push streams must not corrupt the main body:\n{pushed}"
    );
    assert_eq!(
        state.max_push_id(),
        Some(H3_MAX_PUSH_ID),
        "the proxy advertises MAX_PUSH_ID"
    );

    // The connection survives the pushes and remains pooled.
    let after = request(proxy, origin.tcp, "GET", "/after-push", &[], b"").await;
    assert!(after.ends_with("h3 /after-push"), "{after}");
    assert_eq!(state.h3_connections.load(Ordering::Relaxed), 1);
    // /warm was the h1/h2 discovery request; /push and /after-push used h3.
    assert_eq!(state.tcp_hits(), 1);
    assert_eq!(state.h3_hits(), 2);

    let store = Store::open(&dir.join("store")).expect("store");
    let parent = wait_for_exchange_suffix(&store, "/push").await;
    let asset = wait_for_exchange(&store, "/pushed/asset.js").await;
    let style = wait_for_exchange(&store, "/pushed/style.css").await;

    assert_eq!(
        asset.parent_exchange_id.as_deref(),
        Some(parent.id.as_str())
    );
    assert_eq!(
        style.parent_exchange_id.as_deref(),
        Some(parent.id.as_str())
    );
    assert_eq!(asset.protocol, "h3");
    assert_eq!(asset.client, "h3-push");
    assert!(asset.tls);
    assert_eq!(asset.method, "GET");
    assert_eq!(
        asset.url,
        format!("https://{}/pushed/asset.js", parent_authority(&parent))
    );
    assert_eq!(asset.status, 200);
    assert_eq!(asset.response_body_bytes, b"pushed asset".len());
    assert!(
        asset
            .request_headers
            .iter()
            .any(|(name, value)| name == "x-pushed" && value == "1"),
        "PUSH_PROMISE request headers are captured: {:?}",
        asset.request_headers
    );
    assert!(asset
        .response_headers
        .iter()
        .any(|(name, value)| name == "content-type" && value == "text/javascript"));
    assert!(
        asset
            .trailers
            .iter()
            .any(|(name, value)| name == "x-push-checksum" && value == "abc"),
        "pushed response trailers are captured: {:?}",
        asset.trailers
    );
    let body = asset
        .response_body
        .as_ref()
        .and_then(|blob| store.get_blob(&blob.id).expect("blob"))
        .expect("pushed body");
    assert_eq!(body, b"pushed asset");

    assert_eq!(style.status, 201);
    assert_eq!(
        style
            .response_headers
            .iter()
            .find(|(name, _)| name == "content-type")
            .map(|(_, value)| value.as_str()),
        Some("text/css")
    );
    assert_eq!(asset.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(style.session_id.as_deref(), Some(session.id.as_str()));

    // Child pushes count toward the session like any other exchange.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if capture
            .session(&session.id)
            .expect("session")
            .is_some_and(|row| row.request_count >= 5)
        {
            break;
        }
        assert!(Instant::now() < deadline, "session counters did not settle");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn push_off_sends_no_max_push_id_and_records_no_children() {
    init_crypto();
    let dir = temp_dir("h3-push-off");
    let (origin, state) = start_origins(&dir, 60).await;
    let proxy = start_proxy_with(
        &dir,
        trust_origin(&origin.ca),
        None,
        None,
        H3Options {
            push: false,
            ..H3Options::default()
        },
        10,
    )
    .await;

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;

    let pushed = request(proxy, origin.tcp, "GET", "/push", &[], b"").await;
    assert!(pushed.starts_with("HTTP/1.1 200"), "{pushed}");
    assert!(
        pushed.ends_with("h3 /push"),
        "the ignored push must not corrupt the main body:\n{pushed}"
    );
    assert_eq!(
        state.max_push_id(),
        None,
        "push off must not advertise MAX_PUSH_ID"
    );

    // An over-limit, unadvertised promise is ignored too.
    let over = request(proxy, origin.tcp, "GET", "/push-over", &[], b"").await;
    assert!(over.starts_with("HTTP/1.1 200"), "{over}");
    assert!(
        over.ends_with("h3 /push-over"),
        "an over-limit promise must not corrupt the main response:\n{over}"
    );

    // The connection survives the unadvertised PUSH_PROMISE and stays pooled.
    let after = request(proxy, origin.tcp, "GET", "/after-push", &[], b"").await;
    assert!(after.ends_with("h3 /after-push"), "{after}");
    assert_eq!(state.h3_connections.load(Ordering::Relaxed), 1);

    let store = Store::open(&dir.join("store")).expect("store");
    // Give any (incorrect) background capture a chance to land.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let recent = store.recent(20).expect("recent");
    assert!(
        recent
            .iter()
            .all(|exchange| !exchange.url.contains("/pushed/")),
        "push off must not capture child exchanges ({} rows)",
        recent.len()
    );
    assert!(recent
        .iter()
        .all(|exchange| exchange.parent_exchange_id.is_none()));
}

#[tokio::test]
async fn push_cap_drops_excess_without_panicking() {
    init_crypto();
    let dir = temp_dir("h3-push-cap");
    let (origin, state) = start_origins(&dir, 60).await;
    let proxy = start_proxy(&dir, trust_origin(&origin.ca), None).await;

    request(proxy, origin.tcp, "GET", "/warm", &[], b"").await;
    let response = request(proxy, origin.tcp, "GET", "/push-many", &[], b"").await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(
        response.ends_with("h3 /push-many"),
        "excess pushes must not corrupt the main response:\n{response}"
    );

    let store = Store::open(&dir.join("store")).expect("store");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let captured = store
            .recent(64)
            .expect("recent")
            .into_iter()
            .filter(|exchange| exchange.url.contains("/many/"))
            .count();
        if captured >= H3_MAX_PUSH_ID as usize {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "only {captured} capped pushes were captured"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Allow a (buggy) seventeenth child to land before asserting the cap.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let captured = store
        .recent(64)
        .expect("recent")
        .into_iter()
        .filter(|exchange| exchange.url.contains("/many/"))
        .count();
    assert_eq!(captured, H3_MAX_PUSH_ID as usize, "push capture is capped");

    // The connection is still healthy after the dropped stream.
    let after = request(proxy, origin.tcp, "GET", "/after-push", &[], b"").await;
    assert!(after.ends_with("h3 /after-push"), "{after}");
    assert_eq!(state.h3_connections.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn zero_rtt_leftover_ticket_resumes_the_next_connection() {
    init_crypto();
    let dir = temp_dir("h3-0rtt");
    let (origin, state) = start_origins(&dir, 60).await;
    let tls = trust_origin(&origin.ca);

    // The first pool has no ticket: it handshakes at 1-RTT and stores one.
    let first = H3Pool::default();
    let pending = first
        .send_request(
            &tls,
            H3Request {
                method: "GET",
                host: "127.0.0.1",
                port: origin.quic_port,
                connect_host: "127.0.0.1",
                connect_port: origin.quic_port,
                connect_addresses: &[],
                path: "/first",
                headers: &[],
                body: b"",
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("first request")
        .expect("first stream");
    assert_eq!(first.zero_rtt_stats(), (0, 0), "no ticket yet");
    drop(pending);
    drop(first);

    // Give the QUIC close and the session-ticket store a moment to settle.
    tokio::time::sleep(Duration::from_millis(50)).await;

    let second = H3Pool::default();
    let pending = second
        .send_request(
            &tls,
            H3Request {
                method: "GET",
                host: "127.0.0.1",
                port: origin.quic_port,
                connect_host: "127.0.0.1",
                connect_port: origin.quic_port,
                connect_addresses: &[],
                path: "/second",
                headers: &[],
                body: b"",
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("second request")
        .expect("second stream");
    assert_eq!(
        second.zero_rtt_stats(),
        (1, 1),
        "the resumption ticket must produce an accepted 0-RTT request"
    );
    drop(pending);
    drop(second);
    assert_eq!(state.h3_hits(), 2);
}

#[tokio::test]
async fn zero_rtt_is_never_used_for_non_idempotent_requests() {
    init_crypto();
    let dir = temp_dir("h3-0rtt-post");
    let (origin, _state) = start_origins(&dir, 60).await;
    let tls = trust_origin(&origin.ca);

    let first = H3Pool::default();
    let _ = first
        .send_request(
            &tls,
            H3Request {
                method: "GET",
                host: "127.0.0.1",
                port: origin.quic_port,
                connect_host: "127.0.0.1",
                connect_port: origin.quic_port,
                connect_addresses: &[],
                path: "/ticket",
                headers: &[],
                body: b"",
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("ticket request")
        .expect("ticket stream");
    drop(first);
    tokio::time::sleep(Duration::from_millis(50)).await;

    let second = H3Pool::default();
    let pending = second
        .send_request(
            &tls,
            H3Request {
                method: "POST",
                host: "127.0.0.1",
                port: origin.quic_port,
                connect_host: "127.0.0.1",
                connect_port: origin.quic_port,
                connect_addresses: &[],
                path: "/post",
                headers: &[],
                body: b"payload",
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("post request")
        .expect("post stream");
    assert_eq!(second.zero_rtt_stats(), (0, 0));
    drop(pending);
}

// --- origin harness -------------------------------------------------------

struct Origin {
    ca: Arc<Ca>,
    tcp: SocketAddr,
    quic_port: u16,
}

/// Start an h2 TCP origin that advertises `h3=":quic_port"` with `max_age`,
/// plus a QUIC/h3 origin on that port.
async fn start_origins(dir: &Path, max_age: u64) -> (Origin, Arc<State>) {
    start_origins_named(dir, max_age, "127.0.0.1").await
}

/// Like [`start_origins`], with a DNS name whose certificate covers `name`
/// (used by SVCB tests that request `https://localhost/…`).
async fn start_origins_named(dir: &Path, max_age: u64, name: &str) -> (Origin, Arc<State>) {
    start_origins_split(dir, max_age, name, name).await
}

/// h1/h2 origin addressed by `tcp_name` whose QUIC endpoint certificate covers
/// `quic_name`; SVCB tests use different names so the h3 hint path is distinct
/// from the TCP fallback.
async fn start_origins_split(
    dir: &Path,
    max_age: u64,
    tcp_name: &str,
    quic_name: &str,
) -> (Origin, Arc<State>) {
    let ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let (quic_port, state) = start_quic(&ca, quic_name);
    let tcp = start_h2(
        &ca,
        tcp_name,
        Some((quic_port, Some(max_age))),
        Arc::clone(&state),
    )
    .await;
    (Origin { ca, tcp, quic_port }, state)
}

/// Start a standalone QUIC/h3 origin and return its UDP port.
fn start_quic(ca: &Arc<Ca>, name: &str) -> (u16, Arc<State>) {
    let endpoint = Endpoint::server(
        quic_server_config(ca, name),
        "127.0.0.1:0".parse().expect("bind"),
    )
    .expect("QUIC endpoint");
    let quic_port = endpoint.local_addr().expect("quic addr").port();
    let state = Arc::new(State::default());
    let h3_state = Arc::clone(&state);
    tokio::spawn(async move {
        accept_h3(endpoint, h3_state).await;
    });
    (quic_port, state)
}

/// Start only the h2 TCP origin, advertising an arbitrary (dead) UDP port.
async fn start_tcp_origin(
    dir: &Path,
    advertised_port: u16,
    max_age: Option<u64>,
) -> (Origin, Arc<State>) {
    let ca = Arc::new(Ca::load_or_create(&dir.join("origin-ca")).expect("origin CA"));
    let state = Arc::new(State::default());
    let tcp = start_h2(
        &ca,
        "127.0.0.1",
        Some((advertised_port, max_age)),
        Arc::clone(&state),
    )
    .await;
    (
        Origin {
            ca,
            tcp,
            quic_port: advertised_port,
        },
        state,
    )
}

async fn start_h2(
    ca: &Arc<Ca>,
    name: &str,
    advert: Option<(u16, Option<u64>)>,
    state: Arc<State>,
) -> SocketAddr {
    // IP-literal clients send no SNI, so resolve the leaf from the fallback.
    let acceptor = ca
        .acceptor_for_alpn(Some(name), &[b"h2"])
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

fn quic_server_config(ca: &Ca, name: &str) -> quinn::ServerConfig {
    let (certificate, key) = ca.issue_leaf(name).expect("leaf");
    let mut tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], PrivateKeyDer::Pkcs8(key))
        .expect("server cert");
    tls.alpn_protocols = vec![b"h3".to_vec()];
    // QUIC requires 0 or u32::MAX; this lets the proxy exercise 0-RTT.
    tls.max_early_data_size = u32::MAX;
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
            let push = connection.push_sender();
            loop {
                match connection.accept().await {
                    Ok(Some(resolver)) => {
                        *state.max_push_id.lock().expect("max push id") =
                            connection.peer_max_push_id();
                        let state = Arc::clone(&state);
                        let push = push.clone();
                        tokio::spawn(async move {
                            let Ok((request, stream)) = resolver.resolve_request().await else {
                                return;
                            };
                            serve_h3(request, stream, state, push).await;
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
    mut push: h3::server::PushSender<h3_quinn::OpenStreams, Bytes>,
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
        authority: authority.clone(),
        headers,
        body: body.clone(),
    });

    if path == "/push-over" {
        // A non-compliant push ID: with push disabled the client must ignore
        // the promise and stream without disturbing the main response.
        let promised = http::Request::builder()
            .method("GET")
            .uri(format!("https://{authority}/pushed-over/asset.js"))
            .body(())
            .expect("promised request");
        let _ = stream.send_push_promise(99, promised).await;
        let payload = Bytes::from_static(b"h3 /push-over");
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
        let push_response = http::Response::builder()
            .status(200)
            .header("content-type", "text/javascript")
            .body(())
            .expect("push response");
        let _ = push
            .push(99, push_response, Bytes::from_static(b"over-limit"))
            .await;
        return;
    }

    if path == "/push-many" {
        // 17 valid pushes (id 0..=16) against a queue of 16: the last is
        // stopped and dropped, the connection and main response survive.
        for push_id in 0..=H3_MAX_PUSH_ID {
            let promised = http::Request::builder()
                .method("GET")
                .uri(format!("https://{authority}/many/{push_id}.txt"))
                .body(())
                .expect("promised request");
            if stream.send_push_promise(push_id, promised).await.is_err() {
                return;
            }
        }
        let payload = Bytes::from_static(b"h3 /push-many");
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
        for push_id in 0..=H3_MAX_PUSH_ID {
            let push_response = http::Response::builder()
                .status(200)
                .body(())
                .expect("push response");
            let body = Bytes::from(format!("many {push_id}"));
            if push.push(push_id, push_response, body).await.is_err() {
                return;
            }
        }
        return;
    }

    if path == "/push" {
        // A compliant origin pushes two assets for this request. The proxy
        // advertises MAX_PUSH_ID and captures both as child exchanges.
        let promised = http::Request::builder()
            .method("GET")
            .uri(format!("https://{authority}/pushed/asset.js"))
            .header("x-pushed", "1")
            .body(())
            .expect("promised request");
        if stream.send_push_promise(0, promised).await.is_err() {
            return;
        }
        let promised = http::Request::builder()
            .method("GET")
            .uri(format!("https://{authority}/pushed/style.css"))
            .header("x-pushed", "2")
            .body(())
            .expect("promised request");
        if stream.send_push_promise(1, promised).await.is_err() {
            return;
        }

        let payload = Bytes::from_static(b"h3 /push");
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

        let push_response = http::Response::builder()
            .status(200)
            .header("content-type", "text/javascript")
            .body(())
            .expect("push response");
        let mut push_trailers = http::HeaderMap::new();
        push_trailers.insert("x-push-checksum", "abc".parse().expect("trailer"));
        let _ = push
            .push_with_trailers(
                0,
                push_response,
                Bytes::from_static(b"pushed asset"),
                push_trailers,
            )
            .await;

        let push_response = http::Response::builder()
            .status(201)
            .header("content-type", "text/css")
            .body(())
            .expect("push response");
        let _ = push
            .push(1, push_response, Bytes::from_static(b"body{color:red}"))
            .await;
        return;
    }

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
    start_proxy_with(dir, upstream_tls, rules, None, H3Options::default(), 10).await
}

async fn start_proxy_with_timeout(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    timeout_secs: u64,
) -> SocketAddr {
    start_proxy_with(
        dir,
        upstream_tls,
        rules,
        None,
        H3Options::default(),
        timeout_secs,
    )
    .await
}

async fn start_proxy_with_resolver(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    resolver: Arc<dyn HttpsResolver>,
    options: H3Options,
) -> SocketAddr {
    start_proxy_with(dir, upstream_tls, None, Some(resolver), options, 10).await
}

async fn start_proxy_with(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    resolver: Option<Arc<dyn HttpsResolver>>,
    options: H3Options,
    timeout_secs: u64,
) -> SocketAddr {
    start_proxy_with_capture(dir, upstream_tls, rules, resolver, options, timeout_secs)
        .await
        .0
}

async fn start_proxy_with_capture(
    dir: &Path,
    upstream_tls: Arc<rustls::ClientConfig>,
    rules: Option<Arc<RuleStore>>,
    resolver: Option<Arc<dyn HttpsResolver>>,
    options: H3Options,
    timeout_secs: u64,
) -> (SocketAddr, CaptureBus) {
    let probe = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("reserve port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);

    let ca = Arc::new(Ca::load_or_create(&dir.join("mitm-ca")).expect("MITM CA"));
    let capture = CaptureBus::open_with_store(&dir.join("capture.jsonl"), &dir.join("store"))
        .expect("capture");
    let pool = Arc::new(UpstreamPool::default());
    pool.h3().configure(options);
    if let Some(resolver) = resolver {
        pool.h3().set_resolver(resolver);
    }

    let proxy_capture = capture.clone();
    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture: proxy_capture,
            timeout: Duration::from_secs(timeout_secs),
            max_body_bytes: 2 * 1024 * 1024,
            pool,
            upstream_tls: Some(upstream_tls),
            rules,
            pause: None,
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
    request_to(
        proxy,
        "127.0.0.1",
        origin.port(),
        method,
        path,
        headers,
        body,
    )
    .await
}

async fn request_to(
    proxy: SocketAddr,
    host: &str,
    port: u16,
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
        "{method} https://{host}:{port}{path} HTTP/1.1\r\n\
         Host: {host}\r\n{extra}Connection: close\r\n\r\n",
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

async fn wait_for_exchange_suffix(store: &Store, suffix: &str) -> htk_core::Exchange {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(exchange) = store
            .recent(50)
            .expect("recent")
            .into_iter()
            .find(|exchange| exchange.url.ends_with(suffix))
        {
            return exchange;
        }
        assert!(
            Instant::now() < deadline,
            "exchange with suffix {suffix} not captured"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn parent_authority(parent: &htk_core::Exchange) -> String {
    parent
        .url
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .unwrap_or("127.0.0.1")
        .to_string()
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
