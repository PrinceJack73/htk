# Vendored `h3` 0.0.8 (temporary fork)

This directory is a copy of the `h3` crate 0.0.8 from crates.io
(`h3-0.0.8.crate`) with additive local patches. It is wired in through
`[patch.crates-io]` in `core/Cargo.toml`; `h3-quinn` 0.0.10 is unchanged and
still compiles because the patch touches no trait or stream type.

Remove the fork as soon as an `h3` release exposes RFC 9220 WebSocket
`Protocol::WEBSOCKET` and a server-push API.

## Patch 1 — RFC 9220 WebSocket protocol

`src/ext.rs`:

- add `Protocol::WEBSOCKET` (`ProtocolInner::WebSocket`)
- `Protocol::as_str()` returns `"websocket"` for it
- `Protocol::from_str()` accepts `"websocket"`

Everything else needed for RFC 9220 extended CONNECT already exists upstream:
`SETTINGS_ENABLE_CONNECT_PROTOCOL` is emitted with
`enable_extended_connect(true)`, `Pseudo::request` copies a `Protocol`
extension into `:protocol`, and `Header::try_from` parses it back.

## Patch 2 — bounded server-push plumbing and safe ignoring

`h3` 0.0.8 has no client or server push API and treats a PUSH_PROMISE on a
request stream as H3_FRAME_UNEXPECTED. The proxy does not advertise
`MAX_PUSH_ID`, so a compliant origin never pushes, but a non-compliant origin
must not be able to kill the main exchange. The fork now:

- `src/proto/frame.rs`: `PushPromise::new/id/encoded`; encode only the
  PUSH_PROMISE frame header and let `payload()` carry the QPACK block (the old
  `Frame::encode` branch wrote the payload twice, which desynchronised the
  stream the first time a promise was actually sent).
- `src/stream.rs`: `UniStreamHeader::Push(PushId)` encodes stream type `0x01`
  plus the push ID.
- `src/connection.rs`: `RequestStream::send_push_promise`; `poll_recv_data`
  and `poll_recv_trailers` ignore PUSH_PROMISE instead of treating it as a
  connection error, and a DATA header now breaks out of the frame loop before
  `poll_data` consumes the body.
- `src/server/stream.rs`: `RequestStream::send_push_promise`.
- `src/server/connection.rs`: `Connection::push_sender()` and
  `PushSender::push(push_id, response, body)` open a real push uni stream.
- `src/client/stream.rs`: `recv_response` skips a PUSH_PROMISE that precedes
  the response HEADERS.
- `src/client/connection.rs`: `poll_close` accepts and drops server-initiated
  unidirectional streams (including push streams) so they cannot pile up in
  QUIC.

The proxy does **not** expose push responses as capture exchanges. Doing that
correctly needs a client push-stream API tied to the parent exchange, a
capture/store parent column, and a downstream push path; none exist in 0.0.8,
so this fork deliberately stays at "ignore safely" (see `docs/phase-1` and
`docs/phase-2`).

## Diff summary

```diff
 src/ext.rs                 Protocol::WEBSOCKET
 src/proto/frame.rs         PushPromise constructors/accessors; single-encode fix
 src/stream.rs              UniStreamHeader::Push
 src/connection.rs          send_push_promise; ignore PUSH_PROMISE; DATA loop fix
 src/server/stream.rs       send_push_promise delegate
 src/server/connection.rs   PushSender + Connection::push_sender
 src/client/stream.rs       skip PUSH_PROMISE before response HEADERS
 src/client/connection.rs   accept/drop push streams in poll_close
```
