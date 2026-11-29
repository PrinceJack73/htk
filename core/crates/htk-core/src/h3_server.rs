//! HTTP/3 (QUIC) listener on the client-facing side of the MITM proxy.
//!
//! A system HTTP proxy cannot carry HTTP/3: browsers only use QUIC for an
//! origin after Alt-Svc discovery, never for a proxy hop. This listener is
//! therefore a *direct* UDP/QUIC forward endpoint that clients must be pointed
//! at explicitly (`https://127.0.0.1:8443`), with the proxy CA trusted. It is
//! not reachable through `CONNECT` and does not replace the TCP proxy.
//!
//! Each h3 request becomes one captured exchange. Request bodies (and request
//! trailers) are buffered for v1, and upstream selection reuses the ordinary
//! h1/h2 forwarder; an origin with a fresh `Alt-Svc: h3` entry is reached over
//! the pooled [`crate::h3_upstream`] transport instead and captured as `h3`.
//!
//! v1 limitations, deliberately shared with the upstream h3 path:
//! * request bodies are buffered in memory before forwarding;
//! * breakpoints (`pause_request`/`pause_response`) are not supported;
//! * WebSocket upgrades (RFC 8441 extended CONNECT over h3) are not supported;
//! * upstream h3 is only selected through Alt-Svc (no DNS/SVCB or manual).
//!
//! Response bodies still stream back to the client, and response overrides are
//! buffered up to the same 10 MiB cap as the h1/h2 paths.

use std::{net::SocketAddr, sync::Arc, time::Instant};

use anyhow::{anyhow, Context, Result};
use bytes::{Buf, Bytes};
use h3_quinn::BidiStream;
use http::{HeaderMap, HeaderName, HeaderValue};
use quinn::Endpoint;
use tokio::time::timeout;
use tracing::{debug, info, warn};

use crate::{
    proxy::h2_server::{fetch_with_h3, Fetched},
    proxy::{
        decode_content_encoding, format_url, header, record_exchange,
        replace_multipart_content_type, response_framing, rewrite_response_for_rules,
        split_host_port, ExchangeMeta, Framing, ProxyConfig, RecordedResponse, RewrittenBody,
        MAX_OVERRIDE_BODY,
    },
    rules::{apply_request_body_rewrite, apply_request_rules, MockResponse, RuleActions},
};

/// Hop-by-hop headers that cannot appear in an HTTP/3 response.
const RESPONSE_SKIP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
];

/// One server-side request/response stream over QUIC.
type RequestStream = h3::server::RequestStream<BidiStream<Bytes>, Bytes>;

/// Bind a QUIC endpoint for the h3 listener.
///
/// The MITM CA signs the listener certificate; clients that send no SNI (for
/// example literal IP addresses) get a certificate for the bound address so
/// they can still verify it.
pub fn bind(config: &ProxyConfig, listen: SocketAddr) -> Result<Endpoint> {
    crate::init_crypto();
    let fallback = (!listen.ip().is_unspecified()).then(|| listen.ip().to_string());
    let server_config = config.ca.quic_server_config(fallback.as_deref())?;
    Endpoint::server(server_config, listen)
        .with_context(|| format!("bind HTTP/3 listener on {listen}"))
}

/// Serve h3 requests until the endpoint closes.
pub async fn serve(endpoint: Endpoint, config: Arc<ProxyConfig>) -> Result<()> {
    if let Ok(addr) = endpoint.local_addr() {
        info!(%addr, "HTTP/3 listener listening");
    }
    while let Some(incoming) = endpoint.accept().await {
        let config = Arc::clone(&config);
        tokio::spawn(async move {
            match incoming.await {
                Ok(connection) => {
                    let peer = connection.remote_address();
                    if let Err(error) = serve_connection(connection, peer, config).await {
                        debug!(%peer, error = %format!("{error:#}"), "h3 connection closed");
                    }
                }
                Err(error) => debug!(%error, "h3 handshake failed"),
            }
        });
    }
    Ok(())
}

/// Bind and serve in one call; a bind failure leaves the TCP proxy untouched.
pub async fn run(config: Arc<ProxyConfig>, listen: SocketAddr) -> Result<()> {
    let endpoint = bind(&config, listen)?;
    serve(endpoint, Arc::clone(&config)).await
}

