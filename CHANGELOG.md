# Changelog

All notable user-visible changes to HTK2. Versions follow `apps/desktop/pubspec.yaml`
(`<marketing>+<build>`), which is also stamped into the macOS bundle.

## [Unreleased] — 2026-12-27

### AI access (MCP)

- **AI coding tools can use your collections:** Claude Code, Cursor and other
  MCP clients can create collections, add or update requests, send them and run
  their tests through `htk mcp`. Turn it on under **Settings > AI access**,
  which also has the setup command to copy.
- **AI tools can manage variables:** they can create environments, and change or
  add variables in environments and collections. An open HTK window shows the
  change within seconds. Variables marked as secret can only be changed by you.
- **Environments from this app are found:** `htk mcp` looked for them where the
  older desktop app keeps them, so AI tools saw none.
- **Limited by default:** off until you turn it on, reaches only this computer,
  IPv4 addresses and host names you approve, cannot delete anything and hides
  secrets.
- **`htk api run` and `htk api send` find your environments:** `--environment`
  takes the id or name of an environment saved in this app.
- **AI tools can work from captured traffic:** they can look up what your app
  really sent and turn it into a collection with tests. This needs its own
  switch, **Share captured traffic**, and covers only the hosts you list.
- **Open collections update by themselves** while AI access is on, and unsaved
  edits are merged instead of overwriting what the AI tool saved.

### Fixes

- **No more high CPU use while idle:** each HTTP/2 connection that a browser or app
  dropped abruptly kept a CPU core busy until HTK was restarted.

### API client

- **Variables are coloured:** `{{name}}` turns green when the variable is set and
  amber when it is not, in the URL, params, headers, auth fields and body.
- **Edit variables where you use them:** hover over one to see its value and where
  it is stored, edit it, add a missing one or switch to another variable. Secrets
  stay hidden and can only be replaced.

### Android emulators and rooted phones

- **Capture Android emulator:** **Devices** lists running emulators and rooted
  phones connected by USB. One click reads HTTPS from most of their apps,
  including ones that refuse the certificate on a normal phone. Stopping or
  quitting HTK puts the device back as it was. Needs Android Studio and an
  emulator image without the Play Store.
- **Start an emulator from HTK:** the same screen starts the emulators already set
  up on your computer, and shows how to set one up if there are none.
- **Local APIs keep working:** `10.0.2.2`, an emulator's name for your computer,
  now reaches your computer when it goes through HTK.

### Mobile companion

- **QR pairing:** the pair screen has **Scan QR code**, which reads the desktop's
  pairing code and connects.
- **Android capture no longer breaks the phone's internet access:** pressing
  Back or swiping the app away stopped the local proxy but left the VPN sending
  traffic to it. Back now keeps capture running in the background, and swiping
  the app away stops the VPN too.
- **Disable phone capture really turns the VPN off:** the app said Off while
  Android kept the VPN pointed at the stopped proxy, so browsers showed
  "No internet".
- **Lost desktop links are noticed:** while capturing, the companion checks the
  desktop every few seconds and stops the VPN when it no longer answers.
- **Certificate status:** the Capture tab shows when Android already trusts the
  paired desktop's CA.
- **The HTK icon returns to HTK** after installing the certificate; it used to
  reopen the Android Settings page.
- **Apps keep working while capturing:** most Android apps ignore user-installed
  certificates, so capture cut them off and the desktop showed nothing. The
  desktop now passes their traffic through unread and lists it as **TLS**.
  Browsers and debug builds are still decrypted.
- **Chrome stays readable next to Google's apps:** a Google app that refused the
  certificate also stopped Chrome from being decrypted for the same site,
  leaving only `CONNECT` rows. The companion now tells the desktop which app
  opened each connection. Update both.
- **Site certificates last 90 days and renew themselves:** Chrome and apps built
  on its network stack refuse five-year certificates from a system-trusted CA.
  The CA you installed stays the same.
- **Unreadable rows say why:** they name the app that does not trust the HTK
  certificate.
- **The right certificate file is easy to pick:** the saved file is named after
  the certificate, so a leftover from another desktop or an earlier install is
  no longer mistaken for it. The Capture tab also warns while capturing without
  a trusted certificate.
- **IPv6 is no longer blocked** for apps while the capture VPN is on.
- **Fewer dropped connections while capturing:** the desktop accepted only 32
  tunnels per device while the phone opened up to 64. Both limits are now 64,
  and a refused tunnel answers `502` instead of closing without a response.

### API client fixes

- **Query strings are no longer lost:** the URL bar and the Params table now show
  the same query. Previously a query typed in the URL was dropped once a param
  row was added, and again when the request was saved and reloaded.
- **Unsaved edits are kept:** edits made while a save is running, or not yet
  saved when the daemon reconnects, are no longer replaced by the older copy.
- **Renaming a secret variable keeps its value** in environments and globals.
- **Large compressed responses are readable:** bodies above 4 MiB decompressed
  came back as raw compressed bytes. They now decode up to the response limit.
- **TLS verification cannot be bypassed by an earlier request:** connections
  opened with verification off are kept apart from verified ones and from the
  capture proxy.
- **Redirects to another origin drop credentials:** cookies and API-key headers
  set on the request are no longer forwarded, and Digest/NTLM sign-in no longer
  answers a challenge from a different origin.
- **URLs cannot inject headers:** line breaks, spaces and non-ASCII characters in
  a path or query are percent-encoded instead of being sent raw.
- **Responses stay with their request:** opening another request while one is
  sending no longer shows the first response, tests or logs under the second.
- **Collection runs see variables set by scripts** earlier in the same run.
  `pm.variables` no longer leak into other collections or out of a run.
- **More cookies are stored:** values with spaces, commas or quotes and names
  such as `cart[id]` were dropped.
- **Faster HTTP/3 fallback:** when a network drops UDP, Auto switches to TCP
  within about 3 seconds instead of using up the request timeout.
- **Closing with unsaved API changes asks first:** closing the window, quitting
  or reloading used to lose them without a word.
- **Plugins run in the built app:** its security policy blocked every plugin with
  an "unsafe-eval" error.
- **Collection runs use plugins:** request and response plugins selected on a
  request now run in the collection runner too, and for saved requests that a
  script sends.
- **Auth values are no longer plain text in collection files:** passwords, tokens
  and keys from the Auth tab move to encrypted storage the next time a collection
  is saved. `htk api run` names the `HTK_SECRET_…` variable to set for each one, and
  fails a request whose value is missing instead of sending it.
