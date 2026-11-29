# API Testing Client (Postman-style)

Tracking doc for the API client workspace: collections, request builder,
environments, tests and collection runs, alongside HTK's capture/proxy tooling.

| | |
|---|---|
| **Status** | Phase 3 complete and shipping in `0.6.0`; Phase 4 (collaboration/sync) optional |
| **Baseline** | `b4a9077`, app `0.5.0+6` |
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
- [x] Add `SendApiRequest` RPC and daemon wiring (headless `htk api run`
      exists; a one-shot `htk api send` CLI remains a follow-up).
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

#### Phase 3 headless runner semantics (core/CLI, implemented)

`htk api run [<collection-id-or-path>]` loads the desktop collection document
directly (`~/.htk/collections/<id>.json`, a raw collection file, or a stored
wrapper with a `document` string), flattens folders depth-first in saved order
and executes every request sequentially through `ApiClient` (direct-to-origin,
no MITM capture).

```
htk api run col_8f2a1c --environment staging
htk api run --collection ./Payments.postman.json --data rows.csv --iterations 3
htk api run col_8f2a1c --report json:report.json --report junit:junit.xml
htk api run col_8f2a1c --fail-fast --timeout-ms 5000 --http-version h2
htk api run col_8f2a1c --secrets env --secrets-file ./ci-secrets.json
htk api run col_8f2a1c --secrets keychain --environment staging
```

- **Variables** resolve with request → run scope (iteration data + extracted
  values) → environment → collection → globals. `{{name}}` is recursive with
  the desktop depth cap (5) and cycle protection; `\{{name}}` emits a literal
  `{{name}}`; unresolved names stay literal and become warnings.
  `--environment <id|path>` reads `~/.htk/api-environments/<id>.json` (or a
  path) and `--globals <path>` reads `~/.htk/api-globals.json`; malformed
  files are warnings, not fatal. Secret variables are resolved without
  writing values to disk:
  1. `HTK_SECRET_<UPPER_SNAKE(variable-name)>` (portable, CI-friendly), then
  2. `--secrets-file <path>` (a JSON object of name → value), then
  3. on macOS, the login Keychain through
     `security find-generic-password -s tools.htk.htkDesktop -a <account> -w`,
     with accounts `api.request.<requestId>.<key>`,
     `api.environment.<envId>.<key>` and `api.globals.<key>` tried in that
     order.
  `--secrets env|keychain|auto` selects the sources (default `auto`: env/file
  first, then Keychain on macOS). Missing secrets warn with the variable name
  and accounts checked; values never appear in warnings or reports.
- **Auth** matches the desktop: `inherit` takes the collection auth, `none`
  disables it, Basic/Bearer/API key become headers or query rows, Digest is
  passed to the core transport, and OAuth 2.0 client-credentials/password
  grants fetch a token through `ApiClient` with an in-memory per-run cache
  (honouring `expires_in` minus a 30 s skew). No token is ever written to disk
  or a report.
- **Assertions** are a faithful port of `lib/src/api/assertions.dart`: status
  equals/inRange/oneOf, duration lessThan/atMost, header exists/equals/contains,
  body contains/equalsJson/JSON-path exists/equals/contains, and content-type
  contains. The same 100-assertion and 2 MiB JSON caps apply, and results carry
  the same expected/actual/description text, so CLI and UI agree.
- **Chained values** use an additive request field:
  `"extract":[{"name":"token","source":"json","path":"$.token"},
  {"name":"session","source":"header","path":"x-session"},
  {"name":"code","source":"status"}]`. A successful extraction writes a run
  variable used by later requests and later iterations. In one iteration an
  extract overwrites a same-named data value; the next iteration re-applies
  its data row, which overwrites the previous iteration's extract.
  Extraction failures are warnings, never request failures.
- **Data/iterations**: `--iterations N` (default: data row count, else 1) and
  `--data <csv|json>`. CSV needs a header row (RFC 4180 quoting); JSON is an
  array of objects. Data values enter the run scope for every request in that
  iteration and override environment/collection/globals, but not request
  variables. Extra iterations without data rows produce a warning.
- **Exit codes**: `0` when every executed request/assertion passes, `1` when
  any request or assertion fails, `2` for usage/configuration errors (missing
  collection/environment, bad data or iteration count, unwritable report).
  `--fail-fast` stops after the first failed request/assertion.
- **Reports**: `--report json:<path>` and `--report junit:<path>` (or
  `--report-json` / `--report-junit`) record per-iteration/per-request status,
  duration, assertion results, extraction warnings and run warnings. An
  existing report file is overwritten with a warning printed to stderr. The
  stdout summary is `N requests, M assertions, P passed, F failed`; `P`/`F`
  count assertion results plus request-level checks for requests without
  assertions, so a transport failure is never hidden. JSON reports use
  `schema_version: 1`; JUnit emits one suite per iteration and one testcase
  per assertion (or per request when it has none).
