//! HTTP/3 (QUIC) listener on the client-facing side of the MITM proxy.
//!
//! A system HTTP proxy cannot carry HTTP/3: browsers only use QUIC for an
//! origin after Alt-Svc discovery, never for a proxy hop. This listener is
//! therefore a *direct* UDP/QUIC forward endpoint that clients must be pointed
//! at explicitly (`https://127.0.0.1:8443`), with the proxy CA trusted. It is
//! not reachable through `CONNECT` and does not replace the TCP proxy.
//!
//! Each h3 request becomes one captured exchange. Request bodies stream to the
//! upstream (h1, h2 or h3) as they arrive, with a capture tee bounded by the
//! proxy's `max_body_bytes`; a matched rule that needs the whole body (body
//! rewrite, mock, request breakpoint) buffers it instead. Upstream selection
//! reuses the ordinary forwarder; an origin with a fresh `Alt-Svc: h3` entry is
//! reached over the pooled [`crate::h3_upstream`] transport instead and
//! captured as `h3`.
//!
//! v1 limitations, deliberately shared with the upstream h3 path:
//! * upstream h3 is only selected through Alt-Svc (no DNS/SVCB or manual).
//!
//! WebSockets use RFC 9220 extended CONNECT (`CONNECT` + `:protocol=websocket`).
//! The client-facing stream is the WebSocket byte stream; the origin is reached
//! over an h3 extended CONNECT when Alt-Svc has a fresh entry, otherwise over
//! the ordinary HTTP/1.1 upgrade (and h2 RFC 8441 for the h1/h2 client paths).
//! `mock_websocket` answers locally for all three paths, and frames flow through
//! the same capture parser. Plain `CONNECT` and other `:protocol` values answer
//! `501`, as do HTTP/3 requests that try to use `Upgrade: websocket`.
//!
//! `h3` 0.0.8 has no `websocket` value in its `Protocol` extension, so this
//! workspace vendors a one-change fork under `core/vendor/h3` (see
//! `vendor/h3/PATCHES.md`); drop the fork when upstream ships it.
//!
//! Response bodies stream back to the client. Response overrides and response
//! breakpoints buffer up to the same 10 MiB cap as the h1/h2 paths.

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context, Result};
use bytes::{Buf, Bytes};
use h3::ext::Protocol;
use h3_quinn::BidiStream;
use http::{HeaderMap, HeaderName, HeaderValue};
use quinn::Endpoint;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};
use tracing::{debug, info, warn};