- **API requests are no longer capped at 1 MiB:** the "Max body bytes" setting for
  rules and pauses also limited API client uploads and responses.
- **`grpcurl -plaintext` imports can be sent:** they now use the H2C transport
  instead of Auto, which only works over TLS.
- **Damaged environment files are kept:** saving over an unreadable
  `api-environments.json` or `api-globals.json` used to wipe its contents. A
  copy is now made first, and nothing is saved if that is not possible.
- **Settings and history:** the redirect limit works up to 50, the local cookie
  jar setting is saved, and reopened history entries no longer send the
  `[redacted]` placeholder.

### Desktop React

- **gRPCurl command import:** the unified API Import dialog and auto-detect
  now accept one or more `grpcurl` commands (including `$` prompts, shell line
  continuations, quoting, comments and `;`/`&&`/`||` separators). Supports
  `-plaintext`, `-insecure`, `-proto`, `-protoset`, `-import-path`, repeatable
  `-H`/`-rpc-header` metadata, `-d` JSON bodies, `-rpc-timeout`, `-max-time`,
  `-format`, `-vv`/`-v`, host:port targets (TLS by default, HTTP for
  `-plaintext`) and fully-qualified `service/method` or `service.method`
  methods. Commands map into stored gRPC requests with metadata, JSON message
  text, TLS/deadline settings and reflection/schema-source context; local
  `.proto`/protoset references and stdin/file bodies produce clear warnings
  instead of fabricated schema or content. Introspection commands (`list`,
  `describe`) and malformed flags are skipped with warnings.
- **SoapUI project and WSDL import:** XML imports accept SoapUI project XML
  (`<con:soapui-project>` interfaces/operations/requests, endpoints, SOAP
  actions, envelopes and basic auth) plus WSDL 1.1 and WSDL 2.0 documents.
  SOAP operations become POST requests with `text/xml` or
  `application/soap+xml` content types, `SOAPAction` headers or SOAP 1.2 action
  parameters, generated envelope placeholders from inline schemas/messages
  (document/literal and rpc) and folders per service/port. A compact safe XML
  parser enforces size/depth/node limits and rejects DTDs/entities; warnings
  cover unresolved imports/schema imports, non-SOAP/HTTP bindings,
  WS-Security policies, MTOM/attachments and encoded use.
- **gRPCurl copy/export bonus:** gRPC requests now offer a gRPCurl code snippet
  in the Snippets dialog, and the Export dialog writes a runnable `.grpcurl.sh`
  script for collections containing gRPC requests, with warnings for skipped
  non-gRPC requests or unresolved variables.

## [0.10.30] — 2026-12-24

### Desktop

- **No more flash when switching between GraphQL requests:** the query and
  variables Monaco editors now keep stable keys, so switching requests reuses
  the same WKWebViews and updates their text instead of tearing down and
  reloading Monaco. The operation-type menu overlay also keeps the workspace
  subtree mounted instead of swapping the root widget.
- **Collections expand again after collapsing:** the sidebar’s one-time initial
  auto-expand no longer re-adds the collection during the same tap that
  collapses it, and no longer fights the expand toggle when the expanded set is
  empty. Clicking a collapsed collection now reliably expands it again.
- Hide the “Query valid” label while a schema is still loading, so a
  schema-only-valid query does not briefly claim success before validation
  finishes.
- Added regression tests for collection collapse/expand and loading-state
  validation.

## [0.10.29] — 2026-12-24

### Desktop

- **No more “Query valid” / variables flash in the GraphQL workspace:** the
  operation row, hint row, validation findings and variables error now live in
  reserved fixed-height slots, so the query and variables editors (and Monaco
  panes) never resize when validation state changes or the operation menu opens.
- Cached GraphQL operation parsing and query validation per query/selection/
  schema so unrelated rebuilds no longer re-parse.
- Isolated repaint layers (`RepaintBoundary`) around the API sidebar, builder,
  response pane and gRPC overlays.
- Added a widget regression test asserting the query/variables editor rects stay
  unchanged between valid and invalid query states.

## [0.10.28] — 2026-12-23

### Desktop

- **No more flash when opening gRPC requests:** the gRPC server-streaming and
  bidirectional composers now live in dedicated notifier-driven overlay slots.
  Opening or closing them no longer rebuilds the API page, request builder or
  Monaco platform view underneath the modal.
- Added a widget regression test covering the sidebar **+ → gRPC request**
  submenu, composer opening/closing and remaining stable after the open.

## [0.10.27] — 2026-12-19

### Desktop

- **Expanded API import formats:** the unified API Import dialog and
  auto-detect now also accept:
  - **Requestly export** (`.requestly.json`, current v1.1.0 and legacy v1.0.0;
    HTTP/GraphQL requests, collections/folders, params, headers, auth, bodies
    and schema URLs; unsupported request kinds/examples are reported as
    warnings),
  - **cURL** commands (multiple commands, headers, data/JSON, multipart forms,
    auth, cookies, query mode, files),
  - **HAR 1.2** exports (requests become API collection requests with params,
    headers, cookies and JSON/form/multipart bodies),
  - **Bruno** `.bru` request files and OpenCollection `.yml`/`.yaml` request
    files.
- **Intentionally skipped importers:** **gRPCurl** and **SoapUI/WSDL** are not
  offered because our API collection model does not store gRPC or SOAP/WSDL
  requests; adding them would create non-working toasts rather than usable
  requests.

## [0.10.26] — 2026-12-19

### Desktop

- **GraphQL removed from the HTTP body tab:** GraphQL is now created only
  through the sidebar **+ New → GraphQL request** entry; the HTTP Body tab lists
  None, Raw, JSON, Base64 and Multipart.
- **Cleaner API sidebar:** GraphQL requests show a GraphQL glyph in the
  collection tree instead of a POST method pill. HTTP requests keep their
  method pills.
- **Cleaner URL field:** the uppercase collection-name prefix was removed from
  the request URL field.
- **Operation selection safety:** editing a GraphQL query clears a stale
  selected operation name and falls back to the first named operation, so sends
  never carry a mismatched `operationName`.

## [0.10.25] — 2026-12-19

### Desktop

- **GraphQL request workspace:** GraphQL requests are now a dedicated request
  type in the API Client. The HTTP method picker and body-mode tabs are hidden;
  the builder shows **Query** and **Schema** tabs, a GraphQL badge, and sends
  GraphQL requests as POST.
