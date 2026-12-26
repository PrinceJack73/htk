# Next tasks — developer workflow features

**Status:** proposal  
**Last updated:** 2026-12-01  
**Baseline:** desktop 0.9.3, companion 0.2.4

The product already has capture, inspect/search, replay, rules, breakpoints,
an API client, HAR import/export, WebSocket/SSE/gRPC tooling, and Android
on-device capture. The next round should make those capabilities easier to use
every day and easier to share with other developers.

Guiding principle: **reduce context switching and make a capture reusable**.
Prefer features that turn existing traffic into a test, mock, report or
repeatable workflow.

## Priority summary

| # | Feature | Value | Effort | Priority |
|---|---|---|---|---|
| 1 | Redacted shareable bug reports | Very high | S | P0 |
| 2 | “Copy as…” snippets and tests | Very high | S | P0 |
| 3 | Response diff, timeline and “why did this fail?” | High | M | P0 |
| 4 | OpenAPI contract validation | High | M | P1 |
| 5 | Mock server from traffic | High | M | P1 |
| 6 | Request chaining and collections | High | L | P1 |
| 7 | Browser/DevTools import | High | M | P1 |
| 8 | Auth/session helpers | Medium | M | P2 |
| 9 | Saved views, tags and notes | Medium | S | P2 |
| 10 | GraphQL/gRPC depth, plugins, AI assist, team sharing | Medium–high | L | P2 |

Effort: **S** ≈ days, **M** ≈ 1–2 weeks, **L** ≈ several weeks.

## Completed

- [x] **1. Redacted shareable bug reports** — implemented 2026-12-01.
  Selected request → **Share report** → redacted Markdown/HTML preview, Copy,
  or Save to Downloads.
- [x] **2. “Copy as…” snippets and tests** — implemented 2026-12-01.
  cURL, HTTPie, fetch, Python, Go, Rust, raw HTTP, pytest, Jest and Go test.
- [x] **3a. Timeline and diagnosis** — implemented 2026-12-01.
  Phase timing bar and plain-language failure hints in Overview.
- [x] **3b. Response diff** — implemented 2026-12-01.
  Compare with the previous matching request; status/header/body unified diff.
- [ ] **3c. Conditional breakpoints** — deferred: needs daemon/core condition
  support (status class, latency, header) before the desktop can pause on them.
- [x] **4. OpenAPI contract validation** — implemented 2026-12-01.
  The capture contract dialog decodes YAML with the full `yaml` package
  (anchors/aliases, merge keys, block scalars, flow collections and clear
  line/column errors), matching API import/export.
  JSON/YAML spec loader, path/method matching, required parameters, media
  types and JSON-schema body checks in the Contract dialog.
- [x] **5a. Mock responses from captures** — implemented 2026-12-01.
  Capture → **Mock** creates a persistent mock, applies it through the daemon
  rules, and exposes a Mocks panel with toggles/delete/apply.
- [x] **5b. Stateful mocks** — implemented 2026-12-05.
- [x] **Conditional breakpoints** — implemented 2026-12-05.
  Pause rules can match headers, bodies, URL and response status; non-matching
  pauses auto-continue on the desktop. The daemon still pauses briefly.
  Rules can define a cyclic `mock_sequence` with per-response status, headers and
  body; the Rust rules engine advances a per-rule cursor safely. OpenAPI/HAR
  generation and a headless CI mock server remain deferred.
- [x] **6. Request chaining and collections** — already implemented; added
  JUnit XML and SARIF 2.1.0 report exports for CI (2026-12-01).
- [x] **7a. Browser/DevTools import** — implemented 2026-12-01.
  One-click “Import HAR from clipboard” prefills and auto-imports a DevTools
  HAR; Postman/OpenAPI/HAR imports already existed.
- [x] **7b. `.http` and Insomnia import** — implemented 2026-12-05.
  `.http` files, comments, request names, variables, headers, bodies and
  separators import into a new collection; Insomnia v4 exports map workspaces,
  folders, requests, environments and common auth with warnings.
