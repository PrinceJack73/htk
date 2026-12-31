//! Integration tests for the generic API request engine: local h1 origins,
//! redirects, timeout, content decoding, TLS verification, h2 and h3.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use bytes::Bytes;
use flate2::{write::GzEncoder, Compression};
use htk_core::{
    api_client::{ApiClient, RequestSpec, StreamProtocol},
    ca::client_config_with_extra_roots,
    h3_upstream::H3Options,
    init_crypto, Ca, UpstreamPool,
};
use quinn::Endpoint;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[derive(Debug, Clone, Default)]
struct Seen {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

async fn read_request<S>(stream: &mut S) -> Seen
where
    S: tokio::io::AsyncRead + Unpin,
{
    let (head, leftover) = htk_core::proxy::read_head(stream)
        .await
        .expect("request head");
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let path = parts.next().unwrap_or_default().to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .collect();
    let length = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = leftover;
    while body.len() < length {
        let mut rest = vec![0u8; length - body.len()];
        stream.read_exact(&mut rest).await.expect("request body");
        body.extend_from_slice(&rest);
    }
    body.truncate(length);
    Seen {
        method,
        path,
        headers,
        body,
    }
}

fn response(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status}\r\n");
    for (name, value) in headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    let mut bytes = out.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

fn start_h1_origin<F>(handler: F) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>)
where
    F: Fn(&Seen) -> Vec<u8> + Send + Sync + 'static,
{
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    listener.set_nonblocking(true).expect("nonblocking");
    let addr = listener.local_addr().expect("addr");
    let listener = TcpListener::from_std(listener).expect("tokio listener");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    let handler = Arc::new(handler);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let handler = Arc::clone(&handler);
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let request = read_request(&mut socket).await;
                let response = handler(&request);
                let _ = socket.write_all(&response).await;
                let _ = socket.shutdown().await;
                recorded.lock().expect("seen").push(request);
            });
        }
    });
    (addr, seen)
}

fn client() -> ApiClient {
    init_crypto();
    ApiClient::new(Arc::new(UpstreamPool::default()), None)
}

fn spec(json: &str) -> RequestSpec {
    RequestSpec::parse(json).expect("valid request spec")
}

async fn send(client: &ApiClient, json: &str) -> htk_core::ApiResponse {
    client.send(&spec(json)).await
}

#[tokio::test]
async fn h1_get_post_raw_json_and_base64_bodies() {
    let (addr, seen) = start_h1_origin(|request| match request.path.as_str() {
        "/echo" => {
            let mut body = format!("{} {}\n", request.method, request.body.len()).into_bytes();
            body.extend_from_slice(&request.body);
            let content_type = request.header("content-type").unwrap_or("none");
            response(
                "200 OK",
                &[("x-origin", "h1"), ("x-content-type", content_type)],
                &body,
            )
        }
        _ => response("200 OK", &[("x-origin", "h1")], b"hello"),
    });

    let result = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{addr}/get?x=1","headers":[{{"name":"Accept","value":"*/*"}}]}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert!(result.error.is_none());
    assert_eq!(result.body, b"hello");
    assert_eq!(result.protocol, "http/1.1");
    assert_eq!(result.final_url, format!("http://{addr}/get?x=1"));

    // `raw` mode sends the text bytes verbatim.
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"POST","url":"http://{addr}/echo","body":{{"mode":"raw","text":"raw body"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.body, b"POST 8\nraw body");

    // `json` mode sends the text and adds a content-type when absent.
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"PUT","url":"http://{addr}/echo","body":{{"mode":"json","text":"{{\"a\":1}}"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.body, b"PUT 7\n{\"a\":1}");
    assert_eq!(
        result
            .headers
            .iter()
            .find(|(name, _)| name == "x-content-type")
            .map(|(_, value)| value.as_str()),
        Some("application/json")
    );

    // Headers may also be an object map, and `base64` decodes binary bodies.
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"POST","url":"http://{addr}/echo","headers":{{"X-Trace":"abc"}},"body":{{"mode":"base64","base64":"aGVsbG8="}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.body, b"POST 5\nhello");

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 4);
    assert_eq!(seen[0].method, "GET");
    assert_eq!(seen[0].path, "/get?x=1");
    assert_eq!(seen[0].header("accept"), Some("*/*"));
    assert_eq!(seen[1].body, b"raw body");
    assert_eq!(seen[2].body, b"{\"a\":1}");
    assert_eq!(seen[2].header("content-type"), Some("application/json"));
    assert_eq!(seen[3].header("x-trace"), Some("abc"));
    assert_eq!(seen[3].body, b"hello");
}

#[tokio::test]
async fn reports_measured_phase_timings() {
    let (addr, _seen) = start_h1_origin(|_| {
        std::thread::sleep(Duration::from_millis(25));
        response("200 OK", &[("Content-Type", "text/plain")], b"timed body")
    });
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{addr}/timed","settings":{{"http_version":"h1"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert!(
        result.timings.prepare_ms >= 0.0,
        "prepare phase should be measured"
    );
    assert!(
        result.timings.dns_ms >= 0.0 && result.timings.tcp_ms > 0.0,
        "DNS/TCP phases should be real measurements"
    );
    assert!(
        result.timings.ttfb_ms >= 20.0,
        "TTFB should include the 25ms server delay, got {}",
        result.timings.ttfb_ms
    );
    assert!(
        result.timings.download_ms > 0.0,
        "download phase should be measured"
    );
    let sum = result.timings.prepare_ms
        + result.timings.socket_ms
        + result.timings.dns_ms
        + result.timings.tcp_ms
        + result.timings.tls_ms
        + result.timings.ttfb_ms
        + result.timings.download_ms
        + result.timings.process_ms;
    assert!(sum >= 20.0, "phase total should cover the request duration");
}

