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

## Patch 2 — client `MAX_PUSH_ID` and bounded push capture

`h3` 0.0.8 has no client or server push API and treats a PUSH_PROMISE on a
request stream as H3_FRAME_UNEXPECTED. The fork now implements the client half
of RFC 9114 server push, plus the server primitives used by tests:

- `src/proto/frame.rs`: `PushPromise::new/id/encoded`; encode only the
  PUSH_PROMISE frame header and let `payload()` carry the QPACK block (the old
  `Frame::encode` branch wrote the payload twice, which desynchronised the
  stream the first time a promise was actually sent).
- `src/config.rs`, `src/client/builder.rs`:
  `Builder::enable_push(max_push_id)` advertises `MAX_PUSH_ID` (sent on the
  control stream immediately after `SETTINGS`); `push_queue_capacity(n)`
  bounds accepted push streams (default 16). `enable_push(0)` leaves push
  disabled.
- `src/shared_state.rs`: `PushState` stores advertised maximum, promised
  requests keyed by push ID (validating over-limit and conflicting duplicate
  IDs), and the parent request stream ID.
- `src/connection.rs`: `RequestStream::on_push_promise` validates/decode/stores
  a promise; called from `recv_response`, `poll_recv_data` and
  `poll_recv_trailers`. When push was not advertised the promise is ignored,
  preserving safe behaviour for non-compliant origins. Accepted push streams
  are buffered until their promise arrives; over-limit, duplicate, disabled
  and over-capacity streams are stopped with `H3_REQUEST_CANCELLED` (or
  `H3_ID_ERROR` for an over-limit ID). `send_push_promise` sends a real
  promise; the DATA-header loop fix stays.
- `src/stream.rs`: `UniStreamHeader::Push(PushId)` and
  `AcceptedRecvStream::Push(PushId, FrameStream)`.
- `src/server/stream.rs`, `src/server/connection.rs`:
  `RequestStream::send_push_promise`, `Connection::push_sender()`,
  `PushSender::push`/`push_with_trailers`, and
  `Connection::peer_max_push_id()` (the advertised max the server observed).
- `src/client/connection.rs`: `Connection::push_receiver()` returns
  `PushReceiver`, which yields `PushedResponse` values (push ID, promised
  request, response stream with `recv_response`/`recv_data`/`recv_trailers`).
  The driver routes accepted push streams only once their promise is known and
  wakes when a promise is recorded. Dropping an unread `PushedResponse` resets
  the push stream.
- `src/client/stream.rs`: `RequestStream::push_promise_count()` lets the
  caller skip waiting for pushes when none were promised.

The application captures these pushes; the fork itself still never relays a
push downstream. Remove this patch when an `h3` release exposes both
`Protocol::WEBSOCKET` and a client push API (`enable_push`/`push_receiver`).

## Diff summary

```diff
 src/ext.rs                  Protocol::WEBSOCKET
 src/config.rs               max_push_id + push_queue_capacity
 src/shared_state.rs         PushState, PromiseError, promise validation
 src/proto/frame.rs          PushPromise constructors/accessors; single-encode fix
 src/stream.rs               UniStreamHeader::Push; Push(PushId, FrameStream)
 src/connection.rs           MAX_PUSH_ID after SETTINGS; on_push_promise; push queue;
                             drain_ready_pushes; send_push_promise; DATA loop fix
 src/client/builder.rs       enable_push / push_queue_capacity; push channel
 src/client/connection.rs    push_receiver / PushedResponse / PushReceiver; poll_pushes
 src/client/stream.rs        promise handling; push_promise_count
 src/server/stream.rs        send_push_promise delegate
 src/server/connection.rs    PushSender (+ trailers), peer_max_push_id
```