use crate::{
    h3_upstream::{H3WebSocketRequest, H3WebSocketResponse},
    proxy::h2_server::{fetch_with_h3, Body, Fetched, H1Body},
    proxy::{
        apply_response_decision, capture_streamed_body, connect_negotiated,
        decode_content_encoding, encode_server_websocket_frame, format_url, header, is_multipart,
        open_streaming, parse_status_line, pause_response, read_head, record_exchange,
        replace_multipart_content_type, request_body_needs_buffer, response_framing,
        rewrite_response_for_rules, rules_block_h3, set_or_replace_header, split_host_port,
        websocket_handshake, write_request, BodyTee, ExchangeMeta, Framing, Negotiated,
        ProxyConfig, RecordedResponse, RewrittenBody, StreamingFraming, UpstreamResponse,
        MAX_OVERRIDE_BODY,
    },
    rules::{
        apply_request_body_rewrite, apply_request_rules, apply_request_rules_for, MockResponse,
        MockWebSocket, Rule, RuleActions,
    },
    upstream::Upstream,
    ws::{CapturedFrame, FrameObserver},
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
    let mut builder = h3::server::builder();
    // RFC 9220: advertise SETTINGS_ENABLE_CONNECT_PROTOCOL so clients may send
    // `CONNECT` with `:protocol=websocket`.
    builder.enable_extended_connect(true);
    let mut connection = builder
        .build(h3_quinn::Connection::new(connection))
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
        let protocol = request.extensions().get::<Protocol>().copied();
        if protocol == Some(Protocol::WEBSOCKET) {
            return handle_websocket(request, stream, peer, config).await;
        }
        let message = match protocol {
            Some(protocol) => format!(
                "HTTP/3 extended CONNECT with :protocol={} is not supported by this proxy; only :protocol=websocket is",
                protocol.as_str()
            ),
            None => "HTTP/3 CONNECT tunnels are not supported by this proxy; use HTTP/2 or HTTP/1.1"
                .to_string(),
        };
        return respond_error(&mut stream, 501, &message).await;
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
            "WebSocket upgrades over HTTP/3 must use extended CONNECT (:protocol=websocket); Upgrade and Connection are not valid in HTTP/3",
        )
        .await;
    }

    let exchange_id = format!(
        "ex_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let matched = config
        .rules
        .as_ref()
        .map(|store| store.matching_rules(&method, &host, &path))
        .unwrap_or_default();
    let needs_buffer = request_body_needs_buffer(&matched, false);

    // Peek at the first DATA frame: a bodyless request keeps the buffered path
    // (and its full-body rule machinery), while any body streams upstream as it
    // arrives. The held frame stays under h3's stream flow-control window.
    let mut first_chunk = None;
    if !needs_buffer {
        match stream.recv_data().await {
            Ok(Some(mut chunk)) => {
                let length = chunk.remaining();
                first_chunk = Some(chunk.copy_to_bytes(length).to_vec());
            }
            Ok(None) => {}
            Err(error) => {
                let _ = respond_error(&mut stream, 400, "invalid HTTP/3 request body").await;
                return Err(error).context("read h3 request body");
            }
        }
    }

    let meta: ExchangeMeta;
    let actions: RuleActions;
    let fetched: Fetched;
    let response_host: String;
    let response_tls: bool;

    if let Some(first) = first_chunk {
        let applied = match apply_request_rules(
            &matched,
            &mut host,
            &mut port,
            &mut tls,
            &mut path,
            &mut headers,
        ) {
            Ok(applied) => applied,
            Err(error) => {
                let _ = respond_error(&mut stream, 502, "invalid interception rule").await;
                return Err(error);
            }
        };
        if !applied.delay.is_zero() {
            tokio::time::sleep(applied.delay).await;
        }
        actions = applied;

        let url = format_url(&host, port, tls, &path);
        let content_length =
            header(&headers, "content-length").and_then(|value| value.trim().parse::<usize>().ok());
        // h3 has no introspection into whether a length-framed body is followed
        // by trailers. A declared length keeps h1 `Content-Length` framing; if
        // trailers do follow, h1 cannot carry them (they are logged and kept in
        // the capture) while h2/h3 upstreams still receive them at finish.
        let framing = match content_length {
            Some(length) if length > 0 => StreamingFraming::length(length),
            _ => StreamingFraming::chunked(),
        };
        let h3_targets = if tls && !rules_block_h3(&matched) {
            config.pool.h3().targets(&host, port).await
        } else {
            Vec::new()
        };

        let mut sink = match open_streaming(
            config, &method, &host, port, tls, &path, &headers, framing, h3_targets,
        )
        .await
        {
            Ok(sink) => sink,
            Err(error) => {
                let _ =
                    respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}")).await;
                return Err(error);
            }
        };

        let mut tee = BodyTee::new(config.max_body_bytes);
        if let Err(error) = sink.send(&first, config.timeout).await {
            let _ = respond_error(&mut stream, 502, "HTK2 upstream error").await;
            return Err(error);
        }
        tee.push(&first);

        loop {
            match stream.recv_data().await {
                Ok(Some(mut chunk)) => {
                    let length = chunk.remaining();
                    if length == 0 {
                        continue;
                    }
                    let data = chunk.copy_to_bytes(length);
                    if let Err(error) = sink.send(&data, config.timeout).await {
                        let _ = respond_error(&mut stream, 502, "HTK2 upstream error").await;
                        return Err(error);
                    }
                    tee.push(&data);
                }
                Ok(None) => break,
                Err(error) => {
                    let _ = respond_error(&mut stream, 400, "invalid HTTP/3 request body").await;
                    return Err(error).context("read h3 request body");
                }
            }
        }
        let request_trailers = match read_request_trailers(&mut stream).await {
            Ok(trailers) => trailers,
            Err(error) => {
                let _ = respond_error(&mut stream, 400, "invalid HTTP/3 request trailers").await;
                return Err(error);
            }
        };
        let request_body_len = tee.total();
        let request_body = capture_streamed_body(tee, config);
        let pending = match sink.finish(&request_trailers, config.timeout).await {
            Ok(pending) => pending,
            Err(error) => {
                let _ =
                    respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}")).await;
                return Err(error);
            }
        };

        meta = ExchangeMeta {
            id: exchange_id,
            started_at,
            started,
            method: method.clone(),
            url,
            tls,
            peer,
            headers,
            request_body,
            request_body_len,
            request_trailers,
        };

        fetched = match pending {
            UpstreamResponse::H2(pending) => Fetched {
                status: pending.status,
                headers: pending.headers,
                body: Body::H2(pending.body),
                protocol: "h2",
            },
            UpstreamResponse::H3(pending) => Fetched {
                status: pending.status,
                headers: pending.headers,
                body: Body::H3(Box::new(pending.body)),
                protocol: "h3",
            },
            UpstreamResponse::H1 {
                upstream,
                head,
                leftover,
            } => {
                let (status, response_headers) = parse_status_line(&head)?;
                let framing = response_framing(&method, status, &response_headers);
                Fetched {
                    status,
                    headers: response_headers,
                    body: Body::H1(H1Body::new(upstream, leftover, framing)),
                    protocol: "http/1.1",
                }
            }
        };
        response_host = host;
        response_tls = tls;
    } else {
        let (mut body, mut request_trailers) = match read_request_body(&mut stream).await {
            Ok(body) => body,
            Err(error) => {
                let _ = respond_error(&mut stream, 400, "invalid HTTP/3 request body").await;
                return Err(error);
            }
        };

        let applied = match apply_request_rules(
            &matched,
            &mut host,
            &mut port,
            &mut tls,
            &mut path,
            &mut headers,
        ) {
            Ok(applied) => applied,
            Err(error) => {
                let _ = respond_error(&mut stream, 502, "invalid interception rule").await;
                return Err(error);
            }
        };
        if !applied.delay.is_zero() {
            tokio::time::sleep(applied.delay).await;
        }
        actions = applied;

        if let Some(replacement) = &actions.request_body_bytes {
            apply_request_body_rewrite(&mut headers, &mut body, &mut request_trailers, replacement);
        }

        let url = format_url(&host, port, tls, &path);

        // A breakpoint pauses the request before it reaches the upstream. The
        // whole body was read above, so the preview is bounded by max_body_bytes.
        if let (Some(rule_name), Some(pause)) = (&actions.pause, config.pause.as_ref()) {
            if actions.mock.is_none() {
                let limit = config.max_body_bytes;
                let preview_len = if limit == 0 { 0 } else { body.len().min(limit) };
                let outcome = pause
                    .pause(crate::pause::PausedRequest {
                        id: exchange_id.clone(),
                        direction: crate::pause::PauseDirection::Request,
                        method: method.clone(),
                        url: url.clone(),
                        headers: headers.clone(),
                        body: body[..preview_len].to_vec(),
                        body_len: body.len(),
                        body_truncated: preview_len < body.len(),
                        rule_name: rule_name.clone(),
                        paused_at_unix_ms: chrono::Utc::now().timestamp_millis(),
                        status: None,
                    })
                    .await;
                match outcome {
                    crate::pause::PauseOutcome::Continue(decision) => {
                        if let Some(new_headers) = decision.headers {
                            headers = new_headers;
                        }
                        if let Some(new_body) = decision.body {
                            body = new_body;
                            request_trailers.clear();
                        }
                    }
                    crate::pause::PauseOutcome::Abort(_) => {
                        let abort_meta = ExchangeMeta {
                            id: exchange_id,
                            started_at,
                            started,
                            method: method.clone(),
                            url,
                            tls,
                            peer,
                            headers,
                            request_body: None,
                            request_body_len: body.len(),
                            request_trailers,
                        };
                        return respond_abort(
                            &mut stream,
                            &abort_meta,
                            config,
                            403,
                            b"Request aborted by breakpoint\n",
                        )
                        .await;
                    }
                    crate::pause::PauseOutcome::Timeout => {}
                }
            }
        }

        let request_body = if body.is_empty()
            || config.max_body_bytes == 0
            || body.len() > config.max_body_bytes
        {
            None
        } else {
            config.capture.put_body(&body)
        };
        meta = ExchangeMeta {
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

        fetched = match timeout(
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
                let _ =
                    respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}")).await;
                return Err(error);
            }
            Err(_) => {
                let _ = respond_error(&mut stream, 504, "HTK2 upstream timeout").await;
                return Err(anyhow!("upstream timed out"));
            }
        };
        response_host = host;
        response_tls = tls;
    }

    if response_tls {
        config
            .pool
            .h3()
            .observe_alt_svc(&response_host, port, &fetched.headers);
    }

    relay_response(stream, fetched, &method, &matched, &actions, &meta, config).await
}

