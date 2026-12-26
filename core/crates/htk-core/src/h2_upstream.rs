//! HTTP/2 upstream client for HTTPS origins that negotiate h2 via ALPN.
//!
//! The client-facing side stays HTTP/1.1, so this module translates one
//! request/response at a time: pseudo-headers are derived from an absolute
//! URI, hop-by-hop headers are dropped, and DATA frames are relayed back with
//! optional chunked framing. Connection reuse and multiplexing are owned by
//! the `h2` crate; the proxy keeps one `SendRequest` per origin in its pool.

use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use bytes::Bytes;
use h2::client::SendRequest;
use h2::RecvStream;
use http::{HeaderName, HeaderValue, Method, Request};
use tokio::io::{AsyncWrite, AsyncWriteExt};

/// Headers that must not cross the HTTP/2 boundary. `content-length` is
/// recomputed from the body that was actually read, and `host` becomes
/// `:authority`.
const REQUEST_SKIP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length",
    // h2 has no 100-continue or hop-by-hop TE, and proxy credentials are for
    // the proxy, not the origin.
    "expect",
    "te",
    "proxy-authorization",
];

/// Everything needed to send one upstream request.
pub struct H2Request<'a> {
    pub method: &'a str,
    /// `true` for TLS h2 (scheme https, default port 443); `false` for
    /// prior-knowledge h2c (scheme http, default port 80).
    pub tls: bool,
    pub host: &'a str,
    pub port: u16,
    pub path: &'a str,
    pub headers: &'a [(String, String)],
    pub body: &'a [u8],
    /// Request trailers, sent after the body when non-empty.
    pub trailers: &'a [(String, String)],
    pub timeout: Duration,
}

/// A response whose headers have arrived; the body still needs relaying.
pub struct PendingResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: RecvStream,
}

/// Build the HEADERS request for one upstream exchange.
///
/// `content_length` overrides the length announced to the origin. The buffered
/// path derives it from the body it already has; the streaming path passes the
/// length the client declared, or `None` when only DATA frames will follow.
fn build_request(
    method: &str,
    tls: bool,
    host: &str,
    port: u16,
    path: &str,
    headers: &[(String, String)],
    content_length: Option<usize>,
) -> Result<Request<()>> {
    let default_port = if tls { 443 } else { 80 };
    let scheme = if tls { "https" } else { "http" };
    let authority = crate::proxy::host_authority(host, port, default_port);
    // An absolute URI lets h2 derive :scheme, :authority and :path.
    let uri = format!("{scheme}://{authority}{path}")
        .parse::<http::Uri>()
        .with_context(|| format!("build h2 URI for {host}{path}"))?;
    let method = Method::from_bytes(method.as_bytes()).context("invalid request method")?;

    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .body(())
        .context("build h2 request")?;
    {
        let map = request.headers_mut();
        for (name, value) in headers {
            if REQUEST_SKIP.contains(&name.to_ascii_lowercase().as_str()) {
                continue;
            }
            let Ok(name) = HeaderName::from_bytes(name.as_bytes()) else {
                continue;
            };
            let Ok(value) = HeaderValue::from_str(value) else {
                continue;
            };
            map.append(name, value);
        }
        if let Some(length) = content_length.filter(|length| *length > 0) {
            map.insert("content-length", HeaderValue::from(length as u64));
        }
    }
    Ok(request)
}