- [x] **8a. JWT/session inspection** — implemented 2026-12-01.
  JWT decode/expiry/claims and request/response cookie attributes in Overview.
- [x] **8b. Cookie jar and OAuth rotation** — implemented 2026-12-05.
  The local jar supports host/all views, editing, capture import and an opt-in
  per-request auto-attach when no Cookie header exists. OAuth persists rotated
  refresh tokens without storing access tokens.
- [x] **9a. Notes & tags** — implemented 2026-12-01.
  Per-request note and tag editor persisted in `~/.htk/annotations.json`;
  saved views already existed.
- [x] **9b. Tag filtering** — implemented 2026-12-04.
  Tag chips with counts filter captures with OR semantics and round-trip through
  saved views. Shared annotations remain deferred.
- [x] **GraphQL schema introspection + completion** — implemented 2026-12-01.
  Fetch schema through the saved request and complete fields/types/enums in
  Monaco.
- [x] **GraphQL response validation** — implemented 2026-12-04.
  GraphQL responses are checked for HTTP/JSON/envelope errors, `errors` entries,
  null data and partial success, with a compact summary above the body.
- [x] **GraphQL persisted queries** — implemented 2026-12-05.
  The GraphQL body accepts an Apollo-style persisted query SHA-256 id and sends
  the `extensions.persistedQuery` envelope instead of the full query.
- [x] **GraphQL recursive schema validation** — implemented 2026-12-05.
  Query-aware selection parsing walks response data against the fetched schema
  for nested objects/lists, scalars, enums, nullability and fragments, with
  path-based findings and caps.
- [x] **GraphQL depth parity** — implemented 2026-12-26.
  Operation selection enforces `operationName` for multi-operation documents;
  variables validate as a JSON object with formatting; schema URL fetches use
  the request's headers/auth; response summaries show structured error codes,
  paths, locations and extensions; persisted-query payloads match snippets;
  subscriptions run over WebSocket (`graphql-transport-ws` with legacy
  `graphql-ws` fallback) with resolved headers/auth and variables.
- [x] **gRPC `.proto` import + schema-aware decoding** — implemented 2026-12-01.
  Paste a `.proto` (or a path) and choose the root message; field names, scalar
  types, enums, nested messages, maps and packed repeated fields decode in gRPC
  message cards and raw protobuf bodies. Imported schemas are session-local.
- [x] **gRPC server reflection** — implemented 2026-12-01.
  The schema dialog lists services, fetches `FileDescriptorProto` files through
  `grpc.reflection.v1`/`v1alpha`, and converts them into the same schema model.
  Optional metadata and TLS/insecure targets are supported; reflection connects
  directly, outside the capture proxy.
- [x] **gRPC server-streaming invocation** — implemented 2026-12-04.
  The API page has **gRPC stream**: schema-aware JSON is encoded to protobuf,
  framed, sent as an h2 request, and response DATA is split into gRPC messages
  with headers/trailers and decoded values. The daemon adds `StreamApiRequest`.
- [x] **gRPC client/bidirectional streaming** — implemented 2026-12-05.
  A bidi RPC plus desktop controller/composer sends multiple framed messages,
  half-closes the send side, and renders streams in both directions.
- [x] **gRPC streaming compression, status and transport** — implemented 2026-12-05.
  Identity/gzip/deflate compression, inbound decompression, `grpc-status`/
  `grpc-message`, gRPC deadlines, safe redirect following and HTTP/3 streaming
  (auto/h2/h3 selectors) complete the gRPC transport track.
- [x] **AI assist — local explain** — implemented 2026-12-01.
  Overview **Explain** (and the command palette) summarises status, timing,
  likely cause, safe evidence and next checks without a network call. Query
  tokens and `Location` URLs are redacted; authorization/cookie values are
  never included.