async fn serve_connection(
    connection: quinn::Connection,
    peer: SocketAddr,
    config: Arc<ProxyConfig>,
) -> Result<()> {
    let mut connection = h3::server::Connection::new(h3_quinn::Connection::new(connection))
        .await
        .context("h3 server handshake")?;
    loop {
        match connection.accept().await {
            Ok(Some(resolver)) => {
                let config = Arc::clone(&config);
                tokio::spawn(async move {
                    match resolver.resolve_request().await {
                        Ok((request, stream)) => {
                            if let Err(error) = handle_request(request, stream, peer, &config).await
                            {
                                debug!(%error, "h3 client exchange failed");
                            }
                        }
                        Err(error) => debug!(%error, "h3 request rejected"),
                    }
                });
            }
            Ok(None) => return Ok(()),
            Err(error) => return Err(error).context("h3 connection closed"),
        }
    }
}

async fn handle_request(
    request: http::Request<()>,
    mut stream: RequestStream,
    peer: SocketAddr,
    config: &ProxyConfig,
) -> Result<()> {
    let started_at = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string();
    let started = Instant::now();
    let method = request.method().as_str().to_string();
    debug!(method = %method, uri = %request.uri(), "h3 client request");

    if method.eq_ignore_ascii_case("CONNECT") {
        return respond_error(
            &mut stream,
            501,
            "HTTP/3 extended CONNECT and WebSocket upgrades are not supported by this proxy yet; use HTTP/2 or HTTP/1.1",
        )
        .await;
    }

    let mut path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .filter(|path| path.starts_with('/'))
        .unwrap_or_else(|| "/".to_string());
    let scheme = request.uri().scheme_str().unwrap_or("https");
    let mut tls = !scheme.eq_ignore_ascii_case("http");
    let authority = request
        .uri()
        .authority()
        .map(|authority| authority.as_str().to_string())
        .or_else(|| {
            request
                .headers()
                .get(http::header::HOST)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        });
    let Some(authority) = authority else {
        return respond_error(&mut stream, 400, "HTTP/3 request has no :authority").await;
    };
    let (mut host, mut port) = split_host_port(&authority, if tls { 443 } else { 80 });
    if host.is_empty() {
        return respond_error(&mut stream, 400, "HTTP/3 request has an empty :authority").await;
    }
    let mut headers: Vec<(String, String)> = request
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();

    if header(&headers, "upgrade")
        .is_some_and(|value| value.to_ascii_lowercase().contains("websocket"))
    {
        return respond_error(
            &mut stream,
            501,
            "WebSocket upgrades are not supported over HTTP/3 yet; use HTTP/2 or HTTP/1.1",
        )
        .await;
    }

    let (mut body, mut request_trailers) = match read_request_body(&mut stream).await {
        Ok(body) => body,
        Err(error) => {
            let _ = respond_error(&mut stream, 400, "invalid HTTP/3 request body").await;
            return Err(error);
        }
    };

    let matched = config
        .rules
        .as_ref()
        .map(|store| store.matching_rules(&method, &host, &path))
        .unwrap_or_default();
    let actions = match apply_request_rules(
        &matched,
        &mut host,
        &mut port,
        &mut tls,
        &mut path,
        &mut headers,
    ) {
        Ok(actions) => actions,
        Err(error) => {
            let _ = respond_error(&mut stream, 502, "invalid interception rule").await;
            return Err(error);
        }
    };
    if !actions.delay.is_zero() {
        tokio::time::sleep(actions.delay).await;
    }
    if let Some(replacement) = &actions.request_body_bytes {
        apply_request_body_rewrite(&mut headers, &mut body, &mut request_trailers, replacement);
    }

    let url = format_url(&host, port, tls, &path);
    let exchange_id = format!(
        "ex_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let request_body =
        if body.is_empty() || config.max_body_bytes == 0 || body.len() > config.max_body_bytes {
            None
        } else {
            config.capture.put_body(&body)
        };
    let meta = ExchangeMeta {
        id: exchange_id,
        started_at,
        started,
        method: method.clone(),
        url,
        tls,
        peer,
        headers,
        request_body,
        request_body_len: body.len(),
        request_trailers,
    };

    if let Some(mock) = actions.mock.clone() {
        return respond_mock(&mut stream, mock, &meta, config).await;
    }

    let fetched = match timeout(
        config.timeout,
        fetch_with_h3(
            &host,
            port,
            tls,
            &path,
            &method,
            &meta.headers,
            &body,
            &meta.request_trailers,
            config,
        ),
    )
    .await
    {
        Ok(Ok(fetched)) => fetched,
        Ok(Err(error)) => {
            let _ = respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}")).await;
            return Err(error);
        }
        Err(_) => {
            let _ = respond_error(&mut stream, 504, "HTK2 upstream timeout").await;
            return Err(anyhow!("upstream timed out"));
        }
    };

    relay_response(stream, fetched, &method, &matched, &actions, &meta, config).await
}