/// Send one request over an existing HTTP/2 connection.
///
/// `Ok(None)` means the connection was unusable before the request was sent,
/// which is the only case where retrying on a fresh connection cannot duplicate
/// side effects. Any error after the request was written is returned as `Err`.
pub async fn send_request(
    sender: &SendRequest<Bytes>,
    request: H2Request<'_>,
) -> Result<Option<PendingResponse>> {
    let H2Request {
        method,
        tls,
        host,
        port,
        path,
        headers,
        body,
        trailers,
        timeout,
    } = request;
    let content_length = (!body.is_empty()).then_some(body.len());
    let request = build_request(method, tls, host, port, path, headers, content_length)?;

    // `ready` consumes the sender and hands it back; clone the pooled handle so
    // the pool keeps its copy.
    let mut sender = match tokio::time::timeout(timeout, sender.clone().ready()).await {
        Ok(Ok(sender)) => sender,
        // The connection is closed or went away while idle: nothing was sent.
        Ok(Err(error)) => {
            tracing::debug!(%error, "h2 sender unavailable");
            return Ok(None);
        }
        Err(_) => return Err(anyhow!("h2 connection not ready before timeout")),
    };

    let end_of_stream = body.is_empty() && trailers.is_empty();
    let (response, stream) = match sender.send_request(request, end_of_stream) {
        Ok(pair) => pair,
        Err(error) => {
            tracing::debug!(%error, "h2 request could not be sent");
            return Ok(None);
        }
    };

    let mut stream = stream;
    if !body.is_empty() {
        // Trailers close the stream, so the body must not set END_STREAM.
        send_body(
            &mut stream,
            Bytes::copy_from_slice(body),
            trailers.is_empty(),
        )
        .await?;
    }
    if !trailers.is_empty() {
        send_trailers(&mut stream, trailers)?;
    }

    let response = tokio::time::timeout(timeout, response)
        .await
        .map_err(|_| anyhow!("h2 response timed out"))?
        .context("read h2 response headers")?;
    Ok(Some(pending_response(response)))
}

/// A request whose HEADERS have gone out; DATA and trailers follow as the
/// client body arrives.
pub struct StreamingRequest {
    sender: StreamingSender,
    response: Option<PendingResponseFuture>,
}

/// Send half of a streaming request, detached from its response.
///
/// A bidirectional client can keep writing DATA while another task waits for
/// the response head and body. Dropping the sender without [`Self::finish`]
/// resets the request stream.
pub struct StreamingSender {
    stream: h2::SendStream<Bytes>,
    /// Set once non-empty DATA has been sent. Redirect retries are only safe
    /// while this stays false.
    data_sent: bool,
}

/// Response half of a streaming request: waits for (and owns) the response
/// head once the origin answers.
pub struct PendingResponseFuture {
    response: h2::client::ResponseFuture,
}

/// Send only the request HEADERS, leaving the stream open for body DATA.
///
/// The caller drives the body with [`StreamingRequest::send_data`] and closes
/// it with [`StreamingRequest::finish`]. `content_length` is what the client
/// declared, if anything; otherwise the origin sees DATA without a length.
#[allow(clippy::too_many_arguments)]
pub async fn send_request_streaming(
    sender: &SendRequest<Bytes>,
    method: &str,
    tls: bool,
    host: &str,
    port: u16,
    path: &str,
    headers: &[(String, String)],
    content_length: Option<usize>,
    timeout: Duration,
) -> Result<Option<StreamingRequest>> {
    let request = build_request(method, tls, host, port, path, headers, content_length)?;

    let mut sender = match tokio::time::timeout(timeout, sender.clone().ready()).await {
        Ok(Ok(sender)) => sender,
        Ok(Err(error)) => {
            tracing::debug!(%error, "h2 sender unavailable");
            return Ok(None);
        }
        Err(_) => return Err(anyhow!("h2 connection not ready before timeout")),
    };

    // The body (or its trailers) always continues after HEADERS, so the request
    // head must not carry END_STREAM.
    let (response, stream) = match sender.send_request(request, false) {
        Ok(pair) => pair,
        Err(error) => {
            tracing::debug!(%error, "h2 request could not be sent");
            return Ok(None);
        }
    };
    Ok(Some(StreamingRequest {
        sender: StreamingSender {
            stream,
            data_sent: false,
        },
        response: Some(PendingResponseFuture { response }),
    }))
}

impl StreamingRequest {
    /// Send one body chunk, waiting for stream capacity as needed.
    pub async fn send_data(&mut self, data: Bytes) -> Result<()> {
        self.sender.send_data(data).await
    }

