# HTK desktop (React + Electron)

Electron desktop app for HTK. It shares the Rust `htk` daemon and protobuf
contract (`core/crates/htk-proto/proto/htk.proto`) with the Flutter desktop app
in `apps/desktop`, which remains the shipping `0.10.30` release while this app
is prepared for cutover. The package version tracks the workspace release
(`package.json` is `0.10.30`).

## Stack

- **Electron** main/preload process with a typed IPC bridge (`shared/contract.ts`)
- **React 19 + TypeScript + Vite** renderer
- **Tailwind CSS v4** with the **"Obsidian & Signal"** tokens from
  `docs/design/tokens.json` mapped into CSS variables (`src/index.css`)
- **beUI components** (`starc007/ui-components`, MIT, copy-in via the shadcn
  registry) for motion primitives: command palette, tabs, tooltip and theme
  toggle
- **@grpc/grpc-js + @grpc/proto-loader** in the main process talking to the
  Rust `htk` daemon

## Architecture

```
electron/
  main.ts        BrowserWindow + IPC handlers
  preload.ts     contextBridge -> window.htk
  daemon.ts      Adopt/spawn/restart/stop the bundled or local htk daemon
  grpc.ts        Typed gRPC client (CaptureService) + event normalization
shared/
  contract.ts    Serializable IPC contract shared by main and renderer
scripts/
  stage-release-resources.mjs  Stages + validates bin/htk[.exe] and proto for packaging
src/
  App.tsx        Command bar, rail, status bar, shortcuts
  screens/       Capture, API client, Rules, Paused, System, Devices, Settings
  components/    HTK primitives + beUI components under components/motion
  lib/           API collection/script/auth models, formatting, version helpers
build/           Installer icons derived from the HTK brand assets
```

The renderer never talks to the daemon directly. `window.htk` exposes
`daemon`, `capture`, `sessions`, `api`, `rules`, `paused`, `devices`, `app` and
`window` namespaces. The main process owns:

- **Daemon lifecycle**: adopts a daemon already listening on `HTK_DAEMON_HOST`
  / `HTK_DAEMON_PORT` (default `127.0.0.1:8090`), otherwise spawns
  `htk daemon --grpc <host>:<port>` from the bundled path
  (`<resources>/bin/htk[.exe]`), `HTK_BIN`, dev `core/target/**` builds, or
  PATH. It only stops a daemon it owns.
- **Authentication**: bearer token from `HTK_TOKEN_FILE` or
  `~/.htk/daemon-token`.
- **gRPC**: unary RPCs plus the long-lived `StreamEvents` subscription, with
  bytes/base64 and camelCase normalization kept at the IPC boundary.

Env overrides: `HTK_BIN`, `HTK_DAEMON_HOST`, `HTK_DAEMON_PORT`,
`HTK_TOKEN_FILE`, `HTK_PROTO_PATH`, `HTK_DAEMON_LOG`.

## Run

```sh
cd apps/desktop-react
npm install            # postinstall fetches the Electron runtime
npm run dev            # Vite dev server + Electron
# or
npm run build && npm start
npm test               # Vitest unit tests
npm run typecheck
```

If the Electron binary was not downloaded by your npm configuration, run
`node node_modules/electron/install.js` once.

The dev script uses the repository's Rust daemon automatically (`HTK_BIN`
overrides the lookup). `npm run dev:web` serves the renderer in a browser for
visual work, but `window.htk` is only available inside Electron.

## OAuth custom-scheme callbacks and deep links

Interactive OAuth 2.0 supports loopback callbacks, custom URI schemes, and
manual paste for non-loopback `https://` callbacks. Custom-scheme callbacks are
handled by `OAuthDeepLinkDispatcher` in `electron/oauth-loopback.ts` and wired
in `electron/main.ts` / `electron/oauth-protocol.ts`:

- **Packaged configuration**: `package.json` `build.protocols` declares the
  built-in `htk-oauth://` scheme. Electron Builder writes it into macOS
  `Info.plist` `CFBundleURLTypes` and the Linux desktop file
  `x-scheme-handler/htk-oauth` entry. No signing or notarization is required
  for URL-scheme handling; unsigned/ad-hoc builds and dev Electron runs use
  the same runtime registration API.
- **Packaged vs dev registration**: `app.setAsDefaultProtocolClient(scheme)`
  is used for packaged builds (the installed bundle/binary owns the scheme).
  Development Electron runs use
  `app.setAsDefaultProtocolClient(scheme, process.execPath, [appEntry])` so
  the OS launches Electron with the app entry script instead of the default
  Electron app. Registration happens when the first pending flow for a scheme
  begins and `app.removeAsDefaultProtocolClient(scheme)` runs after the last
  pending flow completes, fails, times out, is cancelled, or the app quits.