#[tokio::test]
async fn follows_redirects_and_rewrites_the_method() {
    let (addr, seen) = start_h1_origin(move |request| match request.path.as_str() {
        "/start" => response("302 Found", &[("Location", "/mid")], b""),
        "/mid" => response(
            "301 Moved Permanently",
            &[(
                "Location",
                &format!(
                    "http://{}/end",
                    request.header("host").unwrap_or("127.0.0.1")
                ),
            )],
            b"",
        ),
        "/submit" => response("303 See Other", &[("Location", "/result")], b""),
        "/temporary" => response("307 Temporary Redirect", &[("Location", "/again")], b""),
        "/loop" => response("302 Found", &[("Location", "/loop")], b""),
        "/end" => response("200 OK", &[], b"done"),
        "/result" => response("200 OK", &[], b"result"),
        "/again" => response("201 Created", &[], b"again"),
        _ => response("404 Not Found", &[], b""),
    });

    let result = send(
        &client(),
        &format!(r#"{{"method":"GET","url":"http://{addr}/start"}}"#),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.body, b"done");
    assert_eq!(result.redirect_count, 2);
    assert_eq!(result.final_url, format!("http://{addr}/end"));

    // 303 turns POST into GET and drops entity headers.
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"POST","url":"http://{addr}/submit","headers":[{{"name":"Content-Type","value":"text/plain"}},{{"name":"X-Trace","value":"one"}}],"body":{{"mode":"raw","text":"payload"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.body, b"result");

    // 307 preserves the method, body and content type.
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"POST","url":"http://{addr}/temporary","headers":[{{"name":"Content-Type","value":"text/plain"}}],"body":{{"mode":"raw","text":"payload"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 201);
    assert_eq!(result.body, b"again");
    assert_eq!(result.redirect_count, 1);

    // A loop stops at the cap with an inline error.
    let result = send(
        &client(),
        &format!(r#"{{"method":"GET","url":"http://{addr}/loop"}}"#),
    )
    .await;
    assert_eq!(result.status, 0);
    assert!(
        result
            .error
            .as_deref()
            .is_some_and(|error| error.contains("exceeded 5 redirects")),
        "{:?}",
        result.error
    );

    let seen = seen.lock().expect("seen").clone();
    let submit = seen
        .iter()
        .find(|request| request.path == "/submit")
        .expect("submit");
    assert_eq!(submit.method, "POST");
    let result_request = seen
        .iter()
        .find(|request| request.path == "/result")
        .expect("result");
    assert_eq!(result_request.method, "GET");
    assert!(result_request.body.is_empty());
    assert!(result_request.header("content-type").is_none());
    assert_eq!(result_request.header("x-trace"), Some("one"));

    let again = seen
        .iter()
        .find(|request| request.path == "/again")
        .expect("again");
    assert_eq!(again.method, "POST");
    assert_eq!(again.body, b"payload");
    assert_eq!(again.header("content-type"), Some("text/plain"));
}

#[tokio::test]
async fn respects_timeout_and_returns_an_inline_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        // Accept and stall: the client's per-request timeout must fire.
        let (mut socket, _) = listener.accept().await.expect("accept");
        let mut buffer = [0u8; 1024];
        let _ = socket.read(&mut buffer).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });

    let result = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{addr}/slow","settings":{{"timeout_ms":100}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 0);
    assert!(
        result
            .error
            .as_deref()
            .is_some_and(|error| error.contains("timed out")),
        "{:?}",
        result.error
    );
}

#[tokio::test]
async fn decodes_gzip_and_parses_response_trailers() {
    let (addr, _seen) = start_h1_origin(|request| match request.path.as_str() {
        "/gzip" => {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            std::io::Write::write_all(&mut encoder, b"hello gzip").expect("gzip");
            let body = encoder.finish().expect("finish");
            response(
                "200 OK",
                &[("Content-Encoding", "gzip"), ("X-Origin", "gzip")],
                &body,
            )
        }
        "/trailers" => b"HTTP/1.1 200 OK\r\nContent-Type: application/grpc\r\n\
             Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n\
             5\r\nhello\r\n0\r\ngrpc-status: 0\r\ngrpc-message: OK\r\n\r\n"
            .to_vec(),
        _ => response("404 Not Found", &[], b""),
    });

    let result = send(
        &client(),
        &format!(r#"{{"method":"GET","url":"http://{addr}/gzip"}}"#),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.body, b"hello gzip");

    let result = send(
        &client(),
        &format!(r#"{{"method":"GET","url":"http://{addr}/trailers"}}"#),
    )
    .await;
    assert_eq!(result.body, b"hello");
    assert_eq!(
        result.trailers,
        [
            ("grpc-status".to_string(), "0".to_string()),
            ("grpc-message".to_string(), "OK".to_string())
        ]
    );
}

#[tokio::test]
async fn truncates_bodies_at_the_response_cap() {
    let (addr, _seen) = start_h1_origin(|_| response("200 OK", &[], &vec![b'x'; 4096]));
    let client = client().with_max_response_bytes(1024);
    let result = send(
        &client,
        &format!(r#"{{"method":"GET","url":"http://{addr}/big"}}"#),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.body.len(), 1024);
    assert!(
        result
            .error
            .as_deref()
            .is_some_and(|error| error.contains("truncated")),
        "{:?}",
        result.error
    );
}

#[test]
fn rejects_malformed_specs() {
    assert!(RequestSpec::parse("not json").is_err());
    assert!(RequestSpec::parse(r#"{"method":"GET"}"#).is_err());
    assert!(format!(
        "{:#}",
        RequestSpec::parse(r#"{"method":"GET","url":"ftp://example.test/"}"#)
            .expect_err("bad scheme")
    )
    .contains("unsupported URL"));
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/","body":{"mode":"form"}}"#
    )
    .expect_err("bad body mode")
    .to_string()
    .contains("unsupported body mode"));
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/","settings":{"http_version":"h4"}}"#
    )
    .is_err());
    assert!(
        RequestSpec::parse(
            r#"{"method":"GET","url":"https://example.test/","headers":[{"name":"Bad Name","value":"x"}]}"#
        )
        .is_err()
    );

    let parsed = RequestSpec::parse(
        r#"{"method":"POST","url":"https://example.test/x","headers":{"Accept":"*/*"},"body":{"mode":"base64","base64":"aGk="},"settings":{"timeoutMs":5000,"followRedirects":false,"maxRedirects":9,"httpVersion":"H1","verifyTls":false}}"#,
    )
    .expect("alias settings");
    assert_eq!(parsed.method, "POST");
    assert_eq!(parsed.body, b"hi");
    assert_eq!(parsed.settings.timeout_ms, 5000);
    assert!(!parsed.settings.follow_redirects);
    assert_eq!(parsed.settings.max_redirects, 9);
    assert_eq!(parsed.settings.http_version, "h1");
    assert!(!parsed.settings.verify_tls);
}

fn pem_to_der(pem: &str) -> CertificateDer<'static> {
    use base64::Engine as _;
    let body: String = pem
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(body)
        .expect("decode CA PEM");
    CertificateDer::from(der)
}

fn trust_origin(ca: &Ca) -> Arc<rustls::ClientConfig> {
    Arc::new(
        client_config_with_extra_roots(&[pem_to_der(ca.ca_pem())]).expect("origin trust config"),
    )
}

async fn start_tls_origin(
    ca: &Arc<Ca>,
    alpn: &[&[u8]],
    h2: bool,
) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>) {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), alpn)
        .expect("tls acceptor");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                return;
            };
            let acceptor = acceptor.clone();
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(socket).await else {
                    return;
                };
                if h2 {
                    let Ok(mut connection) = h2::server::handshake(&mut tls).await else {
                        return;
                    };
                    while let Some(Ok((request, mut respond))) = connection.accept().await {
                        let recorded = Arc::clone(&recorded);
                        tokio::spawn(async move {
                            let seen = read_h2_request(request).await;
                            recorded.lock().expect("seen").push(seen);
                            let body = bytes::Bytes::from_static(b"hello h2");
                            let response = http::Response::builder()
                                .status(200)
                                .header("x-origin", "h2")
                                .header("content-length", body.len())
                                .body(())
                                .expect("response");
                            let mut send = respond.send_response(response, false).expect("head");
                            let _ = send.send_data(body, true);
                        });
                    }
                } else {
                    let request = read_request(&mut tls).await;
                    let response = response("200 OK", &[("x-origin", "tls")], b"hello tls");
                    let _ = tls.write_all(&response).await;
                    let _ = tls.shutdown().await;
                    recorded.lock().expect("seen").push(request);
                }
            });
        }
    });
    (addr, seen)
}

async fn read_h2_request(request: http::Request<h2::RecvStream>) -> Seen {
    let method = request.method().to_string();
    let path = request
        .uri()
        .path_and_query()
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
        headers,
        body,
    }
}

