# API Testing Client (Postman-style)

Tracking doc for the planned API client workspace: collections, request builder,
environments, tests and collection runs, alongside HTK's capture/proxy tooling.

| | |
|---|---|
| **Status** | Phase 2 complete and verified — shipping in `0.5.0`; Phase 3 in-app runner, data iterations and extraction implemented (headless/scripts/OpenAPI pending) |
| **Baseline** | `fd560a0`, app `0.4.0+5` |
| **Baseline** | `c90b8aa` (RPC contract), app `0.3.1+4` |
| **Owner** | TBD |
| **Last updated** | 2026-11-29 |
| **Related** | [`PLAN.md`](../../PLAN.md), [`docs/phase-1`](../phase-1/README.md), [`docs/phase-2`](../phase-2/README.md), [`docs/design/ui-direction.md`](../design/ui-direction.md) |

## 1. Goal

Add a first-class **API** rail page where a user can build, save and run HTTP
requests without going through the interception proxy, organised into
collections and folders, with environments, variables, auth, assertions and
collection runs.

This is a deliberate companion to capture, not a replacement:

- Capture answers "what did this app send?".
- The API client answers "let me compose and replay a request, then assert the
  response".

The differentiators over a standalone Postman are already in the product:

- **Send captured traffic to the API client** (request, headers, body, auth) in
  one action.
- Test against HTK's own **rules/mocks**, so recorded or mocked APIs can be
  exercised without an external mock server.
- Reuse the proxied **h1/h2/h3** engine, the body inspector, Monaco and HAR
  import/export.
- Keep everything local in `~/.htk`, no account or cloud dependency.

## 2. Non-goals (for the first release)

- Cloud sync, team workspaces and shared links.
- A hosted mock server (HTK rules already provide local mocks).
- Monitors/scheduling and CI dashboards beyond a headless runner.
- Full Postman script compatibility in the MVP (see the scripting decision).
- Replacing packet-level capture or the proxy.

## 3. What already exists and can be reused

| Need | Existing asset |
|---|---|
| HTTP/1.1, h2, h3 upstreams, TLS, pooling | `core/crates/htk-core/src/{proxy,upstream,h2_upstream,h3_upstream}.rs` |
| Request building, redirects, trailers, body overrides | `core/crates/htk-core/src/replay.rs` |
| Body rendering (JSON tree, images, multipart, gRPC, protobuf, hex) | `apps/desktop/lib/screens/body_inspector_view.dart` |
| Editable text/JSON/binary bodies | bundled Monaco + `MonacoController` |
| Persistence patterns, JSON documents, validation | rules/settings/saved views stores |
| HAR 1.2 import/export and Postman-like entry mapping | `har.rs` / `har_import.rs` |
| Design system, toasts/status, command palette, keyboard/a11y | `lib/design`, `lib/screens/command_palette.dart` |
| Local CA / upstream trust, proxy bypass | proxy config + Settings |

The main missing pieces are a **generic request execution API** (today replay is
tied to a stored exchange), collection/environment storage, and the workspace UI.

## 4. Architecture sketch

```
apps/desktop/lib/screens/api_client_screen.dart     collections + builder + response
apps/desktop/lib/src/api/                           models, variable resolver, client
core/crates/htk-core/src/api_client.rs              RequestSpec -> ApiResponse
core/crates/htk-core/src/api_store.rs               collection JSON + history SQLite
core/crates/htk-core/src/auth.rs                    auth helpers (basic/bearer/api-key/oauth2)
core/crates/htk-proto/proto/htk.proto               SendApiRequest + collection/history RPCs
```

Request execution should be extracted from `replay.rs` into a shared sender used
by both features:

```text
RequestSpec { method, url, headers, body, auth, settings }
    -> redirect/cookie/TLS/proxy policy
    -> h1 | h2 | h3 upstream
    -> ApiResponse { status, headers, trailers, body, timings, redirects }
```

Phase 2 core transport is additive on the same JSON document:

```json
{"method":"POST","url":"https://api.example.test/upload",
 "headers":[{"name":"Accept","value":"application/json"}],
 "body":{"mode":"multipart","multipart":{"fields":[
   {"name":"title","value":"hello"},
   {"name":"file","path":"/tmp/a.txt","filename":"a.txt","content_type":"text/plain"}]}},
 "auth":{"type":"digest","username":"u","password":"p"},
 "context_id":"col_example",
 "settings":{"cookies":true,"timeout_ms":30000,"http_version":"auto"}}
```

- `body.mode:"graphql"` sends `text` (a JSON object with `query`/`variables`)
  as `application/json` unless a content type is set.