- **OS delivery**: macOS `open-url` events and Windows/Linux `second-instance`
  command-line arguments are routed to the dispatcher. `app.requestSingleInstanceLock()`
  keeps one app instance; a second launch forwards its argv. Malformed,
  wrong-path, wrong-state and duplicate/already-settled URLs are rejected or
  ignored without crashing or fulfilling another flow; parallel pending flows
  sharing a callback URL are routed by matching state.
- **macOS packaged caveat**: macOS only routes schemes declared in the app's
  `Info.plist` at build time. Packaged builds therefore include `htk-oauth`;
  using a different custom scheme requires adding it to `build.protocols`
  before packaging. Other schemes fail registration with a clear error. Use
  `htk-oauth://callback`, a loopback callback URL, or the manual paste flow
  for packaged macOS builds.
- **Windows/Linux note**: Windows registers the scheme per user at runtime
  through Electron's registry helper. Linux routing depends on the installed
  desktop entry declaring `x-scheme-handler/<scheme>` (provided by
  `build.protocols` for packaged builds).
- **Real OS click-through smoke harness** (macOS; run after
  `npm run build:electron`):

  ```sh
  npm run test:oauth-deeplink:smoke
  ```

  `scripts/oauth-deeplink-smoke.mjs` copies Electron to a uniquely named,
  ad-hoc signed temp app under `~/Applications`, adds an isolated temporary
  URL scheme to its `Info.plist`, uses a temp `userData` directory, and drives
  real LaunchServices `open <scheme>://...` delivery through the compiled
  dispatcher's `open-url` path plus a real second-instance argv forwarding
  path. It verifies malformed URL rejection, end-to-end code/state delivery,
  duplicate handling, and protocol unregistration, then removes the temp app
  and LaunchServices registration. It never touches the user's HTK app/data
  or installed protocol handlers. Use `--keep-temp` to inspect artifacts after
  a run. Windows/Linux OS-level invocation is not automated by this script;
  unit tests cover their argv/registration logic.

## Packaging

Artifacts are built with Electron Builder. `npm run package:*` runs the
production build, stages the daemon and proto, then invokes Electron Builder
with `--publish never`.

```sh
# Build the release daemon for the target platform/arch first, e.g. host mac:
cd ../.. && cargo build --release --manifest-path core/Cargo.toml --target aarch64-apple-darwin -p htk-cli

cd apps/desktop-react
npm run package:mac          # host arch: dmg + zip in release/
npm run package:mac:arm64
npm run package:mac:x64
npm run package:win          # host arch: NSIS installer in release/
npm run package:win:x64
npm run package:linux        # AppImage
```

`scripts/stage-release-resources.mjs` resolves the daemon from
`HTK_DAEMON_BIN`/`HTK_BIN`, `core/target/<rust-triple>/release/htk[.exe]`, or
the host `core/target/release/htk[.exe]` (host builds only). It validates the
executable format and architecture (Mach-O/PE/ELF) and fails with the exact
build command if missing or mismatched. It writes:

```
release-resources/
  bin/htk or htk.exe     -> <app resources>/bin/htk[.exe]
  proto/htk.proto        -> <app resources>/proto/htk.proto
```

`release-resources/` is gitignored and recreated on every package run. The
packaged app looks for the daemon at `<resources>/bin/htk[.exe]` and the
contract at `<resources>/proto/htk.proto`. Signing/notarization credentials
are not configured or invoked by these scripts; see
[`RELEASE_CHECKLIST.md`](./RELEASE_CHECKLIST.md) for release validation and
deferred items.

## Implemented UI surface

- **App shell**: command bar, rail, status bar showing `HTK <version>` sourced
  from package/app info, session controls, command palette (`⌘K`), keyboard
  shortcuts (`⌘1`–`⌘8`, `⌘F`, `?`), dark/light/system appearance + accent
  colour persisted to `~/.htk/ui.json` and desktop settings, tray/menu-bar
  actions, launch-at-login/menu-bar/close-to-tray settings.