#[tokio::test]
async fn verify_tls_false_accepts_a_self_signed_origin() {
    init_crypto();
    let dir = std::env::temp_dir().join(format!(
        "htk-api-client-tls-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (addr, _seen) = start_tls_origin(&ca, &[b"http/1.1"], false).await;

    // The origin CA is not trusted by the default webpki roots.
    let rejected = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"https://127.0.0.1:{}/secure","settings":{{"http_version":"h1"}}}}"#,
            addr.port()
        ),
    )
    .await;
    assert_eq!(rejected.status, 0);
    assert!(rejected.error.is_some());

    let accepted = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"https://127.0.0.1:{}/secure","settings":{{"http_version":"h1","verify_tls":false}}}}"#,
            addr.port()
        ),
    )
    .await;
    assert_eq!(accepted.status, 200);
    assert_eq!(accepted.body, b"hello tls");

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn sends_an_http2_request() {
    init_crypto();
    let dir = std::env::temp_dir().join(format!(
        "htk-api-client-h2-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (addr, seen) = start_tls_origin(&ca, &[b"h2"], true).await;

    let client = ApiClient::new(Arc::new(UpstreamPool::default()), Some(trust_origin(&ca)));
    let result = send(
        &client,
        &format!(
            r#"{{"method":"POST","url":"https://127.0.0.1:{}/h2","headers":[{{"name":"X-Test","value":"yes"}}],"body":{{"mode":"raw","text":"payload"}},"settings":{{"http_version":"h2"}}}}"#,
            addr.port()
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert!(result.error.is_none(), "{:?}", result.error);
    assert_eq!(result.protocol, "h2");
    assert_eq!(result.body, b"hello h2");
    assert!(
        result.timings.tls_ms > 0.0,
        "TLS handshake should be measured"
    );
    assert!(result.timings.ttfb_ms > 0.0, "TTFB should be measured");
    assert!(
        result
            .timings
            .certificate_cn
            .as_deref()
            .is_some_and(|value| !value.is_empty()),
        "leaf certificate CN should be captured"
    );
    assert!(
        result
            .timings
            .certificate_valid_until
            .as_deref()
            .is_some_and(|value| value.ends_with(" GMT")),
        "certificate validity should be formatted"
    );

    // A second request reuses the pooled h2 connection: DNS/TCP/TLS are real
    // zeros while certificate metadata remains available from the cache.
    let reused = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"https://127.0.0.1:{}/h2","settings":{{"http_version":"h2"}}}}"#,
            addr.port()
        ),
    )
    .await;
    assert_eq!(reused.status, 200);
    assert_eq!(reused.timings.dns_ms, 0.0);
    assert_eq!(reused.timings.tcp_ms, 0.0);
    assert_eq!(reused.timings.tls_ms, 0.0);
    assert!(reused.timings.ttfb_ms > 0.0);
    assert!(reused.timings.certificate_cn.is_some());

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].method, "POST");
    assert_eq!(seen[0].path, "/h2");
    assert_eq!(seen[0].body, b"payload");
    assert_eq!(seen[0].header("x-test"), Some("yes"));

    let _ = std::fs::remove_dir_all(dir);
}

// --- h3 origin harness ----------------------------------------------------

#[derive(Clone)]
struct H3Seen {
    method: String,
    path: String,
    body: Vec<u8>,
}

fn start_h3_origin(ca: &Ca) -> (u16, Arc<Mutex<Vec<H3Seen>>>) {
    init_crypto();
    let (certificate, key) = ca.issue_leaf("127.0.0.1").expect("leaf");
    let mut tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], PrivateKeyDer::Pkcs8(key))
        .expect("server cert");
    tls.alpn_protocols = vec![b"h3".to_vec()];
    let crypto =
        quinn::crypto::rustls::QuicServerConfig::try_from(tls).expect("QUIC server config");
    let endpoint = Endpoint::server(
        quinn::ServerConfig::with_crypto(Arc::new(crypto)),
        "127.0.0.1:0".parse().expect("bind"),
    )
    .expect("QUIC endpoint");
    let port = endpoint.local_addr().expect("addr").port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        accept_h3(endpoint, recorded).await;
    });
    (port, seen)
}

async fn accept_h3(endpoint: Endpoint, seen: Arc<Mutex<Vec<H3Seen>>>) {
    while let Some(incoming) = endpoint.accept().await {
        let seen = Arc::clone(&seen);
        tokio::spawn(async move {
            let Ok(connection) = incoming.await else {
                return;
            };
            let Ok(mut connection) =
                h3::server::Connection::new(h3_quinn::Connection::new(connection)).await
            else {
                return;
            };
            loop {
                match connection.accept().await {
                    Ok(Some(resolver)) => {
                        let seen = Arc::clone(&seen);
                        tokio::spawn(async move {
                            let Ok((request, mut stream)) = resolver.resolve_request().await else {
                                return;
                            };
                            serve_h3(request, &mut stream, seen).await;
                        });
                    }
                    Ok(None) | Err(_) => return,
                }
            }
        });
    }
}

async fn serve_h3(
    request: http::Request<()>,
    stream: &mut h3::server::RequestStream<h3_quinn::BidiStream<bytes::Bytes>, bytes::Bytes>,
    seen: Arc<Mutex<Vec<H3Seen>>>,
) {
    use bytes::Buf;
    let method = request.method().to_string();
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .unwrap_or_default();

    // Bidirectional echo: answer immediately, echo every request DATA chunk,
    // then finish with gRPC trailers once the client half-closes.
    if path == "/bidi" {
        let response = http::Response::builder()
            .status(200)
            .header("content-type", "application/grpc+proto")
            .body(())
            .expect("response");
        if stream.send_response(response).await.is_err() {
            return;
        }
        let mut body = Vec::new();
        while let Ok(Some(mut chunk)) = stream.recv_data().await {
            let length = chunk.remaining();
            let data = chunk.copy_to_bytes(length);
            if data.is_empty() {
                continue;
            }
            body.extend_from_slice(&data);
            if stream.send_data(data).await.is_err() {
                return;
            }
        }
        seen.lock()
            .expect("seen")
            .push(H3Seen { method, path, body });
        let mut trailers = http::HeaderMap::new();
        trailers.insert("grpc-status", "0".parse().expect("status"));
        trailers.insert("grpc-message", "OK".parse().expect("message"));
        let _ = stream.send_trailers(trailers).await;
        return;
    }

    let mut body = Vec::new();
    while let Ok(Some(mut chunk)) = stream.recv_data().await {
        let length = chunk.remaining();
        body.extend_from_slice(&chunk.copy_to_bytes(length));
    }
    seen.lock().expect("seen").push(H3Seen {
        method,
        path: path.clone(),
        body,
    });

    if path == "/stream" {
        let response = http::Response::builder()
            .status(200)
            .header("content-type", "application/grpc+proto")
            .header("x-origin", "h3")
            .body(())
            .expect("response");
        if stream.send_response(response).await.is_err() {
            return;
        }
        let _ = stream.send_data(bytes::Bytes::from_static(b"first")).await;
        let _ = stream.send_data(bytes::Bytes::from_static(b"second")).await;
        let mut trailers = http::HeaderMap::new();
        trailers.insert("grpc-status", "0".parse().expect("status"));
        trailers.insert("grpc-message", "OK".parse().expect("message"));
        let _ = stream.send_trailers(trailers).await;
        return;
    }

    let payload = bytes::Bytes::from_static(b"hello h3");
    let response = http::Response::builder()
        .status(200)
        .header("x-origin", "h3")
        .header("content-length", payload.len())
        .body(())
        .expect("response");
    if stream.send_response(response).await.is_ok() {
        let _ = stream.send_data(payload).await;
        let _ = stream.finish().await;
    }
}