- Multipart buffers text/file fields, generates a boundary, sanitizes
  filenames, infers file content types and caps 32 MiB per file / 64 MiB total
  (or the daemon's `max_body_bytes` when smaller).
- `settings.cookies` defaults to true; the jar is keyed by `context_id`
  (default `"default"`) in `~/.htk/api-cookies.json` (0600), 2000 cookies per
  context at 4 KiB each.
- `auth.type:"digest"` is the only auth the transport performs; Basic, Bearer
  and API keys arrive as headers. Digest is MD5/SHA-256, `qop=auth` or legacy
  no-qop, with one authenticated retry.

### Storage

- Collections/folders/requests: one JSON file per collection under
  `~/.htk/collections/<id>.json` (git-friendly, diffable, exportable).
- Environments: `~/.htk/environments/<id>.json`; secret values in the macOS
  Keychain (never plaintext JSON).
- History: SQLite (`~/.htk/api-history.db`), capped like capture sessions.
- No mutation of captured exchanges; "send to API client" copies into a draft.

### Proposed collection document

```json
{
  "id": "col_...",
  "name": "Payments API",
  "variables": [{"key": "baseUrl", "value": "https://api.example.com"}],
  "auth": {"type": "bearer", "token": "{{token}}"},
  "items": [
    {"type": "folder", "name": "Charges", "items": []},
    {
      "type": "request",
      "id": "req_...",
      "name": "Create charge",
      "method": "POST",
      "url": "{{baseUrl}}/v1/charges",
      "params": [],
      "headers": [],
      "body": {"mode": "json", "text": "{}"},
      "auth": {"type": "inherit"},
      "tests": [],
      "scripts": {"pre": "", "post": ""},
      "settings": {"timeoutMs": 30000, "followRedirects": true, "httpVersion": "auto"}
    }
  ]
}
```

### RPC surface (additive)

- `SendApiRequest` → `ApiResponse` (streaming body optional in a later phase).
- `ListCollections` / `GetCollection` / `SaveCollection` / `DeleteCollection`.
- `ListEnvironments` / `SaveEnvironment` / `DeleteEnvironment`.
- `ListApiHistory` / `ClearApiHistory`.
- `RunCollection` (server-side iteration/ordering, later phase).

## 5. Phases

Estimates are engineer-weeks for one experienced engineer; agent waves in this
repository are typically one to two parallel worktrees per phase plus
verification. Dates are intentionally omitted until the phase starts.

### Phase 1 — MVP request client

**Estimate:** 1.5–2 engineer-weeks · **Exit:** build, send, save and reload a
request for h1/h2/h3; round-trip a Postman collection.

- [x] Extract a generic `RequestSpec`/`ApiResponse` sender from replay; h1/h2/h3
      selection, redirects, timeouts, TLS trust store, proxy-bypass option.
      (`core/crates/htk-core/src/api_client.rs`; direct-to-origin, never through
      the MITM proxy — no proxy-bypass toggle needed in Phase 1.)
- [x] Add `SendApiRequest` RPC and daemon wiring (CLI `htk api send` remains
      pending).
- [x] Collection/folder/request JSON store with validation and atomic writes.
      (`core/crates/htk-core/src/api_store.rs`; one file per collection under
      `~/.htk/collections`, history in `~/.htk/api-history.db`.)
- [x] **API** rail page: collections tree, request builder
      (method/URL/params/headers/body/auth), Save, Send.
- [x] Response pane reusing the body inspector (Pretty/Raw/Hex, copy/save),
      status/time/size, response headers and trailers.
- [x] History list (method, URL, status, time) with reopen/replay.
- [x] “Send captured exchange to API client” from the inspector.
- [x] Postman Collection v2.1 import/export (paths, params, headers,
      raw/urlencoded/formdata/JSON bodies, basic/bearer auth, folders).
- [x] Tests: core request/redirect/body/auth cases, store round-trips,
      RPC integration, and desktop model/import-export/controller/widget tests
      for the builder, tree and history.
- [x] Update docs and design entries for the new rail page.

**Not in Phase 1:** variables, environments, assertions, scripts, runner.

### Phase 2 — Environments, auth and assertions

**Estimate:** ~2 engineer-weeks · **Exit:** a realistic multi-environment
collection can be run with secrets and tests, without scripts.

- [x] Variable resolution with precedence: request → environment → collection →
      globals; `{{var}}` in URL/params/headers/body/auth; unresolved-variable
      warnings. (`lib/src/api/api_variables.dart`; unresolved names stay
      literal and are listed in the builder; `\{{name}}` escapes a literal.)
- [x] Environment editor and selector; per-environment secret values in the
      macOS Keychain; masked display and no secret logging.
      (`~/.htk/api-environments/<id>.json`, globals in
      `~/.htk/api-globals.json`; `htk/shell` `secretSet/secretGet/secretDelete`
      with service = bundle id; Postman Environment import/export.)
- [x] Auth: Basic, Bearer, API key (header/query), OAuth 2.0 client
      credentials/password, Digest; inherit from folder/collection.
      (Basic/Bearer/API-key resolve to headers/query rows in the desktop;
      OAuth exchanges a token through `SendApiRequest` and caches it in memory
      until `expires_in`; Digest travels as `auth` in the RequestSpec and the
      core computes the RFC 7616 MD5/SHA-256 response with one retry.)
- [x] Cookie jar per collection/environment; redirect policy; per-request TLS
      verification. (`settings.cookies` + `context_id` are sent by the desktop;
      the core persists `~/.htk/api-cookies.json` with domain/path/secure/expiry
      rules. A proxy-bypass toggle is not needed because API requests are direct.)
- [x] Body modes: multipart/form-data (files), binary base64, GraphQL.
      (Multipart fields carry path/filename/content-type; GraphQL serializes
      `{query, variables}` into `body.text`.)
- [x] Declarative assertions core and standalone Tests view: status
      (equals/range/class/one-of), response time (less than/at most), header
      (exists/equals/contains), body (text contains/structural JSON equality/
      JSON-path exists/equals/contains) and content type; pass/fail with
      expected/actual and a passed/failed summary. (`lib/src/api/assertions.dart`,
      `lib/screens/api_tests_view.dart`.)
- [x] Host wiring: Tests tab, assertions persisted in the request document and
      evaluated after each send.
- [x] Postman import for environments and common auth/body shapes.
      (Environment documents import secret flags; collection import maps
      API-key/OAuth 2.0/Digest auth and multipart/GraphQL bodies. Postman
      JavaScript tests are not imported.)
- [x] Secret redaction: API history masks Authorization/Cookie headers, auth
      credentials, sensitive query values and urlencoded secret form fields.
- [x] Tests for variable precedence, secret storage, each auth flow against a

      local origin, assertions and component tests.
      (Unit/widget coverage for precedence, masking/export omission, Keychain
      shell calls, API-key/basic/bearer/digest headers, OAuth token
      cache/expiry/failure, environment store round-trips, multipart/GraphQL
      serialization and the exact RequestSpec including `context_id`,
      `cookies` and `auth`; live-origin auth tests remain with the core agent.)

#### Phase 2 desktop semantics (implemented)

- **Variable precedence** is request → environment → collection → globals.
  Every string in method, URL, params, headers, body (including multipart rows
  and GraphQL), auth and settings is substituted once before send. Unknown
  names stay as literal `{{name}}` and are listed in the builder; `\{{name}}`
  produces a literal `{{name}}`.
- **Secrets** live only in the macOS Keychain (`htk/shell` `secretSet/Get/Delete`,
  service = bundle id, account `api.environment.<envId>.<key>`,
  `api.globals.<key>` or `api.request.<requestId>.<key>`). Environment and
  globals JSON, Postman exports, and the UI after Save only ever contain the
  empty value + `secret: true`; the editor shows `••••`. A secret requested by
  a send is read at send time and discarded from the resolved document.
- **Auth inheritance** is explicit: `Inherit` uses the collection auth, `None`
  disables auth even when the collection has one. Basic/Bearer/API-key become
  Authorization/header/query rows in the UI; OAuth 2.0 exchanges its token with
  a form-urlencoded `SendApiRequest` and caches it in memory until
  `expires_in`; Digest is the only type passed through as `auth`.
- **Body modes**: Multipart rows carry text or file (`path`, optional
  `filename` and `content_type`); GraphQL sends
  `body: {"mode":"graphql","text":"{\"query\":…,\"variables\":…}"}`.
- **Settings/context**: the desktop sends `settings.cookies` (default true) and
  top-level `context_id` = collection id.

Known caveats: the installed daemon built from the current core only parses
`none/raw/json/base64` bodies and ignores `context_id`/`cookies`/`auth`; a send
of a multipart/GraphQL request needs the Phase 2 core sender. The daemon also
records the exact resolved RequestSpec in API history, so a secret that was
resolved for a send is present in the daemon-side history document (the UI
masks values it knows about in history rows). Redaction belongs to the core
history writer.

### Phase 3 — Collection runner and scripts

**Estimate:** 2–3 engineer-weeks · **Exit:** headless CI runs plus an in-app
runner with data-driven iterations.

- [x] In-app runner: collection/folder selection, ordering, stop-on-failure,
      progress and summary. (`lib/screens/api_runner_view.dart`,
      `lib/src/api/api_runner.dart`, `ApiWorkspaceController.startRun`; the
      sidebar's third **Runner** tab runs the saved tree in order, one request
      at a time, and keeps the builder/response panes usable.)
- [x] Iterations and data files (CSV/JSON), per-iteration variable sets.
      (CSV supports quoted commas/quotes/newlines; JSON accepts an array of
      objects with scalar values. With a data file the row count is the
      iteration count, otherwise the iterations field is used. Validation is
      inline before Run.)
- [x] Chained variables between requests (set from response JSON/header).
      (`extract` rows on each request: `{name, source: json|header|status,
      path}`; values are run-scoped, reset per iteration, shadow data-file
      values for later requests, and are never written back to the collection.)
- [ ] Headless `htk api run <collection>` with JSON + JUnit reports for CI;
      document exit codes and secrets handling.
- [ ] Scripting decision executed:
      **Option A (recommended first):** declarative test/assertion API only.
      **Option B:** sandboxed JS (`pm.*` subset) for pre-request/tests. Requires
      a JS engine choice, a restricted API surface, timeouts and no host access;
      budget most of this phase's risk here.
- [ ] OpenAPI 3 import (paths, params, request bodies, security schemes) if time
      allows after Postman parity.
- [x] Tests: runner ordering/failure/reporting, data iteration and extraction
      chaining. (`test/api_runner_test.dart`, `test/api_runner_view_test.dart`;
      scripting is intentionally not implemented, matching Option A.)

#### Phase 3 desktop semantics (implemented)

- **Runner tab** (sidebar: Collections / History / Runner) configures a target
  collection or folder, iteration count, optional CSV/JSON data-file path,
  stop-on-failure and the existing environment selector. Run is disabled while
  offline, while a data file is invalid, and while another run is active; Stop
  cancels after the in-flight request. Requests execute in saved tree order
  from the stored collection, never from drafts, so unsaved edits are ignored
  and cannot be mutated by a run.
- **Variable precedence with a run** is request → run → environment →
  collection → globals. The run scope is seeded with the current data-file row,
  then chained values overwrite it for later requests in the same iteration;
  request variables still win over both. Extracted values reset at the start of
  each iteration.
- **Extraction** rows live in the request document as
  `{"extract":[{"name":"id","source":"json","path":"$.id"}]}`. `source` is
  `json`, `header` or `status`; `status` ignores `path`. Names must start with a
  letter or `_` and contain only letters, digits, `_`, `.` or `-`; JSON paths
  use the assertion path subset (dot keys, indexes, quoted keys, optional `$`)
  and are validated inline. A missing header/path or an invalid non-JSON body
  fails that extraction and marks the request row failed (which is what
  stop-on-failure reacts to).
- **Data files** are read from a typed path (no file picker): `.csv` uses the
  first row as headers and supports quoted commas, doubled quotes and embedded
  newlines; `.json` must be an array of objects with string/number/bool/null
  values. Short CSV rows are padded; extra cells, duplicate/empty headers,
  nested JSON values and empty files are rejected inline before the run.
- **Reports** are written to `~/Downloads/htk-run-<collection>.json` (or the
  injected download directory) automatically after a run and via Export. They
  contain request name/method/template URL, iteration, status, duration,
  assertion results, extraction names/found flags and missing variables — never
  resolved request headers or bodies. Authorization/Cookie-looking text, known
  session secrets and sensitive extraction names (`token`, `secret`, `password`,
  …) are masked. Runs themselves are not saved; only the report file persists.
- **Postman** import/export ignores `extract` rules: import reports a warning
  when a Postman item carries scripts/tests, and export reports that Extract
  rules will not round-trip.


### Phase 4 — Collaboration and scale (optional)

**Estimate:** 2–3 engineer-weeks · **Exit:** team-friendly sharing without
requiring cloud accounts.

- [ ] Workspace bundles/export (collections + environments + docs) for git.
- [ ] Folder-level variables/auth/tests and request inheritance.
- [ ] Search across collections/history; duplicate/move items.
- [ ] Optional file-watch reload for externally edited collections.
- [ ] Import/export fidelity report for Postman round-trips.
- [ ] Only if requested: accounts, sync, shared workspaces, monitors.

### Summary

| Phase | Scope | Estimate |
|---|---|---|
| 1 | Request client, collections, history, Postman import/export | 1.5–2 weeks |
| 2 | Environments, secrets, auth, assertions, multipart/GraphQL | ~2 weeks |
| 3 | Runner, data files, CI, optional JS scripts, OpenAPI | 2–3 weeks |
| 4 | Collaboration/scale (optional) | 2–3 weeks |
| **Total** | Postman-equivalent core, without cloud | **7–10 weeks** |

Two engineers (core engine vs UI) should land the same scope in roughly 4–6
weeks; Phase 3 scripting remains the largest single risk.

## 6. Open decisions

| Decision | Options | Recommendation |
|---|---|---|
| Scripting | Declarative assertions vs sandboxed JS `pm.*` | Declarative in v1; JS only if Postman script compatibility is a hard requirement |
| Secret storage | JSON vs Keychain vs both | Keychain for secrets; references in environment JSON |
| Collection format | One file per collection vs one workspace file | One file per collection (git-friendly), workspace index |
| Execution path | Direct upstream vs through HTK proxy/capture | Direct by default; optional “send through proxy and capture” toggle |
| HTTP version | Auto vs explicit h1/h2/h3 | Auto (h3 via SVCB/Alt-Svc), explicit override per request |
| History retention | Session-bound vs capped global | Capped global SQLite, configurable in Settings |

## 7. Risks

- **Script sandbox:** arbitrary JS is the largest security/compatibility cost;
  never run untrusted scripts with host access. Prefer declarative tests first.
- **Postman compatibility drift:** import/export is a moving target; keep a
  fixture suite and publish a fidelity report.
- **Secrets:** environment files must never contain plaintext tokens; redact
  values from logs, history and exported bundles unless explicitly included.
- **Engine divergence:** replay and API client must share one sender so redirect,
  trailer, TLS and h3 behavior cannot drift.
- **Scope creep:** cloud sync, monitors and a hosted mock server are separate
  products; keep them out of the core phases.
- **Storage migrations:** collection JSON needs a version field and tolerant
  reader from day one.

## 8. Definition of done (per phase)

- Rust: `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D
  warnings`, `cargo test --workspace` green; scale test once.
- Flutter: `flutter analyze` clean, full `flutter test` green, macOS integration
  test for the new page; no `flutter run` required for CI.
- Real-traffic check against a local origin, including an HTTPS request and an
  h3 request where applicable.
- Docs updated (phase-1 capability table, phase-2 UI table, this tracker).
- No secret values in logs, history, exports or test fixtures.

## 9. Tracking log

| Date | Phase | Change |
|---|---|---|
| 2026-11-29 | — | Document created; scope, architecture and four-phase plan agreed |
| 2026-11-29 | 1 (core) | `api-core`: generic request engine (h1/h2/h3, redirects, timeouts, TLS verify-off, content decoding, trailers), collection JSON + history SQLite storage, and the six `CaptureService` RPCs with daemon wiring and core tests |
| 2026-11-29 | 1 (UI) | `api-ui`: desktop API rail, collections/builder/response/history, captured→draft and Postman v2.1 round-trip, merged with the core contract |
| 2026-11-29 | 1 (verify) | End-to-end against the installed daemon: GET, JSON POST, collection save/list/delete and history; full gates green |
| 2026-11-29 | 2 | Environments/variables/Keychain secrets, auth incl. OAuth2 and Digest, multipart/GraphQL, cookies, assertions Tests tab, history redaction; merged and gated |
| 2026-11-29 | 2 (core) | `api2-core`: additive `RequestSpec` fields `body.mode:"multipart"` (text + file fields, generated boundary, per-file 32 MiB / total 64 MiB or `max_body_bytes` when smaller, sanitized filenames and extension-inferred content types, `Content-Length` by the transport), `body.mode:"graphql"` (validated JSON object, `application/json`), `auth:{"type":"digest"}` (RFC 7616 MD5/SHA-256, `qop=auth` + legacy no-qop, one retry, clear failures), and a persistent per-`context_id` cookie jar at `~/.htk/api-cookies.json` (0600, 2000 cookies/context, 4 KiB/cookie, domain/path/secure/expiry matching, Set-Cookie from redirects). Tests cover local-origin multipart/GraphQL, cookie set/send/redirect/scope/expiry/context/persistence, Digest MD5+SHA-256/legacy/failure/non-Digest 401, and no secret values in errors |
| 2026-11-29 | 3 (UI) | `api3-ui`: sidebar **Runner** tab (collection/folder target, iterations, CSV/JSON data file, stop-on-failure, Run/Stop, streamed rows and summary), request `extract` rows with an Extract editor in the Tests tab, run-scoped chained variables, inline data-file validation, and a redacted `~/Downloads/htk-run-<collection>.json` report. No core/proto changes; unit + widget coverage added and full Flutter gates green |