- [x] **AI assist — opt-in model provider** — implemented 2026-12-02.
  Settings store an OpenAI-compatible base URL/model and a Keychain-held API
  key. Explain → Ask model previews the exact redacted prompt and host before
  sending; only the local explanation text leaves the app.
- [ ] **AI assist — model-generated mocks/tests** — deferred.
  Local mock/test generation already exists; a model-assisted variant should
  keep the same preview/consent and editable-output rules.
- [x] **Plugin registry + manual JS hooks** — implemented 2026-12-04.
  Plugins are stored in `~/.htk/plugins.json`, managed from Settings and the
  command palette, and can run an `exchange` hook against the selected capture
  in a sandboxed WebView harness with redacted, bounded input.
- [x] **Automatic plugin request/response transforms** — implemented 2026-12-04.
  The API Settings tab selects enabled request/response hooks per request; the
  sandboxed runner transforms the outgoing document and the response before
  assertions/display, with bounded output and clear errors.
- [x] **Plugin custom views and sandbox hardening** — implemented 2026-12-05.
  A `view` hook renders plugin output for a selected exchange, with Copy and
  local-only labelling; the WebView harness has a tighter best-effort sandbox.
- [x] **Plugin exporters** — implemented 2026-12-05.
  An `export` hook plus **Export with plugin** previews, names and saves a
  generated text file to Downloads without auto-running or auto-saving.
- [x] **Process-level plugin sandbox** — implemented 2026-12-05.
  When Node and macOS `sandbox-exec` are available, hooks run in a separate
  process with Node permissions and Seatbelt network/write/fork denial; the
  WebView runner remains the fallback. Residual file-read and memory risks are
  documented rather than presented as a formal security boundary.
- [x] **Portable request comments** — implemented 2026-12-04.
  API requests carry author/time comments through collection and Postman
  export/import, and share reports can include a redacted Team comments section.
- [x] **Encrypted team bundles** — implemented 2026-12-04.
  AES-GCM-256 + PBKDF2 exports all/selected collections (including comments) as
  a password-protected local file; import previews and renames id collisions.
- [x] **Self-hosted encrypted team links** — implemented 2026-12-05.
  `htk share-server` stores already-encrypted team bundles behind random
  capability ids with TTL, size limits and optional upload/delete bearer auth.
  Desktop Settings configures the relay/token; Team bundle uploads and copies a
  link, and import accepts links or local envelopes.
- [ ] **Three-party cloud sync, revocable per-user links and object storage** — deferred.
  Current links are single-token/capability-based and the relay uses local disk.

## P0 — highest daily impact

### 1. Redacted shareable bug reports

One action: **Share this request**.

- Redact auth headers, cookies, tokens, passwords and common PII by rule.
- Include request/response headers, bodies, status, timing, environment and a
  generated cURL command.
- Export as Markdown, HTML or a self-contained file.
- Optional “open in HTK” link for another developer.
- Preview exactly what will be shared before copying.
- Keep a redaction profile so the same rules apply across exports.

**Why:** removes the “can you send me the HAR?” loop and makes captures useful
outside the app.

**Acceptance:** one click produces a redacted, self-contained report that a
teammate can read without HTK; secrets never appear in the output.

### 2. “Copy as…” snippets and tests

Generate from any captured exchange:

- cURL and HTTPie
- JavaScript `fetch`
- Python `requests` / `httpx`
- Go `net/http`
- Rust `reqwest`
- Raw HTTP

Also: **Copy as test** → pytest, Jest, Go test or a fixture/regression case.

**Why:** the fastest path from “I saw it in HTK” to “I can reproduce it in my
codebase or test suite”.

**Acceptance:** snippets match the captured method, URL, headers and body;
secrets follow the same redaction rules as sharing.

### 3. Response diff, timeline and diagnosis

- Side-by-side diff of two responses (headers, JSON, text, binary hex).
- Request waterfall: DNS, TCP, TLS, TTFB, download, redirects.
- Connection-reuse indicator and cache/compression view.
- Plain-English diagnosis for common failures:
  - CORS and preflight
  - mixed content
  - TLS chain/hostname mismatch
  - cookie domain/SameSite
  - auth/token expiry
  - redirect loops