/// RFC 9220: `CONNECT` with `:protocol=websocket`.
///
/// The client-facing stream is the WebSocket byte stream. The origin is
/// reached over an h3 extended CONNECT when Alt-Svc has a fresh entry, and
/// otherwise through the ordinary HTTP/1.1 upgrade (the same tunnel h1/h2
/// clients use). Rules match it as a `GET` upgrade; `mock` wins over
/// `mock_websocket`, and both answer the stream with `200` plus scripted DATA
/// without contacting an origin.
async fn handle_websocket(
    request: http::Request<()>,
    mut stream: RequestStream,
    peer: SocketAddr,
    config: &ProxyConfig,
) -> Result<()> {
    let started_at = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string();
    let started = Instant::now();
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
        return respond_error(
            &mut stream,
            400,
            "HTTP/3 WebSocket request has no :authority",
        )
        .await;
    };
    let (mut host, mut port) = split_host_port(&authority, if tls { 443 } else { 80 });
    if host.is_empty() {
        return respond_error(
            &mut stream,
            400,
            "HTTP/3 WebSocket request has an empty :authority",
        )
        .await;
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

    // RFC 8441/9220 replaces the GET upgrade: rules match it as one, and
    // request header edits, redirects and delays behave exactly like h2.
    let matched = config
        .rules
        .as_ref()
        .map(|store| store.matching_rules("GET", &host, &path))
        .unwrap_or_default();
    let actions = match apply_request_rules_for(
        &matched,
        true,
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

    let url = format_url(&host, port, tls, &path);
    let exchange_id = format!(
        "ex_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let meta = ExchangeMeta {
        id: exchange_id,
        started_at,
        started,
        method: "GET".to_string(),
        url,
        tls,
        peer,
        headers: headers.clone(),
        request_body: None,
        request_body_len: 0,
        request_trailers: Vec::new(),
    };

    // An HTTP mock on the same rule wins over its WebSocket mock, as on h1/h2.
    if let Some(mock) = actions.mock.clone() {
        return respond_mock(&mut stream, mock, &meta, config).await;
    }
    if let Some(mock) = actions.mock_websocket.clone() {
        return respond_websocket_mock(stream, mock, &matched, &actions, &meta, config).await;
    }

    // A fresh SVCB/Alt-Svc target means the origin speaks h3: open an extended
    // CONNECT directly. `Ok(None)` falls back to the h1 upgrade, as for ordinary
    // requests; errors after HEADERS are never retried.
    if tls && !rules_block_h3(&matched) {
        for target in config.pool.h3().targets(&host, port).await {
            let origin_tls = config.origin_tls()?;
            let attempt = config
                .pool
                .h3()
                .open_websocket(
                    &origin_tls,
                    H3WebSocketRequest {
                        host: &host,
                        port,
                        connect_host: &target.host,
                        connect_port: target.port,
                        connect_addresses: &target.addresses,
                        path: &path,
                        headers: &headers,
                        timeout: config.timeout,
                    },
                )
                .await;
            match attempt {
                Ok(Some(H3WebSocketResponse {
                    status,
                    headers: mut response_headers,
                    stream: mut upstream,
                })) => {
                    config
                        .pool
                        .h3()
                        .observe_alt_svc(&host, port, &response_headers);
                    if status != 200 {
                        // The origin refused the upgrade; relay its response as
                        // a normal h3 exchange. Ending our send side lets the
                        // origin finish its (possibly length-framed) body.
                        let _ = upstream.finish().await;
                        let fetched = Fetched {
                            status,
                            headers: response_headers,
                            body: Body::H3(Box::new(upstream)),
                            protocol: "h3",
                        };
                        return relay_response(
                            stream, fetched, "GET", &matched, &actions, &meta, config,
                        )
                        .await;
                    }
                    actions.apply_response_headers(&matched, &mut response_headers);
                    let response = websocket_accept_response(&response_headers);
                    stream
                        .send_response(response)
                        .await
                        .context("send h3 websocket response")?;
                    record_websocket_exchange(&meta, &response_headers, "h3", config);
                    return tunnel_websocket_h3(stream, upstream, &meta.id, config).await;
                }
                Ok(None) => {
                    config.pool.h3().evict_target(&host, port, &target);
                    debug!(url = %meta.url, "h3 target unavailable for websocket; trying the next path");
                }
                Err(error) => {
                    let _ =
                        respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}"))
                            .await;
                    return Err(error);
                }
            }
        }
    }

    let origin_tls = config.origin_tls()?;
    let upstream = match timeout(
        config.timeout,
        connect_negotiated(&host, port, tls, false, &origin_tls),
    )
    .await
    {
        Ok(Ok(Negotiated::H1(upstream))) => upstream,
        Ok(Ok(Negotiated::H2(_))) => {
            let _ = respond_error(&mut stream, 502, "websocket origin negotiated h2").await;
            return Err(anyhow!("websocket origin negotiated h2"));
        }
        Ok(Err(error)) => {
            let _ = respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}")).await;
            return Err(error);
        }
        Err(_) => {
            let _ = respond_error(&mut stream, 504, "HTK2 upstream timeout").await;
            return Err(anyhow!("websocket origin timed out"));
        }
    };
    let mut upstream = upstream;
    let handshake = websocket_handshake(&path, &host, port, tls, &headers);
    if let Err(error) = write_request(
        &mut upstream,
        handshake.as_bytes(),
        &[],
        &[],
        config.timeout,
    )
    .await
    {
        let _ = respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}")).await;
        return Err(error);
    }
    let (head, leftover) = match timeout(config.timeout, read_head(&mut upstream)).await {
        Ok(Ok(head)) => head,
        Ok(Err(error)) => {
            let _ = respond_error(&mut stream, 502, &format!("HTK2 upstream error: {error}")).await;
            return Err(error);
        }
        Err(_) => {
            let _ = respond_error(&mut stream, 504, "HTK2 upstream timeout").await;
            return Err(anyhow!("websocket origin timed out"));
        }
    };
    let (status, mut response_headers) = parse_status_line(&head)?;
    if status != 101 {
        // The origin refused the upgrade: relay its response like any request.
        let framing = response_framing("GET", status, &response_headers);
        let fetched = Fetched {
            status,
            headers: response_headers,
            body: Body::H1(H1Body::new(upstream, leftover, framing)),
            protocol: "http/1.1",
        };
        return relay_response(stream, fetched, "GET", &matched, &actions, &meta, config).await;
    }

    actions.apply_response_headers(&matched, &mut response_headers);
    let response = websocket_accept_response(&response_headers);
    stream
        .send_response(response)
        .await
        .context("send h3 websocket response")?;
    record_websocket_exchange(&meta, &response_headers, "http/1.1", config);
    tunnel_websocket_h1(stream, upstream, &meta.id, config, leftover).await
}

