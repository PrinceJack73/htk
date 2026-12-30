//! HTTP/2 on the client-facing side of the MITM tunnel.
//!
//! Browsers negotiate `h2` with the proxy for HTTPS. Each h2 stream becomes one
//! captured exchange: the request is translated to the upstream protocol (h1
//! or h2, whichever the origin prefers) and the response is relayed back as
//! HEADERS + DATA frames. RFC 8441 extended CONNECT carries WebSocket upgrades
//! (and WebSocket rule mocks) over the same connection.

use std::{
    net::SocketAddr,
    sync::Arc as StdArc,
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context, Result};
use bytes::{Buf, Bytes};
use h2::{server::SendResponse, RecvStream, SendStream};
use http::{HeaderName, HeaderValue};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};
use tracing::{debug, warn};

use super::*;
use crate::{
    h2_upstream, h3_upstream,
    rules::{MockWebSocket, Rule, RuleActions},
    upstream::UpstreamKey,
    ws::{CapturedFrame, FrameObserver},
};

/// Hop-by-hop headers that cannot appear in an HTTP/2 response.
const RESPONSE_SKIP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
];

pub(super) async fn serve<S>(
    stream: S,
    peer: SocketAddr,
    config: StdArc<ProxyConfig>,
    tunnel_host: (String, u16),
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut builder = h2::server::Builder::new();
    // Advertise RFC 8441 so browsers keep WebSockets on the h2 connection.
    builder.enable_connect_protocol();
    builder.initial_window_size(1024 * 1024);
    builder.initial_connection_window_size(4 * 1024 * 1024);
    let mut connection = builder
        .handshake(stream)
        .await
        .context("h2 client handshake")?;

    while let Some(result) = connection.accept().await {
        let (request, respond) = match result {
            Ok(pair) => pair,
            Err(error) => {
                // Always fatal to the connection, and reported again by every
                // further call: carrying on would spin a CPU core forever.
                debug!(%error, "h2 client connection failed");
                break;
            }
        };
        let config = StdArc::clone(&config);
        let host = tunnel_host.clone();
        // Each stream is handled separately so the connection keeps being
        // driven (flow control, new streams) while a response streams.
        tokio::spawn(async move {
            if let Err(error) = handle_stream(request, respond, &host, peer, &config).await {
                warn!(%error, "h2 client exchange failed");
            }
        });
    }
    Ok(())
}