/// Read the whole request body and its trailers; v1 does not stream uploads.
async fn read_request_body(stream: &mut RequestStream) -> Result<(Vec<u8>, Vec<(String, String)>)> {
    let mut body = Vec::new();
    loop {
        let Some(mut chunk) = stream.recv_data().await.context("read h3 request body")? else {
            break;
        };
        let length = chunk.remaining();
        body.extend_from_slice(&chunk.copy_to_bytes(length));
    }
    let trailers = stream
        .recv_trailers()
        .await
        .context("read h3 request trailers")?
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
    Ok((body, trailers))
}

async fn relay_response(
    mut stream: RequestStream,
    fetched: Fetched,
    method: &str,
    matched: &[crate::rules::Rule],
    actions: &RuleActions,
    meta: &ExchangeMeta,
    config: &ProxyConfig,
) -> Result<()> {
    let Fetched {
        status,
        headers: mut response_headers,
        mut body,
        protocol,
    } = fetched;
    let mut status = status;
    let original_content_type = header(&response_headers, "content-type");
    actions.apply_response_headers(matched, &mut response_headers);

    let framing = response_framing(method, status, &response_headers);
    let empty = framing == Framing::Empty;
    let buffering = actions.has_response_override()
        && !matches!(framing, Framing::Length(length) if length > MAX_OVERRIDE_BODY);
    if actions.has_response_override() && !buffering {
        warn!(url = %meta.url, "response too large for a rule override; relaying normally");
    }

    let mut replaced_body = false;
    let (body_bytes, captured, trailers) = if buffering {
        let mut buffered = Vec::new();
        let mut overflow = false;
        loop {
            let chunk = timeout(config.timeout, body.next_chunk())
                .await
                .map_err(|_| anyhow!("upstream body timed out"))??;
            let Some(chunk) = chunk else {
                break;
            };
            buffered.extend_from_slice(&chunk);
            if buffered.len() > MAX_OVERRIDE_BODY {
                overflow = true;
                break;
            }
        }

        if overflow {
            warn!(url = %meta.url, "response body exceeds the override cap; streaming it untouched");
            send_head(&mut stream, status, &response_headers).await?;
            let mut captured = buffered.clone();
            if config.max_body_bytes == 0 || captured.len() > config.max_body_bytes {
                captured.clear();
            }
            let mut body_bytes = buffered.len();
            send_data(&mut stream, buffered).await?;
            loop {
                let chunk = timeout(config.timeout, body.next_chunk())
                    .await
                    .map_err(|_| anyhow!("upstream body timed out"))??;
                let Some(chunk) = chunk else {
                    break;
                };
                body_bytes += chunk.len();
                send_data(&mut stream, chunk).await?;
            }
            let trailers = body.take_trailers().await?;
            send_trailers(&mut stream, &trailers).await?;
            (body_bytes, captured, trailers)
        } else {
            let RewrittenBody {
                body: new_body,
                replaced,
            } = rewrite_response_for_rules(
                &mut status,
                &mut response_headers,
                buffered,
                actions,
                replace_multipart_content_type(
                    original_content_type.as_deref(),
                    actions.response_content_type_override,
                ),
            );
            replaced_body = replaced;
            let trailers = body.take_trailers().await?;
            let no_body = method.eq_ignore_ascii_case("HEAD")
                || status == 204
                || status == 304
                || (100..200).contains(&status);
            send_head(&mut stream, status, &response_headers).await?;
            let body_bytes = if no_body {
                0
            } else {
                let length = new_body.len();
                send_data(&mut stream, new_body.clone()).await?;
                length
            };
            send_trailers(&mut stream, &trailers).await?;
            let captured = if no_body { Vec::new() } else { new_body };
            (body_bytes, captured, trailers)
        }
    } else {
        send_head(&mut stream, status, &response_headers).await?;
        if empty {
            send_trailers(&mut stream, &[]).await?;
            (0usize, Vec::new(), Vec::new())
        } else {
            let mut captured = Vec::new();
            let mut overflow = false;
            let mut body_bytes = 0usize;
            loop {
                let chunk = timeout(config.timeout, body.next_chunk())
                    .await
                    .map_err(|_| anyhow!("upstream body timed out"))??;
                let Some(chunk) = chunk else {
                    break;
                };
                body_bytes += chunk.len();
                if config.max_body_bytes > 0 && !overflow {
                    if captured.len() + chunk.len() <= config.max_body_bytes {
                        captured.extend_from_slice(&chunk);
                    } else {
                        overflow = true;
                        captured.clear();
                    }
                }
                send_data(&mut stream, chunk).await?;
            }
            let trailers = body.take_trailers().await?;
            send_trailers(&mut stream, &trailers).await?;
            (body_bytes, captured, trailers)
        }
    };

    let response_body = if captured.is_empty() {
        None
    } else {
        let decoded = if replaced_body {
            captured
        } else {
            decode_content_encoding(
                captured,
                header(&response_headers, "content-encoding").as_deref(),
            )
        };
        config.capture.put_body(&decoded)
    };
    record_exchange(
        meta,
        RecordedResponse {
            status,
            headers: &response_headers,
            body_bytes,
            body: response_body,
            trailers: &trailers,
            protocol,
        },
        config,
    );
    Ok(())
}