#[tokio::test]
async fn sends_an_http3_request_when_alt_svc_is_known() {
    init_crypto();
    let dir = std::env::temp_dir().join(format!(
        "htk-api-client-h3-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (quic_port, seen) = start_h3_origin(&ca);
    let tcp_port = 8443; // only used as the advertised authority

    let pool = Arc::new(UpstreamPool::default());
    // Alt-Svc discovery is normally learned from an h1/h2 response; prime it
    // directly so this test exercises the h3 path without a TCP fallback.
    pool.h3().configure(H3Options {
        svcb: false,
        ..H3Options::default()
    });
    pool.h3().observe_alt_svc(
        "127.0.0.1",
        tcp_port,
        &[(
            "alt-svc".to_string(),
            format!(r#"h3=":{quic_port}"; ma=60"#),
        )],
    );
    let client = ApiClient::new(pool, Some(trust_origin(&ca)));

    let result = send(
        &client,
        &format!(
            r#"{{"method":"POST","url":"https://127.0.0.1:{tcp_port}/h3","body":{{"mode":"raw","text":"payload"}},"settings":{{"http_version":"auto"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);
    assert_eq!(result.protocol, "h3");
    assert_eq!(result.body, b"hello h3");

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].method, "POST");
    assert_eq!(seen[0].path, "/h3");
    assert_eq!(seen[0].body, b"payload");

    let _ = std::fs::remove_dir_all(dir);
}

// --- Streaming over h3 and auto fallback ----------------------------------

fn h3_stream_client(ca: &Ca, quic_port: u16, tcp_port: u16) -> ApiClient {
    let pool = Arc::new(UpstreamPool::default());
    pool.h3().configure(H3Options {
        svcb: false,
        ..H3Options::default()
    });
    pool.h3().observe_alt_svc(
        "127.0.0.1",
        tcp_port,
        &[(
            "alt-svc".to_string(),
            format!(r#"h3=":{quic_port}"; ma=60"#),
        )],
    );
    ApiClient::new(pool, Some(trust_origin(ca)))
}

async fn collect_chunks(
    body: &mut htk_core::api_client::ApiStreamBody,
    timeout: Duration,
) -> Vec<u8> {
    let mut collected = Vec::new();
    while let Some(chunk) = body
        .next_chunk(timeout)
        .await
        .expect("read streamed response chunk")
    {
        collected.extend_from_slice(&chunk);
    }
    collected
}

#[tokio::test]
async fn streams_an_http3_response_with_chunks_trailers_and_protocol() {
    init_crypto();
    let dir = temp_dir("api-stream-h3");
    let _ = std::fs::remove_dir_all(&dir);
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (quic_port, seen) = start_h3_origin(&ca);
    let tcp_port = 8443;
    let client = h3_stream_client(&ca, quic_port, tcp_port);

    let spec = RequestSpec::parse(&format!(
        r#"{{"method":"POST","url":"https://127.0.0.1:{tcp_port}/stream",
             "body":{{"mode":"raw","text":"request"}},
             "settings":{{"http_version":"h3"}}}}"#
    ))
    .expect("spec");
    let mut head = client.send_streaming(&spec).await.expect("stream head");
    assert_eq!(head.status, 200);
    assert_eq!(head.protocol, StreamProtocol::H3);
    assert!(head.headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("content-type") && value.contains("application/grpc")
    }));

    let body = collect_chunks(&mut head.body, Duration::from_secs(5)).await;
    assert_eq!(body, b"firstsecond");
    let trailers = head
        .body
        .trailers(Duration::from_secs(5))
        .await
        .expect("trailers");
    assert_eq!(
        trailers
            .iter()
            .find(|(name, _)| name == "grpc-status")
            .map(|(_, value)| value.as_str()),
        Some("0")
    );

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].path, "/stream");
    assert_eq!(seen[0].body, b"request");

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn streams_an_http3_bidi_exchange_with_request_data() {
    init_crypto();
    let dir = temp_dir("api-bidi-h3");
    let _ = std::fs::remove_dir_all(&dir);
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (quic_port, seen) = start_h3_origin(&ca);
    let tcp_port = 8443;
    let client = h3_stream_client(&ca, quic_port, tcp_port);

    let spec = RequestSpec::parse(&format!(
        r#"{{"method":"POST","url":"https://127.0.0.1:{tcp_port}/bidi",
             "settings":{{"http_version":"h3"}}}}"#
    ))
    .expect("spec");
    let timeout = Duration::from_secs(5);
    let mut head = client.send_bidi(&spec).await.expect("bidi head");
    assert_eq!(head.sender.protocol(), StreamProtocol::H3);
    head.sender
        .send_data(Bytes::from_static(b"one"), timeout)
        .await
        .expect("send one");
    head.sender
        .send_data(Bytes::from_static(b"two"), timeout)
        .await
        .expect("send two");
    head.sender
        .finish(&[], timeout)
        .await
        .expect("finish request");

    let mut response = head
        .take_response()
        .expect("response future")
        .head(timeout)
        .await
        .expect("response head");
    assert_eq!(response.status, 200);
    assert_eq!(response.protocol, StreamProtocol::H3);
    let body = collect_chunks(&mut response.body, timeout).await;
    assert_eq!(body, b"onetwo");
    let trailers = response.body.trailers(timeout).await.expect("trailers");
    assert_eq!(
        trailers
            .iter()
            .find(|(name, _)| name == "grpc-status")
            .map(|(_, value)| value.as_str()),
        Some("0")
    );

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].path, "/bidi");
    assert_eq!(seen[0].body, b"onetwo");

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn auto_streaming_falls_back_to_h2_without_an_h3_target() {
    init_crypto();
    let dir = temp_dir("api-stream-auto-h2");
    let _ = std::fs::remove_dir_all(&dir);
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (addr, _seen) = start_tls_origin(&ca, &[b"h2"], true).await;

    let pool = Arc::new(UpstreamPool::default());
    pool.h3().configure(H3Options {
        svcb: false,
        ..H3Options::default()
    });
    let client = ApiClient::new(pool, Some(trust_origin(&ca)));

    let spec = RequestSpec::parse(&format!(
        r#"{{"method":"POST","url":"https://127.0.0.1:{}/stream",
             "settings":{{"http_version":"auto"}}}}"#,
        addr.port()
    ))
    .expect("spec");
    let mut head = client.send_streaming(&spec).await.expect("stream head");
    assert_eq!(head.status, 200);
    assert_eq!(head.protocol, StreamProtocol::H2);
    let body = collect_chunks(&mut head.body, Duration::from_secs(5)).await;
    assert_eq!(body, b"hello h2");

    let _ = std::fs::remove_dir_all(dir);
}

// --- Phase 2: multipart, GraphQL, cookies, digest -------------------------

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "htk-api-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn json_path(path: &std::path::Path) -> String {
    serde_json::to_string(&path.to_string_lossy()).expect("encode JSON path")
}