- **Secrets**: report URLs go through the history redactor (sensitive query
  names masked), and every report string is scrubbed of resolved
  Authorization/Cookie/API-key/secret-variable values and OAuth tokens before
  it is written. Headless runs do not write API history. API history also masks
  multipart text fields whose names look sensitive (file rows keep their
  path/filename), alongside the existing JSON/urlencoded/multipart handling.

#### Phase 3 single-request send (`htk api send`, implemented)

```
htk api send --request ./req.json
htk api send --request '{"method":"GET","url":"https://api.test/health"}'
htk api send --request req.json --environment staging --json
htk api send --request req.json --secrets env --secrets-file ci-secrets.json
```

- `--request` accepts an inline JSON object or a path to one. The document is
  the desktop request item shape (`method`, `url`, optional `headers`,
  `params`, `body`, `settings`, `auth`, `variables`) or a bare `RequestSpec`
  (`headers` may also be an object map). `method` and `url` are required.
- Variables resolve with the same precedence and helpers as `htk api run`
  (request → environment → globals), and `--environment <id|path>`,
  `--globals <path>`, `--secrets env|keychain|auto` and `--secrets-file` behave
  identically. Basic/Bearer/API-key/Digest/OAuth 2.0 auth is resolved the same
  way, including the in-memory OAuth token cache.
- The response is printed as `status`, `protocol`, `duration`, `size`, headers,
  trailers (when present), a blank line, then the raw body. `--json` emits one
  object with `status`, `protocol`, `duration_ms`, `final_url`,
  `redirect_count`, `headers`, `trailers`, `body_size`, `body` (UTF-8) or
  `body_base64` (binary), plus optional `error` and `warnings`.
- Exit status: `0` for any HTTP response (including 4xx/5xx), `1` when the
  transport failed (status 0), `2` for usage/config errors (missing file, bad
  JSON, missing method/URL, bad `--timeout-ms`/`--http-version`). Errors and
  warnings are scrubbed of resolved secret values. A single send never writes
  API history or a report file.

Known caveats: no scripts are evaluated (declarative assertions only); folder
selection/filters are not exposed yet (the whole collection runs); the
in-app runner stays Phase 3 UI work. Cookies are on by default in the CLI
(`--no-cookies` disables them) and use the same `~/.htk/api-cookies.json` jar
as the daemon, except `htk api send`, which uses an in-memory client and writes
no cookie file. `~` expands in collection/environment/globals/data/report
paths. Secret values from `--secrets-file` are held in memory only; do not
commit that file.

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
      inline before Run. `htk api run --data …` implements the same file shapes.)
- [x] Chained variables between requests (set from response JSON/header/status).
      (`extract` rows on each request: `{name, source: json|header|status,
      path}`; values are run-scoped, reset per iteration, shadow data-file
      values for later requests, and are never written back to the collection.)
- [x] Headless `htk api run <collection>` with JSON + JUnit reports for CI;
      collection/folder path or id, environment/globals, iterations, data,
      fail-fast, timeout/http-version, cookie-jar switches; exit codes and
      secret-free reports documented.

- [x] Scripting decision executed: **Option A** — declarative
      test/assertion API only (shipped in Phases 2–3). Option B (sandboxed JS
      `pm.*` pre-request/tests) remains out of scope for desktop v1; it would
      need a JS engine choice, a restricted API surface, timeouts and no host
      access.
- [x] OpenAPI 3 import (paths, params, request bodies, security schemes) if time
      allows after Postman parity. (`lib/src/api/openapi.dart`: OpenAPI 3.0/3.1
      **JSON or YAML** — YAML is parsed with the pure-Dart `yaml` package
      (anchors/aliases resolved, recursive aliases rejected) and then converted
      to the same JSON value; tags become folders, `servers[0].url` becomes the
      collection `baseUrl` variable, path/query/header parameters become
      variables/rows (optional rows disabled), JSON/urlencoded/multipart/raw/
      base64 bodies, Basic/Bearer/API-key auth with an OAuth 2.0 Bearer warning,
      local `$ref` resolution with cycle/depth guards, 2 MiB input and 2000
      operation caps, per-operation warnings.)
- [x] Standalone OpenAPI import panel. (`lib/screens/openapi_import_page.dart`:
      paste JSON/YAML or a path (`.json`/`.yaml`/`.yml`), optional collection
      name, busy/error/warnings with counts, `onImported`/`onClose`; hosts may
      use `importOpenApiSource`.)
- [x] Host wiring: the OpenAPI panel is mounted from the API collection
      toolbar and saves the imported collection through the daemon.
- [x] Core/CLI tests: runner ordering/failure/reporting, data iteration,
      extraction, OAuth, assertion parity and secret-free reports.
      (`core/crates/htk-core/tests/api_runner.rs`.)