- **Capture**: sessions manager (start/stop/pause/resume/rename/delete/export
  HAR/import HAR, history paging, jump-to-row), server search + saved views +
  filters + tag annotations, virtualized rows, inspector
  Overview/Headers/Body/Frames/Events/Trailers, replay with header/body
  overrides, editable body via bundled Monaco, WebSocket frame
  composer/injection, SSE merge/paging, advanced body viewer (JSON tree,
  HTML/XML preview, forms/multipart, images, gRPC/protobuf/binary), cookie
  jar, JWT details, snippets, diff, OpenAPI contract, explainer, share report,
  proto schema paste/file import. JSON response bodies render in a collapsible
  coloured tree with line numbers and fold controls, expanded by default with
  lazy tree flattening and virtualized rows for large and deep payloads; text
  and hex/base64 views are virtualized for large bodies as well.
- **API client**: collections/folders CRUD/rename/delete/search, environments
  and globals with secrets, collection sessions/cookies, HTTP/GraphQL/gRPC
  requests (gRPC unary, server-streaming, client-streaming and bidirectional
  streaming with saved frames, `.proto` schemas, live gRPC server reflection
  v1/v1alpha with Fetch/Refresh schema, status details/deadlines/TLS toggles),
  Socket.IO (WebSocket and HTTP long-polling with upgrade, binary events/acks,
  auto-reconnect), MQTT (3.1.1 and 5.0, wills, session replay, unsubscribe,
  binary payloads, MQTT 5 enhanced authentication with interactive AUTH
  challenge responses and re-authentication, raw MQTT/MQTTS tunnel capture),
  full builder (typed params
  with bulk edit, headers with bulk edit/auto headers, body modes/multipart/raw
  content types, auth, OAuth 2, pre-request/post-response scripts, tests,
  comments, settings, plugins), GraphQL operation selection, variables
  validation/formatting, persisted queries, schema explorer/validation/
  auto-introspection/Monaco completion (schema URL and file loading use the
  request's headers and auth), WebSocket subscriptions (graphql-transport-ws
  and legacy graphql-ws), response pane with GraphQL
  summary/structured errors/extensions/headers/trailers/body editing/JSON
  response tree/diff/snippets,
  assertions/extractions runner with CSV/JSON data files and JUnit/SARIF
  reports, history paging/reopen/clear, Postman/OpenAPI/cURL/Bruno/Insomnia/
  Requestly/HAR/.http/gRPCurl/SoapUI/WSDL import/export, Import from URL
  (including Scalar API-docs page discovery), encrypted team bundles, local and
  optional shared team comments (add/edit/delete with author/time, offline
  queue and conflict notices).
- **Authorization**: `Inherit`, `None`, collection session, Basic, Bearer, JWT
  Bearer (HS/RSA/ECDSA/PSS signing), API key, OAuth 2.0 (client credentials,
  authorization code, PKCE, implicit, password, refresh token, manual token),
  OAuth 1.0, Digest, NTLM, Hawk, AWS Signature v4 (including profile
  credentials from `~/.aws/credentials`), Akamai EdgeGrid, ASAP and custom
  header auth, with automatic auth headers shown in the request preview.
- **Scripts**: pre-request and post-response JavaScript at collection, folder
  and request scope, inherited collection → folder → request. Exposes
  Postman `pm`/`postman` and Requestly `rq` compatible facades (variables,
  request/response mutation, tests/expectations, `sendRequest`, dynamic
  variables, console capture), a 15 s timeout, `nextRequest` and skip support.
  Scripts run in a dedicated Web Worker sandbox (a hard-terminated Node
  worker_threads fallback in tests) with network APIs relayed through the
  renderer and are not a security boundary for untrusted code. Imported
  Requestly custom packages are inlined into scripts that require them
  (CommonJS `module.exports`/`exports`, relative paths, cycles and caching are
  supported). Settings → Requestly npm packages can install arbitrary npm
  packages into `~/.htk/requestly-modules/node_modules` with npm (explicit
  consent, argv-only spawn with `--ignore-scripts`) or register an existing
  `node_modules` directory; the Electron main process resolves package
  versions, scoped/nested dependencies, JSON modules and cycles into a virtual
  CommonJS module map executed inside the same sandbox without host fs,
  process or network access. `require()` also provides safe pure-JS shims for
  common Node built-ins (`crypto`, `buffer`, `url`, `querystring`, `path`,
  `util`, `assert`, `events`, `stream`, `string_decoder`, `atob`, `btoa`) and
  compatibility packages (`lodash`, `lodash.get`/`set`/`has`/`unset`/`merge`,
  `crypto-js`, `uuid`, `moment`, `dayjs`, `axios` via `sendRequest`, `qs`,
  `query-string`). Filesystem, process, network and other dangerous Node
  modules stay blocked with explicit errors; unbundlable, missing, ESM-only,
  native-addon and syntax-broken packages are reported accurately at import
  and runtime.