#[tokio::test]
async fn multipart_sends_text_and_file_fields_with_a_safe_boundary() {
    let (addr, seen) = start_h1_origin(|_| response("200 OK", &[], b"ok"));
    let dir = temp_dir("multipart");
    let file = dir.join("a.txt");
    std::fs::write(&file, b"file body\n").expect("write file");

    let result = send(
        &client(),
        &format!(
            r#"{{"method":"POST","url":"http://{addr}/upload","body":{{"mode":"multipart","multipart":{{"fields":[
                {{"name":"title","value":"hello"}},
                {{"name":"tag","value":"one"}},
                {{"name":"tag","value":"two"}},
                {{"name":"file","path":{path},"filename":"a.txt"}}
            ]}}}}}}"#,
            path = json_path(&file)
        ),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);

    let request = seen.lock().expect("seen")[0].clone();
    let content_type = request.header("content-type").expect("content type");
    assert!(
        content_type.starts_with("multipart/form-data; boundary="),
        "{content_type}"
    );
    let boundary = content_type
        .split_once("boundary=")
        .map(|(_, boundary)| boundary)
        .expect("boundary");
    assert!(boundary.starts_with("----HTKFormBoundary"));
    let expected = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nhello\r\n\
         --{boundary}\r\nContent-Disposition: form-data; name=\"tag\"\r\n\r\none\r\n\
         --{boundary}\r\nContent-Disposition: form-data; name=\"tag\"\r\n\r\ntwo\r\n\
         --{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\
         Content-Type: text/plain\r\n\r\nfile body\n\r\n--{boundary}--\r\n"
    );
    assert_eq!(request.body, expected.as_bytes());
    assert_eq!(
        request
            .header("content-length")
            .and_then(|value| value.parse::<usize>().ok()),
        Some(request.body.len())
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn multipart_sanitizes_filenames_and_infers_content_types() {
    let (addr, seen) = start_h1_origin(|_| response("200 OK", &[], b"ok"));
    let dir = temp_dir("multipart-names");
    let file = dir.join("data.weird");
    std::fs::write(&file, b"x").expect("write file");

    let spec_json = format!(
        r#"{{"method":"POST","url":"http://{addr}/upload","body":{{"mode":"multipart","multipart":{{"fields":[
            {{"name":"f","path":{path},"filename":"../evil\r\nname.weird"}},
            {{"name":"typed","path":{path},"filename":"data.bin","content_type":"application/x-custom"}}
        ]}}}}}}"#,
        path = json_path(&file)
    );
    let result = send(&client(), &spec_json).await;
    assert_eq!(result.status, 200, "{:?}", result.error);

    let request = seen.lock().expect("seen")[0].clone();
    let body = String::from_utf8_lossy(&request.body).to_string();
    assert!(body.contains("filename=\"evil__name.weird\""), "{body}");
    assert!(!body.contains("\r\nname.weird"), "{body}");
    assert!(
        body.contains("filename=\"data.bin\"\r\nContent-Type: application/x-custom"),
        "{body}"
    );
    assert!(
        body.contains("Content-Type: application/octet-stream"),
        "{body}"
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn multipart_rejects_missing_oversized_and_escaping_files() {
    let dir = temp_dir("multipart-errors");
    let file = dir.join("big.bin");
    std::fs::write(&file, vec![b'x'; 64]).expect("write file");
    let missing = dir.join("missing.bin");
    let url = "http://127.0.0.1:1/upload";

    let missing_spec = format!(
        r#"{{"method":"POST","url":"{url}","body":{{"mode":"multipart","multipart":{{"fields":[{{"name":"f","path":{path}}}]}}}}}}"#,
        path = json_path(&missing)
    );
    let error = RequestSpec::parse(&missing_spec).expect_err("missing file");
    assert!(
        format!("{error:#}").contains("missing or unreadable"),
        "{error:#}"
    );

    let oversized_spec = format!(
        r#"{{"method":"POST","url":"{url}","body":{{"mode":"multipart","multipart":{{"fields":[{{"name":"f","path":{path}}}]}}}}}}"#,
        path = json_path(&file)
    );
    let error = RequestSpec::parse_with_limits(&oversized_spec, 16).expect_err("oversized");
    assert!(
        format!("{error:#}").contains("limit is 16 bytes"),
        "{error:#}"
    );

    // Text fields count towards the same total cap.
    let text_spec = format!(
        r#"{{"method":"POST","url":"{url}","body":{{"mode":"multipart","multipart":{{"fields":[{{"name":"t","value":"more-than-sixteen-bytes"}}]}}}}}}"#
    );
    let error = RequestSpec::parse_with_limits(&text_spec, 16).expect_err("text cap");
    assert!(format!("{error:#}").contains("limit"), "{error:#}");

    #[cfg(unix)]
    {
        let link = dir.join("link.bin");
        std::os::unix::fs::symlink(&file, &link).expect("symlink");
        let link_spec = format!(
            r#"{{"method":"POST","url":"{url}","body":{{"mode":"multipart","multipart":{{"fields":[{{"name":"f","path":{path}}}]}}}}}}"#,
            path = json_path(&link)
        );
        let error = RequestSpec::parse_with_limits(&link_spec, 16).expect_err("symlink cap");
        assert!(
            format!("{error:#}").contains("limit is 16 bytes"),
            "{error:#}"
        );
    }

    let directory_spec = format!(
        r#"{{"method":"POST","url":"{url}","body":{{"mode":"multipart","multipart":{{"fields":[{{"name":"f","path":{path}}}]}}}}}}"#,
        path = json_path(&dir)
    );
    let error = RequestSpec::parse(&directory_spec).expect_err("directory");
    assert!(
        format!("{error:#}").contains("not a regular file"),
        "{error:#}"
    );

    let empty_path_spec = format!(
        r#"{{"method":"POST","url":"{url}","body":{{"mode":"multipart","multipart":{{"fields":[{{"name":"f","path":""}}]}}}}}}"#
    );
    let error = RequestSpec::parse(&empty_path_spec).expect_err("empty path");
    assert!(
        format!("{error:#}").contains("empty file path"),
        "{error:#}"
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn graphql_bodies_are_json_with_a_content_type() {
    let (addr, seen) = start_h1_origin(|_| response("200 OK", &[], b"{}"));
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"POST","url":"http://{addr}/graphql","body":{{"mode":"graphql","text":"{{\"query\":\"{{ me }}\",\"variables\":{{\"id\":1}}}}"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);

    let request = seen.lock().expect("seen")[0].clone();
    assert_eq!(request.header("content-type"), Some("application/json"));
    assert_eq!(
        request.body,
        b"{\"query\":\"{ me }\",\"variables\":{\"id\":1}}"
    );

    // An explicit content type is preserved.
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"POST","url":"http://{addr}/graphql","headers":[{{"name":"Content-Type","value":"application/graphql+json"}}],"body":{{"mode":"graphql","text":"{{\"query\":\"{{ me }}\"}}"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(
        seen.lock().expect("seen")[1].header("content-type"),
        Some("application/graphql+json")
    );

    let error = RequestSpec::parse(
        r#"{"method":"POST","url":"https://example.test/graphql","body":{"mode":"graphql","text":"{oops"}}"#,
    )
    .expect_err("invalid graphql");
    assert!(
        format!("{error:#}").contains("graphql body text is not valid JSON"),
        "{error:#}"
    );
    let error = RequestSpec::parse(
        r#"{"method":"POST","url":"https://example.test/graphql","body":{"mode":"graphql","text":"[]"}}"#,
    )
    .expect_err("non-object graphql");
    assert!(format!("{error:#}").contains("JSON object"), "{error:#}");
}

fn cookie_client(dir: &std::path::Path) -> ApiClient {
    let jar = Arc::new(htk_core::CookieJar::open(dir.join("api-cookies.json")));
    client().with_cookie_jar(jar)
}

async fn cookie_echo(client: &ApiClient, url: String, context: &str) -> String {
    let result = send(
        client,
        &format!(r#"{{"method":"GET","url":"{url}","context_id":"{context}"}}"#),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);
    String::from_utf8(result.body).expect("cookie echo")
}

#[tokio::test]
async fn cookie_jar_sets_sends_redirects_scopes_and_isolates_contexts() {
    let (addr, _seen) = start_h1_origin(|request| {
        let cookie = request.header("cookie").unwrap_or("");
        match request.path.as_str() {
            "/set" => response(
                "200 OK",
                &[("Set-Cookie", "sid=secret-value; Path=/; HttpOnly")],
                b"set",
            ),
            "/redirect-set" => response(
                "302 Found",
                &[("Location", "/echo"), ("Set-Cookie", "hop=1; Path=/")],
                b"redirect",
            ),
            "/api/set" => response("200 OK", &[("Set-Cookie", "scoped=1; Path=/api")], b"set"),
            "/secure-set" => response("200 OK", &[("Set-Cookie", "sec=1; Secure; Path=/")], b"set"),
            "/expire" => response(
                "200 OK",
                &[("Set-Cookie", "old=1; Max-Age=0; Path=/")],
                b"set",
            ),
            "/delete-sid" => response(
                "200 OK",
                &[(
                    "Set-Cookie",
                    "sid=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
                )],
                b"set",
            ),
            "/echo" | "/other" | "/api/check" => {
                response("200 OK", &[("x-cookie-echo", "1")], cookie.as_bytes())
            }
            _ => response("404 Not Found", &[], b""),
        }
    });
    let dir = temp_dir("cookies");
    let client = cookie_client(&dir);
    let url = |path: &str| format!("http://{addr}{path}");

    // Set + send in one context.
    cookie_echo(&client, url("/set"), "ctx-a").await;
    assert_eq!(
        cookie_echo(&client, url("/echo"), "ctx-a").await,
        "sid=secret-value"
    );

    // A redirect stores its Set-Cookie and re-evaluates the jar for the target.
    let result = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx-a"}}"#,
            url("/redirect-set")
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    assert_eq!(result.redirect_count, 1);
    assert_eq!(
        String::from_utf8(result.body).unwrap(),
        "sid=secret-value; hop=1"
    );
    assert_eq!(
        result.redirect_set_cookies,
        vec![("Set-Cookie".to_string(), "hop=1; Path=/".to_string())]
    );
    assert!(result
        .headers
        .iter()
        .all(|(name, _)| !name.eq_ignore_ascii_case("set-cookie")));

    // Path scoping: `/api` cookie is not sent to `/other`.
    cookie_echo(&client, url("/api/set"), "ctx-a").await;
    let api_cookies = cookie_echo(&client, url("/api/check"), "ctx-a").await;
    assert!(api_cookies.contains("scoped=1"), "{api_cookies}");
    let other = cookie_echo(&client, url("/other"), "ctx-a").await;
    assert!(!other.contains("scoped=1"), "{other}");

    // Secure cookies are never sent over plain http.
    cookie_echo(&client, url("/secure-set"), "ctx-a").await;
    assert!(!cookie_echo(&client, url("/echo"), "ctx-a")
        .await
        .contains("sec=1"));

    // Expired / deleted cookies disappear.
    cookie_echo(&client, url("/expire"), "ctx-a").await;
    cookie_echo(&client, url("/set"), "ctx-a").await;
    cookie_echo(&client, url("/delete-sid"), "ctx-a").await;
    assert!(!cookie_echo(&client, url("/echo"), "ctx-a")
        .await
        .contains("sid="));

    // Contexts are isolated.
    assert_eq!(cookie_echo(&client, url("/echo"), "ctx-b").await, "");

    // `settings.cookies:false` neither sends nor stores.
    let result = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx-a","settings":{{"cookies":false}}}}"#,
            url("/echo")
        ),
    )
    .await;
    assert_eq!(result.body, b"");
    send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx-b","settings":{{"cookies":false}}}}"#,
            url("/set")
        ),
    )
    .await;
    assert_eq!(cookie_echo(&client, url("/echo"), "ctx-b").await, "");

    // An explicit Cookie header is kept and merged without duplicating names.
    cookie_echo(&client, url("/set"), "ctx-a").await;
    let result = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx-a","headers":[{{"name":"Cookie","value":"manual=1; sid=explicit"}}]}}"#,
            url("/echo")
        ),
    )
    .await;
    assert_eq!(
        String::from_utf8(result.body).unwrap(),
        "manual=1; sid=explicit; hop=1"
    );

    // Persistence: a fresh client + jar sees the same cookies.
    let reopened = cookie_client(&dir);
    let result = send(
        &reopened,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx-a"}}"#,
            url("/echo")
        ),
    )
    .await;
    assert!(String::from_utf8(result.body)
        .unwrap()
        .contains("sid=secret-value"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.join("api-cookies.json"))
            .expect("cookie jar file")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // Clearing one context drops only that context's cookies.
    client.clear_cookie_context("ctx-a");
    assert_eq!(cookie_echo(&client, url("/echo"), "ctx-a").await, "");

    // A transport failure never echoes a cookie value.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let dead = listener.local_addr().expect("addr");
    drop(listener);
    let result = send(
        &client,
        &format!(r#"{{"method":"GET","url":"http://{dead}/x","context_id":"ctx-a"}}"#),
    )
    .await;
    assert_eq!(result.status, 0);
    let error = result.error.expect("connect error");
    assert!(!error.contains("secret-value"), "{error}");

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cookie_jar_can_store_without_sending_until_enabled() {
    let (addr, _seen) = start_h1_origin(|request| match request.path.as_str() {
        "/set" => response(
            "200 OK",
            &[("Set-Cookie", "sid=kept-for-later; Path=/")],
            b"set",
        ),
        "/echo" => response(
            "200 OK",
            &[],
            request.header("cookie").unwrap_or("").as_bytes(),
        ),
        _ => response("404 Not Found", &[], b""),
    });
    let dir = temp_dir("cookie-send-gate");
    let client = cookie_client(&dir);
    let url = |path: &str| format!("http://{addr}{path}");

    // `send_cookies:false` still stores the response cookie.
    let stored = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx","settings":{{"cookies":true,"send_cookies":false}}}}"#,
            url("/set")
        ),
    )
    .await;
    assert_eq!(stored.status, 200, "{:?}", stored.error);

    // The stored cookie is not attached while sending is suppressed.
    let hidden = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx","settings":{{"cookies":true,"send_cookies":false}}}}"#,
            url("/echo")
        ),
    )
    .await;
    assert_eq!(hidden.status, 200, "{:?}", hidden.error);
    assert_eq!(hidden.body, b"");

    // Default settings send the stored cookie.
    let sent = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx"}}"#,
            url("/echo")
        ),
    )
    .await;
    assert_eq!(sent.body, b"sid=kept-for-later");

    // `cookies:false` still disables both storing and sending.
    let disabled = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"{}","context_id":"ctx","settings":{{"cookies":false,"send_cookies":true}}}}"#,
            url("/echo")
        ),
    )
    .await;
    assert_eq!(disabled.body, b"");

    let defaults = spec(r#"{"method":"GET","url":"http://127.0.0.1:1/"}"#);
    assert!(defaults.settings.send_cookies);
    let gated =
        spec(r#"{"method":"GET","url":"http://127.0.0.1:1/","settings":{"send_cookies":false}}"#);
    assert!(!gated.settings.send_cookies);

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cross_origin_redirects_strip_authorization_but_same_origin_keeps_it() {
    let (target_addr, target_seen) = start_h1_origin(|request| {
        let authorization = request.header("authorization").unwrap_or("none");
        response("200 OK", &[], authorization.as_bytes())
    });
    let (origin_addr, origin_seen) = start_h1_origin(move |request| match request.path.as_str() {
        "/same-start" => response("302 Found", &[("Location", "/same-target")], b""),
        "/same-target" => response("200 OK", &[], b"same"),
        "/cross-start" => response(
            "302 Found",
            &[("Location", &format!("http://{target_addr}/cross-target"))],
            b"",
        ),
        _ => response("404 Not Found", &[], b""),
    });

    // Same-origin redirects keep the Authorization header.
    let same = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{origin_addr}/same-start","headers":[{{"name":"Authorization","value":"Bearer same-origin"}}]}}"#
        ),
    )
    .await;
    assert_eq!(same.status, 200);
    assert_eq!(same.body, b"same");
    let origin_requests = origin_seen.lock().expect("seen").clone();
    let same_target = origin_requests
        .iter()
        .find(|request| request.path == "/same-target")
        .expect("same-origin target");
    assert_eq!(
        same_target.header("authorization"),
        Some("Bearer same-origin")
    );

    // Cross-origin redirects strip Authorization and Proxy-Authorization while
    // preserving ordinary headers.
    let cross = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{origin_addr}/cross-start","headers":[{{"name":"Authorization","value":"Bearer secret-session"}},{{"name":"Proxy-Authorization","value":"Basic secret-proxy"}},{{"name":"X-Trace","value":"kept"}}]}}"#
        ),
    )
    .await;
    assert_eq!(cross.status, 200);
    assert_eq!(cross.body, b"none");
    assert_eq!(cross.redirect_count, 1);

    let seen = target_seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 1);
    assert!(seen[0].header("authorization").is_none());
    assert!(seen[0].header("proxy-authorization").is_none());
    assert_eq!(seen[0].header("x-trace"), Some("kept"));
}

