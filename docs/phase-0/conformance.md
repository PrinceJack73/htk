# HAR conformance suite

**Status:** 25 fixtures, 100% pass · runs in CI via `cargo test` · ~50 ms on loopback

The suite is the regression gate for the proxy. Every fixture is a small JSON file describing a request, a
scripted origin response, and what the proxy must relay and capture. When a bug is found in the wild, it is
added here first, then fixed.

```
core/crates/htk-core/tests/conformance.rs
core/crates/htk-core/tests/fixtures/har/*.json
```

## Run

```sh
cd core && cargo test --test conformance
```

A failure names the fixture and the exact mismatch, for example:

```
1 fixture(s) failed:
get-simple: body "hello world" != expected "WRONG"
```

## What is covered

| Area | Cases |
|---|---|
| Status handling | 200, 204, 304, 301, 302, 404, 500 |
| Methods | GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS |
| Request bodies | none, JSON, form, chunked upload, PUT/PATCH |
| Response framing | `Content-Length`, chunked, EOF-terminated |
| Size | empty, 1 KB-ish, 64 KB |
| Headers | duplicates, custom headers relayed |
| URLs | query strings, percent-encoding |
| Security | `Authorization` and `Cookie` redacted in the capture |

Each case asserts three things:

1. the client sees the expected status, headers and body (chunked responses are decoded by the harness);
2. the capture record has the right method, URL, status and request body byte count;
3. sensitive headers are stored as `<redacted: N bytes>`.

## Adding a fixture

```json
{
  "name": "my-case",
  "request": { "method": "GET", "path": "/x", "headers": [["Accept", "*/*"]] },
  "origin": { "status": 200, "reason": "OK", "headers": [["X-Test", "1"]], "body": "hello" },
  "expect": { "status": 200, "body": "hello" }
}
```

Optional fields: `request.body`, `request.chunked`, `origin.framing` (`content-length` | `chunked` | `eof`),
`expect.request_body_bytes`, `expect.redacted_headers`.

Do not put `Content-Length` or `Transfer-Encoding` in `origin.headers`; the harness adds them from `framing`.

## Not covered yet

- HTTPS interception (see `scripts/spike-s1.sh` for the end-to-end TLS check; a fixture-level TLS harness lands
  in Phase 1 with session reuse).
- HTTP/2, gRPC.
- WebSocket frames (the upgrade + tunnel are covered by `tests/websocket.rs`).
- `Expect: 100-continue` (known gap).
- Chunked trailers (consumed, not forwarded).
- Content-Encoding decoding is covered by unit tests and an e2e check rather than a fixture, because the
  relaxed client sees decoded bytes either way.