- **Rules / Paused / Mocks**: structured rules editor + raw JSON mode +
  import/export + match tester + pause conditions, breakpoints with
  edit-before-continue and auto-resume when conditions do not match, mock
  library overlay and rule application, mock from selected capture.
- **System / Devices / Settings / Plugins**: native macOS/Windows system proxy
  and CA trust toggles, daemon lifecycle/status, remote access + pairing QR/
  link + device revocation, daemon settings, team relay/AI assist settings
  (relay URL, workspace key, local display name, shared-notes sync status,
  manual sync, conflict notices), plugin store/editor/worker runner with
  request/response transforms and run/view/export dialogs, HAR import
  workspace.
- **Shared tools**: cookie jar, JWT decoder, code snippets, response diff,
  OpenAPI contract validation, exchange explainer, proto schema parser,
  redacted share reports and encrypted team bundles.
- **Shared annotations / team notes**: opt-in Settings → Team sharing toggle
  syncs capture notes/tags (`shared_notes.json`, keyed by
  `capture:<METHOD> <host><path>` with no query/fragment/credentials) and API
  team comments (keyed by saved collection + request ids) through the
  self-hosted `htk share-server` workspace endpoints
  (`GET /v1/workspaces/{workspace}/notes` and
  `POST /v1/workspaces/{workspace}/notes/sync`). The client persists a local
  identity (`~/.htk/team_identity.json`), queues offline edits, resolves
  concurrent edits last-write-wins with conflict notices, and shows authors,
  timestamps, tombstones and sync state in the Overview Notes & tags card and
  the API Comments tab. The existing local annotation and collection-comment
  flows remain the default when shared notes are off.

## Known limitations

- **gRPC / gRPC-Web / reflection**: outgoing gRPC sends support native gRPC
  over h2/TLS (`auto`/`h2`/`h3`), plaintext prior-knowledge h2c (`http://`
  targets, explicit `h2c`), and gRPC-Web binary or base64 text over HTTP/1.1
  for unary and server-streaming calls (request/response framing, trailer
  frames, `grpc-status`/`grpc-message`/details). gRPC-Web client-streaming and
  bidirectional calls are rejected with a clear error (native gRPC or h2c
  required). TLS verification can be disabled per request. Server reflection
  v1/v1alpha supports custom root CA, mTLS client certificate + private key
  (PEM text, local file path or `{{secret}}` variable; paths are persisted and
  Electron main reads them at connect time), TLS verify toggle and TLS server
  name override. Computed auth (Bearer/Basic/API key/OAuth2 tokens, collection
  session bearer tokens, JWT, OAuth1, Hawk, AWS SigV4 incl. profile
  credentials, Akamai EdgeGrid, ASAP and custom headers) is auto-applied to
  both gRPC sends and reflection metadata; explicit metadata lines override
  resolved request/computed headers (last duplicate wins). Challenge-based
  Digest/NTLM are not prefetched into reflection metadata, and body-binding
  signatures (AWS SigV4/OAuth1/Hawk) are computed over the composer document
  rather than the final gRPC frame. API-client sends and reflection connect
  directly from the daemon/Electron main, outside the capture proxy: they are
  not recorded in the capture store, do not pass through interception
  rules/mocks, and certificate/private-key material is never logged or added
  to metadata (API history still records the redacted request spec). Capture
  protobuf decoding still uses pasted/opened `.proto` files.
- **Protocols**: Socket.IO supports WebSocket and HTTP long-polling (binary
  polling always uses base64 framing). MQTT over `ws://`/`wss://` captures the
  upgrade and binary frames; raw `mqtt://` tunnels capture bounded MQTT
  packets as frames (per-exchange parsed frame and payload budgets apply).
  Raw `mqtts://` stays end-to-end TLS with the broker, so it records only an
  opaque tunnel exchange with host, timing and directional byte counts (no
  decrypted packets). MQTT 5 enhanced authentication supports interactive
  AUTH challenge/response prompts, a programmatic callback hook on the
  transport, and client-initiated re-authentication; MQTT 3.1.1 and
  unnegotiated AUTH packets are rejected.