- [x] Tests for the OpenAPI importer and panel: fixtures for 3.0/3.1, tags,
      params, bodies, auth, `$ref` cycles, YAML parity/anchors/malformed input
      and caps (`test/api_openapi_test.dart`), plus paste/path/error/warnings/
      callback, busy and a11y panel tests (`test/openapi_import_page_test.dart`).
- [x] Postman test-script mapping (declarative only): item `event` scripts with
      `listen: "test"` are scanned for literal, common assertions —
      `pm.response.to.have.status(200)`, `pm.expect(pm.response.code).to.eql(200)`,
      status class/`within` ranges, `responseTime` below/at-most,
      header get equals/contains/exists, `pm.response.json()` JSON-path
      equals/contains, and `pm.response.text()` contains. Whole JS literals are
      decoded (quotes, escapes, `\u`/`\x`) but never executed; template
      interpolation and expressions are rejected. Unmapped statements produce a
      value-free warning. Export omits declarative tests with a warning, as it
      does for Extract rules.
- [x] Tests: runner ordering/failure/reporting, data iteration and extraction
      chaining. (`test/api_runner_test.dart`, `test/api_runner_view_test.dart`;
      scripting is intentionally not implemented, matching Option A.)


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
weeks. Phase 3 scripting was resolved as Option A (declarative assertions);
sandboxed JS remains a separate, optional track.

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
| 2026-11-29 | 3 | In-app and headless runners, data iterations, extraction, JUnit/JSON reports, OpenAPI 3 import wired into the API page; merged and gated |
| 2026-11-29 | 3 (core/CLI) | `api3-core`: headless `htk api run` (`core/crates/htk-core/src/api_runner.rs`): folder-ordered execution, desktop variable precedence/escaping/depth limits, environments/globals, Basic/Bearer/API-key/Digest/OAuth2 (client-credentials + password, in-memory cache), the full assertion engine with caps, `extract` chained variables (JSON/header/status), CSV/JSON iterations, `--fail-fast`, timeout/HTTP-version overrides, JSON + JUnit reports, exit codes 0/1/2 and secret-scrubbed output. Tests: local-origin runner integration (ordering, variables, data, extraction, fail-fast, assertion parity, OAuth, reports, config errors) and CLI report/exit-code coverage |
| 2026-11-29 | 2 (core) | `api2-core`: additive `RequestSpec` fields `body.mode:"multipart"` (text + file fields, generated boundary, per-file 32 MiB / total 64 MiB or `max_body_bytes` when smaller, sanitized filenames and extension-inferred content types, `Content-Length` by the transport), `body.mode:"graphql"` (validated JSON object, `application/json`), `auth:{"type":"digest"}` (RFC 7616 MD5/SHA-256, `qop=auth` + legacy no-qop, one retry, clear failures), and a persistent per-`context_id` cookie jar at `~/.htk/api-cookies.json` (0600, 2000 cookies/context, 4 KiB/cookie, domain/path/secure/expiry matching, Set-Cookie from redirects). Tests cover local-origin multipart/GraphQL, cookie set/send/redirect/scope/expiry/context/persistence, Digest MD5+SHA-256/legacy/failure/non-Digest 401, and no secret values in errors |
| 2026-11-29 | 3 (openapi) | `api3-openapi`: standalone OpenAPI 3.0/3.1 JSON importer (tags→folders, baseUrl, path/query/header params, JSON/form/multipart/raw/base64 bodies, security schemes, local `$ref` guards, caps) plus the standalone import panel and API-page host wiring |
| 2026-11-29 | 3 (UI) | `api3-ui`: sidebar **Runner** tab (collection/folder target, iterations, CSV/JSON data file, stop-on-failure, Run/Stop, streamed rows and summary), request `extract` rows with an Extract editor in the Tests tab, run-scoped chained variables, inline data-file validation, and a redacted `~/Downloads/htk-run-<collection>-<UTC stamp>.json` report (`-1`, `-2` on collision). No core/proto changes; unit + widget coverage added and full Flutter gates green |
| 2026-11-29 | 3 (hardening) | Headless runner secrets (`HTK_SECRET_*`, `--secrets-file`, macOS Keychain via `security`, `--secrets env\|keychain\|auto`), recursive JSON body redaction for API history, `~` expansion for all runner paths, report overwrite warning, and an h2-origin SSE integration test; docs and the 0.6 manual QA checklist refreshed |
| 2026-11-30 | 3 (polish) | `htk api send` (inline/file RequestSpec, env/globals/secrets, human + `--json` output, exit 0/1/2, no history), OpenAPI YAML import via the pure-Dart `yaml` package (anchors/aliases, malformed-input and recursive-alias guards; JSON converter unchanged), Postman `event` test scripts mapped to declarative assertions with value-free warnings, UTC-timestamped in-app report filenames (`-1`, `-2` on collision), and multipart text-field redaction in API history; tests and docs refreshed |