- **Operations and variables:** the Query tab lays out **OPERATIONS** and
  **VARIABLES** editors, a multi-operation picker, persisted-query ID, and live
  query validation. The selected operation name is sent as `operationName` in
  GraphQL envelopes (including multi-operation documents).
- **Schema explorer:** a collapsible **SCHEMA** panel browses Query, Mutation
  and Subscription fields, arguments, nested types and descriptions, with
  search, expand/collapse, checkbox selection and generated queries inserted
  into the editor.
- **Schema attachments:** a new **Schema** tab supports GraphQL introspection,
  importing SDL/JSON schema documents from `.graphql`, `.gql`, `.graphqls`,
  `.sdl` or `.json` files, attaching schema URLs, refreshing, and remembering
  recent locations in `~/.htk/graphql_schema_refs.json`. URL attachments travel
  with the request; local file references stay on this device.
- **Auto-introspection and validation:** valid GraphQL endpoint URLs introspect
  after a short debounce; failures stay inline and retryable. Invalid variables
  or query syntax block sending with clear validation messages, while the Query
  tab flags unknown schema fields and arguments before send.
- **Context-aware Monaco completion:** GraphQL completion now understands
  operation roots, nested selection types, field arguments, input objects,
  enums, variable type definitions, and inline fragments using an enriched
  schema payload.

## [0.10.24] — 2026-12-18

### Desktop

- **API Client New menu polish:** the sidebar button now shows **+ New**, and
  every item in the create menu (HTTP request, GraphQL request, gRPC request,
  Folder, Collection, and the gRPC streaming choices) has a matching icon.
- **Expanded icon set:** added hand-drawn glyphs for plus, HTTP request,
  GraphQL, gRPC, Collection, server streaming and bidirectional streaming.

## [0.10.23] — 2026-12-18

### Desktop

- **Cleaner API Client sidebar:** removed the Request/Folder buttons under the
  search box and replaced the old **New** folder button with a **+** button.
  Its menu offers **HTTP request**, **GraphQL request**, **gRPC request**
  (server-streaming or bidirectional streaming when the connected daemon
  supports it), **Folder**, and **Collection**.
- **GraphQL request preset:** creating a GraphQL request opens a POST request
  with the GraphQL body mode, starter query and variables already selected.
- WebSocket request creation is intentionally not listed: the API Client
  currently supports WebSocket capture and frame inspection, not sending
  WebSocket requests.

## [0.10.22] — 2026-12-18

### Desktop

- **Smoothed interactive UI:** typing in the API request builder no longer
  rebuilds the response pane, reparses JSON, or re-encodes the whole request to
  compute the dirty state. Variable previews and dirty checks are cached, and
  the sidebar/response reuse isolated widgets.
- **Faster body inspector:** decoded text, body kind, hex dumps and parsed JSON
  are cached per body; JSON parses once instead of twice; the JSON tree is a
  virtualized list of flattened rows instead of an eager nested column.
- **Shared text selection:** dense read-only panes now use plain `Text` in one
  lightweight `SelectableRegion` instead of an `EditableText` per cell, keeping
  drag selection and keyboard copy without Material widgets.
- **Scoped capture updates:** row bursts skip unrelated shell IPC, proxy and
  pause polling work; selection, inspector tabs/body mode, replay status and
  header drafts rebuild only the inspector/list scopes.

## [0.10.21] — 2026-12-18

### Desktop

- **macOS native file picker:** the API import dialog now shows **Choose file**
  on macOS. `NSOpenPanel` is exposed through the existing `htk/files` channel
  with the selected format's extensions, matching the Windows Browse button.
  The macOS app also recognizes the native bridge as supported.

## [0.10.20] — 2026-12-05

### Desktop

- **Auto-detect import fix:** selecting **Import → Auto-detect** now opens only
  the auto-detect dialog. It previously also opened the Postman dialog behind it,
  which reappeared after closing auto-detect.

## [0.10.19] — 2026-12-05

### Desktop

- **Unified API import:** a single **Import** menu now offers Auto-detect,
  Postman, OpenAPI, `.http` and Insomnia instead of four competing toolbar
  buttons. Auto-detect reads pasted text or a path, identifies the format and
  opens the matching importer with the content prefilled.

## [0.10.18] — 2026-12-05

### Desktop

- **Self-hosted encrypted team links:** a new `htk share-server` relay stores
  already-encrypted team bundles behind random capability ids with TTL pruning,
  size limits and optional upload/delete bearer auth. Settings configure the
  relay URL and Keychain token; Team bundle can upload and copy a link, and
  import accepts relay links or local envelopes.
- The relay is plaintext-blind and capability-based; TLS termination, rate
  limiting, per-user accounts and replicated storage remain deployment work.

## [0.10.17] — 2026-12-05

### Desktop

- **Process-level plugin sandbox:** when Node and macOS `sandbox-exec` are
  available, hooks run in a separate process under Node permissions and a
  Seatbelt profile denying network, writes and forking. The WebView runner stays
  as a fallback, and the active mode is shown in the UI.
- **Recursive GraphQL validation:** query-aware selection parsing validates
  nested response data against the fetched schema, including aliases, lists,
  nullability, scalars, enums and fragments, with path-based findings and caps.

Residual process-sandbox read/memory risks and WebView fallback limits remain
documented rather than presented as formal guarantees.

## [0.10.16] — 2026-12-05

### Desktop

- **Plugin exporters:** an `export` hook and **Export with plugin** action produce
  a previewable text file with a safe editable filename and Save-to-Downloads.
  Exporters never auto-run or auto-save.
- **Sandbox hardening:** the WebView harness now enforces a restrictive CSP,
  blocks network/subresource/navigation escapes and caps input/output. This is
  still best-effort isolation; a process-level plugin sandbox remains deferred.

## [0.10.15] — 2026-12-05

### Desktop

- **gRPC streaming transport is complete:** server-streaming calls follow safe
  redirects, bidi calls follow redirects only before request DATA is sent, and
  both composers can select Auto, HTTP/2 or HTTP/3. Auto prefers an advertised
  h3 target and falls back to h2.
- Existing compression, gRPC status and deadline handling is preserved across
  h2/h3; the daemon reports the actual protocol.

This completes the gRPC transport track.

## [0.10.14] — 2026-12-05

### Desktop