// --- Digest auth ----------------------------------------------------------

fn hash_hex(algorithm: &str, data: &[u8]) -> String {
    use md5::{Digest as _, Md5};
    use sha2::Sha256;
    let bytes = match algorithm {
        "SHA-256" => Sha256::digest(data).to_vec(),
        _ => Md5::digest(data).to_vec(),
    };
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn auth_params(header: &str) -> std::collections::BTreeMap<String, String> {
    let rest = header
        .strip_prefix("Digest ")
        .or_else(|| header.strip_prefix("digest "))
        .expect("digest header");
    let mut params = std::collections::BTreeMap::new();
    let mut key = String::new();
    let mut value = String::new();
    let mut quoted = false;
    let mut escape = false;
    let mut in_key = true;
    for character in rest.chars() {
        if escape {
            value.push(character);
            escape = false;
        } else if quoted && character == '\\' {
            escape = true;
        } else if character == '"' {
            quoted = !quoted;
        } else if !quoted && character == '=' && in_key {
            in_key = false;
        } else if !quoted && character == ',' {
            params.insert(key.trim().to_string(), value.trim().to_string());
            key.clear();
            value.clear();
            in_key = true;
        } else if in_key {
            key.push(character);
        } else {
            value.push(character);
        }
    }
    if !key.trim().is_empty() {
        params.insert(key.trim().to_string(), value.trim().to_string());
    }
    params
}

fn verify_digest(
    header: &str,
    password: &str,
    method: &str,
    uri: &str,
    algorithm: &str,
    qop: bool,
) -> bool {
    let params = auth_params(header);
    let Some(response) = params.get("response") else {
        return false;
    };
    let username = params.get("username").cloned().unwrap_or_default();
    let realm = params.get("realm").cloned().unwrap_or_default();
    let nonce = params.get("nonce").cloned().unwrap_or_default();
    let ha1 = hash_hex(
        algorithm,
        format!("{username}:{realm}:{password}").as_bytes(),
    );
    let ha2 = hash_hex(algorithm, format!("{method}:{uri}").as_bytes());
    let expected = if qop {
        let Some(nc) = params.get("nc") else {
            return false;
        };
        let Some(cnonce) = params.get("cnonce") else {
            return false;
        };
        assert_eq!(params.get("qop").map(String::as_str), Some("auth"));
        hash_hex(
            algorithm,
            format!("{ha1}:{nonce}:{nc}:{cnonce}:auth:{ha2}").as_bytes(),
        )
    } else {
        hash_hex(algorithm, format!("{ha1}:{nonce}:{ha2}").as_bytes())
    };
    &expected == response
}

fn digest_challenge(algorithm: &str, qop: bool) -> String {
    if qop {
        format!(r#"Digest realm="test", nonce="abcdef0123", qop="auth", algorithm={algorithm}"#)
    } else {
        format!(r#"Digest realm="test", nonce="abcdef0123", algorithm={algorithm}"#)
    }
}

#[tokio::test]
async fn digest_auth_succeeds_with_md5_sha256_and_legacy_no_qop() {
    let (addr, seen) = start_h1_origin(|request| {
        let (algorithm, qop) = match request.path.as_str() {
            "/sha" => ("SHA-256", true),
            "/legacy" => ("MD5", false),
            _ => ("MD5", true),
        };
        let challenge = digest_challenge(algorithm, qop);
        match request.header("authorization") {
            Some(header)
                if verify_digest(
                    header,
                    "p@ss",
                    &request.method,
                    &request.path,
                    algorithm,
                    qop,
                ) =>
            {
                response("200 OK", &[("x-authenticated", "digest")], b"welcome")
            }
            _ => response(
                "401 Unauthorized",
                &[("WWW-Authenticate", &challenge)],
                b"auth required",
            ),
        }
    });

    for path in ["/md5", "/sha", "/legacy"] {
        let result = send(
            &client(),
            &format!(
                r#"{{"method":"POST","url":"http://{addr}{path}","body":{{"mode":"raw","text":"payload"}},"auth":{{"type":"digest","username":"u","password":"p@ss"}}}}"#
            ),
        )
        .await;
        assert_eq!(result.status, 200, "{path}: {:?}", result.error);
        assert!(result.error.is_none(), "{path}: {:?}", result.error);
        assert_eq!(result.body, b"welcome");
    }

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 6, "one challenge plus one retry per request");
    assert!(seen
        .iter()
        .step_by(2)
        .all(|request| request.header("authorization").is_none()));
    assert!(seen.iter().skip(1).step_by(2).all(|request| request
        .header("authorization")
        .is_some_and(|value| value.starts_with("Digest "))));
}

#[tokio::test]
async fn digest_auth_failures_are_clear_and_do_not_leak_secrets() {
    // Wrong password: the origin rejects the authenticated retry.
    let (addr, seen) = start_h1_origin(|request| {
        let challenge = digest_challenge("MD5", true);
        match request.header("authorization") {
            Some(header)
                if verify_digest(
                    header,
                    "right-password",
                    &request.method,
                    &request.path,
                    "MD5",
                    true,
                ) =>
            {
                response("200 OK", &[], b"ok")
            }
            _ => response(
                "401 Unauthorized",
                &[("WWW-Authenticate", &challenge)],
                b"auth required",
            ),
        }
    });
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{addr}/wrong","auth":{{"type":"digest","username":"u","password":"wrong-password"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 401);
    let error = result.error.expect("digest failure");
    assert!(error.contains("digest authentication failed"), "{error}");
    assert!(!error.contains("wrong-password"), "{error}");
    assert_eq!(seen.lock().expect("seen").len(), 2);

    // Unsupported algorithm: fail after the first challenge, without retrying.
    let (addr, seen) = start_h1_origin(|_| {
        response(
            "401 Unauthorized",
            &[(
                "WWW-Authenticate",
                r#"Digest realm="t", nonce="n", algorithm=SHA-384"#,
            )],
            b"",
        )
    });
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{addr}/unsupported","auth":{{"type":"digest","username":"u","password":"p"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 401);
    assert!(result
        .error
        .as_deref()
        .is_some_and(|error| error.contains("unsupported digest algorithm")));
    assert_eq!(seen.lock().expect("seen").len(), 1);

    // A non-Digest 401 is surfaced as-is and never retried.
    let (addr, seen) = start_h1_origin(|_| {
        response(
            "401 Unauthorized",
            &[("WWW-Authenticate", r#"Basic realm="t""#)],
            b"basic only",
        )
    });
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{addr}/basic","auth":{{"type":"digest","username":"u","password":"p"}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 401);
    assert!(result.error.is_none(), "{:?}", result.error);
    assert_eq!(result.body, b"basic only");
    assert_eq!(seen.lock().expect("seen").len(), 1);
}

#[test]
fn parses_phase_two_spec_fields_and_redacts_credentials() {
    let parsed = RequestSpec::parse(
        r#"{"method":"POST","url":"https://example.test/x","context_id":"col_abc","auth":{"type":"digest","username":"u","password":"top-secret"},"settings":{"cookies":false}}"#,
    )
    .expect("parse");
    assert_eq!(parsed.context_id, "col_abc");
    assert!(!parsed.settings.cookies);
    assert_eq!(
        parsed.auth,
        htk_core::RequestAuth::Digest {
            username: "u".to_string(),
            password: "top-secret".to_string(),
            algorithm: "MD5".to_string(),
            qop: "auth".to_string(),
            disable_retry: false,
        }
    );
    let debug = format!("{:?}", parsed);
    assert!(!debug.contains("top-secret"), "{debug}");
    assert!(debug.contains("[redacted]"), "{debug}");

    // Basic/Bearer/API-key remain header-only and are accepted.
    for kind in ["basic", "bearer", "api-key"] {
        assert!(RequestSpec::parse(&format!(
            r#"{{"method":"GET","url":"https://example.test/x","auth":{{"type":"{kind}"}}}}"#
        ))
        .is_ok());
    }
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","auth":{"type":"oauth2"}}"#
    )
    .is_err());
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","auth":{"type":"digest","password":"p"}}"#
    )
    .is_err());
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","context_id":"has space"}"#
    )
    .is_err());

    let defaults =
        RequestSpec::parse(r#"{"method":"GET","url":"https://example.test/"}"#).expect("defaults");
    assert_eq!(defaults.context_id, "default");
    assert!(defaults.settings.cookies);
}

