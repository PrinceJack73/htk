//! End-to-end tests for plaintext h2c and gRPC-Web (binary + base64 text)
//! through the same API client used by the daemon's API send/stream RPCs.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::Engine as _;
use bytes::Bytes;
use htk_core::{
    api_client::{ApiClient, GrpcProtocol, RequestSpec, StreamProtocol},
    init_crypto, UpstreamPool,
};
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

fn grpc_frame(payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(5 + payload.len());
    frame.push(0);
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

fn trailer_frame(status: &str, message: &str) -> Vec<u8> {
    let block = format!("grpc-status: {status}\r\ngrpc-message: {message}\r\n");
    let mut frame = Vec::with_capacity(5 + block.len());
    frame.push(0x80);
    frame.extend_from_slice(&(block.len() as u32).to_be_bytes());
    frame.extend_from_slice(block.as_bytes());
    frame
}

fn client() -> ApiClient {
    init_crypto();
    ApiClient::new(Arc::new(UpstreamPool::default()), None)
}

fn spec(json: &str) -> RequestSpec {
    RequestSpec::parse(json).expect("valid request spec")
}

/// One-connection HTTP/1.1 origin; returns the request and a handler result.
async fn start_h1_origin<F>(handler: F) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>)
where
    F: Fn(&Seen) -> Vec<u8> + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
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
                let (head, leftover) = htk_core::proxy::read_head(&mut socket)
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
                    if socket.read_exact(&mut rest).await.is_err() {
                        return;
                    }
                    body.extend_from_slice(&rest);
                }
                body.truncate(length);
                let request = Seen {
                    method,
                    path,
                    headers,
                    body,
                };
                let response = handler(&request);
                let _ = socket.write_all(&response).await;
                let _ = socket.shutdown().await;
                recorded.lock().expect("seen").push(request);
            });
        }
    });
    (addr, seen)
}

fn fixed_response(content_type: &str, body: &[u8]) -> Vec<u8> {
    let mut out = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    out.extend_from_slice(body);
    out
}

fn chunked_response(content_type: &str, chunks: &[Vec<u8>]) -> Vec<u8> {
    let mut out = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
    )
    .into_bytes();
    for chunk in chunks {
        out.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
        out.extend_from_slice(chunk);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"0\r\n\r\n");
    out
}

fn text_mode_frame_chunks(frames: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut joined = Vec::new();
    for frame in frames {
        joined.extend_from_slice(frame);
    }
    let encoded = base64::engine::general_purpose::STANDARD
        .encode(joined)
        .into_bytes();
    encoded.chunks(5).map(|chunk| chunk.to_vec()).collect()
}