- **gRPC streaming compression:** both stream composers support identity,
  gzip and deflate, set the correct request headers and decompress inbound
  compressed messages.
- **gRPC status and deadlines:** `grpc-status`/`grpc-message` are parsed and
  shown separately from HTTP status, with a decoded `grpc-status-details-bin`
  summary, and requests carry a gRPC timeout header.

Redirects and HTTP/3 streaming remain deferred.

## [0.10.13] — 2026-12-05

### Desktop

- **OAuth rotation + cookie jar:** rotated refresh tokens and expiry metadata
  persist without storing access tokens; requests can opt into automatic local
  cookie-jar attachment when no explicit Cookie header exists.
- **Conditional breakpoints:** pause rules can match URL, headers, body and
  response status; non-matching pauses auto-continue on the desktop.
- **Stateful mocks:** rules support cyclic response sequences with per-response
  status, headers and body, advanced safely by the Rust rules engine.
- **Plugin custom views:** a `view` hook renders selectable, copyable plugin
  output for the selected exchange; the WebView harness is tighter but remains
  best-effort isolation.

Streaming edge cases, cloud team sharing and hard sandboxing remain deferred.

## [0.10.12] — 2026-12-05

### Desktop

- **gRPC client/bidirectional streaming:** a new **gRPC bidi** composer sends
  multiple schema-encoded, framed messages, supports half-close and renders
  headers, sent/received messages, trailers, status and errors. The daemon adds
  `BidiApiRequest` with h2 request streaming.
- **Insomnia import:** API import now accepts Insomnia v4 exports, including
  workspaces, folders, requests, base environments, bodies and common auth.
- **GraphQL persisted queries:** the GraphQL body can send an Apollo-style
  persisted-query id instead of the full query text.

Redirects, compression and h3 for streaming, and recursive GraphQL schema
validation remain deferred.

## [0.10.11] — 2026-12-04

### Desktop

- **Automatic plugin transforms:** API requests can opt into enabled `request`
  and `response` hooks from Settings → Plugins. Request hooks transform the
  outgoing document; response hooks transform status/headers/body before
  assertions, extraction and display.
- **Safety limits:** ordered execution, bounded bodies/output, strict output
  shape validation and clear timeout/malformed-output errors. The WebView
  sandbox remains best-effort isolation, not a hard security boundary.

Plugin exporters/views and cloud-synced plugin selection remain deferred.

## [0.10.10] — 2026-12-04

### Desktop

- **Encrypted team bundles:** the API page exports all or selected collections,
  including request comments, into a password-protected local file using
  AES-GCM-256 and PBKDF2-HMAC-SHA256. The envelope contains no plaintext names
  or comments.
- **Import preview:** decrypt a pasted/path bundle with its passphrase, review
  collection counts and names, then import with id-collision renaming and a
  merge summary.
- Bundles intentionally exclude environments, globals, history, cookies and
  Keychain secrets. Cloud links/sync remain deferred.

## [0.10.9] — 2026-12-04

### Desktop

- **Plugins:** Settings and the command palette manage local plugins stored in
  `~/.htk/plugins.json`. A manual **Run plugin on selected exchange** passes a
  redacted, bounded JSON input to an `exchange` JavaScript hook in a bundled
  WebView harness, with output, errors, timeout and sandbox messaging.
- **Team comments:** API requests gain a Comments tab with author and timestamp;
  comments round-trip through collection and Postman export/import and can be
  included, redacted, in share reports.

Automatic plugin interception and encrypted/cloud team links remain deferred.

## [0.10.8] — 2026-12-04

### Desktop

- **gRPC server streaming:** the API page has **gRPC stream**. It uses the
  imported or reflected schema to encode JSON into protobuf, adds gRPC framing,
  sends an h2 request and renders response headers, messages, trailers, status
  and duration as they arrive.
- **Schema-aware protobuf tools:** JSON↔wire encoding/decoding covers scalars,
  enums, nested messages, repeated/packed fields, maps, well-known types and
  incremental gRPC frame splitting.
- **Daemon stream RPC:** `StreamApiRequest` forwards response DATA chunks from
  the existing h2 upstream path and records the call in API history.

Current scope is a unary request with a server-streaming response over
HTTPS/h2. Client/bidirectional streaming, redirects, compression and h3 remain
follow-ups.

## [0.10.7] — 2026-12-04

### Desktop

- **Cookie jar:** a persisted `~/.htk/cookies.json` jar with host/all views,
  expiry marks, add/edit/delete, import from captured Cookie/Set-Cookie headers,
  copy as a Cookie header and a captured-API-draft prefill when no Cookie header
  exists.
- **OAuth refresh grant:** the API auth editor can use a refresh token grant
  with an obscured token field; token requests include the refresh token, client
  credentials and scope.
- **Tag filtering:** capture tag chips with counts filter rows with OR semantics,
  combine with existing filters and round-trip through saved views, including a
  clear action in the command palette.
- **GraphQL response validation:** a compact summary above the response body
  checks HTTP status, JSON/envelope shape, `errors`, null data and partial
  success, with optional root-shape warnings from the fetched schema.
- **`.http` import:** paste or open `.http` files and import comments, request
  names, variables, headers, multiline bodies and separators into a new
  collection.

## [0.10.6] — 2026-12-02

### Desktop

- **Opt-in model assist:** Settings now has an AI-assist section for an
  OpenAI-compatible base URL and model. The API key is stored in the macOS
  Keychain; the URL and model live in `~/.htk/ai_assist.json`. The feature is
  off by default.
- **Preview before send:** the local explanation dialog has **Ask model**. It
  loads the provider, validates the stored key and shows the exact redacted
  prompt, host and model before **Send**. Only the local explanation text is
  sent — no bodies or header values.
- **Failure handling:** provider, authentication, rate-limit, timeout and TLS
  errors are reported inline without exposing the key. Model replies are marked
  as fallible and can be copied.

## [0.10.5] — 2026-12-01

### Desktop

- **Local explain:** the Overview and command palette explain the selected
  exchange without any network call. The dialog shows a headline, summary,
  likely cause, safe evidence and up to six next checks derived from the
  captured status, headers, timing and existing diagnosis rules.
- **Privacy boundary:** sensitive query values and `Location` URLs are
  redacted, Authorization and cookie values are never included, and **Copy**
  produces shareable text that states no data left the Mac. This is the
  local-only foundation for the AI-assist track; an opt-in model provider and
  generated mocks/tests remain follow-ups.