- Conditional breakpoints: pause on 4xx/5xx, slow requests, host/path, body
  size or a header value.

**Why:** this is where a proxy beats browser DevTools. It turns raw traffic
into an explanation.

**Acceptance:** two captured requests can be compared without exporting; a
failed request shows a concrete likely cause and the next check to try.

## P1 — API workflow features

### 4. OpenAPI contract validation

- Import OpenAPI 3.x.
- Validate live requests/responses against the schema.
- Flag missing fields, wrong types, undocumented endpoints and status codes.
- Diff captured traffic against the spec.
- Export a contract-drift/coverage report.

**Why:** API teams need to know when a change breaks the contract before
clients do.

### 5. Mock server from traffic

- “Mock this endpoint” from a captured exchange.
- Stateful mocks, latency/error injection and conditional responses.
- Generate mocks from OpenAPI or HAR.
- Run the mock server headlessly in CI.

**Why:** unblocks frontend/mobile work when the backend is unavailable or
unstable, and makes demos reproducible.

### 6. Request chaining and collections

- Extract values from responses with JSONPath/JQ/regex.
- Use extracted values in later requests.
- Setup/teardown scripts and environment/secrets handling.
- Run collections locally or in CI with JUnit/SARIF output.

**Why:** turns HTK from an inspector into a lightweight workflow and regression
runner.

### 7. Browser/DevTools import

- “Copy as HAR” from Chrome DevTools → paste/import into HTK.
- Import `.http` files, Postman collections, Insomnia exports and OpenAPI.
- Optional small browser extension or “Open in HTK” action.

**Why:** lowers adoption friction for developers who do not want to switch the
system proxy just to inspect one request.

## P2 — polish and depth

- **Auth/session helpers:** OAuth2/OIDC, refresh grant, JWT decode/expiry and
  cookie-jar editing (shipped); automatic token rotation (deferred).
- **Saved views/tags/notes:** pin requests, color-code, save filter presets and
  search queries.
- **GraphQL:** introspection, autocomplete, envelope/recursive validation and
  persisted queries (shipped).
- **gRPC:** proto import, reflection, server/client/bidi streaming, compression,
  status, redirects and HTTP/3 (complete).
- **AI assist:** local explain and opt-in model provider (shipped),
  model-generated mocks/tests (deferred). Keep local processing the default
  and redact secrets before any remote call.
- **Plugin/JS hooks:** registry, exchange runner, transforms, views, exporters
  and a process-level sandbox when Node/sandbox-exec are available.
- **Team sharing:** comments, encrypted bundles, self-hosted relay links and
  optional shared capture annotations/team notes with offline queue and
  conflict notices (shipped); revocable per-user links, per-user ACLs and
  replicated cloud storage (deferred).

## Suggested sequence

1. Redacted share + “Copy as…” — immediate universal value.
2. Response diff + timeline/diagnosis — visibly better debugging.
3. OpenAPI validation + mock from traffic — strong API-team pull.
4. Request chaining + CI runner — daily workflow lock-in.
5. Browser/DevTools import — adoption.
6. P2 items based on user feedback.

## Explicitly deferred

- A broad pentesting/exploitation suite.
- Credential-stuffing or account-checking automation.
- A full Burp/ZAP clone.
- Cloud collaboration before local sharing is excellent.

Compliance features (PCI DSS/HIPAA/SOC 2) remain a separate discussion. Any
future “compliance readiness” view must be framed as technical readiness and
evidence collection, not as an audit or certification score.

## Success signals

- Time from capture to a shareable report is under one minute.
- A captured failure can become a test or mock in under a minute.
- Users keep sessions/collections instead of screenshotting requests.
- API teams import their spec and run validation regularly.
- Fewer support requests that start with “please send the HAR”.
