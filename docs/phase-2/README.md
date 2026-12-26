# Phase 2 — desktop UI on the daemon

Status: **desktop v1 feature-complete** — live capture, inspection, search, filters, replay,
rules/mocks, breakpoints, explicit session control, jump-to-request paging, sessions/export and
WebSocket/body tooling are wired; the remaining items below are follow-ups rather than missing core
flows.

## What is connected

| Piece | State |
|---|---|
| Dart gRPC client (`lib/src/daemon/htk_client.dart`) | connect + bearer token, `StartSession`, `StopSession`, `StreamEvents`, `GetBlobRange`, `RenameSession`, `DeleteSession`, `ExportSession`; `PairingService` covers `GetRemoteStatus`, `SetRemoteAccess`, `BeginPairing`, `ListDevices` and `RevokeDevice` |
| Live model (`lib/src/daemon/live_capture.dart`) | maps events onto rows, lazy request/response body fetch, raw body bytes, dropped-event counter |
| Live screen (`lib/screens/live_capture_screen.dart`) | virtualised list, header/body/overview inspector, connection states |
| Entry point (`lib/main.dart`) | plain `flutter run -d macos` starts the live UI; `-t lib/live_main.dart` is an alias |
| Body editor | Monaco **bundled offline** (no CDN), WKWebView pane, product theme, language detection; binary bodies stay text |
| Body bytes | the selected exchange exposes the raw response bytes (`selectedBodyBytes`) alongside the rendered text; request bytes load lazily via `loadRequestBody()` (`selectedHasRequestBody`, `selectedRequestBodyBytes`, loading/error state) and are dropped when the selection changes |
| Body renderer (standalone) | `lib/screens/body_inspector_view.dart` — content-aware **Pretty / Raw / Hex** viewer: JSON tree with expand/collapse, image preview, multipart/form decoders, native gRPC and gRPC-Web frames (binary or base64 `-text`, per-message flags/lengths, trailer frames; compressed messages are inflated for `grpc-encoding: gzip`/`deflate` via `dart:io`, with a “decompressed” note, while `identity`/absent stays as-is and unsupported encodings or malformed data fall back to hex with a clear note), a protobuf **wire** tree for `*protobuf*` / gRPC payloads (schema-less fallback; an imported `.proto` schema adds named fields — see the gRPC schema row) with varint, 32/64-bit and length-delimited text/nested/hex values plus depth and field caps, 256 KiB hex/JSON caps, inline copy confirmation and timestamped save (Downloads by default); parsers live in `lib/src/body/body_content.dart` |
| gRPC trailers | gRPC-Web trailer frames in the body render a `grpc-status` / `grpc-message` table; HTTP trailers stay in the Headers tab, and bodies without a trailer frame point there instead |
| Body tab | Request/Response switch (default Response): Request lazily fetches the captured body on first view and renders it read-only in the content-aware viewer, with loading, no-body, not-loaded and error+Retry states; Response defaults to the **View** renderer and offers **Edit** with Monaco (or the plain-text fallback for binaries and tests). Side and mode return to Response/View when the selected exchange changes |
| Replay from the inspector | button sends the stored request; replays are recorded into the active session and appear as rows |
| Editable request headers | the Headers tab edits values, adds/removes rows, resets one header or all; edits are per-row UI state and only travel with the next replay (removals are sent as `remove_headers`; response headers stay read-only) |
| Body override | Monaco edits are sent with Replay only after Edit was opened for that exchange; viewing a body, or an unchanged editor, sends no override |
| WebSocket Frames tab | virtualised list for a 101 exchange with sequence / direction / opcode / payload size / preview columns and Refresh (frames flush within ~100 ms, or at 200 buffered frames/connection close). While the daemon reports the tunnel live the tab also refreshes once per second, which updates `live`/`max_frame_payload_bytes` and disables the composer within a tick of the close without a manual Refresh; the timer restarts on exchange change and is cancelled when the socket closes or the tab is disposed. Direction (All, Client→Server, Server→Client) and kind (All, Text, Binary, Control) filters plus a text search with two scopes: **Preview** filters the 256 B preview locally, **Full payload** debounces (250 ms) and asks the daemon to search complete messages — text for ordinary queries, binary by byte sequence for even-length hex queries (first 64 KiB indexed) — showing "N of total matching". A reassembled message appears once with a `reassembled` tag on its first frame; continuations are not returned as duplicate hits. Direction/kind filters stay local and compose with either scope; the list has a filter-specific empty state with Clear, and row selection survives Refresh and clears on exchange change. Selecting a frame opens the payload detail below |
| WebSocket frame detail | `FrameDetailPane` (`lib/screens/frame_detail_pane.dart`): header facts (including `message N B`, `reassembled` / `fragment #N` / `injected` tags), lazy payload blob loading with retry, Text/JSON/Hex views (JSON only for objects/arrays), inline Copy/Save (`ws-frame-<sequence>.txt\|json\|bin`, Downloads by default), 256 KiB hex/JSON caps, and preview-only notes for uncaptured or truncated frames. Opening the first frame of a fragmented message loads the complete reassembled payload and reports truncation against the message size; continuation frames point at their message start |
| WebSocket frame composer | the Frames header's **Compose** panel (and **Edit & send** in the frame detail for a captured text/binary/ping/pong frame) sends a frame into the **live** tunnel through `SendWebSocketFrame`, or a **Fragments** message through `SendWebSocketFrames`: direction Client→Server / Server→Client, kind Text / Binary (base64, validated) / Ping / Pong, a single-line payload editor with inline validation (base64, 125 B control cap, daemon cap), Send (⌘↵) and Close (Esc). Fragments mode splits the payload into 2–256 frames (count field; text/binary only) as one atomic message — the first keeps the opcode, continuations follow, only the last sets FIN — and the capture shows one reassembled injected message. Sends are enabled only while the daemon reports the socket live (`WebSocketFramesResponse.live`); a closed exchange shows a clear disabled state and the detail pane hides **Edit & send**. The returned captured frame is appended to the list in sequence order (deduped against Refresh) with the selection kept, direction/kind filters applied, and errors shown inline. **Edit & send** copies the payload (blob when available) into the editor and never mutates the stored capture; injected rows carry the `injected` flag and flow through reassembly, the payload budget and full-payload search like relayed frames |
| Server-Sent Events tab | an exchange whose response `content-type` is `text/event-stream` (parameters allowed) gets an **Events** tab beside Overview/Headers/Body; Frames stays WebSocket-only. `SseEventList` lists events oldest-first with sequence / event name / id / size / data preview, a LIVE badge for events delivered inline on the capture stream, and a per-event truncated marker. The tab loads stored events on open and merges live `CaptureEvent.sse` updates by sequence, so a stream that never closes keeps appending; stored events are capped at 10k per exchange (oldest rows evicted, live updates unaffected), and selection is keyed by sequence and survives appends and Refresh. Selecting an event shows its full data through the existing `BodyInspectorView` (Pretty/Raw/Hex + Copy/Save) with event name/id/retry/size metadata; stored events fetch their blob lazily, live events render their inline bounded data. Empty, loading and refresh-error states are explicit, and the normal Body tab keeps showing the final buffered body (or the partial body while the stream is open) |
| Search | command-bar search over stored captures (method, URL, host, status, headers) backed by SQLite FTS5; the active method/status/host filter dimensions are forwarded to the daemon with the query and the first page is 100 results. A **Load more** bar appends the next page (newest results stay at the bottom), the banner and command bar show `N of total`, duplicates are suppressed, the selection follows its row, and Clear reloads the session |
| Session history paging | a session loads its newest 500 exchanges as before; when the daemon reports more, a **Load older** bar above the list prepends the next 500 while preserving order, selection, filters and live follow for the active session. The same bar carries **Go to request #**: entering a 1-based number (oldest = 1) loads older 500-row pages until that row exists, selects it, clears the client filter if needed and scrolls it into view; the daemon total is shown beside the field. The jump is a no-op while searching, out of range, or after the session changed mid-load, and live rows keep appending for the active session. |
| Session control | the command bar has compact **Stop** and **New session** actions (tooltips; keys `session-stop`/`session-new`). **Stop** calls `StopSession`, cancels the event subscription and leaves the selected rows visible while the header/status bar reads `closed`; it is hidden for historical sessions and idempotent when nothing is recording. **New session** starts a fresh `desktop HH:mm` session; when one is recording it first asks for confirmation, then stops the old session, refreshes the picker and attaches the live subscription to the new one. A start already in flight ignores further taps, and a failed stop leaves the active session and subscription untouched. Both actions and **Open setup** are also in `⌘K` |
| Settings | the rail's settings page shows read-only daemon/store/CA/views paths plus editable daemon settings (`max_sessions`, `max_session_exchanges`, WS frame/exchange payload budgets, breakpoint timeout, HTTP/3 listener, upstream CA paths, body budget). Values load through `GetSettings`, Save validates locally and persists through `SetSettings` to `~/.htk/config.json`, and the page states that a daemon restart is required. Numeric fields reject non-numbers and out-of-range values before an RPC. The same page offers **Appearance** (System / Dark / Light), applied immediately and saved to `~/.htk/ui.json`; System follows macOS, and the rail contrast button is a quick dark/light toggle |
| Daemon restart | **Settings → Daemon control** and **System → Daemon process** expose **Restart daemon** (also in `⌘K`): it cancels any queued crash restart, stops only a daemon this app owns, waits for the process to exit, calls `ensureRunning`, then retries the connection. An external daemon is never signalled; the action reports that it must be restarted from its own terminal/app and leaves the connection alone. A spinner and status/error text cover the whole attempt |
| Diagnostics | **Settings → Diagnostics** builds a report with app/daemon versions, OS and Dart version, daemon ownership/pid/state, connection/session/recording state, gRPC/proxy/HTTP/3 endpoints, counts (rows, sessions, paused, dropped events), paths with HOME abbreviated to `~`, the settings JSON (credential-named keys are `[redacted]`; invalid documents are omitted), and the last 200 lines (max 256 KiB) of `~/.htk/app.log` and `~/.htk/daemon.managed.log` with bearer/cookie/token/password shapes scrubbed. **Copy diagnostics** puts it on the clipboard; **Export diagnostics** writes `~/Downloads/htk-diagnostics-<UTC>.txt` (directory injectable for tests). Logs are read asynchronously and defensively; missing or huge files never block the UI or fail the action, and a status line confirms the result |
| Filter bar | a client-side strip under the column header filters the rows currently shown (live or search results) by method (Any/GET/POST/PUT/PATCH/DELETE/Other), status class (2xx–5xx) and case-insensitive host text; shows visible/total, a Clear action, and a filter-specific empty state |
| Saved views | the filter bar's **Views** panel saves/applies/deletes named method/status/host sets in `~/.htk/views.json` (directories created on demand; missing or malformed files fall back to none); the store path is injectable for tests |
| Retention | newest 50 finished sessions and 20k exchanges per session by default (`--max-sessions`, `--max-session-exchanges`), applied at daemon startup and when a session stops; unreferenced bodies are removed after 24 h |
| Session picker | command-bar session chip opens a list with state and counts; selecting loads the stored exchanges (newest 500, with **Load older** paging) and follows live updates only for the active session. Historical sessions get inline **Rename** (trimmed, non-empty; the active session is renamed too), **Export HAR** (`ExportSession` + blob fetch, written to `~/Downloads/htk-<safe-name>.har`, creating Downloads if missing and falling back to `$HOME`) and **Delete** with a confirmation step (the active session has no actions); deleting the selected historical session returns to the active one |
| HAR import page (standalone) | `lib/screens/har_import_page.dart` accepts a pasted HAR 1.2 document **or** a typed/pasted path (no file picker, no new package), an optional session name, and an Import action with busy/error/status states. `HarImportPage.onImport` is the host hook; `importHarWithClient(client, request)` reads a path for file sources and calls `ImportHar`, returning `HarImportOutcome` (session id/name/count) and invoking `onImported` so the host can select the new closed session |
| API client page | `lib/screens/api_client_page.dart` is the **API** rail destination: three sidebar tabs (**Collections** tree of collections/folders/requests with search, create/rename/delete, add request/folder and expand/collapse; **History**; **Runner**), a request builder (method picker, URL with query→Params, Send/Save with an unsaved dot, and Params/Headers/Body/Auth/Tests/Settings tabs) and a response pane (`BodyInspectorView` Pretty/Raw/Hex, status/time/size/protocol/redirects, headers/trailers, copy/save, inline transport errors). At ≥1100 px the three panes sit side by side; below that the response stacks under the builder. Collections and history are stored by the daemon through `ListApiCollections`/`SaveApiCollection`/`DeleteApiCollection`/`ListApiHistory`/`ClearApiHistory`; sends go through `SendApiRequest`. History is paged (offset/limit) and can reopen a request into the builder. Drafts live in a controller owned by the live screen, so a rail switch does not lose unsaved edits. `lib/src/api/` owns the versioned (`version:2`) collection/RequestSpec JSON, tolerant readers, Postman v2.1 import/export and history models. Postman import accepts a pasted document or path (no picker) and reports warnings; export writes `~/Downloads/htk-<collection>.postman.json` after a confirmation |
| API environments, variables & auth | the API page's environment selector opens a design-system manager for environments (`~/.htk/api-environments/<id>.json`, atomic writes, tolerant reads) and workspace globals (`~/.htk/api-globals.json`). Variables resolve request → environment → collection → globals across method, URL, params, headers, body, auth and settings; unresolved `{{name}}` stays literal and is listed in the builder, and `\{{name}}` escapes one. Secret variables are stored through new `htk/shell` `secretSet`/`secretGet`/`secretDelete` methods (Security.framework, service = bundle id), never written to JSON, and shown as `••••` after Save. Postman Environment JSON imports/exports by paste or path with secret flags. The Auth tab offers Inherit / None / Basic / Bearer / API key (header or query) / OAuth 2.0 (client credentials or password, token cached in memory until `expires_in`) / Digest (sent as `auth` in the RequestSpec). The Body tab adds multipart text/file rows (path, filename, content type, reorder, missing-file validation) and GraphQL query/variables; Settings sends `context_id` (collection id) and `cookies` (default on) with the existing timeout/redirect/HTTP-version/TLS options. Sends use the extended RequestSpec `auth`/`context_id`/`cookies` fields; the UI's own test suite covers variable precedence, masking/export omission, Keychain channel calls, auth headers and the exact spec |
| Variable preview in the builder | while editing, every `{{name}}` in the URL, Params/Headers keys and values, Auth fields and the plain-text/JSON/GraphQL body fallbacks is tinted in place: resolved = signal, secret = info, undefined = warning, and `\{{name}}` stays literal. Hover shows a compact design-system bubble near the pointer: `name = value` plus the defining scope (Request / Environment “Local” / Collection / Globals), secrets as `name = ••••` with “secret value”, and undefined names with “Undefined variable”. Resolution is display-only and mirrors Send: request → environment → collection → globals, disabled rows skipped, the same recursive depth guard, no Keychain reads and no draft mutation; the edited text is never rewritten. The URL hover is hit-tested against the editor's own text layout, so caret, selection, IME composing, placeholders and horizontal scrolling keep working. Monaco panes (raw/JSON/GraphQL) receive the masked preview map over the existing WebView bridge and render matching `htk-var-*` decorations plus a Monaco hover; live decoration refresh is JS-side and debounced 120 ms, a variable split across lines is decorated but has no hover (hover scans the current line), and the WebView path is verified manually (Dart payload tests cover only the bridge contract). Multipart rows and the numeric Settings fields are not highlighted |
| API collection runner & extraction | the API sidebar's third **Runner** tab keeps the builder/response and runs a selected collection (or folder) in saved tree order with an iteration count, optional CSV/JSON data file (typed path, no picker), stop-on-failure, the active environment, Run/Stop and streamed per-request rows (status, duration, assertion pass/fail, errors, extracted/missing variables) plus `N passed / M failed` progress. Requests are built by the existing document builder from the saved collection, never drafts; a run is in memory only and writes a redacted JSON report to `~/Downloads/htk-run-<collection>.json`. Data-file iteration variables sit above environment/collection/globals but below request variables; response extraction (`extract` rows in the Tests tab: JSON path, header or status) writes run-scoped values that later requests in the same iteration can use and never mutates the collection. CSV handles quoted commas/quotes/newlines; JSON accepts an array of objects; validation errors show inline before Run. Postman import/export warns that Extract rules/scripts are not converted. Runner reports export as redacted JSON, **JUnit XML** or **SARIF 2.1.0** for CI; sensitive query parameters are masked in the XML/SARIF URLs. |
| Send captured → API | the inspector's **Send to API** action (Overview toolbar and the Headers/Body replay bar) opens the captured method/URL/headers as a draft on the API page, loading the request-body blob when the daemon stored one. Hop-by-hop/framing headers are dropped; inline query rows become Params |
| Pause/resume + auto-follow | toolbar toggle; pause keeps the session and subscription, resume continues it; Follow is scroll-aware (turns off when you scroll away from the bottom and back on when you return) and scrolls to new rows |
| Keyboard navigation | Cmd/Ctrl+F focuses search, Escape clears it, Up/Down step the row selection (clamped) and keep the row visible; arrows are ignored while a text field has focus. `j`/`k` mirror Up/Down when the capture list owns focus; Cmd/Ctrl+1…8 jump to Capture, Rules, Paused, System, Devices, Settings, Import HAR and API; `?` opens the shortcut reference. See **Command palette** for `⌘K` |
| Share report | the selected exchange's Overview has **Share report** (also `⌘K → Share request report`): it builds a redacted Markdown or self-contained HTML report with request/response headers, bodies, timing, session/app metadata and a cURL reproduction. Authorization/cookie/token/API-key headers, sensitive query parameters, JSON keys, form fields and Bearer/JWT text are replaced with `[redacted]`; bodies are capped at 64 KiB and binary bodies are omitted. The dialog previews exactly what is copied or saved to `~/Downloads`; nothing is uploaded. |
| Copy as | **Copy as…** on the selected request's Overview (also `⌘K → Copy request as code`) opens a language/test picker with a live preview: cURL, HTTPie, JavaScript `fetch`, Python `requests`, Python `httpx`, Go `net/http`, Rust `reqwest`, raw HTTP, plus **pytest**, **Jest** and **Go test** regression tests. Snippets use the captured method, URL, headers and request body as-is (local use, not redacted); `Share report` is the redacted path. Copy confirms inline. |
| Timeline & diagnosis | the selected exchange's Overview shows a timing bar (DNS / connect / TLS / TTFB / download when the live daemon reports them, otherwise total duration) with a legend, plus a heuristic diagnosis for incomplete requests, 5xx/4xx, auth challenges, rate limits, redirect loops, CORS gaps, insecure cookies, JSON/content-type mismatches, error-shaped 200 bodies, plain HTTP to remote hosts and slow requests. Findings are advisory, derived only from the captured exchange. |
| Response diff | **Compare** on the selected request's Overview (also `⌘K → Compare with previous response`) finds the nearest earlier request with the same method/host/path (or the immediately previous row), fetches both response bodies, and shows status/header/body changes as a unified text diff with `- previous` / `+ current` markers. **Copy diff** copies the comparison; bodies are line-diffed up to 800 lines and the dialog says when truncation applies. |
| OpenAPI contract | **Contract** on the selected request's Overview (also `⌘K → Validate against OpenAPI contract`) accepts an OpenAPI 3.0/3.1 JSON or YAML document/path, matches the captured method/path (including server prefixes and `{path}` templates), checks required query/header parameters, request/response media types and JSON bodies against a practical schema subset (`type`, `required`, `properties`, `items`, `enum`, `allOf`/`anyOf`/`oneOf`, `nullable`, local `$ref`s). Findings are technical contract checks, not a security/compliance audit; the loaded spec is kept for the session. |
| Mocks | **Mock** on the selected request's Overview (also `⌘K → Mock selected response`) creates a mock from the captured status/headers/body, stores it in `~/.htk/mocks.json`, merges it into the live daemon rules (generated rules carry the `mock:` id prefix; hand-written rules are preserved) and opens the **Mocks** panel. The panel toggles individual mocks, deletes them and re-applies the library; disabled mocks stay in the file but are not emitted. Framing headers (`content-length`, `transfer-encoding`, `connection`, `keep-alive`) are omitted from generated mocks. OpenAPI/HAR mock generation, stateful/conditional responses and a headless CI mock server remain follow-ups. |
| DevTools clipboard HAR | **Import HAR from clipboard** (⌘K → Sessions) reads a HAR copied with Chrome DevTools "Copy all as HAR", opens the existing HAR page prefilled and auto-imports it; the imported closed session is selected. Postman, OpenAPI and HAR file/paste imports already live on the API/session pages. `.http`/Insomnia import remains a follow-up. |
| Session & JWT | the Overview's **Session** card detects a JWT in `Authorization`, common token headers or cookies, showing algorithm, issuer/subject/audience/scopes and an `expires in …` / `expired …` / not-yet-valid status. **View** opens a local decoder for the header/payload with Copy; signatures are not verified. Request `Cookie` values and response `Set-Cookie` attributes (`Secure`, `HttpOnly`, `SameSite`, `Domain`, `Path`, `Max-Age`, `Expires`) are listed, with expired cookies marked. OAuth 2.0 token exchange already lives in the API Auth tab. |
| Notes & tags | the Overview has a **Notes & tags** card per exchange: a free-form note and comma/space-separated tags, saved locally to `~/.htk/annotations.json` keyed by session + exchange. Duplicate tags are collapsed case-insensitively; empty notes/tags remove the entry. Saved views/filter presets were already available from the capture filter bar, and tag-based list filtering is supported. Optional shared annotations (Settings → Team sharing) sync notes/tags per `capture:<METHOD> <host><path>` fingerprint to a self-hosted relay workspace with author/time, offline queue, tombstones, conflict notices and a sync indicator; local annotations remain the default. |
| Plugin registry + JS hooks | **Settings → Plugins** and `⌘K → Manage plugins` store plugins in `~/.htk/plugins.json` with name, description, enabled state, hook ids and JavaScript source. **Run plugin on selected exchange** passes a redacted, bounded JSON input (method/URL/status/headers/body previews) to an `exchange` hook inside a bundled WebView harness; output, errors and timeouts are shown. The API Settings tab can also opt a request into enabled `request`/`response` hooks: transforms run in order against the real request document and response before assertions/display, with bounded bodies/output and clear errors. The sandbox is best-effort, not a security boundary. |
| Self-hosted team links | `htk share-server` serves encrypted team bundles from a local/self-hosted relay: random 192-bit ids, TTL pruning, 4 MiB default cap, optional upload/delete bearer token (`HTK_SHARE_TOKEN`), capability-based GET links, and `0600` storage. It also stores shared workspace notes/team comments (`GET /v1/workspaces/{workspace}/notes`, `POST /v1/workspaces/{workspace}/notes/sync`) with per-item author/timestamp/revision/tombstones, optimistic-concurrency checks + last-write-wins conflict reporting, validated path-safe workspace storage, request size limits, and bearer auth when a token is configured. Desktop Settings configures the relay URL, workspace key, local display name and Keychain token; **Upload & copy link** and import-by-link reuse the existing passphrase-encrypted bundle flow. TLS termination, rate limiting and durable storage are deployment responsibilities; shared notes are plaintext JSON on the relay, so use HTTPS/TLS; there is no per-user account or revocation UI yet. |
| Encrypted team bundles | the API page **Team bundle** action exports all or selected collections (including comments) as a password-protected local file. AES-GCM-256 with PBKDF2-HMAC-SHA256, random salt/nonce, no plaintext collection names or comments in the envelope; import previews names/counts, decrypts with a passphrase and renames colliding ids. Bundles omit environments, globals, history, cookies and Keychain secrets; cloud sync/links remain deferred. |
| Team comments | API requests have a **Comments** tab with author/time entries that survive collection and Postman export/import; share reports can include a redacted **Team comments** section. When shared annotations/team notes are enabled in Settings → Team sharing, team comments are added/edited/deleted through the workspace relay with author/time, sync status, offline queue and conflict notices; local collection comments remain the default and both can be shown side by side. Team comments live in `~/.htk/shared_notes.json` rather than collection exports. |
| Conditional breakpoints | pause rules can add URL/header/body conditions and response status ranges. The desktop evaluates them against paused requests/responses, auto-continues non-matches and leaves matching pauses in the Paused panel; conditions are stored in `~/.htk/pause_conditions.json` so the daemon rule JSON stays compatible. The daemon still pauses briefly before desktop auto-resume. |
| Stateful mocks | rules can define a cyclic response sequence with per-response status, headers and body; a concurrency-safe per-rule cursor advances on each match and resets on rule reload. Single mocks remain the fallback. |
| Process-level plugin sandbox | when Node and `/usr/bin/sandbox-exec` are available, plugin hooks run in a separate Node process under `--permission` and a Seatbelt profile denying network, writes and forking. Source/input travel over stdin, output is bounded, and crashes/timeouts become controlled failures. The WebView runner remains a fallback; residual file-read/memory risks and Finder `PATH` fallback are documented. |
| Recursive GraphQL validation | a bounded selection parser handles aliases, nested selections, fragments and directives, then walks `data` against the fetched schema for unknown fields, nullability, list/object shape, scalars and enums. The selected `operationName` chooses one operation from multi-operation documents; findings include paths and caps, and malformed or ambiguous documents fall back to envelope validation. |
| Plugin exporters | a plugin declaring the `export` hook can be run from the selected exchange via **Export with plugin**. The dialog previews selectable output, permits Copy, suggests a safe filename/extension and saves to Downloads with collision-safe naming. It never auto-runs or auto-saves. |
| Plugin custom views | a `view` hook renders plugin output for the selected exchange in a selectable, copyable local-only panel. The WebView harness uses a restrictive CSP and navigation/network lockdown, but remains best-effort isolation for user-authored code; in-page JS can still touch harness globals or block the renderer. |
| OAuth rotation & cookie jar | OAuth persists rotated refresh-token values and refresh/expiry metadata without storing access tokens. Requests can opt into attaching active local-jar cookies when no explicit Cookie header exists. |
| gRPC client/bidi streaming | the API tab's **gRPC bidi** composer supports client-streaming and bidirectional calls. It sends multiple schema-encoded, framed messages, supports half-close, and renders headers, sent/received messages, trailers, status, byte counts and errors. The daemon adds `BidiApiRequest` with h2 request streaming. |
| gRPC streaming transport | both stream composers support identity/gzip/deflate request compression, inbound decompression, `grpc-status`/`grpc-message`, `grpc-timeout`, safe redirect following and Auto/H2/H3 transport selection. HTTP/3 uses the existing SVCB/Alt-Svc discovery and h2 fallback in `auto`; explicit h3 errors if no target exists. |
| Insomnia import | the API import actions accept Insomnia v4 JSON exports, mapping workspaces, folders, requests, base environments, headers/params, bodies and common auth into a new collection with warnings for lossy fields. Secret-like environment values are omitted. |
| GraphQL persisted queries | the GraphQL editor accepts an Apollo-style persisted-query SHA-256 id; when present the request sends an `extensions.persistedQuery` envelope with the selected `operationName` instead of the full query text. |
| gRPC server streaming | the API tab's **gRPC stream** composer uses the imported/reflected schema to turn JSON into a protobuf message, frame it, and POST it as `application/grpc+proto` over h2. The daemon's `StreamApiRequest` forwards response DATA as it arrives; the dialog splits frames, decodes each message, and shows headers, trailers, status, duration and errors. Current scope is one unary request with a server-streaming response over HTTPS/h2; client/bidirectional streaming, redirects, compression and h3 remain follow-ups. |
| gRPC schema (import or reflection) | the gRPC and protobuf body bars open a schema dialog with two tabs. **Paste / path** loads a `.proto`; **Server reflection** connects to `host:port` (TLS or insecure, optional `key: value` metadata), calls `grpc.reflection.v1` with a `v1alpha` fallback, lists services/methods and converts `FileDescriptorProto` files into the same schema model. Selecting a method's input/output type picks the root message. Schemas are session-local and decode field names, scalar types, enums, nested messages, maps, packed repeated fields and unknown fields; gRPC cards and raw protobuf bodies switch to a selectable `proto` transcript. Reflection connects directly, outside the capture proxy. The same action is in the command palette and prefills the selected gRPC exchange's authority. |
| GraphQL request workspace | GraphQL requests are treated as a dedicated request type: the HTTP method picker and body-mode selectors are hidden, sends are always POST, and the builder shows **Query** and **Schema** tabs plus a GraphQL badge. The Query tab has stacked **OPERATIONS** and **VARIABLES** editors, an operation picker for multi-operation documents (selected name is sent as `operationName`), persisted-query ID, live syntax/schema validation, and a collapsible **SCHEMA** explorer with root-type tabs, search, expandable args/return types, checkboxes and generated queries. Monaco completion is schema-context-aware for root fields, nested selection types, arguments, input types, enums, variable definitions and inline fragments. The Schema tab supports endpoint introspection, local SDL/JSON schema files (`.graphql`, `.gql`, `.graphqls`, `.sdl`, `.json`), URL attachments, refresh, recent device-local locations in `~/.htk/graphql_schema_refs.json`, URL attachments shared with the request and local file refs kept on-device; valid endpoint URLs auto-introspect after a debounce. |
| Local explain | Overview **Explain** (also `⌘K → Explain selected exchange`) opens a local-only explanation of the selected exchange: headline, summary, likely cause, safe evidence (status, duration with the slowest phase, protocol, response type, presence of Authorization/cookie headers, `Retry-After`, redacted `Location`) and up to six next checks. Sensitive query values and `Location` URLs are redacted; Authorization and cookie values are never shown. **Copy** produces shareable text and states that no data left the Mac. This is deterministic diagnosis, not a model call. |
| Cookie jar & OAuth refresh | **Cookie jar** in the Session card and command palette lists cookies from `~/.htk/cookies.json` for the selected host or all hosts, marks expiry, supports add/edit/delete, imports captured Cookie/Set-Cookie values, copies active cookies as a Cookie header and prefills a captured API draft when no Cookie header exists. OAuth auth adds a refresh-token grant with an obscured token field; automatic rotation is not persisted. |
| Tag filtering | capture tag chips show counts and filter rows with OR semantics, combine with search/method/status filters and round-trip through saved views. **Clear tag filters** is also in the command palette. Shared annotations remain deferred. |
| GraphQL response validation | GraphQL requests show a compact **GraphQL response** summary above the body with pass/warn/fail findings for non-2xx status, non-JSON bodies, missing `data`/`errors`, error entries, null data and partial success. When a schema and parseable selected operation are available, response `data` is validated recursively for fields, aliases, nullability, list/object shapes, scalars, enums and fragments; findings include paths and caps. |
| Unified API import | the API sidebar has one **Import** action opening a menu for Auto-detect, Postman, OpenAPI, `.http`, Insomnia, cURL, gRPCurl, SoapUI/WSDL, HAR, Bruno and Requestly exports. Auto-detect reads pasted text or a file and routes to the matching importer, with a clear error when the format is unknown. cURL supports multiple commands, headers, data/JSON, multipart, auth/cookies and file references; gRPCurl supports multiple commands, shell continuations/quotes, `-plaintext`, `-insecure`, `-proto`/`-protoset`/`-import-path`, repeatable `-H`/`-rpc-header` metadata, `-d` JSON bodies, `-rpc-timeout`/`-max-time`, `-format`, `-vv` and reflection or service/method targets, mapping to stored gRPC requests (with clear warnings for local schema files that cannot be read and for `-plaintext` stream limitations); SoapUI project XML and WSDL 1.1/2.0 import SOAP operations into POST requests with generated XML envelope placeholders, SOAPAction/content-type headers (including SOAP 1.2 action parameters), basic auth when present, folders per service/port, and warnings for unresolved imports, non-SOAP bindings, WS-Security policies and MTOM/attachments. HAR 1.2 maps entries to API requests; Bruno accepts `.bru` and OpenCollection `.yml` request files including pre-request/post-response script blocks; Requestly accepts current v1.1.0 and legacy v1.0.0 export JSON with HTTP/GraphQL requests, folders, params, auth, bodies, schema URLs, scripts, environments (synced/local values, enablement and secret types) and custom JavaScript packages (inlined into any collection/folder/request script that calls `require()`), and reports skipped examples/non-HTTP kinds and malformed or unused custom packages as warnings. Imported scripts and custom packages can also `require()` safe pure-JS built-in shims (crypto, buffer, url, querystring, path, util, assert, events, atob/btoa) and curated compatibility packages (lodash, crypto-js, uuid, moment, dayjs, axios via sendRequest, qs); dangerous Node modules such as fs, child_process, net and http are blocked with clear runtime errors and import warnings, and unsupported npm packages are reported accurately. Postman export writes enabled declarative assertions as working `pm.test`/`pm.expect` checks, Extract rules as variable sets, and disabled assertions as inert `// htk:disabled-assertion` JSON markers that round-trip without executing in Postman. Export also writes a runnable gRPCurl shell script for gRPC requests, and gRPC snippets can be copied as gRPCurl commands. |
| `.http` import | the API toolbar imports pasted or file-based `.http` documents: comments, `###` request names, `@variables`, headers, multiline bodies and separators become a new collection with clear parse warnings. |
| Optional model assist | **Settings → AI assist (optional)** configures an OpenAI-compatible base URL and model; the API key is written to the macOS Keychain, while non-secret values live in `~/.htk/ai_assist.json`. It is off by default. **Explain → Ask model** loads the provider, validates the key and previews the exact redacted prompt, host and model before **Send**. Only the local explanation text is sent — no request/response bodies or header values. Provider errors are shown inline and the reply is labelled as fallible. |
| Text selection | every editable field and read-only text surface supports mouse drag selection: `HtkTextField` (single-line and multiline), Raw/Hex/pretty body text, JSON tree values, form/multipart/gRPC/header tables, Overview key/value values, WebSocket frame payloads and previews, API response headers/errors, and paused/rule preview text. Double/triple-click select a word/line where the platform provides it. Selection comes from a widgets-layer `TextSelectionGestureDetectorBuilder` (no Material `SelectionArea`, handles, toolbar or Overlay); `rendererIgnoresPointer` hands taps to that builder so RenderEditable's internal tap recognisers do not steal double/triple clicks. ⌘/Ctrl+A selects all, ⌘/Ctrl+C copies, and fields also support ⌘/Ctrl+X/V; there is no Material context menu. The design system's colours and layout are unchanged |
| Command palette | `⌘K` / `Ctrl+K` opens an overlay palette (the app's own Overlay, no second navigator) over the current page: search, grouped real actions (Capture, API, Rules, Paused, System, Devices, Settings, Sessions, Appearance), Up/Down highlight (disabled actions skipped), Enter runs, Escape (or `⌘K`) closes. Actions carry `KeyHint` shortcut chips where one exists: Capture/Rules/Paused/System/Devices/Settings/Import HAR/API, Focus search, Clear search, Follow, Pause/Resume capture, Toggle system proxy, Trust/Remove CA, Retry connection, Open sessions, New session, Stop session, Open setup, Pair a phone, New API request, API request history, System/Dark/Light appearance and the shortcut reference. Every entry is wired to an existing action; nothing is a placeholder. Built from product primitives only, with the design system's single blur surface. The System group includes **Restart daemon** beside **Retry connection** |
| Trailers | the Headers tab shows read-only `Request trailers` / `Response trailers` tables when present (gRPC status, checksums); the command-bar search covers them |
| First-run / offline panel | when the daemon is missing or the CA/proxy are not set up, the list pane shows numbered steps with **Start daemon** (probes `HTK_BIN`, `~/.cargo/bin/htk`, `/opt/homebrew/bin`, `/usr/local/bin`), Retry, Trust certificate and Enable proxy; once traffic arrives or both steps are done it gives way to the capture list. **System settings** is always available from the panel, and Skip/Dismiss with setup still incomplete leaves a compact **Capture is ready** strip (incomplete CA/proxy guidance plus **Open setup**) instead of a bare “Waiting for traffic”, so the dismissed path is reversible. This panel is the desktop onboarding/certificate wizard (daemon → CA trust → system proxy); the same three steps live on the System page, and `⌘K → Open setup` reaches it from anywhere. There is deliberately no separate onboarding route |
| Tooltips | `HtkTooltip` shows a palette-styled hint after 350 ms of hover, immediately when the control takes keyboard focus (the bubble stays while focused): every rail button names its section (and doubles as its semantic label), overlay close buttons explain themselves, header-row reset/remove actions use their action text, and search clear shows `esc`. Rail sections, the appearance toggle and palette actions carry `shortcut` chips. `HtkButton`/`HtkToggle`/`HtkTab` accept optional `tooltip`/`shortcut` hints |
| Rail navigation | the 48 px rail selects the main content: Capture (list + inspector), API, Rules, Paused, System, Devices and Settings, with a contrast button between Devices and Settings that switches dark/light. A rail click replaces the content pane, keeps the capture state (rows/selection/search/filters and scroll offset), shows the selected indicator, and never opens a scrim/modal. Keyboard: Tab reaches every rail button (Enter/Space activates, the section tooltip shows the `⌘1`…`⌘6`/`⌘8` chip), Cmd/Ctrl+1…8 switch sections, Cmd/Ctrl+F, Up/Down and the search/follow controls act only in Capture. The command-bar session picker remains an overlay because it is not a rail option |
| Rules screen | the rail's rules button switches the content pane to the full-pane rules editor: match on exact/`*.suffix`/`*` host, `host_regex`, method, `path_contains`, `path_regex` and delay; request actions (header set/remove, redirect, UTF-8/**base64** body replacement with an explicit base64 toggle, pause breakpoint); mock responses (status/body); scripted **WebSocket mocks** (subprotocol, ordered text/base64 frames, close-after); and response actions (header set/remove, status, UTF-8/base64 body replacement, response pause). The list has position numbers and move up/down (saved array order is evaluation order), **Export** copies the full document to the clipboard, and **Import** validates a pasted document before replacing the list in memory. Save persists via `SetRules`; nothing is written until Save. A **Match tester** panel evaluates method/host/path with the daemon's semantics and lists matching rules in order with their actions (first mock stops later rules) |
| Breakpoints | the rail's pause button switches to the full-pane Paused page listing paused requests **and responses** (`ListPaused`) with direction, status (responses), editable headers/body (base64 toggle for binary response bodies) and Continue/Abort (`ResolvePaused`). While connected the screen polls `ListPaused` every 1 s: the rail shows a count badge, a new breakpoint while Capture is selected switches to Paused, on any other section it only updates the badge, and leaving the page keeps it closed until another breakpoint arrives. Opening the page and resolving a breakpoint refresh immediately. A truncated request or response shows the configured `pause_body_limit_bytes` cap, and Continue without edits sends no body override (the proxy keeps the already-buffered body; capture storage still uses `max_body_bytes`). The daemon continues an exchange unchanged after the configured pause timeout (`--pause-timeout-secs`, default 120 s) |
| Devices page | the rail's device button opens **Devices**: a **Remote access** card (enable toggle, listen address defaulting to `0.0.0.0:8091`, Save/Apply, enabled/listening/error state, paired-device count, and a copyable colon-separated SHA-256 TLS fingerprint), a **Pair a phone** flow (`BeginPairing` returns a one-time code, host:port, fingerprint and expiry; the page shows a live countdown, an offline QR generated in-app by `qr_flutter`, and a copyable `htk://pair?host=…&port=…&id=…&code=…&fp=…` link, plus Refresh and Cancel), and the paired-device list (`ListDevices`: name, kind, paired/last-seen times and inline **Revoke** confirmation through `RevokeDevice`). Remote state is read through `GetRemoteStatus` and applied through `SetRemoteAccess`; pairing is blocked with an explicit message while remote access is off. Offline daemon, listener and RPC errors render as banners/cards and disable actions instead of throwing. The page is a single scrolling column and fits the 960×600 minimum. `⌘K → Pair a phone` switches to Devices and starts a code |
| Settings page | the rail's settings button opens the editable settings page described below (daemon proxy, HTTP/3 endpoint, store/CA/views paths plus persisted daemon settings) |
| Reconnect | when the event stream or an RPC drops, the source marks itself `reconnecting`, retries with exponential backoff (1 s → 2 s → 4 s … capped at 30 s), reattaches to the active session, and keeps the subscription single-instance; the command bar/status bar show **RECONNECTING** and the connection panel explains the retry. Manual **Retry** remains, and dispose cancels the pending timer |
| Upstream protocol | the inspector shows an `H2` badge for HTTP/2 origin exchanges and an Overview `Protocol` row (`h2` / `http/1.1`); the value travels with live events and stored rows |
| Copy actions | Overview copies the absolute URL or a `curl -X … -H …` command; header values with quotes/newlines are skipped and hop-by-hop headers are omitted |
| Session picker details | relative start time (`2m ago` … date) and a `current` marker; paused-and-empty shows a Resume empty state |
| System integration panel | **System** in the command bar (or the rail's certificate button) switches to the full-pane System page: enable/disable the macOS system proxy for the primary service and trust/remove the CA, with status detection and Refresh. It is no longer a modal |

The Phase 0 design spike moved to `lib/design_main.dart` (golden test only); the live screen reuses its
design tokens, primitives and `CaptureRow`. Launching plain `flutter run` before this change opened the static
spike, where nothing is clickable by design — a confusing failure mode now removed.

## Navigation

The rail is the only route selector: globe → Capture, send → API, rules → Rules, pause → Paused,
certificate → System, device → Devices, settings → Settings. Each button sets the selected section
and swaps the content pane next to the rail; the command bar and status bar stay in place. There is
no scrim, and the Capture page is not stacked under the others.

- Capture owns the list + inspector and all capture-only chrome (search, Follow, request count) and
  keyboard handling (Cmd/Ctrl+F, Up/Down). Its rows, selection, filters, search text and scroll
  offset are screen state, so they survive a round trip through another section.
- Rules, Paused and System reuse the former overlay widgets with `embedded: true`: the same headers,
  actions and Save/Refresh/Resolve semantics, with "Back to capture" replacing Close.
- The command-bar session picker is still an overlay; it is not a rail destination.
- While Capture is selected, a newly polled breakpoint switches to Paused. On any other section the
  badge updates without navigating. Leaving Paused does not reopen it for an unchanged count; the
  next increase switches again.
- The first-run/offline panel remains inside Capture (and opens System through navigation).

## Keyboard & accessibility

The four product primitives are real keyboard controls, not just pointer
targets:

- `HtkButton`, `RailButton`, `HtkTab` and `HtkToggle` participate in Tab
  traversal; Enter/Space activate them and disabled controls are skipped
  (`canRequestFocus: false`).
- Focus draws a 1 px `signal` ring two pixels outside the control. It is
  separate from the hover fill (`bg.raised`) and the selected fill
  (`signal.dim`), and adds no Material ink.
- Focusing a control shows its `HtkTooltip` immediately (mouse hover keeps the
  350 ms delay), so icon-only rail names and shortcut chips are keyboard
  visible too.
- Semantics: `HtkButton` → `button` + `enabled` + label; `RailButton`/`HtkTab`
  → `button` + `selected`; `HtkToggle` → `toggled`; all disabled forms report
  `enabled: false`.
- `⌘K`/`Ctrl+K` palette, `⌘1…8` sections, `⌘F` search, Up/Down and `j`/`k` row
  navigation, `Esc` close/clear, `?` shortcut reference. Row keys and `?` are
  suppressed while an editable field has focus; section shortcuts still work
  from a text field.
- Mouse text selection uses the same widgets-layer gesture detector as the
  Material text field but with no Material chrome: drag, double-click (word)
  and triple-click (line) work in fields and read-only inspector text.
  `⌘`/`Ctrl+A` selects all and `⌘`/`Ctrl+C` copies the selection; Cmd/Ctrl+X/V
  remain available in editable fields, and no context menu or Overlay is
  required.
- The palette and `?` panel use the app's Overlay via `OverlayPortal`; widget
  tests and embedded previews without an Overlay get the same panel inline.
  No second Navigator is created, and focus returns to the screen on close.

## Transport decision (accepted)

`grpc-dart` has no Unix-domain-socket transport. TCP loopback with the existing bearer token is therefore
**accepted for the Flutter desktop client**, not a temporary spike:

```sh
htk daemon --grpc 127.0.0.1:8090
```

UDS remains the default for the CLI, agents and headless use (`~/.htk/htk.sock`), and the daemon treats
UDS as its normal local transport. This exception is also recorded in
[ADR-0001](../adr/0001-daemon-architecture.md) (desktop transport exception, 2026-12-01).

Revisit when either **grpc-dart gains UDS support** or a **small Rust shim/FFI transport** is added (for
example for peer-credential auth on Unix). Switching transports must not change the protobuf contract or
the bearer-token handshake; the desktop client is the only piece that would move.

## Verified

`apps/desktop/tool/live_smoke.sh` starts a real daemon and a local origin, then
runs `test/live_daemon_test.dart` plus `test/live_daemon_sessions_test.dart`
sequentially against that temporary daemon:

```text
==> running live client tests
00:00 +1: streams a real request through the daemon
00:00 +2: stops and starts sessions against a real daemon
00:00 +3: jumps through real paged session history
00:00 +3: All tests passed!
```

That path is: Dart `HttpClient` → proxy → core → SQLite/blob → gRPC stream → model → `GetBlobRange`.
The session test stops a recording session (still connected, rows and selection
retained, `activeSessionId == null`, state `closed`, subscription detached) and
starts a fresh named session (new id/name, old rows cleared, a fresh request
recorded). It then generates 700 real proxied requests (`HTK_SMOKE_ROWS` to
change) and exercises `jumpToSession`: the oldest jump loads every older 500-row
page, middle/late jumps select the expected row, and out-of-range jumps are
no-ops.
Unit + widget coverage lives in `test/live_capture_test.dart`; the Frames tab has dedicated widget tests
for direction/kind/preview filtering, the no-matches state, selection across Refresh, selection reset on
exchange change, the one-second liveness timer (fake timers, stop on close/exchange/dispose) and the
fragmented composer (split count, continuation opcodes, control rejection). Keyboard coverage lives in `test/primitives_a11y_test.dart` (Tab order, Enter/Space,
focus rings, semantics, disabled controls), `test/tooltip_test.dart` (focus tooltips) and the palette /
section / j-k / shortcut-reference cases at the end of `live_capture_test.dart`. Diagnostics redaction,
log-tail capping and export filenames are unit-tested in `test/diagnostics_report_test.dart`; restart
ownership in `test/daemon_supervisor_test.dart` and the Settings/System busy/external states in
`live_capture_test.dart`. Devices coverage lives in `test/devices_page_test.dart` (remote toggle/save,
offer code/link/QR, expiry and refresh, revoke confirmation, offline/error states, 960×600 layout) and
`test/pairing_link_test.dart` (link encode/parse round-trips and validation). Variable-preview span
segmentation, scope precedence, recursive/secret resolution, the controller's span styles and the
Monaco payload live in `test/api_variable_text_test.dart`; builder highlighting, hover bubbles,
masked secrets, undefined states and unchanged send semantics in `test/api_variable_ui_test.dart`.
Full suite: **1341 passed, 5 skipped**; `flutter analyze` is clean. The live
files skip unless `HTK_LIVE=1`. `apps/desktop/tool/soak.sh` adds a bounded
2,000-request local soak (monotonic capture/store growth, an RSS ceiling,
status and pause/resume after the load), and
`apps/desktop/tool/verify_release.sh` checks the 0.10.30 DMG end to end
(checksum, image, read-only mount, bundle layout and plist/xcconfig/daemon
versions). The `http_10_close_origin_does_not_poison_the_upstream_pool` daemon
test drives two concurrent waves through a close-per-request origin;
the proxy only pools HTTP/1.0 responses with explicit keep-alive and retries a
failed pooled socket on a fresh connection. Session loading attaches the event
stream before fetching the page so a request captured during the load is not
lost.

## Performance at scale

The live screen is tuned for long sessions without changing visible behaviour:

- **Coalesced live updates.** `LiveCaptureSource` keeps row mutations synchronous (getters always see the
  latest event) but batches `notifyListeners`: the first event in a window flushes on a microtask, later
  events share one notification per `notificationWindow` (33 ms). A burst of 250 events therefore causes
  one rebuild, while a single event is still visible after one pump. `flushPendingNotifications()` is the
  test/debug flush hook and `dispose` cancels any pending window.
- **Cheap row reads.** `rows` is a stable `UnmodifiableListView` (the old `List.unmodifiable` copied all
  50k rows on every getter call). A monotonic `revision` invalidates a cached filtered projection only when
  a row is added or replaced.
- **Scoped rebuilds.** Live updates rebuild the list, command bar and status bar through `ValueNotifier`s;
  the inspector is only rebuilt when the selected exchange or its body-loading state changes, so a row
  burst never rebuilds the body viewer. Follow is a `ValueNotifier` too, so crossing the bottom threshold
  does not rebuild the whole screen.
- **One-pass filters.** `CaptureFilter.applyIndexed` hoists the active dimensions out of the loop and folds
  ASCII case without allocating a lower-case host/upper-case method per row; source indices are preserved.
  Both lists use `ListView.builder` with a fixed `itemExtent` and keep-alives disabled, so only the viewport
  (plus cache) is built.
- **Frames at 10k.** Direction/kind/preview filtering is a single pass with the search term prepared once,
  selected-frame lookup uses a sequence map instead of scanning all frames on every rebuild, and the detail
  pane still fetches a payload only for the selected frame. Full-payload search runs in the daemon over the
  FTS index (`N of total matching`); the local direction/kind pass still applies to its result page.

Measured in widget tests (debug, 1440×900): 50k live rows load, filter and select in **0.8 s**, a 50k-row
filter pass takes **1.1 s**, and 10k frames render, filter and select in **1.5 s**. Tests assert fewer than
200 built capture rows / 150 built frame rows and a 5 s budget. These are regression guards; the sustained
60 fps/RSS gate remains the macOS `integration_test/perf_s4_test.dart` run.


## System integration (macOS)

The **System** panel performs the two steps that make real browser traffic show up:

- **System proxy** — reads `networksetup -getwebproxy/-getsecurewebproxy`, writes via
  `networksetup -setwebproxy/-setsecurewebproxy <service> <host> <port>`. The service is resolved from the
  default route interface (`route -n get default` → `networksetup -listnetworkserviceorder`).
- **HTTPS certificate** — trusts `~/.htk/ca/ca.pem` in the **user** domain with
  `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db`, removes it with
  `security remove-trusted-cert`. Status is checked with `security verify-cert` (no admin needed).

The admin domain (`-d`, System keychain) is deliberately **not** used: when `security` runs as root from
`do shell script`, macOS refuses with *"The authorization was denied since no user interaction was
possible."* User-domain trust needs no admin prompt and is honoured by Safari/Chrome and most apps.

Only the proxy change runs through `osascript … with administrator privileges`. Both reads and the
certificate write are unprivileged. This is Apple-documented OS usage; no reference implementation was
consulted.

Manual certificate commands (if the panel ever fails):

```sh
security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db ~/.htk/ca/ca.pem
security remove-trusted-cert ~/.htk/ca/ca.pem
```

Safety net:

- The app shows a warning bar with **Disable proxy** whenever a loopback proxy is on but the daemon is
  unreachable (including at startup, before any connection succeeds).
- Quitting the app disables a proxy that the app itself enabled (`AppLifecycleListener.onExitRequested`).
- `htk system-proxy off` is the recovery path when the app is already closed, and `htk system-proxy on`
  does the opposite.

Recovery if the daemon stops while the system proxy is on:

```sh
networksetup -setwebproxystate "Wi-Fi" off
networksetup -setsecurewebproxystate "Wi-Fi" off
```

Not covered by automated tests (privileged): parsing and the panel are unit/widget-tested with a fake
`SystemIntegration`, but the actual `networksetup`/`security` writes are verified manually.

## macOS sandbox

The generated Flutter runner is sandboxed with only `network.server`; that blocked both
`network.client` and reads of `~/.htk/daemon-token`, so the app silently showed OFFLINE while the daemon
was healthy. Both entitlements files now set `com.apple.security.app-sandbox` to `false` and keep
`network.client`/`network.server`. A local proxy necessarily needs outbound networking and access to
`~/.htk`; revisit before distribution.

Note: `tool/live_smoke.sh` runs as an unsandboxed Dart process, so it cannot catch sandbox regressions —
always re-check inside the built `.app`.

## Packaging

`apps/desktop/tool/package_macos.sh` (or `make package-macos`) builds a
universal release daemon and Flutter app, bundles the daemon at
`Contents/Resources/bin/htk`, stamps both versions from `pubspec.yaml`, signs,
and writes a checksummed, styled DMG to `dist/`:

```sh
make package-macos
# dist/htk-0.2.0-2-macos-universal.dmg
# dist/htk-0.2.0-2-macos-universal.dmg.sha256
```

- The default signature is ad-hoc (`codesign --sign -`), verified with
  `codesign --verify --deep --strict`. It runs on the build machine but does not
  satisfy Gatekeeper elsewhere.
- `aarch64-apple-darwin` and `x86_64-apple-darwin` are built and `lipo`'d into
  one daemon (Flutter's macOS app is already universal); `DAEMON_ARCHS=host` is
  the single-architecture escape hatch.
- The DMG has a dark canvas background (1×/2×) with fixed window bounds and
  app/`/Applications` icon positions. Finder layout is skipped gracefully on
  headless CI; the image is still valid and checksummed.
- The app icon and menu-bar template glyph are generated from the design tokens
  (`make brand-assets`) and checked in.
- `CODESIGN_IDENTITY` selects a Developer ID; `APPLE_ID` + `TEAM_ID` +
  `NOTARY_PASSWORD` or `NOTARY_PROFILE` additionally submit with `notarytool`,
  staple the ticket and run `spctl`.
- `SKIP_BUILD=1`, `SKIP_DMG=1`, `SKIP_DMG_LAYOUT=1`, `KEEP_SYMBOLS=1`,
  `BUILD_NAME`/`BUILD_NUMBER` and `CARGO_TARGET_DIR` are supported; the script
  refuses non-macOS hosts.
- Full layout, signing/notarization variables, verification commands and the
  unsigned-install caveat live in [`docs/packaging.md`](../packaging.md).
- Manual CI: `.github/workflows/release-macos.yml` (`workflow_dispatch`) installs
  both Rust targets, runs the same script and uploads `dist/*`; no secrets are
  needed for unsigned.

Remaining distribution limits: builds are **unsigned by default**, the app is
macOS-only, and there is no auto-update, Sparkle feed or Mac App Store path. The
app is not sandboxed and the bundle is not hardened against tampering beyond the
code signature.

## Gaps

- Navigation is a single rail selecting content pages (Capture, Rules, Paused, System, Devices,
  Settings) plus the sessions overlay. The inline first-run/offline panel is the onboarding and
  certificate wizard (daemon → CA trust → system proxy), reachable later as System or `⌘K → Open setup`;
  there is deliberately no separate onboarding route or modal. Devices now owns remote access and
  pairing on the desktop side; the phone companion that claims offers and streams capture lands
  separately.
- Breakpoint badge polls `ListPaused` every 1 s, so a pause that arrives while another page is open can
  lag by one tick; opening Paused and resolving a breakpoint refresh immediately. Paused requests and
  responses buffer up to `pause_body_limit_bytes` (10 MiB default, 256 MiB ceiling, set in
  `~/.htk/config.json`), independently of `max_body_bytes` capture storage; request/response overrides
  are UTF-8 or base64 and cannot stream while paused.
- Server-Sent Events are parsed live only when the response body is not content-encoded (gzip/br/zstd
  `Content-Encoding` skips live parsing; the final body blob is still captured). Event data is bounded at
  1 MiB or `max_body_bytes` when smaller, an undelimited line at 2 MiB, and 10,000 **stored** events per
  exchange; past the cap the oldest stored rows are evicted (counted and logged once, blobs collected)
  while live subscribers still see every event, so sequences stay monotonic and the stored page is a
  contiguous suffix. A rule that must buffer the body, or a response breakpoint, does not parse while
  buffering: events appear once the response continues (the buffered body is parsed then). Live events
  carry their complete bounded data inline; stored events keep a 256 B preview plus a content-addressed
  blob, so the detail pane fetches data lazily. Events are appended in sequence order, but an event still
  in the writer queue may appear on Refresh a moment after the live copy.
- WebSocket payloads are bounded (1 MiB/frame and per reassembled message, 32 MiB/exchange). Fragmented
  messages are reassembled per direction: the first frame stores the complete payload and continuations
  stay metadata/preview only, so a message matches search once. The Frames tab searches the 256 B preview
  locally or, in **Full payload** mode, asks the daemon to search complete text messages (ordinary
  queries) or complete binary messages by byte sequence (even-length hex, first 64 KiB indexed, flagged
  `payload_hex_truncated`); debounced 250 ms, `N of total matching`. Frames captured before the index
  existed have no searchable payload. Frames flush within ~100 ms while the socket is open (or at 200
  frames / close). WebSocket mocks are scripted (text/base64 frames, `close_after`); with
  `close_after=false` an h1 mock socket stays open until the peer closes or 60 s idle.
- Frame injection targets **tunnelled** sockets only: h1 upgrades, RFC 8441 h2 streams and RFC 9220 h3
  streams, both directions, while the relay is open. Client→server frames are masked when the destination
  is an h1 origin (h1 clients, RFC 8441, and h3 clients whose origin fell back to h1) and unmasked for h3
  DATA origins; server→client frames are always unmasked on h1 and raw DATA on h2/h3. `SendWebSocketFrame`
  injects one complete frame (FIN=1; continuations and reserved opcodes are rejected), while
  `SendWebSocketFrames` injects exactly one message of 1–4096 frames: a text/binary first frame with
  FIN=0, continuations with FIN=0, and a final continuation with FIN=1 (a single frame keeps the legacy
  behaviour). Text is validated as UTF-8 across fragments, control frames are capped at 125 B, and the
  assembled payload at 64 MiB (`MAX_INJECT_PAYLOAD`; the UI reads `max_frame_payload_bytes`). The whole
  sequence is queued as one injection, so the pump writes every fragment together and a relayed frame
  cannot be spliced between them; each fragment is captured through the normal reassembly/search pipeline
  with `injected` set. A frame that arrives while a relayed frame is half-written waits for the boundary,
  so injection never splits an existing frame. `mock_websocket` sockets have no origin and are not
  injectable. While the Frames tab is open on a live tunnel it refreshes liveness once per second, so the
  composer disables itself within ~1 s of a close; a send after close still fails with
  `FAILED_PRECONDITION` inline.
- Injected frames take the next sequence when they are written, are captured through the same observer
  (reassembly, payload budget, blob store, text/hex search) and carry `injected=true` end to end. The
  RPC response includes the captured row (with its blob id when the payload was stored); the UI appends
  it locally and drops the copy once a Refresh returns the stored row. A frame that has to wait behind an
  in-flight fragmented message is stored but omitted from the response, so the UI only shows it after a
  Refresh.
- Captured duplicate header names are already collapsed by the model (last wins); added names are matched
  case-insensitively by the daemon.
- Session history opens with the newest 500 exchanges and **Load older** prepends another 500 at a time;
  **Go to request #** loads pages until the chosen 1-based row is present and scrolls to it, so long
  sessions can be navigated directly. There is still no URL/deep link to a specific exchange, and the
  jump is unavailable while daemon search is active. Historical sessions can be renamed, deleted or
  exported HAR from the picker (the active session cannot be deleted). HAR 1.2 import is mounted from
  the session picker (paste a document or a path; no native file picker), creates a closed session and
  selects it.
- Daemon `ImportHar` accepts up to 50 MiB of JSON and stores bodies up to 1 MiB each; larger bodies
  keep their real byte counts but have no blob (the same policy as live capture).
- Reconnect covers a dropped event stream or RPC: exponential backoff (1 s → 30 s) reattaches to the
  active session and keeps a single subscription. If the daemon process itself is gone, the supervisor
  restarts only a daemon it owns; an externally started daemon is never killed by **Restart daemon** and
  still needs its own restart plus **Retry** or the first-run panel. There is no infinite reconnect across
  an explicit user disconnect.
- Diagnostics are deliberately textual and bounded: the last 200 lines / 256 KiB per log, settings
  redaction keyed on credential-shaped names, and log scrubbing for common bearer/cookie/token/password
  shapes. It is not a crash dump, memory sample or full settings backup, and an unparseable settings
  document is omitted rather than partially echoed.
- The inspector's Overview is read-only; request-header edits are not persisted to the capture.
- Search pages 100 daemon matches at a time with **Load more** and ignores live events until cleared.
  Retention limits are editable in Settings and persist to `~/.htk/config.json`, but the running daemon
  applies them at startup; the active session is never trimmed while it records.
- Filters are client-side over the rows already loaded (live window or the search result batch); they do
  not query the whole store, and saved views do not include the text-search query.
- Capture is best-effort under memory pressure: frame batches and body blobs are dropped whole when their
  bounded queues are full (`dropped_frames()` / `dropped_bodies()` + throttled warnings), and exchanges
  keep accurate byte counters without a body ref.
- System integration is macOS-only. The self-contained app shell (bundled daemon supervisor, menu bar/tray, login item, close-to-tray) is documented in [app-shell.md](app-shell.md). Packaging runs through `make package-macos` ([packaging.md](../packaging.md)); builds are ad-hoc signed by default and become signed/notarized only when the release env vars are supplied. The app and bundled daemon are universal, the window restores its frame, and there is no auto-update or Mac App Store path yet.
- HTTP/3 is a **direct QUIC endpoint**, not a system-proxy path: request bodies stream with a `max_body_bytes` capture tee, breakpoints and response overrides work, and upstream h3 is discovered through HTTPS/SVCB DNS records first and Alt-Svc second (bracketed IPv6 authorities and SVCB IP hints are supported; `--h3-svcb off` and the `h3_svcb` setting disable DNS discovery). Bodyless GET/HEAD may use upstream 0-RTT with a cached ticket; rejection retries once at 1-RTT, and non-idempotent requests never opt in (`--h3-0rtt off` disables it). WebSockets work over RFC 9220 extended CONNECT (`CONNECT` + `:protocol=websocket`): the listener answers 200 and relays DATA with the normal frame capture, `mock_websocket` answers locally, and the origin is reached over h3 when a target is fresh or over h1 otherwise. A plain `CONNECT`, another `:protocol`, or `Upgrade: websocket` answers 501. Server push is **captured, not relayed**: the client advertises `MAX_PUSH_ID(16)` by default (`--h3-push on|off`, `h3_push`), validates PUSH_PROMISE, reads each pushed response bounded by `max_body_bytes`, and records it as a child exchange (`parent_exchange_id`, promised method/URL/headers, response status/headers/trailers/body, `protocol=h3`, `client=h3-push`). With push off no `MAX_PUSH_ID` is sent and an unadvertised/over-limit promise or push is ignored, so it cannot corrupt the main exchange. This relies on a vendored `h3` 0.0.8 fork (`core/vendor/h3/PATCHES.md`) that adds `Protocol::WEBSOCKET` and the client push API, and should be dropped when upstream adds both. The Settings page shows the endpoint (`DaemonStatus.h3_address`).
- The mobile companion is a separate track, not part of desktop v1. The daemon
  now offers the remote TLS pairing/token transport (see **Devices and remote
  companion access**); the companion app, VPN/Network Extension and on-device
  capture remain separate work.
- API client (Phases 1–3) is **shipping in 0.6.0** against the committed `htk.proto` contract:
  collections/folders/requests, the builder with Params/Headers/Body/Auth/Tests/Settings, the
  response pane with Pretty/Raw/Hex, history, environments/globals with Keychain secrets, OAuth 2.0
  and Digest auth, multipart/GraphQL bodies, cookie jar, Postman v2.1 and OpenAPI 3 JSON
  import/export, declarative assertions, and in-app plus headless runners with data files and
  extract chaining. The daemon performs sends through `SendApiRequest`; the API page is not
  exercised with fake clients anymore. Remaining limits: `htk api send` does not exist (use
  `htk api run`), Postman import never reads referenced form-data files (paths are reported and
  text fields still round-trip), and Postman JavaScript tests/scripts are not imported (declarative
  assertions only, Option A).
- The Phase 3 in-app runner runs the **saved** collection (drafts are ignored and left intact), one
  request at a time, capped at 1000 iterations. Data files are typed paths (no picker). A run lives
  only in memory; the sole persisted artifact is `~/Downloads/htk-run-<collection>.json`, which omits
  request headers/bodies and masks Authorization/Cookie-like text, known session secrets and
  sensitive extraction names. Postman round-trips do not carry `extract` rules (a warning is shown).
  The headless `htk api run` resolves secrets from `HTK_SECRET_*`, `--secrets-file` and (macOS) the
  login Keychain, and supports JSON/JUnit reports with secret-free output.
- API builder variable previews are presentation only. Inline tinting and hover are widget-tested
  for the URL, Params and Headers fields; the same controller/hover code covers Auth and the plain
  body/GraphQL fallbacks. Monaco decorations and hover live in the bundled WebView and are tested
  only through the Dart payload (`buildMonacoVariablePayload`), so the WKWebView hover path itself is
  manual. Multipart rows and numeric Settings fields are not highlighted, and a `{{name}}` that wraps
  across lines is decorated without a hover because the Monaco hover provider scans the current line.

## App shell

`apps/desktop/lib/main.dart` starts a `DaemonSupervisor` against the bundled
`Contents/Resources/bin/htk` (falling back to `HTK_BIN`/cargo/homebrew),
adopts a user-started daemon instead of duplicating it, restarts only an owned
daemon after a crash, and stops that daemon on quit. The native `htk/shell`
channel adds the status-item menu (brand template glyph), `SMAppService`
launch-at-login, menu-bar mode (Dock icon hidden) and close-to-tray; Settings
exposes the toggles plus read-only app/daemon versions. The main window restores
its last frame from `UserDefaults`, clamps it on-screen after display changes,
defaults to 1280×820 and enforces a 960×600 minimum. Details, ownership table
and manual verification steps: [app-shell.md](app-shell.md).

## Devices and remote companion access

The daemon half of the mobile companion is implemented; the Flutter Devices
page remains the design-system empty state until the companion client ships.
Remote access is **off by default** and local control keeps its plaintext UDS /
TCP transport and `~/.htk/daemon-token`.

### Configuration

| Surface | Value |
|---|---|
| CLI | `--remote on\|off`, `--remote-listen 0.0.0.0:8091` (default), `--remote-host <ip\|name>` (advertised to the phone; default primary LAN IPv4) |
| `~/.htk/config.json` | `remote_access` (`on`/`off`, default `off`), `remote_listen` (default `0.0.0.0:8091`), `remote_host` (default empty = auto) |
| Runtime | `SetRemoteAccess` starts/stops the listener immediately and persists the preference; bind errors are returned in `RemoteStatus.error` |
| Files | `~/.htk/devices.json` (0600, atomic), `~/.htk/remote/{cert,key,ca,ca-key}.pem` (keys 0600) |

### Pairing and tokens

1. `BeginPairing` runs on the **local** control service. It fails with
   `FAILED_PRECONDITION` unless the remote listener is running.
2. The offer contains a `pair_…` id, a zero-padded six-digit code, a five-minute
   expiry, the leaf certificate DER, its SHA-256 fingerprint, the advertised
   host and the actual listening port. The companion should display the code as
   a QR/manual form and pin the fingerprint before connecting.
3. `ClaimPairing` is accepted **only on the TLS listener**. The code is compared
   in constant time, the session is single-use, and five failed attempts destroy
   it (`UNAUTHENTICATED`, then `RESOURCE_EXHAUSTED`). Expired sessions answer
   `DEADLINE_EXCEEDED`; an unknown or already-claimed id answers `NOT_FOUND`.
4. A successful claim issues a 32-byte base64url token and returns it **once**
   with device id, host, port, fingerprint and certificate. `devices.json`
   stores only the SHA-256 hash and an eight-character prefix for display.
5. Every later remote RPC needs `authorization: Bearer <device token>`.
   Missing/unknown/revoked tokens answer `UNAUTHENTICATED`; `last_seen_unix_ms`
   is refreshed on authenticated calls. `RevokeDevice` takes effect immediately.

### Remote RPC boundary

Exposed over TLS: `GetStatus`, `ListSessions`, `GetSessionExchanges`,
`SearchExchanges`, `StreamEvents`, `GetBlobRange`, `ExportSession`,
`PauseSession`, `ResumeSession`, and `ClaimPairing`. `ExportSession` returns a
blob id; companions fetch the HAR through the already-exposed `GetBlobRange`.
Everything else — session start/stop/rename/delete, rules, settings, pauses
resolution, WebSocket injection, replay, HAR import, API testing/history,
device management and remote-access management — answers `UNIMPLEMENTED` (or
`PERMISSION_DENIED` for pairing management) so the boundary is explicit.

`GetRemoteStatus` reports actual state (`enabled`, listening address,
fingerprint, certificate PEM, paired-device count, error), while
`ListDevices`/`RevokeDevice`/`SetRemoteAccess` are local-only. Certificates are
validated by pinning the leaf fingerprint, not the public web PKI; the private
CA is persisted so tests (and future trust-on-first-use flows) can verify the
chain. VPN, `VpnService`, Network Extension and on-device capture remain out of
scope for v1 (ADR-0007).

## Desktop parity closed

The Phase 2 parity list is closed:

1. **Session control** — explicit Stop / New session actions ship in the command bar and `⌘K`.
2. **Long-session navigation** — **Go to request #** loads older pages and reveals the row.
3. **Desktop transport** — TCP loopback is formally accepted for the Flutter client; UDS remains
   the CLI/headless default (ADR-0001).
4. **Onboarding/certificate wizard** — the inline `DaemonConnectPanel` (daemon → CA trust → system
   proxy) is the wizard; `⌘K → Open setup` reaches it later.
5. **Phone companion** — pairing, pinned TLS, live sessions, phone capture and HAR export are
   implemented; companion search/export now work over the remote listener too.

Remaining release work is distribution (signing/notarization, Windows/Linux) and store pipelines,
tracked in the packaging docs rather than as a desktop parity gap.