## [0.10.4] — 2026-12-01

### Desktop

- **gRPC server reflection:** the schema dialog now has **Server reflection**.
  Enter a `host:port`, choose TLS or insecure, optionally add `key: value`
  metadata, and fetch the server's services and method descriptors through
  `grpc.reflection.v1` (with `v1alpha` fallback). Descriptors become the same
  schema model as `.proto` import, so field names, types, enums, nested messages
  and maps decode immediately.
- **Method type shortcuts:** reflection lists each service and method; tap an
  input or output type to decode as that message. The command palette prefills
  the selected gRPC exchange's authority.
- Reflection connects directly to the target, outside the capture proxy, and
  schemas remain session-local. Streaming/duplex invocation UI remains a
  follow-up.

## [0.10.3] — 2026-12-01

### Desktop

- **gRPC `.proto` import:** load a `.proto` file from the gRPC/protobuf body bar
  (paste or path), pick the root message, and decode bodies with real field
  names, scalar types, enums, nested messages, maps and packed repeated fields.
  Common `google.protobuf` well-known types (Timestamp, Duration, Any, Struct,
  wrappers, etc.) decode without their import files. The same action is in the
  command palette. Imported schemas are session-local; live server reflection
  remains a follow-up because it needs a bidirectional streaming client.
- **Schema-aware transcripts:** gRPC message cards and raw protobuf bodies show a
  selectable `proto` view, with generic wire decoding as the fallback.

## [0.10.2] — 2026-12-01

### Desktop

- **GraphQL schema introspection:** the GraphQL body's **Fetch schema** runs
  the standard introspection query through the saved request's URL, headers
  and auth, then reports the type count.
- **GraphQL completion:** the bundled Monaco editor completes field names and
  suggests types/enums after `:` from the fetched schema. Persisted queries
  and response validation remain follow-ups.

## [0.10.1] — 2026-12-01

### Desktop

- **Session & JWT:** the Overview detects JWTs in Authorization/token headers
  or cookies and shows algorithm, issuer/subject/audience/scopes and expiry
  (valid/expired/not-yet-valid). **View** opens a local header/payload decoder
  with Copy; signatures are not verified. Request cookies and Set-Cookie
  attributes are listed.
- **Notes & tags:** a per-request note and comma/space-separated tags are
  persisted in `~/.htk/annotations.json`, with duplicate tags collapsed.

## [0.10.0] — 2026-12-01

### Desktop

- **Share report:** redacted, previewable Markdown/HTML reports for the selected
  request, with Copy and Save to Downloads. Auth/cookie/token/API-key headers,
  sensitive query/JSON/form fields and Bearer/JWT text are replaced first.
- **Copy as…:** cURL, HTTPie, JavaScript `fetch`, Python `requests`/`httpx`,
  Go, Rust, raw HTTP, plus pytest/Jest/Go test snippets with the captured body.
- **Timeline, diagnosis and diff:** phase timing bar, plain-language failure
  hints, and a unified comparison with the previous matching response.
- **OpenAPI contract:** load a 3.0/3.1 JSON/YAML spec and validate path/method,
  required parameters, media types and JSON bodies.
- **Mocks:** turn a captured response into a persistent mock, merge it into the
  daemon rules and manage it from the Mocks panel.
- **DevTools import:** one-click **Import HAR from clipboard** for a HAR copied
  from Chrome DevTools.
- **CI reports:** collection runs export JSON, JUnit XML or SARIF 2.1.0.

## [0.9.3] — 2026-12-01

### Desktop

- Fixed intermittent **502 Bad Gateway** responses when proxying to HTTP/1.0
  origins that close the connection after each response (for example
  `python3 -m http.server`). The proxy now only reuses an HTTP/1.0 upstream
  when it explicitly advertises keep-alive, and a failed pooled connection is
  retried on a fresh connection instead of another stale one. Added a
  real-daemon regression test with two concurrent request waves.
- Fixed a session-start event gap: the live event stream is now attached
  before the initial session page is fetched, and page rows are prepended in
  one batch so a request captured during the load cannot disappear and large
  sessions stay fast.
- Desktop suite: 586 passed, 4 skipped; Rust workspace: 401 passed.

## [0.9.2] — 2026-12-01

### Desktop

- Explicit **Stop session** / **New session** actions in the command bar and
  `⌘K`: stopping closes the active session and keeps its rows visible; starting
  a new one confirms first, closes the old session and attaches a fresh
  `desktop HH:mm` session.
- **Go to request #** for long sessions: older 500-row pages load until the
  requested row is present, then it is selected and scrolled into view.
- TCP loopback is now formally accepted for the Flutter desktop client
  (`grpc-dart` has no UDS support); UDS remains the CLI/headless default. The
  existing first-run panel is documented as the onboarding/certificate wizard
  and is reachable via `⌘K → Open setup`.
- Remote companion access now exposes read-only `SearchExchanges` and
  `ExportSession` (HAR blob fetched through `GetBlobRange`), so mobile search
  and **Share HAR** work over the paired TLS link.

### Companion

- Live session search with All / 2xx / 3xx / 4xx / 5xx / Errors filters; results
  replace the live rows until cleared. Search is scoped to the selected
  session and guards against stale responses.
- **Share HAR** from a session row or the live session top bar using the system
  share sheet.
- Reconnect banner now shows the attempt count and reason with one Retry
  action. Capture includes Android 11+ CA install help and **Open Settings
  again**.
- 0.2.3 companion APK.

### Companion 0.2.4

- Search results now page with **Load more** (200 per page), append/dedupe by
  exchange id, and guard against stale responses. The **Errors** filter pages
  through raw matches and labels its count as “matches loaded”.
- **Sessions** has a local name/state filter with a clear action and an explicit
  no-match state.
- HAR sharing shows staged progress: building → saving → opening the share
  sheet.

## [0.9.1] — 2026-12-01

### Desktop

- API fields now highlight `{{variables}}` inline and show a hover preview with
  the value and scope (request/environment/collection/globals); secrets stay
  masked as `••••`, undefined names are marked, escaped `\{{name}}` stays
  literal, and Monaco gets decorations/hover for JSON/raw/GraphQL.
- Restored mouse drag text selection everywhere: HtkTextField (single/multi
  line, double-click word, triple-click line, Cmd/Ctrl+A/C/X/V), body
  Raw/Hex/pretty text, JSON tree scalars, headers, overview values, frame
  payloads, paused/rules previews and API response text.