async fn handle_stream(
    request: http::Request<RecvStream>,
    mut respond: SendResponse<Bytes>,
    tunnel_host: &(String, u16),
    peer: SocketAddr,
    config: &ProxyConfig,
) -> Result<()> {
    let started_at = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string();
    let started = Instant::now();
    let method = request.method().as_str().to_string();
    debug!(
        method = %method,
        uri = %request.uri(),
        protocol = ?request.extensions().get::<h2::ext::Protocol>(),
        "h2 client request"
    );

    if method.eq_ignore_ascii_case("CONNECT") {
        let protocol = request
            .extensions()
            .get::<h2::ext::Protocol>()
            .map(|protocol| protocol.as_str());
        if protocol != Some("websocket") {
            reject(&mut respond, 501);
            return Ok(());
        }
        return handle_websocket(request, respond, tunnel_host, peer, config).await;
    }

    let mut path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .filter(|path| path.starts_with('/'))
        .unwrap_or_else(|| "/".to_string());
    let (mut host, mut port) = match request.uri().authority() {
        Some(authority) => split_host_port(authority.as_str(), 443),
        None => (tunnel_host.0.clone(), tunnel_host.1),
    };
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

    let mut incoming = request.into_body();

    let matched = config
        .rules
        .as_ref()
        .map(|store| store.matching_rules(&method, &host, &path))
        .unwrap_or_default();
    let needs_buffer = request_body_needs_buffer(&matched, false);

    // Peek at the first DATA frame: a bodyless request keeps the buffered path
    // (and its connection-retry semantics), while any body streams upstream as
    // it arrives. The held frame stays under h2's per-stream window.
    let mut first_chunk = None;
    if !needs_buffer {
        match incoming.data().await {
            Some(Ok(chunk)) => first_chunk = Some(chunk.to_vec()),
            Some(Err(error)) => return Err(error).context("read h2 request body"),
            None => {}
        }
    }

    let exchange_id = format!(
        "ex_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    );
    let meta: ExchangeMeta;
    let actions: RuleActions;
    let fetched: Fetched;

    if let Some(first) = first_chunk.take() {
        let mut tls = true;
        let applied = crate::rules::apply_request_rules(
            &matched,
            &mut host,
            &mut port,
            &mut tls,
            &mut path,
            &mut headers,
        )?;
        if !applied.delay.is_zero() {
            tokio::time::sleep(applied.delay).await;
        }
        actions = applied;

        let url = format_url(&host, port, tls, &path);
        let content_length =
            header(&headers, "content-length").and_then(|value| value.trim().parse::<usize>().ok());
        // h2 allows trailers after a Content-Length body; h1 cannot express
        // both. When the whole body arrived in the peeked frame with
        // END_STREAM no trailers can follow, so Content-Length is safe;
        // otherwise the h1 upstream is re-framed as chunked and the trailers
        // reach the origin. h2 upstreams keep the declared length either way.
        let framing = match content_length {
            Some(length) if length > 0 => {
                if first.len() >= length && incoming.is_end_stream() {
                    StreamingFraming::length(length)
                } else {
                    StreamingFraming::length_with_trailers(length)
                }
            }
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
                reject(&mut respond, 502);
                return Err(error);
            }
        };

        let mut tee = BodyTee::new(config.max_body_bytes);
        if let Err(error) = sink.send(&first, config.timeout).await {
            reject(&mut respond, 502);
            return Err(error);
        }
        tee.push(&first);
        incoming
            .flow_control()
            .release_capacity(first.len())
            .context("release h2 request capacity")?;

        let request_trailers =
            match stream_h2_body(&mut incoming, &mut sink, &mut tee, config.timeout).await {
                Ok(trailers) => trailers,
                Err(error) => {
                    reject(&mut respond, 502);
                    return Err(error);
                }
            };
        let request_body_len = tee.total();
        let request_body = capture_streamed_body(tee, config);
        let pending = match sink.finish(&request_trailers, config.timeout).await {
            Ok(pending) => pending,
            Err(error) => {
                reject(&mut respond, 502);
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
    } else {
        let mut body = Vec::new();
        while let Some(chunk) = incoming
            .data()
            .await
            .transpose()
            .context("read h2 request body")?
        {
            body.extend_from_slice(&chunk);
            incoming
                .flow_control()
                .release_capacity(chunk.len())
                .context("release h2 request capacity")?;
        }
        let mut request_trailers: Vec<(String, String)> = incoming
            .trailers()
            .await
            .context("read h2 request trailers")?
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

        let mut tls = true;
        let applied = crate::rules::apply_request_rules(
            &matched,
            &mut host,
            &mut port,
            &mut tls,
            &mut path,
            &mut headers,
        )?;
        if !applied.delay.is_zero() {
            tokio::time::sleep(applied.delay).await;
        }
        actions = applied;

        // Request-body rewrites replace the bytes read above, before capture and
        // before anything goes upstream.
        if let Some(replacement) = &actions.request_body_bytes {
            crate::rules::apply_request_body_rewrite(
                &mut headers,
                &mut body,
                &mut request_trailers,
                replacement,
            );
        }

        let url = format_url(&host, port, tls, &path);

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
                        let meta = ExchangeMeta {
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
                        record_exchange(
                            &meta,
                            RecordedResponse {
                                status: 403,
                                headers: &[],
                                body_bytes: 0,
                                body: None,
                                trailers: &[],
                                protocol: "aborted",
                            },
                            config,
                        );
                        reject(&mut respond, 403);
                        return Ok(());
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
            respond_mock_h2(&mut respond, mock, &meta, config).await?;
            return Ok(());
        }

        fetched = match tokio::time::timeout(
            config.timeout,
            fetch(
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
                reject(&mut respond, 502);
                return Err(error);
            }
            Err(_) => {
                reject(&mut respond, 504);
                return Err(anyhow!("upstream timed out"));
            }
        };
    }

    let mut fetched = fetched;
    let original_content_type = header(&fetched.headers, "content-type");
    actions.apply_response_headers(&matched, &mut fetched.headers);
    let empty = response_framing(&method, fetched.status, &fetched.headers) == Framing::Empty;
    let protocol = fetched.protocol;
    let mut status = fetched.status;
    let mut response_headers = fetched.headers;
    let mut body = fetched.body;
    let mut replaced_body = false;
    let mut sse = super::sse_capture(config, &meta.id, &response_headers);

    let framing = response_framing(&method, status, &response_headers);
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

    let (body_bytes, captured, trailers) = if buffering {
        // Read every DATA frame before sending HEADERS: an h2 response cannot
        // revise Content-Length after the head is out.
        let mut buffered = Vec::new();
        while buffered.len() <= MAX_OVERRIDE_BODY {
            let chunk = tokio::time::timeout(config.timeout, body.next_chunk())
                .await
                .map_err(|_| anyhow!("upstream body timed out"))??;
            let Some(chunk) = chunk else {
                break;
            };
            buffered.extend_from_slice(&chunk);
        }

        if buffered.len() > MAX_OVERRIDE_BODY {
            warn!(url = %meta.url, "response body exceeds the override cap; streaming it untouched");
            let mut send = respond.send_response(h2_response(status, &response_headers), false)?;
            let mut captured = buffered.clone();
            captured.truncate(config.max_body_bytes);
            let mut body_bytes = buffered.len();
            // The response continues now, so events in the buffered prefix can
            // be emitted; the rest streams through the parser below.
            if let Some(sse) = sse.as_mut() {
                sse.push(&buffered);
            }
            send_chunk(&mut send, Bytes::from(buffered)).await?;
            loop {
                let chunk = tokio::time::timeout(config.timeout, body.next_chunk())
                    .await
                    .map_err(|_| anyhow!("upstream body timed out"))??;
                let Some(chunk) = chunk else {
                    break;
                };
                body_bytes += chunk.len();
                if let Some(sse) = sse.as_mut() {
                    sse.push(&chunk);
                }
                send_chunk(&mut send, Bytes::from(chunk)).await?;
            }
            let trailers = body.take_trailers().await?;
            send_trailers(&mut send, &trailers)?;
            (body_bytes, captured, trailers)
        } else {
            let RewrittenBody {
                body: mut new_body,
                replaced,
            } = rewrite_response_for_rules(
                &mut status,
                &mut response_headers,
                buffered,
                &actions,
                replace_multipart_content_type(
                    original_content_type.as_deref(),
                    actions.response_content_type_override,
                ),
            );
            replaced_body = replaced;
            // Drain trailers before deciding: the whole body is in hand.
            let trailers = body.take_trailers().await?;

            if let (Some(rule_name), Some(pause)) = (pause_rule.as_deref(), config.pause.as_ref()) {
                let outcome = pause_response(
                    pause,
                    rule_name,
                    &meta,
                    status,
                    &response_headers,
                    &new_body,
                )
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
                        record_exchange(
                            &meta,
                            RecordedResponse {
                                status: 502,
                                headers: &[],
                                body_bytes: 0,
                                body: None,
                                trailers: &[],
                                protocol: "aborted",
                            },
                            config,
                        );
                        reject(&mut respond, 502);
                        return Ok(());
                    }
                    crate::pause::PauseOutcome::Timeout => {}
                }
            }

            let no_body_status = status == 204 || status == 304 || (100..200).contains(&status);
            let head_only = method.eq_ignore_ascii_case("HEAD");
            let end = new_body.is_empty() || head_only || no_body_status;
            let mut send = respond.send_response(h2_response(status, &response_headers), end)?;
            if !end {
                send_chunk(&mut send, Bytes::from(new_body.clone())).await?;
                send.send_data(Bytes::new(), true)?;
            }
            // A Content-Length response cannot carry trailers; capture them only.
            let body_bytes = if head_only || no_body_status {
                0
            } else {
                new_body.len()
            };
            // Buffered SSE is deliberately not live while a pause/override is
            // open; the final body is parsed once as the response continues.
            if !head_only && !no_body_status {
                if let Some(sse) = sse.as_mut() {
                    sse.push(&new_body);
                }
            }
            let captured = if head_only || no_body_status {
                Vec::new()
            } else {
                new_body
            };
            (body_bytes, captured, trailers)
        }
    } else {
        if empty {
            if let Some(new_status) = actions.response_status {
                status = new_status;
            }
        }
        let mut send = respond.send_response(h2_response(status, &response_headers), empty)?;
        let mut captured = Vec::new();
        let mut overflow = false;
        let mut body_bytes = 0usize;
        let mut trailers = Vec::new();
        if !empty {
            loop {
                let chunk = tokio::time::timeout(config.timeout, body.next_chunk())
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
                send_chunk(&mut send, Bytes::from(chunk)).await?;
            }
            trailers = body.take_trailers().await?;
            send_trailers(&mut send, &trailers)?;
        }
        (body_bytes, captured, trailers)
    };

    if let Some(upstream) = body.into_reusable() {
        config.pool.put(
            UpstreamKey {
                tls: true,
                host: host.clone(),
                port,
            },
            upstream,
        );
    }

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
        &meta,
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

/// RFC 8441: a CONNECT stream with `:protocol=websocket`. The upstream is
/// always HTTP/1.1 (the existing WebSocket implementation), and DATA frames
/// carry the raw WebSocket bytes in both directions.
///
/// Rules are matched as a `GET` upgrade: delay, request header set/remove and
/// the last redirect retarget the upstream `wss` connection, response header
/// actions edit the origin's 101 before capture, and `mock_websocket` answers
/// the stream with 200 plus scripted DATA frames without contacting an origin.
/// An HTTP `mock` on the same rule wins over `mock_websocket`.
async fn handle_websocket(
    request: http::Request<RecvStream>,
    mut respond: SendResponse<Bytes>,
    tunnel_host: &(String, u16),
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
    let (mut host, mut port) = match request.uri().authority() {
        Some(authority) => split_host_port(authority.as_str(), 443),
        None => (tunnel_host.0.clone(), tunnel_host.1),
    };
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
    let mut tls = true;

    // The extended CONNECT method is CONNECT, but rules match it as a GET
    // upgrade. Delay, request headers, redirects and mocks all apply; the
    // first HTTP mock short-circuits, then the first WebSocket mock.
    let matched = config
        .rules
        .as_ref()
        .map(|store| store.matching_rules("GET", &host, &path))
        .unwrap_or_default();
    let actions = match crate::rules::apply_request_rules_for(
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
            reject(&mut respond, 502);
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

    // An HTTP mock on the same rule wins over its WebSocket mock.
    if let Some(mock) = actions.mock.clone() {
        respond_mock_h2(&mut respond, mock, &meta, config).await?;
        return Ok(());
    }
    if let Some(mock) = actions.mock_websocket.clone() {
        return respond_websocket_mock_h2(
            request.into_body(),
            &mut respond,
            mock,
            &matched,
            &actions,
            &meta,
            config,
        )
        .await;
    }

    let origin_tls = config.origin_tls()?;
    let upstream = match connect_negotiated(&host, port, tls, false, &origin_tls).await {
        Ok(Negotiated::H1(upstream)) => upstream,
        Ok(Negotiated::H2(_)) => {
            reject(&mut respond, 502);
            return Err(anyhow!("websocket origin negotiated h2"));
        }
        Err(error) => {
            reject(&mut respond, 502);
            return Err(error);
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
        reject(&mut respond, 502);
        return Err(error);
    }
    let (head, leftover) = match timeout(config.timeout, read_head(&mut upstream)).await {
        Ok(Ok(head)) => head,
        Ok(Err(error)) => {
            reject(&mut respond, 502);
            return Err(error);
        }
        Err(_) => {
            reject(&mut respond, 504);
            return Err(anyhow!("websocket origin timed out"));
        }
    };
    let (status, mut response_headers) = parse_status_line(&head)?;
    actions.apply_response_headers(&matched, &mut response_headers);

    if status != 101 {
        // The origin refused the upgrade: relay its response like any request.
        let framing = response_framing("GET", status, &response_headers);
        let empty = framing == Framing::Empty;
        let mut send = respond.send_response(h2_response(status, &response_headers), empty)?;
        let mut body = H1Body::new(upstream, leftover, framing);
        let mut captured = Vec::new();
        let mut body_bytes = 0usize;
        if !empty {
            loop {
                let chunk = timeout(config.timeout, body.next_chunk())
                    .await
                    .map_err(|_| anyhow!("websocket refusal timed out"))??;
                let Some(chunk) = chunk else {
                    break;
                };
                body_bytes += chunk.len();
                if config.max_body_bytes > 0
                    && captured.len() + chunk.len() <= config.max_body_bytes
                {
                    captured.extend_from_slice(&chunk);
                }
                send_chunk(&mut send, Bytes::from(chunk)).await?;
            }
            send.send_data(Bytes::new(), true)?;
        }
        record_exchange(
            &meta,
            RecordedResponse {
                status,
                headers: &response_headers,
                body_bytes,
                body: None,
                trailers: &[],
                protocol: "http/1.1",
            },
            config,
        );
        return Ok(());
    }

    let mut response = http::Response::builder().status(200);
    if let Some(protocol) = header(&response_headers, "sec-websocket-protocol") {
        if let Ok(value) = HeaderValue::from_str(&protocol) {
            response = response.header("sec-websocket-protocol", value);
        }
    }
    let mut send = respond.send_response(response.body(()).expect("response"), false)?;
    record_exchange(
        &meta,
        RecordedResponse {
            status,
            headers: &response_headers,
            body_bytes: 0,
            body: None,
            trailers: &[],
            protocol: "http/1.1",
        },
        config,
    );

    let client_body = request.into_body();
    tunnel_websocket(client_body, &mut send, upstream, &meta.id, config, leftover).await?;
    let _ = send.send_data(Bytes::new(), true);
    Ok(())
}

async fn tunnel_websocket(
    mut client_body: RecvStream,
    send: &mut SendStream<Bytes>,
    upstream: Upstream,
    exchange_id: &str,
    config: &ProxyConfig,
    initial_server_bytes: Vec<u8>,
) -> Result<()> {
    let (mut upstream_read, mut upstream_write) = tokio::io::split(upstream);
    // One sequence and one payload allowance per exchange, shared by both
    // directions.
    let observer = FrameObserver::with_limits(config.capture.frame_limits());
    // The origin is always an h1 WebSocket server here, so client frames
    // injected toward it must be masked even though the client faces the proxy
    // over DATA.
    let (_tunnel, to_upstream_rx, to_client_rx) =
        config.capture.ws_tunnels().register(exchange_id, true);

    let to_upstream = client_to_upstream(
        &mut client_body,
        &mut upstream_write,
        exchange_id,
        config,
        &observer,
        to_upstream_rx,
    );
    let to_client = upstream_to_client(
        &mut upstream_read,
        send,
        exchange_id,
        config,
        &observer,
        initial_server_bytes,
        to_client_rx,
    );

    // Either side ending closes the tunnel; the other half is dropped.
    tokio::select! {
        result = to_upstream => result?,
        result = to_client => result?,
    }
    Ok(())
}

async fn client_to_upstream<W>(
    body: &mut RecvStream,
    upstream: &mut W,
    exchange_id: &str,
    config: &ProxyConfig,
    observer: &FrameObserver,
    mut injections: tokio::sync::mpsc::Receiver<crate::ws_tunnel::Injection>,
) -> Result<()>
where
    W: AsyncWrite + Unpin,
{
    let mut parser = observer.parser(true);
    let mut pending: Vec<CapturedFrame> = Vec::new();
    let mut injections_open = true;
    loop {
        tokio::select! {
            biased;
            // Never write into the middle of a relayed frame; the bounded
            // channel applies backpressure while one is incomplete.
            request = injections.recv(), if injections_open && !parser.is_mid_frame() => {
                match request {
                    Some(request) => {
                        super::deliver_injection(
                            upstream,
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
            read = timeout(Duration::from_millis(500), body.data()) => {
                match read {
                    Err(_) => flush_frames(config, exchange_id, &mut pending),
                    Ok(None) => break,
                    Ok(Some(Err(error))) => return Err(error).context("read h2 websocket frame"),
                    Ok(Some(Ok(chunk))) => {
                        upstream.write_all(&chunk).await?;
                        body.flow_control()
                            .release_capacity(chunk.len())
                            .context("release h2 websocket capacity")?;
                        parser.push(&chunk, &mut pending);
                        if pending.len() >= 200 {
                            flush_frames(config, exchange_id, &mut pending);
                        }
                    }
                }
            }
        }
    }
    flush_frames(config, exchange_id, &mut pending);
    let _ = upstream.shutdown().await;
    Ok(())
}

async fn upstream_to_client<R>(
    upstream: &mut R,
    send: &mut SendStream<Bytes>,
    exchange_id: &str,
    config: &ProxyConfig,
    observer: &FrameObserver,
    initial: Vec<u8>,
    mut injections: tokio::sync::mpsc::Receiver<crate::ws_tunnel::Injection>,
) -> Result<()>
where
    R: AsyncRead + Unpin,
{
    let mut parser = observer.parser(false);
    let mut pending: Vec<CapturedFrame> = Vec::new();
    let mut buffer = vec![0u8; 16 * 1024];
    let mut injections_open = true;
    if !initial.is_empty() {
        send_chunk(send, Bytes::from(initial.clone())).await?;
        parser.push(&initial, &mut pending);
    }
    loop {
        tokio::select! {
            biased;
            request = injections.recv(), if injections_open && !parser.is_mid_frame() => {
                match request {
                    Some(request) => {
                        deliver_client_injection(
                            send,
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
            read = timeout(Duration::from_millis(500), upstream.read(&mut buffer)) => {
                match read {
                    Err(_) => flush_frames(config, exchange_id, &mut pending),
                    Ok(Ok(0)) | Ok(Err(_)) => break,
                    Ok(Ok(read)) => {
                        send_chunk(send, Bytes::copy_from_slice(&buffer[..read])).await?;
                        parser.push(&buffer[..read], &mut pending);
                        if pending.len() >= 200 {
                            flush_frames(config, exchange_id, &mut pending);
                        }
                    }
                }
            }
        }
    }
    flush_frames(config, exchange_id, &mut pending);
    Ok(())
}

/// Server→client injection writes to the h2 response stream, which is not an
/// [`AsyncWrite`]; the capture half is shared with the h1 path.
async fn deliver_client_injection(
    send: &mut SendStream<Bytes>,
    request: crate::ws_tunnel::Injection,
    parser: &mut crate::ws::FrameParser,
    exchange_id: &str,
    config: &ProxyConfig,
    pending: &mut Vec<CapturedFrame>,
) -> Result<()> {
    use crate::ws_tunnel::InjectionReply;
    if let Err(error) = send_chunk(send, Bytes::from(request.wire.clone())).await {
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

fn flush_frames(config: &ProxyConfig, exchange_id: &str, frames: &mut Vec<CapturedFrame>) {
    if !frames.is_empty() {
        config.capture.record_frames(exchange_id, frames);
        frames.clear();
    }
}

/// Answer an h2 stream locally from a rule mock.
async fn respond_mock_h2(
    respond: &mut SendResponse<Bytes>,
    mock: crate::rules::MockResponse,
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

    let mut send = respond.send_response(h2_response(status, &headers), body.is_empty())?;
    if !body.is_empty() {
        send.send_data(Bytes::from(body.clone()), true)?;
    }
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

/// Answer an RFC 8441 WebSocket CONNECT locally: `200` on the stream, then the
/// rule's frames as DATA. Captured with status 101 and an `upgrade` header so
/// the UI treats it exactly like a tunnelled WebSocket.
#[allow(clippy::too_many_arguments)]
async fn respond_websocket_mock_h2(
    mut client_body: RecvStream,
    respond: &mut SendResponse<Bytes>,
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
    super::set_or_replace_header(&mut headers, "upgrade", "websocket");

    let mut wire = Vec::new();
    for frame in &mock.frames {
        if let Some((opcode, payload)) = frame.encode()? {
            wire.extend_from_slice(&encode_server_websocket_frame(opcode, &payload));
        }
    }
    if mock.close_after {
        wire.extend_from_slice(&encode_server_websocket_frame(0x8, &1000u16.to_be_bytes()));
    }

    // `h2_response` drops hop-by-hop headers (`upgrade`) from the wire but the
    // capture below keeps them.
    let mut send = respond.send_response(h2_response(200, &headers), false)?;
    if !wire.is_empty() {
        send_chunk(&mut send, Bytes::from(wire.clone())).await?;
    }

    let observer = FrameObserver::with_limits(config.capture.frame_limits());
    let mut parser = observer.parser(false);
    let mut frames: Vec<CapturedFrame> = Vec::new();
    parser.push(&wire, &mut frames);
    record_exchange(
        meta,
        RecordedResponse {
            status: 101,
            headers: &headers,
            body_bytes: 0,
            body: None,
            trailers: &[],
            protocol: "mock",
        },
        config,
    );
    if !frames.is_empty() {
        config.capture.record_frames(&meta.id, &mut frames);
    }

    if mock.close_after {
        send.send_data(Bytes::new(), true)
            .context("finish mock websocket stream")?;
        return Ok(());
    }

    // Keep the stream open, discarding client frames until the peer ends it.
    loop {
        match timeout(Duration::from_millis(500), client_body.data()).await {
            Err(_) => continue,
            Ok(None) => break,
            Ok(Some(Err(error))) => return Err(error).context("read h2 websocket frame"),
            Ok(Some(Ok(chunk))) => {
                client_body
                    .flow_control()
                    .release_capacity(chunk.len())
                    .context("release h2 websocket capacity")?;
            }
        }
    }
    send.send_data(Bytes::new(), true)
        .context("finish mock websocket stream")?;
    Ok(())
}

fn reject(respond: &mut SendResponse<Bytes>, status: u16) {
    let response = http::Response::builder()
        .status(status)
        .body(())
        .expect("valid rejection");
    let _ = respond.send_response(response, true);
}

fn h2_response(status: u16, headers: &[(String, String)]) -> http::Response<()> {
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
    builder.body(()).expect("valid h2 response")
}

/// Finish the stream, carrying upstream trailers when there are any.
fn send_trailers(send: &mut SendStream<Bytes>, trailers: &[(String, String)]) -> Result<()> {
    if trailers.is_empty() {
        return send
            .send_data(Bytes::new(), true)
            .context("finish h2 client stream");
    }
    let mut headers = http::HeaderMap::new();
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
        headers.append(name, value);
    }
    send.send_trailers(headers)
        .context("send h2 client trailers")
}

/// Send one DATA chunk, waiting for stream capacity first.
async fn send_chunk(send: &mut SendStream<Bytes>, mut data: Bytes) -> Result<()> {
    while !data.is_empty() {
        let available = send.capacity();
        if available == 0 {
            send.reserve_capacity(data.len().clamp(1, 64 * 1024));
            match std::future::poll_fn(|cx| send.poll_capacity(cx)).await {
                Some(Ok(_)) => continue,
                Some(Err(error)) => {
                    return Err(anyhow!("h2 client stream closed while writing: {error}"))
                }
                None => return Err(anyhow!("h2 client stream closed while writing")),
            }
        }
        let take = available.min(data.len());
        let part = data.split_to(take);
        send.send_data(part, false).context("send h2 client data")?;
    }
    Ok(())
}

/// Forward the remaining h2 request DATA frames upstream as they arrive, teeing
/// a bounded copy for capture, then return any request trailers.
async fn stream_h2_body(
    incoming: &mut RecvStream,
    sink: &mut StreamingBody,
    tee: &mut BodyTee,
    timeout: Duration,
) -> Result<Vec<(String, String)>> {
    while let Some(chunk) = incoming
        .data()
        .await
        .transpose()
        .context("read h2 request body")?
    {
        if !chunk.is_empty() {
            sink.send(&chunk, timeout).await?;
            tee.push(&chunk);
        }
        incoming
            .flow_control()
            .release_capacity(chunk.len())
            .context("release h2 request capacity")?;
    }
    Ok(incoming
        .trailers()
        .await
        .context("read h2 request trailers")?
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
        .unwrap_or_default())
}

pub(crate) struct Fetched {
    pub(crate) status: u16,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Body,
    pub(crate) protocol: &'static str,
}

pub(crate) enum Body {
    H1(H1Body),
    H2(RecvStream),
    H3(Box<h3_upstream::H3Stream>),
}

impl Body {
    pub(crate) async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>> {
        match self {
            Body::H1(body) => body.next_chunk().await,
            Body::H2(recv) => {
                let Some(chunk) = recv.data().await.transpose().context("read h2 body")? else {
                    return Ok(None);
                };
                let length = chunk.len();
                recv.flow_control()
                    .release_capacity(length)
                    .context("release h2 capacity")?;
                Ok(Some(chunk.to_vec()))
            }
            Body::H3(stream) => {
                let Some(mut chunk) = stream.recv_data().await.context("read h3 body")? else {
                    return Ok(None);
                };
                let length = chunk.remaining();
                Ok(Some(chunk.copy_to_bytes(length).to_vec()))
            }
        }
    }

    pub(crate) fn into_reusable(self) -> Option<Upstream> {
        match self {
            Body::H1(body) => body.into_reusable(),
            Body::H2(_) | Body::H3(_) => None,
        }
    }

    pub(crate) async fn take_trailers(&mut self) -> Result<Vec<(String, String)>> {
        match self {
            Body::H1(body) => Ok(body.take_trailers()),
            Body::H2(recv) => {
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
            Body::H3(stream) => {
                let Some(headers) = stream.recv_trailers().await.context("read h3 trailers")?
                else {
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
        }
    }
}

enum ChunkState {
    Size,
    Data(usize),
}

pub(crate) struct H1Body {
    reader: FramedReader<Upstream>,
    framing: Framing,
    remaining: usize,
    chunk: ChunkState,
    done: bool,
    trailers: Vec<(String, String)>,
}

impl H1Body {
    pub(crate) fn new(upstream: Upstream, leftover: Vec<u8>, framing: Framing) -> Self {
        let remaining = match framing {
            Framing::Length(length) => length,
            _ => 0,
        };
        Self {
            reader: FramedReader::new(upstream, leftover),
            framing,
            remaining,
            chunk: ChunkState::Size,
            done: framing == Framing::Empty,
            trailers: Vec::new(),
        }
    }

    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>> {
        if self.done {
            return Ok(None);
        }
        match self.framing {
            Framing::Empty => {
                self.done = true;
                Ok(None)
            }
            Framing::Length(_) => {
                if self.remaining == 0 {
                    self.done = true;
                    return Ok(None);
                }
                let chunk = self.reader.read_upto(self.remaining.min(16 * 1024)).await?;
                if chunk.is_empty() {
                    self.done = true;
                    return Ok(None);
                }
                self.remaining -= chunk.len();
                Ok(Some(chunk))
            }
            Framing::UntilClose => {
                let chunk = self.reader.read_upto(16 * 1024).await?;
                if chunk.is_empty() {
                    self.done = true;
                    return Ok(None);
                }
                Ok(Some(chunk))
            }
            Framing::Chunked => loop {
                match self.chunk {
                    ChunkState::Size => {
                        let line = self.reader.read_line().await?;
                        let size_text = String::from_utf8_lossy(&line)
                            .trim()
                            .split(';')
                            .next()
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let size = usize::from_str_radix(&size_text, 16)
                            .map_err(|_| anyhow!("invalid chunk size {size_text:?}"))?;
                        if size == 0 {
                            loop {
                                let line = self.reader.read_line().await?;
                                if line == b"\r\n" {
                                    break;
                                }
                                if let Some((name, value)) =
                                    String::from_utf8_lossy(&line).split_once(':')
                                {
                                    self.trailers
                                        .push((name.trim().to_string(), value.trim().to_string()));
                                }
                            }
                            self.done = true;
                            return Ok(None);
                        }
                        self.chunk = ChunkState::Data(size);
                    }
                    ChunkState::Data(size) => {
                        let mut data = self.reader.read_exact_vec(size + 2).await?;
                        data.truncate(size);
                        self.chunk = ChunkState::Size;
                        return Ok(Some(data));
                    }
                }
            },
        }
    }

    fn into_reusable(self) -> Option<Upstream> {
        if self.done && self.framing != Framing::UntilClose {
            Some(self.reader.into_inner())
        } else {
            None
        }
    }

    fn take_trailers(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.trailers)
    }
}

/// Fetch a response for the client-facing HTTP/3 listener.
///
/// A fresh Alt-Svc advertisement is tried first; a failure before the request
/// headers leave evicts the entry and falls back to h1/h2. h1/h2 responses are
/// still inspected for Alt-Svc so the *next* request can use h3.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_with_h3(
    host: &str,
    port: u16,
    tls: bool,
    path: &str,
    method: &str,
    headers: &[(String, String)],
    body: &[u8],
    trailers: &[(String, String)],
    config: &ProxyConfig,
) -> Result<Fetched> {
    if tls {
        for target in config.pool.h3().targets(host, port).await {
            let origin_tls = config.origin_tls()?;
            match config
                .pool
                .h3()
                .send_request(
                    &origin_tls,
                    h3_upstream::H3Request {
                        method,
                        host,
                        port,
                        connect_host: &target.host,
                        connect_port: target.port,
                        connect_addresses: &target.addresses,
                        path,
                        headers,
                        body,
                        trailers,
                        timeout: config.timeout,
                    },
                )
                .await
            {
                Ok(Some(pending)) => {
                    config
                        .pool
                        .h3()
                        .observe_alt_svc(host, port, &pending.headers);
                    return Ok(Fetched {
                        status: pending.status,
                        headers: pending.headers,
                        body: Body::H3(Box::new(pending.body)),
                        protocol: "h3",
                    });
                }
                // Nothing was sent: forget this target and try the next one.
                Ok(None) => {
                    config.pool.h3().evict_target(host, port, &target);
                    debug!(host, port, "h3 target unavailable; trying the next path");
                }
                Err(error) => return Err(error),
            }
        }
    }

    let fetched = fetch(
        host, port, tls, path, method, headers, body, trailers, config,
    )
    .await?;
    if tls {
        config
            .pool
            .h3()
            .observe_alt_svc(host, port, &fetched.headers);
    }
    Ok(fetched)
}

/// Fetch a response for an h2 client stream from the origin, preferring h2.
#[allow(clippy::too_many_arguments)]
async fn fetch(
    host: &str,
    port: u16,
    tls: bool,
    path: &str,
    method: &str,
    headers: &[(String, String)],
    body: &[u8],
    trailers: &[(String, String)],
    config: &ProxyConfig,
) -> Result<Fetched> {
    let key = UpstreamKey {
        tls,
        host: host.to_string(),
        port,
    };

    if tls {
        if let Some(sender) = config.pool.h2(&key) {
            match h2_upstream::send_request(
                &sender,
                h2_upstream::H2Request {
                    method,
                    tls,
                    host,
                    port,
                    path,
                    headers,
                    body,
                    trailers,
                    timeout: config.timeout,
                },
            )
            .await?
            {
                Some(pending) => {
                    return Ok(Fetched {
                        status: pending.status,
                        headers: pending.headers,
                        body: Body::H2(pending.body),
                        protocol: "h2",
                    })
                }
                None => config.pool.evict_h2(&key),
            }
        }
    }

    let origin_tls = config.origin_tls()?;
    let mut attempt = 0u8;
    let mut force_h1 = false;
    loop {
        let pooled = config.pool.take(&key);
        let from_pool = pooled.is_some();
        let negotiated = match pooled {
            Some(upstream) => Negotiated::H1(upstream),
            None => connect_negotiated(host, port, tls, !force_h1, &origin_tls).await?,
        };

        match negotiated {
            Negotiated::H2(sender) => {
                config.pool.put_h2(key.clone(), sender.clone());
                match h2_upstream::send_request(
                    &sender,
                    h2_upstream::H2Request {
                        method,
                        tls,
                        host,
                        port,
                        path,
                        headers,
                        body,
                        trailers,
                        timeout: config.timeout,
                    },
                )
                .await?
                {
                    Some(pending) => {
                        return Ok(Fetched {
                            status: pending.status,
                            headers: pending.headers,
                            body: Body::H2(pending.body),
                            protocol: "h2",
                        })
                    }
                    None => {
                        config.pool.evict_h2(&key);
                        force_h1 = true;
                        continue;
                    }
                }
            }
            Negotiated::H1(mut upstream) => {
                let request = build_upstream_request(
                    method,
                    path,
                    headers,
                    host,
                    port,
                    tls,
                    (!body.is_empty()).then_some(body.len()),
                    false,
                    !trailers.is_empty(),
                );
                if let Err(error) = write_request(
                    &mut upstream,
                    request.as_bytes(),
                    body,
                    trailers,
                    config.timeout,
                )
                .await
                {
                    if from_pool && attempt == 0 {
                        attempt += 1;
                        continue;
                    }
                    return Err(error);
                }
                let (head, leftover) =
                    match tokio::time::timeout(config.timeout, read_head(&mut upstream)).await {
                        Ok(Ok(head)) => head,
                        Ok(Err(error)) => {
                            if from_pool && attempt == 0 && body.is_empty() {
                                attempt += 1;
                                continue;
                            }
                            return Err(error);
                        }
                        Err(_) => return Err(anyhow!("upstream timed out")),
                    };
                let (status, response_headers) = parse_status_line(&head)?;
                let framing = response_framing(method, status, &response_headers);
                return Ok(Fetched {
                    status,
                    headers: response_headers,
                    body: Body::H1(H1Body::new(upstream, leftover, framing)),
                    protocol: "http/1.1",
                });
            }
        }
    }
}
