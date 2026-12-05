//! Redirect handling for the API client's streaming paths.
//!
//! A local h2 origin redirects server-streaming and bidi requests to a second
//! origin. The tests cover 302/303/307 method rewrites, cookie/header replay,
//! redirect loops and the safety rule that bidi replays are refused once
//! request DATA may have reached the origin.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use bytes::Bytes;
use htk_core::{
    api_client::redirect_location_for, ca::client_config_with_extra_roots, init_crypto, ApiClient,
    Ca, CookieJar, RequestSpec, UpstreamPool,
};
use rustls::pki_types::CertificateDer;
use tokio::net::TcpListener;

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

enum Action {
    Redirect {
        status: u16,
        location: Option<String>,
        set_cookie: Option<String>,
        body: Vec<u8>,
    },
    Ok {
        body: Vec<u8>,
        trailers: Vec<(&'static str, &'static str)>,
    },
    NotFound,
}

fn redirect(status: u16, location: Option<String>, set_cookie: Option<&str>) -> Action {
    Action::Redirect {
        status,
        location,
        set_cookie: set_cookie.map(str::to_string),
        body: Vec::new(),
    }
}

/// A server-streaming origin. With `redirect_to` set it is the redirector;
/// otherwise it is the final origin that echoes the method, cookie and header
/// it received.
async fn start_streaming_origin(
    ca: &Arc<Ca>,
    redirect_to: Option<SocketAddr>,
) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>) {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
        .expect("h2 acceptor");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    let handler: Arc<dyn Fn(&Seen) -> Action + Send + Sync> = match redirect_to {
        Some(destination) => {
            let final_url = format!("https://127.0.0.1:{}/final", destination.port());
            Arc::new(move |seen: &Seen| match seen.path.as_str() {
                "/start302" => redirect(
                    302,
                    Some(final_url.clone()),
                    Some("hop=1; Path=/; HttpOnly"),
                ),
                "/start307" => redirect(307, Some(final_url.clone()), Some("hop=1; Path=/")),
                "/submit" => redirect(303, Some(final_url.clone()), None),
                "/temporary" => redirect(307, Some(final_url.clone()), None),
                "/loop" => redirect(
                    302,
                    Some(format!("https://127.0.0.1:{}/loop", addr.port())),
                    None,
                ),
                "/missing" => redirect(302, None, None),
                _ => Action::NotFound,
            })
        }
        None => Arc::new(|seen: &Seen| match seen.path.as_str() {
            "/final" => Action::Ok {
                body: format!(
                    "method={} cookie={} x-trace={} body={}",
                    seen.method,
                    seen.header("cookie").unwrap_or(""),
                    seen.header("x-trace").unwrap_or(""),
                    String::from_utf8_lossy(&seen.body)
                )
                .into_bytes(),
                trailers: vec![("grpc-status", "0")],
            },
            _ => Action::NotFound,
        }),
    };

    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                return;
            };
            let acceptor = acceptor.clone();
            let recorded = Arc::clone(&recorded);
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                let Ok(mut connection) = h2::server::handshake(tls).await else {
                    return;
                };
                while let Some(result) = connection.accept().await {
                    let Ok((request, mut respond)) = result else {
                        return;
                    };
                    let recorded = Arc::clone(&recorded);
                    let handler = Arc::clone(&handler);
                    tokio::spawn(async move {
                        let seen = read_h2_request(request).await;
                        recorded.lock().expect("seen").push(seen.clone());
                        let action = handler(&seen);
                        match action {
                            Action::Redirect {
                                status,
                                location,
                                set_cookie,
                                body,
                            } => {
                                let mut builder = http::Response::builder()
                                    .status(status)
                                    .header("content-length", body.len());
                                if let Some(location) = location {
                                    builder = builder.header("location", location);
                                }
                                if let Some(cookie) = set_cookie {
                                    builder = builder.header("set-cookie", cookie);
                                }
                                let response = builder.body(()).expect("redirect response");
                                let end = body.is_empty();
                                let Ok(mut send) = respond.send_response(response, end) else {
                                    return;
                                };
                                if !end {
                                    let _ = send.send_data(Bytes::from(body), true);
                                }
                            }
                            Action::Ok { body, trailers } => {
                                let response = http::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/grpc")
                                    .body(())
                                    .expect("response");
                                let Ok(mut send) = respond.send_response(
                                    response,
                                    body.is_empty() && trailers.is_empty(),
                                ) else {
                                    return;
                                };
                                if !body.is_empty() {
                                    let _ = send.send_data(Bytes::from(body), trailers.is_empty());
                                }
                                if !trailers.is_empty() {
                                    let mut map = http::HeaderMap::new();
                                    for (name, value) in trailers {
                                        map.insert(
                                            http::HeaderName::from_static(name),
                                            http::HeaderValue::from_static(value),
                                        );
                                    }
                                    let _ = send.send_trailers(map);
                                }
                            }
                            Action::NotFound => {
                                let response =
                                    http::Response::builder().status(404).body(()).expect("404");
                                let _ = respond.send_response(response, true);
                            }
                        }
                    });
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

/// A bidi origin: `/bidi-redirect` answers before reading DATA,
/// `/bidi-after-data` waits for one DATA frame first, and `/bidi-final` echoes
/// the request body and finishes with gRPC trailers.
async fn start_bidi_origin(ca: &Arc<Ca>) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>) {
    let acceptor = ca
        .acceptor_for_alpn(Some("127.0.0.1"), &[b"h2"])
        .expect("h2 acceptor");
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
                let Ok(tls) = acceptor.accept(socket).await else {
                    return;
                };
                let Ok(mut connection) = h2::server::handshake(tls).await else {
                    return;
                };
                while let Some(result) = connection.accept().await {
                    let Ok((request, mut respond)) = result else {
                        return;
                    };
                    let recorded = Arc::clone(&recorded);
                    tokio::spawn(async move {
                        let method = request.method().to_string();
                        let path = request
                            .uri()
                            .path_and_query()
                            .map(|value| value.as_str().to_string())
                            .unwrap_or_default();
                        let headers: Vec<(String, String)> = request
                            .headers()
                            .iter()
                            .map(|(name, value)| {
                                (
                                    name.as_str().to_string(),
                                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                                )
                            })
                            .collect();
                        match path.as_str() {
                            "/bidi-redirect" => {
                                let response = http::Response::builder()
                                    .status(302)
                                    .header("location", "/bidi-final")
                                    .header("set-cookie", "hop=1; Path=/")
                                    .body(())
                                    .expect("redirect response");
                                if respond.send_response(response, true).is_ok() {
                                    recorded.lock().expect("seen").push(Seen {
                                        method,
                                        path,
                                        headers,
                                        body: Vec::new(),
                                    });
                                }
                            }
                            "/bidi-after-data" => {
                                let mut stream = request.into_body();
                                let first = match stream.data().await {
                                    Some(Ok(chunk)) => chunk,
                                    _ => return,
                                };
                                let _ = stream.flow_control().release_capacity(first.len());
                                let response = http::Response::builder()
                                    .status(302)
                                    .header("location", "/bidi-final")
                                    .body(())
                                    .expect("redirect response");
                                if respond.send_response(response, true).is_ok() {
                                    recorded.lock().expect("seen").push(Seen {
                                        method,
                                        path,
                                        headers,
                                        body: first.to_vec(),
                                    });
                                }
                            }
                            "/bidi-final" => {
                                let response = http::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/grpc")
                                    .body(())
                                    .expect("response");
                                let Ok(mut send) = respond.send_response(response, false) else {
                                    return;
                                };
                                let mut stream = request.into_body();
                                let mut body = Vec::new();
                                while let Some(chunk) = stream.data().await {
                                    let Ok(chunk) = chunk else {
                                        break;
                                    };
                                    body.extend_from_slice(&chunk);
                                    let _ = stream.flow_control().release_capacity(chunk.len());
                                    if send.send_data(chunk, false).is_err() {
                                        return;
                                    }
                                }
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                                let _ = send.send_trailers(trailers);
                                recorded.lock().expect("seen").push(Seen {
                                    method,
                                    path,
                                    headers,
                                    body,
                                });
                            }
                            _ => {
                                let response =
                                    http::Response::builder().status(404).body(()).expect("404");
                                let _ = respond.send_response(response, true);
                            }
                        }
                    });
                }
            });
        }
    });

    (addr, seen)
}