/// Answer an h3 request locally from a rule mock.
async fn respond_mock(
    stream: &mut RequestStream,
    mock: MockResponse,
    meta: &ExchangeMeta,
    config: &ProxyConfig,
) -> Result<()> {
    let status = mock.status;
    let declared_length = mock.body.len();
    let no_body = meta.method.eq_ignore_ascii_case("HEAD")
        || status == 204
        || status == 304
        || (100..200).contains(&status);
    let body = if no_body {
        Vec::new()
    } else {
        mock.body.into_bytes()
    };
    let mut headers: Vec<(String, String)> = mock
        .headers
        .iter()
        .map(|header| (header.name.clone(), header.value.clone()))
        .collect();
    if header(&headers, "content-length").is_none() && status != 204 && status != 304 {
        headers.push(("content-length".to_string(), declared_length.to_string()));
    }

    let response_body =
        if body.is_empty() || config.max_body_bytes == 0 || body.len() > config.max_body_bytes {
            None
        } else {
            config.capture.put_body(&body)
        };

    send_head(stream, status, &headers).await?;
    if !body.is_empty() {
        send_data(stream, body.clone()).await?;
    }
    send_trailers(stream, &[]).await?;

    record_exchange(
        meta,
        RecordedResponse {
            status,
            headers: &headers,
            body_bytes: body.len(),
            body: response_body,
            trailers: &[],
            protocol: "mock",
        },
        config,
    );
    Ok(())
}

/// Send a small plain-text error response on the h3 stream.
async fn respond_error(stream: &mut RequestStream, status: u16, message: &str) -> Result<()> {
    let body = format!("{message}\n");
    let headers = vec![
        (
            "content-type".to_string(),
            "text/plain; charset=utf-8".to_string(),
        ),
        ("content-length".to_string(), body.len().to_string()),
    ];
    send_head(stream, status, &headers).await?;
    if !body.is_empty() {
        send_data(stream, body.into_bytes()).await?;
    }
    send_trailers(stream, &[]).await?;
    Ok(())
}

async fn send_head(
    stream: &mut RequestStream,
    status: u16,
    headers: &[(String, String)],
) -> Result<()> {
    stream
        .send_response(h3_response(status, headers))
        .await
        .context("send h3 response headers")
}

async fn send_data(stream: &mut RequestStream, data: Vec<u8>) -> Result<()> {
    if data.is_empty() {
        return Ok(());
    }
    stream
        .send_data(Bytes::from(data))
        .await
        .context("send h3 response data")
}

/// Finish the response, carrying trailers when there are any.
async fn send_trailers(stream: &mut RequestStream, trailers: &[(String, String)]) -> Result<()> {
    if !trailers.is_empty() {
        let mut map = HeaderMap::new();
        for (name, value) in trailers {
            if RESPONSE_SKIP.contains(&name.to_ascii_lowercase().as_str()) {
                continue;
            }
            let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value),
            ) else {
                continue;
            };
            map.append(name, value);
        }
        if !map.is_empty() {
            stream
                .send_trailers(map)
                .await
                .context("send h3 response trailers")?;
        }
    }
    stream.finish().await.context("finish h3 response")
}

fn h3_response(status: u16, headers: &[(String, String)]) -> http::Response<()> {
    let mut builder = http::Response::builder().status(status);
    for (name, value) in headers {
        if RESPONSE_SKIP.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) else {
            continue;
        };
        builder = builder.header(name, value);
    }
    builder.body(()).expect("valid h3 response")
}