- **API scripts** run in a dedicated Web Worker with a hard timeout and
  disabled ambient network APIs; scripts from third-party collections are
  still code you chose to run. Requestly npm packages are installed only on
  explicit consent via npm into a managed directory or resolved read-only from
  user-added `node_modules` folders, then bundled as CommonJS/JSON module
  maps. Only CommonJS `.js`/`.cjs` and `.json` files are bundled: ESM-only
  packages, native addons (`.node`), packages exceeding bundle limits and
  packages requiring blocked built-ins or missing dependencies fail with
  explicit errors/import warnings. npm installs use `--ignore-scripts`, so
  native/lifecycle build scripts are never executed. `crypto` still omits
  symmetric ciphers/asymmetric signing APIs, `crypto-js` covers
  MD5/SHA1/SHA256/SHA512/HMAC and common encoders, `lodash` covers common
  collection/object/string helpers (no chaining or `template`), and
  `moment`/`dayjs` cover core parsing/formatting/add/diff operations. Bare
  Requestly globals (`_`, `CryptoJS`, `xml2Json`) are not injected; load
  libraries with `require()`. Plugin hooks run in a short-lived Blob Worker
  with network APIs disabled and a 5 s timeout where available
  (tests/browser fallback is best-effort, not a hard security boundary).
- **GraphQL subscriptions and incremental delivery**: subscriptions support
  WebSocket (`graphql-transport-ws` with legacy `graphql-ws` fallback) and
  GraphQL-over-SSE distinct-connections mode (POST with GET fallback on
  405/501; multiplexed single-connection SSE is not implemented). Incremental
  `@defer`/`@stream` responses parse multipart/mixed and SSE patches with
  progressive UI updates; streamed HTTP/1.1 requests bypass daemon API history
  and daemon cookie persistence, reject compressed streamed bodies, and long-
  lived SSE streams rely on explicit disconnect rather than an idle timeout.
  Interactive OAuth2 tokens are not auto-refreshed for WebSocket upgrades.
- **Import formats**: gRPCurl commands and SoapUI projects/WSDL 1.1/2.0 import
  into gRPC and SOAP requests (gRPCurl also exports as a snippet/script).
  Pasted gRPCurl local files (`-proto`, `-protoset`, cert/`@file` paths) and
  WSDL/XSD external imports cannot be read offline; schema placeholders and
  unsupported WS-Security/MTOM/encoded bindings are reported with warnings.
- **Scripts/visualizer**: partial blocks (`{{#>}}`) and non-inline decorators
  are rejected with clear errors; custom helpers render synchronously.
  Requestly `require()` resolves installed npm packages from the managed
  Requestly package directory (or configured `node_modules` folders); bundles
  are limited to static CommonJS/JSON dependency graphs and the configured
  module/size/depth caps, so dynamic `require()` targets and blocked
  fs/process/network APIs fail explicitly instead of silently falling back.
- **Large responses**: whole-body pretty formatting is skipped above 8 MB
  (raw text remains highlighted and copy/save stay full); very large JSON is
  parsed on the main thread, and the virtualizers have a 1 GB text-source
  memory guard.
- Installers are unsigned by default: no paid code signing, notarization or
  publishing is performed by the packaging scripts. Auto-update is not wired
  (no `electron-updater`); updates are manual installs for now. macOS universal
  packaging and Linux artifact validation remain deferred; build per-arch
  packages for now.
- **Shared annotations / team notes**: shared note and comment text plus
  author id/display name are sent as plain JSON to the configured relay (use
  an HTTPS relay; bearer token is optional but recommended), unlike encrypted
  team bundles which stay ciphertext end-to-end. Capture fingerprinting shares
  only method + host + path — query strings, fragments, bodies, headers and
  auth tokens are not uploaded — so two exchanges with the same method/host/
  path share one annotation. Existing local annotations are published when
  edited while shared notes are enabled; they are not bulk-migrated on toggle.
  Conflicts use last-write-wins with a dismissible notice (no manual merge/
  reapply-local flow yet). Only one workspace's local cache is kept at a time
  (switching keys resets the local cache and re-pulls the new workspace), and
  team comments are stored in `shared_notes.json` separately from collection
  comments exported in bundles. Offline edits retry while the app is open and
  on manual sync; there is no background daemon sync or per-user auth/ACL
  beyond the shared workspace key + bearer token.

## beUI components

Installed with the shadcn registry (source copied into the repo, MIT):

```sh
npx shadcn@latest add @beui/command-palette @beui/tabs @beui/tooltip @beui/theme-toggle
```

The beUI registry tokens (`--border-strong`, `--neon`, `--success`, glass
surfaces) are mapped back onto the HTK palette in `src/index.css`. Motion uses
beUI/motion defaults while the rest of the surface follows the 90–160ms,
hairline-first rules in `docs/design/ui-direction.md`; `prefers-reduced-motion`
disables non-essential animation.