fn client(ca: &Arc<Ca>) -> ApiClient {
    init_crypto();
    let config =
        client_config_with_extra_roots(&[pem_to_der(ca.ca_pem())]).expect("origin trust config");
    ApiClient::new(Arc::new(UpstreamPool::default()), Some(Arc::new(config)))
}

fn cookie_client(ca: &Arc<Ca>, dir: &std::path::Path) -> ApiClient {
    client(ca).with_cookie_jar(Arc::new(CookieJar::open(dir.join("cookies.json"))))
}

fn parse_spec(json: String) -> RequestSpec {
    RequestSpec::parse(&json).expect("valid spec")
}

async fn read_body(mut body: htk_core::api_client::ApiStreamBody) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(chunk) = body
        .next_chunk(Duration::from_secs(5))
        .await
        .expect("body chunk")
    {
        out.extend_from_slice(&chunk);
    }
    out
}

#[tokio::test]
async fn server_streaming_follows_302_and_replays_cookies_and_headers() {
    let dir = temp_dir("stream-redirect-302");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let (final_addr, final_seen) = start_streaming_origin(&ca, None).await;
    let (redirect_addr, redirect_seen) = start_streaming_origin(&ca, Some(final_addr)).await;
    let client = cookie_client(&ca, &dir);

    let spec = parse_spec(format!(
        r#"{{"method":"GET","url":"https://127.0.0.1:{}/start302","headers":{{"x-trace":"abc"}},"settings":{{"http_version":"h2"}}}}"#,
        redirect_addr.port()
    ));
    let head = client.send_streaming(&spec).await.expect("stream");
    assert_eq!(head.status, 200);
    assert_eq!(head.redirect_count, 1);
    assert_eq!(head.protocol.as_str(), "h2");
    assert_eq!(
        head.final_url,
        format!("https://127.0.0.1:{}/final", final_addr.port())
    );

    let body = read_body(head.body).await;
    assert_eq!(
        String::from_utf8(body).expect("body"),
        "method=GET cookie=hop=1 x-trace=abc body="
    );

    // The redirect response itself was never exposed as the final head.
    assert_eq!(redirect_seen.lock().expect("seen")[0].path, "/start302");
    let final_seen = final_seen.lock().expect("seen");
    assert_eq!(final_seen.len(), 1);
    assert_eq!(final_seen[0].method, "GET");
    assert_eq!(final_seen[0].header("cookie"), Some("hop=1"));
    assert_eq!(final_seen[0].header("x-trace"), Some("abc"));

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn server_streaming_rewrites_303_and_preserves_307() {
    let dir = temp_dir("stream-redirect-methods");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let (final_addr, final_seen) = start_streaming_origin(&ca, None).await;
    let (redirect_addr, _) = start_streaming_origin(&ca, Some(final_addr)).await;
    let client = client(&ca);

    // 303 turns POST into a bodyless GET.
    let spec = parse_spec(format!(
        r#"{{"method":"POST","url":"https://127.0.0.1:{}/submit","headers":{{"content-type":"text/plain"}},"body":{{"mode":"raw","text":"payload"}},"settings":{{"http_version":"h2"}}}}"#,
        redirect_addr.port()
    ));
    let head = client.send_streaming(&spec).await.expect("stream");
    assert_eq!(head.redirect_count, 1);
    let body = read_body(head.body).await;
    assert_eq!(
        String::from_utf8(body).expect("body"),
        "method=GET cookie= x-trace= body="
    );

    // 307 keeps the method, body and content type.
    let spec = parse_spec(format!(
        r#"{{"method":"POST","url":"https://127.0.0.1:{}/temporary","headers":{{"content-type":"text/plain"}},"body":{{"mode":"raw","text":"payload"}},"settings":{{"http_version":"h2"}}}}"#,
        redirect_addr.port()
    ));
    let head = client.send_streaming(&spec).await.expect("stream");
    assert_eq!(head.redirect_count, 1);
    let body = read_body(head.body).await;
    assert_eq!(
        String::from_utf8(body).expect("body"),
        "method=POST cookie= x-trace= body=payload"
    );

    let final_seen = final_seen.lock().expect("seen");
    assert_eq!(final_seen.len(), 2);
    assert_eq!(final_seen[0].method, "GET");
    assert!(final_seen[0].body.is_empty());
    assert!(final_seen[0].header("content-type").is_none());
    assert_eq!(final_seen[1].method, "POST");
    assert_eq!(final_seen[1].body, b"payload");
    assert_eq!(final_seen[1].header("content-type"), Some("text/plain"));

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn server_streaming_reports_redirect_loops_and_missing_locations() {
    let dir = temp_dir("stream-redirect-errors");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let (final_addr, _) = start_streaming_origin(&ca, None).await;
    let (redirect_addr, _) = start_streaming_origin(&ca, Some(final_addr)).await;
    let client = client(&ca);

    let spec = parse_spec(format!(
        r#"{{"method":"GET","url":"https://127.0.0.1:{}/loop","settings":{{"http_version":"h2"}}}}"#,
        redirect_addr.port()
    ));
    let failure = client
        .send_streaming(&spec)
        .await
        .err()
        .expect("redirect loop must fail");
    assert!(
        format!("{failure:#}").contains("exceeded 5 redirects"),
        "{failure:#}"
    );

    // A redirect without Location is the final response, matching the unary
    // path, so the caller can inspect it instead of hanging.
    let spec = parse_spec(format!(
        r#"{{"method":"GET","url":"https://127.0.0.1:{}/missing","settings":{{"http_version":"h2"}}}}"#,
        redirect_addr.port()
    ));
    let head = client.send_streaming(&spec).await.expect("final redirect");
    assert_eq!(head.status, 302);
    assert_eq!(head.redirect_count, 0);
    assert_eq!(
        head.final_url,
        format!("https://127.0.0.1:{}/missing", redirect_addr.port())
    );
    assert!(read_body(head.body).await.is_empty());

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn bidi_follows_a_redirect_before_any_request_data() {
    let dir = temp_dir("bidi-redirect-safe");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let (origin, seen) = start_bidi_origin(&ca).await;
    let client = client(&ca);

    let spec = parse_spec(format!(
        r#"{{"method":"POST","url":"https://127.0.0.1:{}/bidi-redirect","headers":{{"content-type":"application/grpc"}},"settings":{{"http_version":"h2"}}}}"#,
        origin.port()
    ));
    let mut head = client.send_bidi(&spec).await.expect("bidi");
    assert_eq!(head.redirect_count, 0);
    assert!(!head.request_data_sent());

    let response = head.take_response().expect("response future");
    let redirect = response
        .head(Duration::from_secs(5))
        .await
        .expect("redirect head");
    assert_eq!(redirect.status, 302);
    let location = redirect_location_for(redirect.status, &redirect.headers).expect("location");
    drop(redirect);

    let mut head = client
        .follow_bidi_redirect(&spec, head, 302, &location)
        .await
        .expect("safe follow");
    assert_eq!(head.redirect_count, 1);
    assert_eq!(
        head.final_url,
        format!("https://127.0.0.1:{}/bidi-final", origin.port())
    );
    assert!(!head.request_data_sent());

    let response = head.take_response().expect("response future");
    head.sender
        .send_data(Bytes::from_static(b"hello"), Duration::from_secs(5))
        .await
        .expect("send data");
    head.sender
        .finish(&[], Duration::from_secs(5))
        .await
        .expect("finish");

    let pending = response.head(Duration::from_secs(5)).await.expect("head");
    assert_eq!(pending.status, 200);
    let body = read_body(pending.body).await;
    assert_eq!(body, b"hello");

    let seen = seen.lock().expect("seen");
    let final_request = seen
        .iter()
        .find(|request| request.path == "/bidi-final")
        .expect("final request");
    assert_eq!(final_request.body, b"hello");
    let redirect_request = seen
        .iter()
        .find(|request| request.path == "/bidi-redirect")
        .expect("redirect request");
    assert!(redirect_request.body.is_empty());

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn bidi_refuses_a_redirect_after_request_data() {
    let dir = temp_dir("bidi-redirect-unsafe");
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    let (origin, _seen) = start_bidi_origin(&ca).await;
    let client = client(&ca);

    let spec = parse_spec(format!(
        r#"{{"method":"POST","url":"https://127.0.0.1:{}/bidi-after-data","settings":{{"http_version":"h2"}}}}"#,
        origin.port()
    ));
    let mut head = client.send_bidi(&spec).await.expect("bidi");
    let response = head.take_response().expect("response future");
    head.sender
        .send_data(Bytes::from_static(b"payload"), Duration::from_secs(5))
        .await
        .expect("send data");
    assert!(head.request_data_sent());

    let redirect = response
        .head(Duration::from_secs(5))
        .await
        .expect("redirect head");
    assert_eq!(redirect.status, 302);
    let location = redirect_location_for(redirect.status, &redirect.headers).expect("location");
    drop(redirect);

    let failure = client
        .follow_bidi_redirect(&spec, head, 302, &location)
        .await
        .err()
        .expect("replay after DATA must be refused");
    assert!(
        format!("{failure:#}").contains("request DATA was already sent"),
        "{failure:#}"
    );

    let _ = std::fs::remove_dir_all(dir);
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