### Companion

- Fixed the Android VPN permission prompt: notification permission is requested
  only after the VPN consent dialog returns, so the consent dialog is no longer
  cancelled by the permission activity.
- Android 11+ CA setup now works: the app exports `htk-companion-ca.crt` to
  Downloads and opens Settings, because Android no longer allows apps to start
  CA installation. Android 10 still uses the direct installer.
- Android 9 and older are now correctly reported as unsupported instead of
  showing a VPN-permission error (proxy-only VPN needs API 29+).
- 0.2.2 companion APK includes these fixes; HTTP and HTTPS capture verified on
  an Android 37 emulator (VPN consent → user CA → Chrome HTTPS decrypted).

## [0.9.0] — 2026-11-30


### Mobile capture

- Secure `ProxyTunnel` over the paired TLS connection: raw HTTP proxy bytes
  (including `CONNECT`) from the phone are piped to the desktop MITM proxy;
  authenticated per device, 32 tunnels/device, 5-minute idle timeout, no LAN
  proxy exposed.
- `GetCaCertificate` returns the CA PEM (never the key) for on-device trust.
- Android companion capture: proxy-only `VpnService` (no tun/routes), a
  phone-local HTTP proxy that relays each connection through the tunnel,
  foreground notification, start/stop lifecycle, CA install prompt and status.
  Android 10+; iOS remains remote-only (Network Extension later).
- Pairing fixes from real-daemon QA: DER→PEM claim, actionable wrong-code
  errors, wildcard-host rejection, prompt listener stop, deep links, leaf pin
  verification.
- Companion 0.2.0 adds the Capture tab, CA flow and Android VPN support.

## [0.8.0] — 2026-11-30


### Mobile companion (remote-only v1)

- New `apps/mobile` Flutter app for Android and iOS: pair with the desktop over
  pinned TLS, browse sessions, stream live exchanges, and inspect
  request/response headers and bodies (JSON/text/hex), with pause/resume and
  reconnect/backoff.
- Desktop **Devices** page: remote access toggle/listen address, TLS fingerprint,
  one-time pairing code with expiry, offline QR + copyable `htk://pair?...`
  link, paired-device list and revoke.
- Daemon remote service: one-time 6-digit pairing codes (5 min, attempt-limited),
  hashed device tokens in `~/.htk/devices.json` (0600), generated TLS
  identity, and Bearer-authenticated read/control RPCs over TLS. Remote access is
  off by default; pairing/device administration stays desktop-only.
- Companion security: certificate pinning before the code is sent, token and
  certificate in the platform secure store, no tokens in logs/preferences.
- Android debug APK and iOS simulator builds verified; 61 companion tests.

## [0.7.2] — 2026-11-30


- Added an 8 px gap between the method and status columns in the capture list
  (header and rows) so the method pill no longer touches the status code.
- Bodyless methods now say “GET/HEAD has no request body” with context, instead
  of suggesting every capture might have been dropped by the size cap.

## [0.7.1] — 2026-11-30


- The active (recording) session row now shows a disabled checkbox with a
  tooltip explaining it cannot be selected for deletion, instead of an empty
  slot. Historical rows and select-all are unchanged.

## [0.7.0] — 2026-11-30


### WebSocket depth

- **Fragmented injection**: `SendWebSocketFrames` validates and injects one
  complete text/binary message (first + continuation + final frame) atomically,
  under the tunnel lock, so relayed frames cannot interleave. The composer's
  Fragments mode splits a payload into 2–256 frames; capture shows the
  reassembled message with every fragment marked injected.
- The Frames tab polls tunnel liveness once per second while open, so closing a
  socket disables Compose immediately instead of waiting for Refresh.

### SSE depth

- Store keeps the newest 10,000 events per exchange by evicting the oldest rows
  (and their blobs); live subscribers still see every event.
- Buffered paths (rule body rewrite / response breakpoint) emit events once the
  response continues and parse over-cap bodies.
- Added h1/h2/h3 fragmented-injection tests, h3 SSE, buffered SSE and cap tests.

## [0.6.6] — 2026-11-30


### Capture/sessions UI

- The post-Skip “Capture is ready” guidance is now a top-aligned,
  content-sized strip instead of a full-height centered panel.
- Session rows use icon actions: pencil (rename), download (Export HAR) and a
  red trash (delete). The active session remains non-destructive.
- Added per-session checkboxes, a header select-all checkbox, and a header
  **Delete** button; deleting one or many sessions requires confirmation and
  removes them in sequence.

## [0.6.5] — 2026-11-30


### API client UI

- Collection/folder/request rows now show **pencil** and **red trash** icon actions
  at the right of the selected name (no inline Rename/Delete text buttons).
- Deleting a collection/folder/request opens a confirmation dialog; nothing is
  removed until **Delete** is confirmed.
- Environments show a red trash action with confirmation, and workspace globals
  get **Clear globals** with confirmation.
- When no environment is active but globals exist, the API sidebar selector shows
  `Globals · N` instead of “No environment”.

### API tooling

- `htk api send` for one-off requests (inline/path JSON, environments, secrets,
  `--json`, exit codes).
- OpenAPI **YAML** import (anchors/aliases, cycle/size guards) alongside JSON.
- Postman test scripts map common status/time/header/JSON-path/body assertions;
  unsupported lines warn without executing code.
- Timestamped in-app run reports; multipart text-field secret redaction.
- Name prompts select the full value on click for quick replacement.

## [0.6.4] — 2026-11-30


- Fixed creating an API collection returning `NOT_FOUND`: new collections are
  sent with an empty id so the daemon assigns `col_…`, and unsaved collections
  with a stale local id are treated as creates.
- The API collection/rename prompt now selects the whole name on click, so a
  double-click (or typing) replaces “Collection” instead of appending.
- Added regression tests for the create-id flow and the rename selection.

## [0.6.3] — 2026-11-29


### Hardening

- Headless `htk api run` resolves secret variables from
  `HTK_SECRET_<NAME>`, `--secrets-file`, and (on macOS) the login Keychain
  (`--secrets env|keychain|auto`), without leaking values into reports.
- API history redacts sensitive keys inside JSON bodies recursively (in
  addition to headers, auth, query values and urlencoded forms).
- Runner paths expand `~` for collections/environments/globals/data/report
  files; overwriting an existing report prints a warning.