// --- Regressions: trust, credentials and large compressed bodies ------------

#[tokio::test]
async fn unverified_connections_are_never_reused_by_verifying_requests() {
    init_crypto();
    let dir = temp_dir("trust-pool");
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (addr, _seen) = start_tls_origin(&ca, &[b"h2"], true).await;
    let pool = Arc::new(UpstreamPool::default());
    let client = ApiClient::new(Arc::clone(&pool), None);
    let request = |verify: bool| {
        format!(
            r#"{{"method":"GET","url":"https://127.0.0.1:{}/","settings":{{"http_version":"h2","verify_tls":{verify}}}}}"#,
            addr.port()
        )
    };

    assert_eq!(send(&client, &request(false)).await.status, 200);
    let verified = send(&client, &request(true)).await;
    assert_eq!(verified.status, 0, "reused an unverified connection");
    assert!(verified.error.expect("TLS error").contains("certificate"));

    // The capture proxy shares this pool, so it must not see it either.
    let key = htk_core::UpstreamKey {
        tls: true,
        host: "127.0.0.1".to_string(),
        port: addr.port(),
    };
    assert!(pool.h2(&key).is_none());
    // Unverified requests still work (and reuse their own connection).
    assert_eq!(send(&client, &request(false)).await.status, 200);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cross_origin_redirects_drop_user_credentials() {
    let (other, seen) = start_h1_origin(|_| response("200 OK", &[], b"ok"));
    let target = format!("http://{other}/landing");
    let (first, _) =
        start_h1_origin(move |_| response("302 Found", &[("Location", target.as_str())], b""));
    let result = send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{first}/","headers":[
                {{"name":"Authorization","value":"Bearer A"}},
                {{"name":"Cookie","value":"sid=1"}},
                {{"name":"X-Api-Key","value":"K"}},
                {{"name":"X-Acme","value":"K2"}},
                {{"name":"X-Trace","value":"keep"}}],
                "settings":{{"credential_headers":["X-Acme"]}}}}"#
        ),
    )
    .await;
    assert_eq!(result.status, 200);
    let seen = seen.lock().expect("seen");
    for name in ["authorization", "cookie", "x-api-key", "x-acme"] {
        assert_eq!(seen[0].header(name), None, "{name} leaked");
    }
    assert_eq!(seen[0].header("x-trace"), Some("keep"));
}