#[tokio::test]
async fn h2c_prior_knowledge_supports_unary_server_streaming_and_bidi() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let seen = Arc::new(Mutex::new(Vec::<(
        String,
        String,
        Vec<(String, String)>,
        Vec<u8>,
    )>::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                return;
            };
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let Ok(mut connection) = h2::server::handshake(socket).await else {
                    return;
                };
                while let Some(result) = connection.accept().await {
                    let Ok((request, mut respond)) = result else {
                        return;
                    };
                    let recorded = Arc::clone(&recorded);
                    tokio::spawn(async move {
                        let path = request.uri().path().to_string();
                        let method = request.method().to_string();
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
                        let mut body = request.into_body();
                        let mut received = Vec::new();
                        while let Some(chunk) = body.data().await {
                            let Ok(chunk) = chunk else { return };
                            received.extend_from_slice(&chunk);
                            let _ = body.flow_control().release_capacity(chunk.len());
                        }
                        recorded.lock().expect("seen").push((
                            method,
                            path.clone(),
                            headers,
                            received,
                        ));

                        let response = http::Response::builder()
                            .status(200)
                            .header("content-type", "application/grpc+proto")
                            .body(())
                            .expect("response");
                        let Ok(mut send) = respond.send_response(response, false) else {
                            return;
                        };
                        if path.ends_with("/Bidi") {
                            // Echo one message per streamed chunk.
                            let _ = send.send_data(Bytes::from(grpc_frame(b"echo")), false);
                        } else {
                            let _ = send.send_data(Bytes::from(grpc_frame(b"first")), false);
                            let _ = send.send_data(Bytes::from(grpc_frame(b"second")), false);
                        }
                        let mut trailers = http::HeaderMap::new();
                        trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                        trailers.insert("grpc-message", http::HeaderValue::from_static("OK"));
                        let _ = send.send_trailers(trailers);
                    });
                }
            });
        }
    });

    let url = format!("http://{addr}/demo.Pinger/Unary");
    let outbound = grpc_frame(b"request");
    let json = format!(
        r#"{{"method":"POST","url":"{url}","headers":{{"content-type":"application/grpc+proto"}},"body":{{"mode":"base64","base64":"{}"}},"settings":{{"http_version":"h2c","timeoutMs":5000}}}}"#,
        base64::engine::general_purpose::STANDARD.encode(&outbound)
    );
    let response = client().send(&spec(&json)).await;
    assert_eq!(response.status, 200);
    assert!(response.error.is_none(), "{:?}", response.error);
    assert_eq!(response.protocol, "h2");
    let mut expected_body = grpc_frame(b"first");
    expected_body.extend_from_slice(&grpc_frame(b"second"));
    assert_eq!(response.body, expected_body);
    assert!(response
        .trailers
        .iter()
        .any(|(name, value)| name == "grpc-status" && value == "0"));

    // `http_version: "h2"` with an http:// URL also uses prior-knowledge h2c.
    let h2_json = json.replace("\"h2c\"", "\"h2\"");
    let response = client().send(&spec(&h2_json)).await;
    assert_eq!(response.status, 200);
    assert!(response.error.is_none(), "{:?}", response.error);
    assert_eq!(response.protocol, "h2");

    // Server streaming over h2c.
    let stream_json = format!(
        r#"{{"method":"POST","url":"http://{addr}/demo.Pinger/Watch","headers":{{"content-type":"application/grpc+proto"}},"body":{{"mode":"base64","base64":"{}"}},"settings":{{"http_version":"h2c","timeoutMs":5000}}}}"#,
        base64::engine::general_purpose::STANDARD.encode(&outbound)
    );
    let mut head = client()
        .send_streaming(&spec(&stream_json))
        .await
        .expect("stream head");
    assert_eq!(head.status, 200);
    assert_eq!(head.protocol, StreamProtocol::H2);
    let mut chunks = Vec::new();
    while let Some(chunk) = head
        .body
        .next_chunk(Duration::from_secs(5))
        .await
        .expect("chunk")
    {
        chunks.extend_from_slice(&chunk);
    }
    let trailers = head
        .body
        .trailers(Duration::from_secs(5))
        .await
        .expect("trailers");
    assert_eq!(chunks, expected_body);
    assert!(trailers
        .iter()
        .any(|(name, value)| name == "grpc-status" && value == "0"));

    // Bidirectional streaming over h2c.
    let bidi_json = format!(
        r#"{{"method":"POST","url":"http://{addr}/demo.Pinger/Bidi","headers":{{"content-type":"application/grpc+proto"}},"settings":{{"http_version":"h2c","timeoutMs":5000}}}}"#
    );
    let mut bidi = client()
        .send_bidi(&spec(&bidi_json))
        .await
        .expect("bidi head");
    bidi.sender
        .send_data(Bytes::from(grpc_frame(b"hello")), Duration::from_secs(5))
        .await
        .expect("send data");
    bidi.sender
        .finish(&[], Duration::from_secs(5))
        .await
        .expect("finish");
    let mut response = bidi
        .take_response()
        .expect("response")
        .head(Duration::from_secs(5))
        .await
        .expect("response head");
    assert_eq!(response.status, 200);
    assert_eq!(response.protocol, StreamProtocol::H2);
    let mut bidi_body = Vec::new();
    while let Some(chunk) = response
        .body
        .next_chunk(Duration::from_secs(5))
        .await
        .expect("chunk")
    {
        bidi_body.extend_from_slice(&chunk);
    }
    assert_eq!(bidi_body, grpc_frame(b"echo"));

    let seen = seen.lock().expect("seen").clone();
    assert!(seen
        .iter()
        .any(|(method, path, headers, body)| method == "POST"
            && path == "/demo.Pinger/Unary"
            && headers
                .iter()
                .any(|(name, value)| name == "content-type" && value.contains("application/grpc"))
            && body == &outbound));
}