    /// Close the request stream (trailers when present) and read the response.
    pub async fn finish(
        mut self,
        trailers: &[(String, String)],
        timeout: Duration,
    ) -> Result<PendingResponse> {
        self.sender.finish(trailers)?;
        self.response
            .take()
            .expect("streaming response future already consumed")
            .head(timeout)
            .await
    }

    /// Split the request into its send and response halves.
    ///
    /// The caller owns both: it may write DATA while waiting for the response
    /// head, then close with [`StreamingSender::finish`].
    pub fn split(mut self) -> (StreamingSender, PendingResponseFuture) {
        (
            self.sender,
            self.response
                .take()
                .expect("streaming response future already consumed"),
        )
    }
}

impl StreamingSender {
    /// Whether non-empty request DATA has been sent on this stream.
    pub fn has_sent_data(&self) -> bool {
        self.data_sent
    }

    /// Send one body chunk, waiting for stream capacity as needed.
    pub async fn send_data(&mut self, mut data: Bytes) -> Result<()> {
        if !data.is_empty() {
            self.data_sent = true;
        }
        while !data.is_empty() {
            let available = self.stream.capacity();
            if available == 0 {
                self.stream.reserve_capacity(data.len().clamp(1, 64 * 1024));
                match std::future::poll_fn(|cx| self.stream.poll_capacity(cx)).await {
                    Some(Ok(_)) => continue,
                    Some(Err(error)) => {
                        return Err(anyhow!("h2 stream closed while sending body: {error}"))
                    }
                    None => return Err(anyhow!("h2 stream closed while sending body")),
                }
            }
            let take = available.min(data.len());
            let part = data.split_to(take);
            self.stream
                .send_data(part, false)
                .context("send h2 request body")?;
        }
        Ok(())
    }

    /// Close the request stream (trailers when present), leaving the response
    /// to be read through the split [`PendingResponseFuture`].
    pub fn finish(&mut self, trailers: &[(String, String)]) -> Result<()> {
        if trailers.is_empty() {
            self.stream
                .send_data(Bytes::new(), true)
                .context("finish h2 request stream")
        } else {
            send_trailers(&mut self.stream, trailers)
        }
    }
}

impl PendingResponseFuture {
    /// Wait for the response HEADERS, bounded by `timeout`.
    pub async fn head(self, timeout: Duration) -> Result<PendingResponse> {
        let response = tokio::time::timeout(timeout, self.response)
            .await
            .map_err(|_| anyhow!("h2 response timed out"))?
            .context("read h2 response headers")?;
        Ok(pending_response(response))
    }
}

fn pending_response(response: http::Response<RecvStream>) -> PendingResponse {
    let status = response.status().as_u16();
    let mut response_headers = Vec::with_capacity(response.headers().len());
    for (name, value) in response.headers() {
        response_headers.push((
            name.as_str().to_string(),
            String::from_utf8_lossy(value.as_bytes()).into_owned(),
        ));
    }
    PendingResponse {
        status,
        headers: response_headers,
        body: response.into_body(),
    }
}

/// A request body is read completely before going upstream, but h2 still
/// applies flow control: wait for capacity and send in frame-sized pieces.
async fn send_body(stream: &mut h2::SendStream<Bytes>, body: Bytes, end: bool) -> Result<()> {
    let total = body.len();
    let mut offset = 0;

    while offset < total {
        let available = stream.capacity();
        if available == 0 {
            stream.reserve_capacity((total - offset).clamp(1, 64 * 1024));
            match std::future::poll_fn(|cx| stream.poll_capacity(cx)).await {
                Some(Ok(_)) => continue,
                Some(Err(error)) => {
                    return Err(anyhow!("h2 stream closed while sending body: {error}"))
                }
                None => return Err(anyhow!("h2 stream closed while sending body")),
            }
        }

        let take = available.min(total - offset);
        let last = offset + take == total;
        stream
            .send_data(body.slice(offset..offset + take), end && last)
            .context("send h2 request body")?;
        offset += take;
    }
    Ok(())
}