/// The downstream `200` for an accepted extended CONNECT. RFC 8441/9220 only
/// carries the negotiated subprotocol (and never `Sec-WebSocket-Accept`).
fn websocket_accept_response(headers: &[(String, String)]) -> http::Response<()> {
    let mut response = http::Response::builder().status(200);
    if let Some(protocol) = header(headers, "sec-websocket-protocol") {
        if let Ok(value) = HeaderValue::from_str(&protocol) {
            response = response.header("sec-websocket-protocol", value);
        }
    }
    response.body(()).expect("valid h3 websocket response")
}

/// Capture an accepted upgrade as a `101` exchange, exactly like the h1/h2
/// paths, so the Frames tab treats it as a WebSocket.
fn record_websocket_exchange(
    meta: &ExchangeMeta,
    headers: &[(String, String)],
    protocol: &'static str,
    config: &ProxyConfig,
) {
    record_exchange(
        meta,
        RecordedResponse {
            status: 101,
            headers,
            body_bytes: 0,
            body: None,
            trailers: &[],
            protocol,
        },
        config,
    );
}

/// Answer an RFC 9220 WebSocket CONNECT locally: `200` on the stream, then the
/// rule's frames as DATA. Captured with status 101 and an `upgrade` header so
/// the UI treats it exactly like a tunnelled WebSocket.
async fn respond_websocket_mock(
    mut stream: RequestStream,
    mock: MockWebSocket,
    matched: &[Rule],
    actions: &RuleActions,
    meta: &ExchangeMeta,
    config: &ProxyConfig,
) -> Result<()> {
    let mut headers = vec![("upgrade".to_string(), "websocket".to_string())];
    if let Some(subprotocol) = &mock.subprotocol {
        headers.push(("sec-websocket-protocol".to_string(), subprotocol.clone()));
    }
    actions.apply_response_headers(matched, &mut headers);
    set_or_replace_header(&mut headers, "upgrade", "websocket");

    let mut wire = Vec::new();
    for frame in &mock.frames {
        if let Some((opcode, payload)) = frame.encode()? {
            wire.extend_from_slice(&encode_server_websocket_frame(opcode, &payload));
        }
    }
    if mock.close_after {
        wire.extend_from_slice(&encode_server_websocket_frame(0x8, &1000u16.to_be_bytes()));
    }

    stream
        .send_response(websocket_accept_response(&headers))
        .await
        .context("send h3 websocket mock response")?;
    if !wire.is_empty() {
        stream
            .send_data(Bytes::from(wire.clone()))
            .await
            .context("send h3 websocket mock frames")?;
    }

    // Reuse the tunnel parser so mock frames are stored exactly like real ones.
    let observer = FrameObserver::with_limits(config.capture.frame_limits());
    let mut parser = observer.parser(false);
    let mut frames: Vec<CapturedFrame> = Vec::new();
    parser.push(&wire, &mut frames);
    record_websocket_exchange(meta, &headers, "mock", config);
    if !frames.is_empty() {
        config.capture.record_frames(&meta.id, &mut frames);
    }

    if mock.close_after {
        stream.finish().await.context("finish h3 mock websocket")?;
        return Ok(());
    }

    // Keep the stream open, discarding client frames until the peer ends it.
    let (send, mut recv) = stream.split();
    loop {
        match timeout(Duration::from_millis(500), recv.recv_data()).await {
            Err(_) => continue,
            Ok(Ok(None)) => break,
            Ok(Err(error)) => return Err(error).context("read h3 websocket frame"),
            Ok(Ok(Some(_))) => {}
        }
    }
    let mut send = send;
    send.finish().await.context("finish h3 mock websocket")?;
    Ok(())
}