#[tokio::test]
async fn same_origin_redirects_keep_user_credentials() {
    let (addr, seen) = start_h1_origin(|request| {
        if request.path == "/start" {
            response("302 Found", &[("Location", "/end")], b"")
        } else {
            response("200 OK", &[], b"ok")
        }
    });
    send(
        &client(),
        &format!(
            r#"{{"method":"GET","url":"http://{addr}/start","headers":[
                {{"name":"Cookie","value":"sid=1"}},{{"name":"X-Api-Key","value":"K"}}]}}"#
        ),
    )
    .await;
    let seen = seen.lock().expect("seen");
    assert_eq!(seen[1].header("cookie"), Some("sid=1"));
    assert_eq!(seen[1].header("x-api-key"), Some("K"));
}

#[tokio::test]
async fn digest_and_ntlm_never_answer_another_origins_challenge() {
    for (scheme, challenge) in [
        ("digest", r#"Digest realm="evil", nonce="n", qop="auth""#),
        ("ntlm", "NTLM"),
    ] {
        let (other, seen) = start_h1_origin(move |_| {
            response("401 Unauthorized", &[("WWW-Authenticate", challenge)], b"")
        });
        let target = format!("http://{other}/landing");
        let (first, _) =
            start_h1_origin(move |_| response("302 Found", &[("Location", target.as_str())], b""));
        let result = send(
            &client(),
            &format!(
                r#"{{"method":"GET","url":"http://{first}/","auth":{{"type":"{scheme}","username":"u","password":"p"}}}}"#
            ),
        )
        .await;
        assert_eq!(result.status, 401, "{scheme}: {:?}", result.error);
        let seen = seen.lock().expect("seen");
        assert_eq!(seen.len(), 1, "{scheme} retried against another origin");
        assert_eq!(seen[0].header("authorization"), None);
    }
}

#[tokio::test]
async fn compressed_bodies_decode_past_the_capture_preview_limit() {
    let raw = vec![b'a'; 5 * 1024 * 1024];
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    std::io::Write::write_all(&mut encoder, &raw).expect("gzip");
    let gzip = encoder.finish().expect("gzip");
    let zstd = zstd::stream::encode_all(raw.as_slice(), 1).expect("zstd");
    for (encoding, wire) in [("gzip", gzip), ("zstd", zstd)] {
        let (addr, _) =
            start_h1_origin(move |_| response("200 OK", &[("Content-Encoding", encoding)], &wire));
        let json = format!(r#"{{"method":"GET","url":"http://{addr}/"}}"#);
        let full = send(&client(), &json).await;
        assert!(
            full.body == raw,
            "{encoding}: got {} bytes",
            full.body.len()
        );
        assert_eq!(full.error, None);

        // Past the response cap the decoded text is truncated and reported.
        let capped = send(&client().with_max_response_bytes(1024), &json).await;
        if encoding == "gzip" || encoding == "zstd" {
            assert!(capped.error.expect("truncation").contains("truncated"));
            assert!(capped.body.len() <= 1024);
        }
    }
}

#[tokio::test]
async fn urls_cannot_inject_headers_or_break_the_request_line() {
    let (addr, seen) = start_h1_origin(|_| response("200 OK", &[], b"ok"));
    let result = send(
        &client(),
        &format!(r#"{{"method":"GET","url":"http://{addr}/a b?x=1\r\nX-Evil: 1&y=%20é"}}"#),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);
    {
        let seen = seen.lock().expect("seen");
        assert_eq!(seen[0].path, "/a%20b?x=1%0D%0AX-Evil:%201&y=%20%C3%A9");
        assert_eq!(seen[0].header("x-evil"), None);
    }
    for url in ["http://a b/", "http://a\\r\\nX-Evil: 1/"] {
        assert!(RequestSpec::parse(&format!(r#"{{"method":"GET","url":"{url}"}}"#)).is_err());
    }
}

#[tokio::test]
async fn follows_as_many_redirects_as_the_request_allows() {
    let (addr, _) = start_h1_origin(|request| {
        let step: usize = request.path.trim_start_matches('/').parse().unwrap_or(0);
        if step < 7 {
            let next = format!("/{}", step + 1);
            response("302 Found", &[("Location", next.as_str())], b"")
        } else {
            response("200 OK", &[], b"done")
        }
    });
    let request = |max: usize| {
        format!(
            r#"{{"method":"GET","url":"http://{addr}/0","settings":{{"max_redirects":{max}}}}}"#
        )
    };
    assert_eq!(send(&client(), &request(20)).await.status, 200);
    let stopped = send(&client(), &request(6)).await;
    assert!(stopped
        .error
        .expect("limit")
        .contains("exceeded 6 redirects"));
}

#[tokio::test]
async fn auto_falls_back_to_tcp_when_the_network_drops_udp() {
    init_crypto();
    let dir = temp_dir("udp-blackhole");
    let ca = Arc::new(Ca::load_or_create(&dir).expect("CA"));
    let (addr, _seen) = start_tls_origin(&ca, &[b"h2"], true).await;
    // Receives QUIC packets but never answers, like a firewall dropping UDP.
    let silent = std::net::UdpSocket::bind("127.0.0.1:0").expect("udp");
    let pool = Arc::new(UpstreamPool::default());
    pool.h3().configure(H3Options {
        svcb: false,
        ..H3Options::default()
    });
    pool.h3().observe_alt_svc(
        "127.0.0.1",
        addr.port(),
        &[(
            "alt-svc".to_string(),
            format!(
                r#"h3=":{}"; ma=60"#,
                silent.local_addr().expect("addr").port()
            ),
        )],
    );
    let client = ApiClient::new(pool, Some(trust_origin(&ca)));
    let result = send(
        &client,
        &format!(
            r#"{{"method":"GET","url":"https://127.0.0.1:{}/","settings":{{"timeout_ms":4000}}}}"#,
            addr.port()
        ),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);
    let _ = std::fs::remove_dir_all(dir);
}