fn send_trailers(stream: &mut h2::SendStream<Bytes>, trailers: &[(String, String)]) -> Result<()> {
    let mut headers = http::HeaderMap::new();
    for (name, value) in trailers {
        let (Ok(name), Ok(value)) = (
            http::HeaderName::from_bytes(name.as_bytes()),
            http::HeaderValue::from_str(value),
        ) else {
            continue;
        };
        headers.append(name, value);
    }
    stream
        .send_trailers(headers)
        .context("send h2 request trailers")
}

/// Read the trailer HEADERS frame after a response DATA stream, if any.
pub async fn read_trailers(recv: &mut RecvStream) -> Result<Vec<(String, String)>> {
    let Some(headers) = recv.trailers().await.context("read h2 trailers")? else {
        return Ok(Vec::new());
    };
    Ok(headers
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect())
}

/// Relay the response DATA frames to the HTTP/1.1 client, optionally wrapped in
/// chunked framing. Returns the payload size and the capture-limited copy.
pub async fn relay_body<S>(
    client: &mut S,
    mut body: RecvStream,
    chunked: bool,
    capture_limit: usize,
    timeout: Duration,
    mut sse: Option<&mut crate::capture::SseCapture>,
) -> Result<(usize, Vec<u8>, Vec<(String, String)>)>
where
    S: AsyncWrite + Unpin,
{
    let mut captured = Vec::new();
    let mut overflow = false;
    let mut body_bytes = 0usize;

    loop {
        let frame = tokio::time::timeout(timeout, body.data())
            .await
            .map_err(|_| anyhow!("h2 response body timed out"))?;
        let Some(data) = frame else {
            break;
        };
        let data = data.context("read h2 response body")?;
        let length = data.len();
        if length == 0 {
            continue;
        }
        if let Some(sse) = sse.as_mut() {
            sse.push(&data);
        }

        body_bytes += length;
        if chunked {
            client
                .write_all(format!("{length:x}\r\n").as_bytes())
                .await?;
            client.write_all(&data).await?;
            client.write_all(b"\r\n").await?;
        } else {
            client.write_all(&data).await?;
        }

        if capture_limit > 0 && !overflow {
            if captured.len() + length <= capture_limit {
                captured.extend_from_slice(&data);
            } else {
                overflow = true;
                captured.clear();
            }
        }

        body.flow_control()
            .release_capacity(length)
            .context("release h2 flow control")?;
    }

    let trailers = match tokio::time::timeout(timeout, body.trailers()).await {
        Ok(Ok(Some(headers))) => headers
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect(),
        Ok(Ok(None)) => Vec::new(),
        Ok(Err(error)) => return Err(error).context("read h2 response trailers"),
        Err(_) => return Err(anyhow!("h2 response trailers timed out")),
    };

    client.flush().await?;
    Ok((body_bytes, captured, trailers))
}

#[cfg(test)]
mod tests {
    use super::*;
    use h2::server;
    use std::{
        net::SocketAddr,
        sync::{Arc, Mutex},
    };
    use tokio::net::{TcpListener, TcpStream};