- Added an h2 SSE integration test (live events, final body, stored rows).
- Added `docs/qa/desktop-0.6-checklist.md` — a manual QA script covering
  capture, proxy/CA, rules, breakpoints, replay/HAR, sessions, WebSockets, SSE,
  h3, appearance/a11y/palette, API client and the macOS shell.
- Refreshed phase-1/2/3 docs and root README to match the shipped 0.6 surface
  and the declarative-assertions-only scripting decision.

## [0.6.2] — 2026-11-29


- The onboarding panel now shows a **Connecting** state with a small signal
  spinner during the first automatic reconnect after a cold start, instead of
  flashing the transient gRPC error. The error appears only if the retry also
  fails (or the supervisor has permanently failed).
- A missing bundled daemon now explains that development builds do not bundle
  `Contents/Resources/bin/htk` and logs the failure to `~/.htk/app.log`.

## [0.6.1] — 2026-11-29


### Reliability

- Startup diagnostics: the app writes `~/.htk/app.log` (timestamped start,
  first-frame and uncaught Flutter/platform errors) so a packaged app launched
  from Finder no longer fails silently.
- A widget build failure now renders a visible “HTK hit a startup error” panel
  with the message instead of a blank/grey window.
- Native first-frame watchdog: if Flutter has not reported its first frame
  after five seconds, the window is re-ordered, marked for layout/display and
  redrawn; the event is logged. Reopening a hidden window also forces a redraw.
- `appReady` shell message cancels the watchdog once the first frame renders.

## [0.6.0] — 2026-11-29


### API testing client (Phase 3)

- **In-app collection runner**: Runner tab targets a collection or folder, runs
  saved requests in order with iterations, CSV/JSON data-file variables,
  stop-on-failure and Stop, live per-request progress, assertion results and a
  `N passed / M failed` summary; the JSON run report is written to Downloads
  with secrets redacted.
- **Chained variables**: per-request `extract` rules (`json`, `header` or
  `status`) feed later requests in the same iteration; extraction resets each
  iteration and never mutates the saved collection.
- **Headless runner**: `htk api run <collection|path>` with `--environment`,
  `--globals`, `--data`, `--iterations`, `--fail-fast`, timeout/HTTP-version,
  cookie-jar switches, `--report json:<path>` and `--report junit:<path>`;
  exit codes `0` all passed, `1` request/assertion failure, `2` usage/config.
  Reports are secret-free and URLs are query-redacted.
- **OpenAPI 3 import**: JSON 3.0/3.1 documents become collections with
  tag/folder grouping, `servers[0].url` as `baseUrl`, path/query/header
  parameters, JSON/urlencoded/multipart/raw/binary bodies, Basic/Bearer/API-key
  auth, local `$ref` resolution with cycle guards, warning list and caps. The
  import panel is mounted from the API page’s collection toolbar.
- Scripting remains **Option A**: declarative assertions only; sandboxed
  JavaScript `pm.*` compatibility is a future option.

## [0.5.0] — 2026-11-29


### API testing client (Phase 2)

- **Environments and variables**: environments under `~/.htk/api-environments`,
  workspace globals, precedence request → environment → collection → globals,
  `{{var}}` substitution (with `\{{` escapes) across URL/params/headers/body/
  auth/settings, unresolved-variable warnings, Postman environment import/export.
- **Secrets**: secret variables live in the macOS Keychain (new
  `secretSet/secretGet/secretDelete` shell methods), are masked in the editor and
  omitted from exports.
- **Auth**: Inherit/None/Basic/Bearer/API key/OAuth 2.0 (client credentials and
  password grants, in-memory token cache)/Digest. The core computes RFC 7616
  MD5/SHA-256 Digest responses with one retry.
- **Bodies**: multipart/form-data with text and file fields (32 MiB/file,
  64 MiB total, clamped by `max_body_bytes`), GraphQL query+variables.
- **Cookies**: persistent per-collection/environment jar
  (`~/.htk/api-cookies.json`, 0600) with domain/path/secure/expiry rules,
  redirects and explicit Cookie merging.
- **Assertions**: declarative status/time/header/body/JSON-path/content-type
  checks, persisted per request, run automatically after each send, with a
  Tests tab showing pass/fail and expected/actual.
- **History redaction**: Authorization/Cookie headers, auth credentials,
  sensitive URL query values and urlencoded secret form fields are masked before
  API history is written.
- **Postman**: environment round-trip and collection import/export for the new
  auth/body shapes (JavaScript tests are not imported).

## [0.4.0] — 2026-11-29


### API testing client (Phase 1 MVP)

- New **API** rail page (⌘8) with collections/folders/requests, request builder
  (Params/Headers/Body/Auth/Settings), Send, and a response viewer reusing the
  Pretty/Raw/Hex body inspector with status, time, protocol, headers and trailers.
- Direct h1/h2/h3 request execution (not through the MITM proxy), with redirects,
  timeouts, TLS verification override, raw/JSON/base64 bodies and content decoding.
- Collections persist as one JSON file each under `~/.htk/collections`; request
  history lives in `~/.htk/api-history.db` (newest first, capped, clearable).
- Six daemon RPCs: send, list/save/delete collection, list/clear history.
- “Send captured exchange to API client” creates a draft with headers, query and
  body (when stored).
- Postman Collection v2.1 import/export (paste/path, folders, auth, variables,
  raw/urlencoded/formdata/JSON bodies).
- New contract is additive; API traffic is not mixed into the capture store.
- h3 server-pushed child exchanges are marked `PUSH` in the capture list and show
  their parent exchange in Overview.

Phase 2 (environments, variables, auth, assertions) remains planned in
`docs/phase-3/api-testing-client.md`.

## [0.3.1] — 2026-11-29


Completes HTTP/3 server push capture.

- The vendored h3 client advertises `MAX_PUSH_ID` (16 by default), accepts push
  streams, and exposes promises to the proxy.
- Pushed responses are captured as child exchanges with `parent_exchange_id`, the
  promised URL/method/headers, response status/headers/trailers/body (bounded by
  `max_body_bytes`), `protocol=h3` and `client=h3-push`.
- Pushes are capture-only; the proxy does not relay them downstream.
- Config: `--h3-push on|off` / `h3_push` (Settings), cap 16 per exchange.
- Store migration adds `exchanges.parent_exchange_id` + index; child rows follow
  parent pruning and session deletion.

## [0.3.0] — 2026-11-29


### HTTP/3