#[tokio::test]
async fn grpc_web_binary_unary_streaming_and_trailers_status() {
    let frames = vec![grpc_frame(b"first"), grpc_frame(b"second")];
    let ok_body = {
        let mut body = frames.concat();
        body.extend_from_slice(&trailer_frame("0", "OK"));
        body
    };
    let server_frames = frames.clone();
    let (addr, seen) = start_h1_origin(move |request| match request.path.as_str() {
        "/demo.Pinger/Error" => fixed_response(
            "application/grpc-web+proto",
            &trailer_frame("3", "invalid%20request"),
        ),
        "/demo.Pinger/Stream" => chunked_response(
            "application/grpc-web+proto",
            &[
                server_frames[0].clone(),
                server_frames[1][..2].to_vec(),
                server_frames[1][2..].to_vec(),
                trailer_frame("0", "OK"),
            ],
        ),
        _ => fixed_response("application/grpc-web+proto", &ok_body),
    })
    .await;
    let outbound = grpc_frame(b"request");
    let json = |path: &str| {
        format!(
            r#"{{"method":"POST","url":"http://{addr}{path}","headers":{{"content-type":"application/grpc+proto","te":"trailers"}},"body":{{"mode":"base64","base64":"{}"}},"settings":{{"http_version":"h1","grpc_protocol":"grpc-web","follow_redirects":false,"timeoutMs":5000}}}}"#,
            base64::engine::general_purpose::STANDARD.encode(&outbound),
        )
    };

    // Unary gRPC-Web returns native gRPC frames plus the trailers-frame status.
    let response = client().send(&spec(&json("/demo.Pinger/Unary"))).await;
    assert_eq!(response.status, 200);
    assert!(response.error.is_none(), "{:?}", response.error);
    assert_eq!(response.protocol, "http/1.1");
    assert_eq!(response.body, frames.concat());
    assert!(response
        .trailers
        .iter()
        .any(|(name, value)| name == "grpc-status" && value == "0"));
    assert!(response
        .trailers
        .iter()
        .any(|(name, value)| name == "grpc-message" && value == "OK"));

    // Server streaming gRPC-Web forwards frames and trailer status.
    let mut head = client()
        .send_streaming(&spec(&json("/demo.Pinger/Stream")))
        .await
        .expect("grpc-web stream");
    assert_eq!(head.status, 200);
    assert_eq!(head.protocol, StreamProtocol::H1);
    assert_eq!(head.protocol.as_str(), "http/1.1");
    let mut streamed = Vec::new();
    while let Some(chunk) = head
        .body
        .next_chunk(Duration::from_secs(5))
        .await
        .expect("chunk")
    {
        streamed.extend_from_slice(&chunk);
    }
    let trailers = head
        .body
        .trailers(Duration::from_secs(5))
        .await
        .expect("trailers");
    assert_eq!(streamed, frames.concat());
    assert!(trailers
        .iter()
        .any(|(name, value)| name == "grpc-status" && value == "0"));
    assert!(trailers
        .iter()
        .any(|(name, value)| name == "grpc-message" && value == "OK"));

    // A trailers-only error response preserves the non-OK status/message.
    let error = client().send(&spec(&json("/demo.Pinger/Error"))).await;
    assert_eq!(error.status, 200);
    assert!(error.error.is_none(), "{:?}", error.error);
    assert!(error.body.is_empty());
    assert!(error
        .trailers
        .iter()
        .any(|(name, value)| name == "grpc-status" && value == "3"));
    assert!(error
        .trailers
        .iter()
        .any(|(name, value)| name == "grpc-message" && value == "invalid%20request"));

    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 3);
    for request in &seen {
        assert_eq!(request.method, "POST");
        assert_eq!(
            request.header("content-type"),
            Some("application/grpc-web+proto")
        );
        assert_eq!(request.header("x-grpc-web"), Some("1"));
        assert_eq!(request.header("te"), None);
        assert_eq!(request.body, outbound);
    }
}