/// One readable side of a WebSocket tunnel: the client's h3 request stream, an
/// h3 origin's response stream, or a plain h1 origin connection.
enum WsRead {
    ClientH3(h3::server::RequestStream<h3_quinn::RecvStream, Bytes>),
    UpstreamH3(h3::client::RequestStream<h3_quinn::RecvStream, Bytes>),
    H1 {
        read: tokio::io::ReadHalf<Upstream>,
        buffer: Vec<u8>,
    },
}

impl WsRead {
    async fn next(&mut self) -> Result<Option<Bytes>> {
        match self {
            WsRead::ClientH3(stream) => Ok(stream
                .recv_data()
                .await
                .context("read h3 websocket frame")?
                .map(|mut chunk| {
                    let length = chunk.remaining();
                    chunk.copy_to_bytes(length)
                })),
            WsRead::UpstreamH3(stream) => Ok(stream
                .recv_data()
                .await
                .context("read h3 websocket frame")?
                .map(|mut chunk| {
                    let length = chunk.remaining();
                    chunk.copy_to_bytes(length)
                })),
            // A TLS peer that closes without `close_notify` surfaces as an
            // error, exactly like the h1 tunnel; both mean the stream ended.
            WsRead::H1 { read, buffer } => match read.read(buffer).await {
                Ok(0) | Err(_) => Ok(None),
                Ok(read) => Ok(Some(Bytes::copy_from_slice(&buffer[..read]))),
            },
        }
    }
}

