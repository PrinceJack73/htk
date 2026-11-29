//! Integration tests for the generic API request engine: local h1 origins,
//! redirects, timeout, content decoding, TLS verification, h2 and h3.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use flate2::{write::GzEncoder, Compression};
use htk_core::{
    api_client::{ApiClient, RequestSpec},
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
    assert_eq!(parsed.settings.max_redirects, 5);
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

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 1);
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
    let mut body = Vec::new();
    while let Ok(Some(mut chunk)) = stream.recv_data().await {
        let length = chunk.remaining();
        body.extend_from_slice(&chunk.copy_to_bytes(length));
    }
    seen.lock()
        .expect("seen")
        .push(H3Seen { method, path, body });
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