#[tokio::test]
async fn grpc_web_text_base64_unary_and_streaming() {
    let frames = [grpc_frame(b"alpha"), grpc_frame(b"beta")];
    let all_frames = frames.concat();
    let mut body_with_trailers = all_frames.clone();
    body_with_trailers.extend_from_slice(&trailer_frame("0", "OK"));
    let encoded_body = base64::engine::general_purpose::STANDARD
        .encode(&body_with_trailers)
        .into_bytes();
    let stream_chunks = text_mode_frame_chunks(&[
        frames[0].clone(),
        frames[1].clone(),
        trailer_frame("0", "OK"),
    ]);
    let encoded_clone = encoded_body.clone();
    let (addr, seen) = start_h1_origin(move |request| {
        if request.path == "/demo.Pinger/Stream" {
            chunked_response("application/grpc-web-text+proto", &stream_chunks)
        } else {
            fixed_response("application/grpc-web-text+proto", &encoded_clone)
        }
    })
    .await;
    let outbound = grpc_frame(b"text-request");
    let outbound_b64 = base64::engine::general_purpose::STANDARD.encode(&outbound);
    let json = format!(
        r#"{{"method":"POST","url":"http://{addr}/demo.Pinger/Text","headers":{{"content-type":"application/grpc+proto"}},"body":{{"mode":"base64","base64":"{}"}},"settings":{{"grpc_protocol":"grpc-web-text","follow_redirects":false,"timeoutMs":5000}}}}"#,
        base64::engine::general_purpose::STANDARD.encode(grpc_frame(b"text-request"))
    );
    let response = client().send(&spec(&json)).await;
    assert_eq!(response.status, 200);
    assert!(response.error.is_none(), "{:?}", response.error);
    assert_eq!(response.body, all_frames);
    assert!(response
        .trailers
        .iter()
        .any(|(name, value)| name == "grpc-status" && value == "0"));

    let stream_json = json.replace("/demo.Pinger/Text", "/demo.Pinger/Stream");
    let mut head = client()
        .send_streaming(&spec(&stream_json))
        .await
        .expect("grpc-web-text stream");
    assert_eq!(head.status, 200);
    assert_eq!(head.protocol, StreamProtocol::H1);
    let mut streamed = Vec::new();
    while let Some(chunk) = head
        .body
        .next_chunk(Duration::from_secs(5))
        .await
        .expect("chunk")
    {
        streamed.extend_from_slice(&chunk);
    }
    let trailers = head
        .body
        .trailers(Duration::from_secs(5))
        .await
        .expect("trailers");
    assert_eq!(streamed, all_frames);
    assert!(trailers
        .iter()
        .any(|(name, value)| name == "grpc-status" && value == "0"));

    let seen = seen.lock().expect("seen").clone();
    assert!(!seen.is_empty());
    for request in &seen {
        assert_eq!(
            request.header("content-type"),
            Some("application/grpc-web-text+proto")
        );
        assert_eq!(request.header("x-grpc-web"), Some("1"));
        // The daemon base64-encodes the native gRPC request frame on the wire.
        assert_eq!(String::from_utf8_lossy(&request.body), outbound_b64);
    }
}

#[tokio::test]
async fn grpc_web_rejects_bidi_and_reports_malformed_frames() {
    let (addr, _seen) = start_h1_origin(|_| {
        fixed_response("application/grpc-web+proto", &[0u8, 0, 0, 0, 10, 1, 2])
    })
    .await;
    let bidi_json = format!(
        r#"{{"method":"POST","url":"http://{addr}/demo.Pinger/Chat","body":{{"mode":"raw","text":""}},"settings":{{"grpc_protocol":"grpc-web","timeoutMs":1000}}}}"#
    );
    let error = client()
        .send_bidi(&spec(&bidi_json))
        .await
        .err()
        .expect("bidi rejected");
    assert!(format!("{error:#}").contains("gRPC-Web supports unary"));

    let unary_json = format!(
        r#"{{"method":"POST","url":"http://{addr}/demo.Pinger/Bad","body":{{"mode":"raw","text":""}},"settings":{{"grpc_protocol":"grpc-web","follow_redirects":false,"timeoutMs":1000}}}}"#
    );
    let response = client().send(&spec(&unary_json)).await;
    assert_eq!(response.status, 0);
    assert!(response
        .error
        .as_deref()
        .unwrap_or_default()
        .contains("incomplete frame"));

    let text_error_json = format!(
        r#"{{"method":"POST","url":"http://{addr}/demo.Pinger/BadText","body":{{"mode":"raw","text":""}},"settings":{{"grpc_protocol":"grpc-web-text","follow_redirects":false,"timeoutMs":1000}}}}"#
    );
    let response = client().send(&spec(&text_error_json)).await;
    assert_eq!(response.status, 0);
    assert!(response.error.is_some());
}

#[test]
fn exposes_grpc_protocol_settings_and_defaults() {
    let parsed = RequestSpec::parse(
        r#"{"method":"POST","url":"http://127.0.0.1:1/x","settings":{"http_version":"h2c","grpc_protocol":"grpc-web-text","verify_tls":false}}"#,
    )
    .expect("spec");
    assert_eq!(parsed.settings.http_version, "h2c");
    assert_eq!(parsed.settings.grpc_protocol, GrpcProtocol::GrpcWebText);
    assert!(!parsed.settings.verify_tls);
    assert_eq!(
        parsed.settings.grpc_protocol.content_type(),
        "application/grpc-web-text+proto"
    );
    let default =
        RequestSpec::parse(r#"{"method":"GET","url":"http://127.0.0.1:1/x"}"#).expect("spec");
    assert_eq!(default.settings.grpc_protocol, GrpcProtocol::Grpc);
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"http://127.0.0.1:1/x","settings":{"grpc_protocol":"bogus"}}"#
    )
    .is_err());
}