/// One writable side of a WebSocket tunnel.
enum WsWrite {
    ClientH3(h3::server::RequestStream<h3_quinn::SendStream<Bytes>, Bytes>),
    UpstreamH3(h3::client::RequestStream<h3_quinn::SendStream<Bytes>, Bytes>),
    H1(tokio::io::WriteHalf<Upstream>),
}

impl WsWrite {
    async fn send(&mut self, data: Bytes) -> Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        match self {
            WsWrite::ClientH3(stream) => stream
                .send_data(data)
                .await
                .context("send h3 websocket frame"),
            WsWrite::UpstreamH3(stream) => stream
                .send_data(data)
                .await
                .context("send h3 websocket frame"),
            WsWrite::H1(write) => write
                .write_all(&data)
                .await
                .context("send h1 websocket frame"),
        }
    }

    async fn finish(&mut self) -> Result<()> {
        match self {
            WsWrite::ClientH3(stream) => stream.finish().await.context("finish h3 websocket"),
            WsWrite::UpstreamH3(stream) => stream.finish().await.context("finish h3 websocket"),
            WsWrite::H1(write) => write.shutdown().await.context("close h1 websocket"),
        }
    }
}

/// Relay both directions of a WebSocket while observing frames. Flushes frames
/// about twice a second so the UI can show them before the socket closes.
#[allow(clippy::too_many_arguments)] // relay + observer + capture + injection plumbing
async fn pump_websocket(
    mut from: WsRead,
    mut to: WsWrite,
    client_to_server: bool,
    exchange_id: &str,
    config: &ProxyConfig,
    observer: &FrameObserver,
    initial: Vec<u8>,
    mut injections: tokio::sync::mpsc::Receiver<crate::ws_tunnel::Injection>,
) -> Result<u64> {
    let mut parser = observer.parser(client_to_server);
    let mut pending: Vec<CapturedFrame> = Vec::new();
    let mut total = 0u64;
    let mut injections_open = true;

    // Bytes that arrived with the h1 101 head were not sent yet.
    if !initial.is_empty() {
        to.send(Bytes::from(initial.clone())).await?;
        parser.push(&initial, &mut pending);
    }

    loop {
        tokio::select! {
            biased;
            // A frame written while a relayed frame is half-read would corrupt
            // the stream, so injections wait in the bounded channel instead.
            request = injections.recv(), if injections_open && !parser.is_mid_frame() => {
                match request {
                    Some(request) => {
                        deliver_injection(
                            &mut to,
                            request,
                            &mut parser,
                            exchange_id,
                            config,
                            &mut pending,
                        )
                        .await?;
                    }
                    None => injections_open = false,
                }
            }
            result = timeout(Duration::from_millis(500), from.next()) => {
                match result {
                    Err(_) => flush_frames(config, exchange_id, &mut pending),
                    Ok(Ok(None)) => break,
                    Ok(Err(error)) => return Err(error),
                    Ok(Ok(Some(data))) => {
                        total += data.len() as u64;
                        to.send(data.clone()).await?;
                        parser.push(&data, &mut pending);
                        if pending.len() >= 200 {
                            flush_frames(config, exchange_id, &mut pending);
                        }
                    }
                }
            }
        }
    }

    flush_frames(config, exchange_id, &mut pending);
    let _ = to.finish().await;
    Ok(total)
}