    /// A one-request h2c origin; returns its address and what it received.
    async fn origin(
        response_body: &'static [u8],
        send_content_length: bool,
    ) -> (
        SocketAddr,
        Arc<Mutex<Option<(String, Vec<(String, String)>, Vec<u8>)>>>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let seen = Arc::new(Mutex::new(None::<(String, Vec<(String, String)>, Vec<u8>)>));
        let recorded = Arc::clone(&seen);

        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("accept");
            let mut connection = server::handshake(socket).await.expect("h2 handshake");
            while let Some(result) = connection.accept().await {
                let (request, mut respond) = result.expect("request");
                let recorded = Arc::clone(&recorded);
                // Handle each stream separately so the connection keeps being
                // driven (needed for flow-control updates on large uploads).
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
                    let mut body = Vec::new();
                    let mut stream = request.into_body();
                    while let Some(chunk) = stream.data().await {
                        let chunk = chunk.expect("body chunk");
                        body.extend_from_slice(&chunk);
                        let _ = stream.flow_control().release_capacity(chunk.len());
                    }
                    *recorded.lock().expect("seen") =
                        Some((format!("{method} {path}"), headers, body));

                    let mut response = http::Response::builder().status(200);
                    if send_content_length {
                        response = response.header("content-length", response_body.len());
                    }
                    response = response.header("x-origin", "h2");
                    let response = response.body(()).expect("response");
                    let mut send = respond.send_response(response, false).expect("send head");
                    send.send_data(Bytes::from_static(response_body), true)
                        .expect("send body");
                });
            }
        });

        (addr, seen)
    }

    #[tokio::test]
    async fn sends_headers_body_and_reads_a_response() {
        let (addr, seen) = origin(b"hello h2", true).await;
        let socket = TcpStream::connect(addr).await.expect("connect");
        let (sender, connection) = h2::client::handshake(socket).await.expect("handshake");
        tokio::spawn(async move {
            let _ = connection.await;
        });

        let pending = send_request(
            &sender,
            H2Request {
                method: "POST",
                tls: true,
                host: "origin.test",
                port: 8443,
                path: "/items?q=1",
                headers: &[
                    ("x-trace".to_string(), "abc".to_string()),
                    ("connection".to_string(), "keep-alive".to_string()),
                    ("content-length".to_string(), "999".to_string()),
                ],
                body: b"payload",
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("send")
        .expect("sent");

        assert_eq!(pending.status, 200);
        assert_eq!(
            pending
                .headers
                .iter()
                .find(|(name, _)| name == "x-origin")
                .map(|(_, value)| value.as_str()),
            Some("h2")
        );

        let (bytes, captured, trailers) = relay_body(
            &mut Vec::new(),
            pending.body,
            false,
            1024,
            Duration::from_secs(5),
            None,
        )
        .await
        .expect("relay");
        assert_eq!(bytes, 8);
        assert_eq!(captured, b"hello h2");
        assert!(trailers.is_empty());

        let (request_line, headers, body) = seen.lock().expect("seen").clone().expect("request");
        assert_eq!(request_line, "POST /items?q=1");
        assert_eq!(body, b"payload");
        assert_eq!(
            headers
                .iter()
                .find(|(name, _)| name == "content-length")
                .map(|(_, value)| value.as_str()),
            Some("7")
        );
        assert!(headers.iter().all(|(name, _)| name != "connection"));
        assert!(headers.iter().any(|(name, _)| name == "x-trace"));
    }

    #[tokio::test]
    async fn streams_large_uploads_under_flow_control() {
        let (addr, seen) = origin(b"ok", true).await;
        let socket = TcpStream::connect(addr).await.expect("connect");
        let (sender, connection) = h2::client::handshake(socket).await.expect("handshake");
        tokio::spawn(async move {
            let _ = connection.await;
        });

        let body = vec![b'x'; 256 * 1024];
        let pending = send_request(
            &sender,
            H2Request {
                method: "POST",
                tls: true,
                host: "origin.test",
                port: 443,
                path: "/upload",
                headers: &[],
                body: &body,
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("send")
        .expect("sent");

        let (_, captured, _) = relay_body(
            &mut Vec::new(),
            pending.body,
            false,
            1024,
            Duration::from_secs(5),
            None,
        )
        .await
        .expect("relay");
        assert_eq!(captured, b"ok");

        let (_, headers, received) = seen.lock().expect("seen").clone().expect("request");
        assert_eq!(received.len(), body.len());
        assert_eq!(
            headers
                .iter()
                .find(|(name, _)| name == "content-length")
                .map(|(_, value)| value.as_str()),
            Some("262144")
        );
    }

    #[tokio::test]
    async fn sends_request_trailers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("accept");
            let mut connection = server::handshake(socket).await.expect("handshake");
            while let Some(result) = connection.accept().await {
                let (request, mut respond) = result.expect("stream");
                tokio::spawn(async move {
                    let mut body = request.into_body();
                    while body.data().await.is_some() {}
                    let trailers = body.trailers().await.expect("trailers").unwrap_or_default();
                    let value = trailers
                        .get("x-checksum")
                        .map(|value| value.as_bytes().to_vec())
                        .unwrap_or_default();
                    let response = http::Response::builder()
                        .status(200)
                        .body(())
                        .expect("response");
                    let mut send = respond
                        .send_response(response, false)
                        .expect("response head");
                    send.send_data(Bytes::from(value), true).expect("body");
                });
            }
        });

        let socket = TcpStream::connect(addr).await.expect("connect");
        let (sender, connection) = h2::client::handshake(socket).await.expect("handshake");
        tokio::spawn(async move {
            let _ = connection.await;
        });

        let pending = send_request(
            &sender,
            H2Request {
                method: "POST",
                tls: true,
                host: "origin.test",
                port: 443,
                path: "/rpc",
                headers: &[],
                body: b"{}",
                trailers: &[("x-checksum".to_string(), "abc".to_string())],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("send")
        .expect("sent");

        let (_, captured, _) = relay_body(
            &mut Vec::new(),
            pending.body,
            false,
            1024,
            Duration::from_secs(5),
            None,
        )
        .await
        .expect("relay");
        assert_eq!(captured, b"abc");
    }

    #[tokio::test]
    async fn reads_response_trailers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("accept");
            let mut connection = server::handshake(socket).await.expect("handshake");
            while let Some(result) = connection.accept().await {
                let (request, mut respond) = result.expect("stream");
                // Keep the connection driving while the stream responds.
                tokio::spawn(async move {
                    drop(request.into_body());
                    let response = http::Response::builder()
                        .status(200)
                        .body(())
                        .expect("response");
                    let mut send = respond
                        .send_response(response, false)
                        .expect("response head");
                    send.send_data(Bytes::from_static(b"{}"), false)
                        .expect("body");
                    let mut trailers = http::HeaderMap::new();
                    trailers.insert("grpc-status", HeaderValue::from_static("0"));
                    trailers.insert("grpc-message", HeaderValue::from_static("OK"));
                    send.send_trailers(trailers).expect("trailers");
                });
            }
        });

        let socket = TcpStream::connect(addr).await.expect("connect");
        let (sender, connection) = h2::client::handshake(socket).await.expect("handshake");
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let pending = send_request(
            &sender,
            H2Request {
                method: "GET",
                tls: true,
                host: "origin.test",
                port: 443,
                path: "/rpc",
                headers: &[],
                body: b"",
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("send")
        .expect("sent");

        let mut client = Vec::new();
        let (_, captured, trailers) = relay_body(
            &mut client,
            pending.body,
            true,
            1024,
            Duration::from_secs(5),
            None,
        )
        .await
        .expect("relay");
        assert_eq!(captured, b"{}");
        assert_eq!(client, b"2\r\n{}\r\n");
        assert_eq!(
            trailers,
            [
                ("grpc-status".to_string(), "0".to_string()),
                ("grpc-message".to_string(), "OK".to_string())
            ]
        );
    }

    #[tokio::test]
    async fn relays_with_chunked_framing_when_length_is_unknown() {
        let (addr, _seen) = origin(b"streamed", false).await;
        let socket = TcpStream::connect(addr).await.expect("connect");
        let (sender, connection) = h2::client::handshake(socket).await.expect("handshake");
        tokio::spawn(async move {
            let _ = connection.await;
        });

        let pending = send_request(
            &sender,
            H2Request {
                method: "GET",
                tls: true,
                host: "origin.test",
                port: 443,
                path: "/stream",
                headers: &[],
                body: &[],
                trailers: &[],
                timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect("send")
        .expect("sent");

        let mut client = Vec::new();
        let (bytes, captured, trailers) = relay_body(
            &mut client,
            pending.body,
            true,
            1024,
            Duration::from_secs(5),
            None,
        )
        .await
        .expect("relay");

        assert_eq!(bytes, 8);
        assert_eq!(captured, b"streamed");
        assert!(trailers.is_empty());
        // The caller writes the 0-chunk so it can append trailers.
        assert_eq!(client, b"8\r\nstreamed\r\n");
    }
}