- HTTPS/SVCB DNS discovery (RFC 9460): `HTTPS` then `SVCB`, ALPN `h3`, port and
  IPv4/IPv6 hints, alias chasing, priority, TTL and negative caching. SVCB is
  preferred over Alt-Svc; failures fall back to a fresh Alt-Svc entry, then h1/h2.
  Controlled by `--h3-svcb` / `h3_svcb` (Settings).
- 0-RTT for bodyless `GET`/`HEAD` when a resumption ticket is available, with a
  single 1-RTT retry on rejection. Non-idempotent requests, bodies and WebSockets
  stay at 1-RTT. Controlled by `--h3-0rtt` / `h3_0rtt` (Settings).
- HTTP/3 server push is captured as child exchanges: the vendored h3 client
  advertises `MAX_PUSH_ID(16)`, validates PUSH_PROMISE, reads each pushed
  response (bounded by `max_body_bytes`) and links it with `parent_exchange_id`
  (promised method/URL/headers, response status/headers/trailers/body,
  `protocol=h3`). Pushes are captured, never relayed downstream. Controlled by
  `--h3-push` / `h3_push` (Settings); off sends no `MAX_PUSH_ID` and safely
  ignores promises. The store gained a migrated `parent_exchange_id` column.

### WebSocket frame editing

- Live `SendWebSocketFrame` RPC for h1, RFC 8441 and RFC 9220 tunnels, in both
  directions, with transport-correct masking/framing, frame-boundary
  back-pressure and clear status codes.
- Frames-tab composer: direction, Text/Binary (base64)/Ping/Pong, ⌘↵ send,
  Edit & send from a captured frame, disabled once the socket closes.
- Injected frames are captured live with an `injected` marker and flow through
  reassembly, blob storage and FTS like relayed frames.

## [0.2.0] — 2026-11-29


First packaged desktop release: a macOS app with the daemon inside the bundle.

### Capture and inspection

- Live capture over gRPC with reconnect/backoff, pause/resume, follow and request counts.
- Virtualised capture list and inspector with Overview, Headers, request/response trailers
  and a content-aware Pretty/Raw/Hex body viewer (JSON tree, images, multipart, gRPC,
  gRPC-Web and schema-less protobuf wire trees).
- Request/response editing with the bundled offline Monaco editor, replay with header
  and body overrides, and copy-as-`curl`/copy-URL actions.
- Search over stored captures (SQLite FTS5) with paged **Load more**, plus session
  history paging via **Load older**.
- Method/status/host filters, saved views, keyboard navigation and command-bar search.
- Keyboard and accessibility pass: focusable buttons/rail/toggles with signal focus rings,
  Enter/Space activation, focus tooltips, `⌘K` command palette, `⌘1–⌘7` section shortcuts,
  `j`/`k` row navigation and a `?` shortcut reference.

### Rules, breakpoints and sessions

- Rules editor for host/method/path matching, request rewrites, redirects, mocks,
  scripted WebSocket mocks, response rewriting and delays; export/import and a match tester.
- Paused requests **and** responses with editable headers/body, continue/abort, a rail
  badge and a configurable pause timeout/body cap.
- Session picker with rename, delete and HAR export; HAR 1.2 import page; retention and
  configurable daemon settings persisted in `~/.htk/config.json`.
- WebSocket frames list and detail pane with direction/kind filters, full-payload search,
  text/JSON/hex views and copy/save.
- Fragmented WebSocket messages are reassembled before indexing (text FTS and byte-aligned hex
  search for binary, 64 KiB hex cap), with reassembled markers and 100 ms live frame flushes.
- Live Server-Sent Events capture: incremental parser (multi-line data, comments, id/retry),
  bounded events persisted on h1/h2/h3, and a live **Events** inspector tab with Pretty/Raw/Hex
  event data, copy/save and a LIVE badge.
- HTTP/3 direct QUIC endpoint (not a system-proxy hop) with Alt-Svc upstream support and RFC 9220
  WebSockets over extended CONNECT, including `mock_websocket` and upstream h3 origins.

### macOS integration

- Bundled daemon supervisor: uses the daemon inside the app, adopts a user-started one,
  restarts only daemons it owns, and stops it on quit.
- Menu-bar status item (new brand template glyph), menu-bar mode, close-to-tray and
  `SMAppService` launch-at-login, all persisted in `UserDefaults`.
- System proxy and CA trust/removal from the app, with recovery warnings when the daemon
  is unreachable; the app disables a proxy it enabled on quit.
- System/Dark/Light appearance, persisted in `~/.htk/ui.json` and mirrored by native chrome.
- The main window now remembers its size and position, clamps itself on-screen after
  display changes, defaults to 1280×820 and enforces a 960×600 minimum.

### Packaging and distribution

- Universal daemon: `package_macos.sh` builds `aarch64-apple-darwin` and
  `x86_64-apple-darwin` and `lipo`s them into `Contents/Resources/bin/htk`; the Flutter
  app is universal too. `DAEMON_ARCHS=host` remains an escape hatch.
- Styled DMG with a dark background (1×/2×), fixed Finder window bounds, app and
  `/Applications` icon positions, a hidden `.background` folder, volume name, checksum
  and `hdiutil verify`. Headless CI falls back to a valid unstyled image.
- New app icon generated from the Obsidian & Signal design tokens (hexagon + diamond,
  signal lime on the dark canvas) with a reproducible checked-in generator
  (`make brand-assets`), plus a menu-bar template glyph.
- Ad-hoc signing remains the default; Developer ID signing and notarization hooks are
  unchanged. The DMG now includes drag-to-Applications presentation.

### Known limits

- Builds are ad-hoc signed by default; notarized Developer ID builds require the
  documented secrets. There is no auto-update/Sparkle feed and no Mac App Store path.
- The app is macOS-only for now; Windows/Linux and the mobile companions are later work.
- WebSockets over HTTP/3 and push handling rely on the vendored `h3` 0.0.8 fork until upstream
  adds the protocol/push APIs. Leading dots in SVCB target names are treated as absolute rather
  than searched in the parent domain.
- SVCB discovery uses the system resolver (no DoH/DoT configuration of its own).
- See [`docs/phase-2/README.md`](docs/phase-2/README.md#gaps) for remaining product gaps.

## [0.1.0] — Phase 0/1 development

- Initial Rust proxy/daemon, protobuf contract, capture store, replay/HAR export and the
  Flutter desktop design spike that became the live UI.