/// Write one injected frame through the tunnel's `WsWrite`, then capture it.
async fn deliver_injection(
    to: &mut WsWrite,
    request: crate::ws_tunnel::Injection,
    parser: &mut crate::ws::FrameParser,
    exchange_id: &str,
    config: &ProxyConfig,
    pending: &mut Vec<CapturedFrame>,
) -> Result<()> {
    use crate::ws_tunnel::InjectionReply;
    if let Err(error) = to.send(Bytes::from(request.wire.clone())).await {
        let _ = request.reply.send(InjectionReply::Failed);
        return Err(error);
    }
    let frame_count = request.frame_count;
    let frames = crate::ws_tunnel::record_injection_frames(
        parser,
        &request.wire,
        &config.capture,
        exchange_id,
        pending,
    );
    let reply = if frame_count > 1 {
        InjectionReply::CapturedMessage(frames)
    } else {
        InjectionReply::Captured(frames.into_iter().last())
    };
    let _ = request.reply.send(reply);
    Ok(())
}

async fn tunnel_websocket_h1(
    stream: RequestStream,
    upstream: Upstream,
    exchange_id: &str,
    config: &ProxyConfig,
    initial_server_bytes: Vec<u8>,
) -> Result<()> {
    let (client_send, client_recv) = stream.split();
    let (upstream_read, upstream_write) = tokio::io::split(upstream);
    let observer = FrameObserver::with_limits(config.capture.frame_limits());
    // The origin here is an h1 WebSocket server, so injected client frames must
    // be masked on the origin hop.
    let (_tunnel, to_upstream_rx, to_client_rx) =
        config.capture.ws_tunnels().register(exchange_id, true);

    let to_upstream = pump_websocket(
        WsRead::ClientH3(client_recv),
        WsWrite::H1(upstream_write),
        true,
        exchange_id,
        config,
        &observer,
        Vec::new(),
        to_upstream_rx,
    );
    let to_client = pump_websocket(
        WsRead::H1 {
            read: upstream_read,
            buffer: vec![0u8; 16 * 1024],
        },
        WsWrite::ClientH3(client_send),
        false,
        exchange_id,
        config,
        &observer,
        initial_server_bytes,
        to_client_rx,
    );

    // Wait for both halves: a client FIN half-closes the origin, the origin
    // then sends its close frame and FIN, and both pumps end. This mirrors the
    // h1 tunnel and lets a close frame cross before the exchange ends.
    let (sent, received) = tokio::join!(to_upstream, to_client);
    sent?;
    received?;
    Ok(())
}

async fn tunnel_websocket_h3(
    stream: RequestStream,
    upstream: crate::h3_upstream::H3Stream,
    exchange_id: &str,
    config: &ProxyConfig,
) -> Result<()> {
    let (client_send, client_recv) = stream.split();
    let (upstream_send, upstream_recv) = upstream.split();
    let observer = FrameObserver::with_limits(config.capture.frame_limits());
    // RFC 9220 DATA streams carry unmasked WebSocket frames, so an h3 origin
    // takes injected client frames unmasked.
    let (_tunnel, to_upstream_rx, to_client_rx) =
        config.capture.ws_tunnels().register(exchange_id, false);

    let to_upstream = pump_websocket(
        WsRead::ClientH3(client_recv),
        WsWrite::UpstreamH3(upstream_send),
        true,
        exchange_id,
        config,
        &observer,
        Vec::new(),
        to_upstream_rx,
    );
    let to_client = pump_websocket(
        WsRead::UpstreamH3(upstream_recv),
        WsWrite::ClientH3(client_send),
        false,
        exchange_id,
        config,
        &observer,
        Vec::new(),
        to_client_rx,
    );

    // Both h3 streams half-close independently, so wait for both directions.
    let (sent, received) = tokio::join!(to_upstream, to_client);
    sent?;
    received?;
    Ok(())
}

fn flush_frames(config: &ProxyConfig, exchange_id: &str, frames: &mut Vec<CapturedFrame>) {
    if !frames.is_empty() {
        config.capture.record_frames(exchange_id, frames);
        frames.clear();
    }
}

/// Read the request trailer HEADERS block after the DATA stream.
async fn read_request_trailers(stream: &mut RequestStream) -> Result<Vec<(String, String)>> {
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
    Ok(trailers)
}

/// Read the whole request body and its trailers; the buffered fallback for
/// rule/mock cases that need the body in hand.
async fn read_request_body(stream: &mut RequestStream) -> Result<(Vec<u8>, Vec<(String, String)>)> {
    let mut body = Vec::new();
    loop {
        let Some(mut chunk) = stream.recv_data().await.context("read h3 request body")? else {
            break;
        };
        let length = chunk.remaining();
        body.extend_from_slice(&chunk.copy_to_bytes(length));
    }
    let trailers = read_request_trailers(stream).await?;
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
    let mut sse = crate::proxy::sse_capture(config, &meta.id, &response_headers);

    let framing = response_framing(method, status, &response_headers);
    let empty = framing == Framing::Empty;
    let pause_rule = actions
        .pause_response
        .clone()
        .filter(|_| config.pause.is_some());
    let buffering = (actions.has_response_override() || pause_rule.is_some())
        && !matches!(framing, Framing::Length(length) if length > MAX_OVERRIDE_BODY);
    if (actions.has_response_override() || pause_rule.is_some()) && !buffering {
        if actions.has_response_override() {
            warn!(url = %meta.url, "response too large for a rule override; relaying normally");
        }
        if pause_rule.is_some() {
            warn!(url = %meta.url, "response too large for a breakpoint; continuing without pausing");
        }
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
            // The response continues now: emit events from the buffered prefix,
            // then stream the rest through the parser as it is relayed.
            if let Some(sse) = sse.as_mut() {
                sse.push(&buffered);
            }
            send_data(&mut stream, buffered).await?;
            loop {
                let chunk = timeout(config.timeout, body.next_chunk())
                    .await
                    .map_err(|_| anyhow!("upstream body timed out"))??;
                let Some(chunk) = chunk else {
                    break;
                };
                body_bytes += chunk.len();
                if let Some(sse) = sse.as_mut() {
                    sse.push(&chunk);
                }
                send_data(&mut stream, chunk).await?;
            }
            let trailers = body.take_trailers().await?;
            send_trailers(&mut stream, &trailers).await?;
            (body_bytes, captured, trailers)
        } else {
            let RewrittenBody {
                body: mut new_body,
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

            // A response breakpoint shows the rewritten head/body and may edit
            // the status, headers or body (or abort with a 502).
            if let (Some(rule_name), Some(pause)) = (pause_rule.as_deref(), config.pause.as_ref()) {
                let outcome =
                    pause_response(pause, rule_name, meta, status, &response_headers, &new_body)
                        .await;
                match outcome {
                    crate::pause::PauseOutcome::Continue(decision) => {
                        let replace =
                            is_multipart(header(&response_headers, "content-type").as_deref())
                                && decision.headers.as_ref().is_none_or(|headers| {
                                    header(headers, "content-type").is_none()
                                });
                        apply_response_decision(
                            decision,
                            &mut status,
                            &mut response_headers,
                            &mut new_body,
                            &mut replaced_body,
                            replace,
                        );
                    }
                    crate::pause::PauseOutcome::Abort(_) => {
                        return respond_abort(
                            &mut stream,
                            meta,
                            config,
                            502,
                            b"Response aborted by breakpoint\n",
                        )
                        .await;
                    }
                    crate::pause::PauseOutcome::Timeout => {}
                }
            }

            let no_body = method.eq_ignore_ascii_case("HEAD")
                || status == 204
                || status == 304
                || (100..200).contains(&status);
            send_head(&mut stream, status, &response_headers).await?;
            let body_bytes = if no_body {
                0
            } else {
                let length = new_body.len();
                // Buffered SSE is not live while the pause is open; emit the
                // final body once as the response continues.
                if let Some(sse) = sse.as_mut() {
                    sse.push(&new_body);
                }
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
                if let Some(sse) = sse.as_mut() {
                    sse.push(&chunk);
                }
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

    if let Some(sse) = sse.as_mut() {
        sse.finish();
    }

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

/// Answer a paused exchange that the client aborted: request aborts use 403,
/// response aborts 502. The exchange is recorded as `protocol=aborted`.
async fn respond_abort(
    stream: &mut RequestStream,
    meta: &ExchangeMeta,
    config: &ProxyConfig,
    status: u16,
    message: &[u8],
) -> Result<()> {
    let headers = vec![
        (
            "content-type".to_string(),
            "text/plain; charset=utf-8".to_string(),
        ),
        ("content-length".to_string(), message.len().to_string()),
    ];
    send_head(stream, status, &headers).await?;
    if !message.is_empty() {
        send_data(stream, message.to_vec()).await?;
    }
    send_trailers(stream, &[]).await?;
    record_exchange(
        meta,
        RecordedResponse {
            status,
            headers: &headers,
            body_bytes: message.len(),
            body: None,
            trailers: &[],
            protocol: "aborted",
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
