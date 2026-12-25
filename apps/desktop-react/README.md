# HTK desktop — React + Electron migration track

This app is the in-progress React/Electron replacement for the Flutter desktop
UI (`apps/desktop`). It lives side by side with the Flutter app during the
migration so the shipped release keeps working while each screen is ported.

Branch: `feat/react-desktop-ui`

## Stack

- **Electron** main/preload process with a typed IPC bridge (`shared/contract.ts`)
- **React 19 + TypeScript + Vite** renderer
- **Tailwind CSS v4** with the **"Obsidian & Signal"** tokens from
  `docs/design/tokens.json` mapped into CSS variables (`src/index.css`)
- **beUI components** (`starc007/ui-components`, MIT, copy-in via the shadcn
  registry) for motion primitives: command palette, tabs, tooltip and theme
  toggle
- **@grpc/grpc-js + @grpc/proto-loader** in the main process talking to the
  existing Rust `htk` daemon (`core/crates/htk-proto/proto/htk.proto`)

## Architecture

```
electron/
  main.ts        BrowserWindow + IPC handlers
  preload.ts     contextBridge -> window.htk
  daemon.ts      Adopt/spawn/restart/stop the bundled or local htk daemon
  grpc.ts        Typed gRPC client (CaptureService) + event normalization
shared/
  contract.ts    Serializable IPC contract shared by main and renderer
src/
  App.tsx        44px command bar, 48px rail, 24px status bar, shortcuts
  screens/       Capture, API client, Rules, Paused, System, Devices, Settings
  components/    HTK primitives + beUI components under components/motion
  lib/           API collection model, format/body helpers, capture daemon hooks
```

The renderer never talks to the daemon directly. `window.htk` exposes
`daemon`, `capture`, `sessions`, `api`, `rules`, `paused`, `app` and `window`
namespaces. The main process owns:

- **Daemon lifecycle**: adopts a daemon already listening on `HTK_DAEMON_HOST`
  / `HTK_DAEMON_PORT` (default `127.0.0.1:8090`), otherwise spawns
  `htk daemon --grpc <host>:<port>` from the bundled path, `HTK_BIN`, dev
  `core/target/**` builds, or PATH. It only stops a daemon it owns.
- **Authentication**: bearer token from `HTK_TOKEN_FILE` or
  `~/.htk/daemon-token`.
- **gRPC**: unary RPCs plus the long-lived `StreamEvents` subscription, with
  bytes/base64 and camelCase normalization kept at the IPC boundary.

Env overrides: `HTK_BIN`, `HTK_DAEMON_HOST`, `HTK_DAEMON_PORT`,
`HTK_TOKEN_FILE`, `HTK_PROTO_PATH`.

## Run

```sh
cd apps/desktop-react
npm install            # postinstall fetches the Electron runtime
npm run dev            # Vite dev server + Electron
# or
npm run build && npm start
npm test               # Vitest unit tests (API document/send model)
npm run typecheck
```

If the Electron binary was not downloaded by your npm configuration, run
`node node_modules/electron/install.js` once.

The dev script uses the repository's Rust daemon automatically (`HTK_BIN`
overrides the lookup). `npm run dev:web` serves the renderer in a browser for
visual work, but `window.htk` is only available inside Electron.

## Current migration slice

The React/Electron app now covers the full Flutter desktop UI surface:

- **App shell**: command bar, 48px rail, 24px status bar, session controls,
  command palette (`⌘K`), keyboard shortcuts (`⌘1`–`⌘8`, `⌘F`, `?`),
  dark/light/system appearance persisted to `~/.htk/ui.json` + desktop settings,
  tray/menu-bar actions, launch-at-login/menu-bar/close-to-tray settings.
- **Capture**: sessions manager (start/stop/pause/resume/rename/delete/export
  HAR/import HAR, history paging, jump-to-row), server search + saved views +
  filters + tag annotations, virtualized rows, inspector Overview/Headers/Body/
  Frames/Events/Trailers, replay with header/body overrides, editable body via
  bundled Monaco, WebSocket frame composer/injection, SSE merge/paging,
  advanced body viewer (JSON tree, HTML/XML preview, forms/multipart, images,
  gRPC/protobuf/binary), cookie jar, JWT details, snippets, diff, OpenAPI
  contract, explainer, share report, proto schema.
- **API client**: collections/folders CRUD/rename/delete/search, environments
  and globals with secrets, collection sessions/cookies, HTTP/GraphQL/gRPC
  requests, full builder (typed params with bulk edit/headers/body/multipart/auth/OAuth2/tests/
  comments/settings/plugins), GraphQL operations/schema explorer/validation/
  auto-introspection/Monaco completion, saved gRPC requests with unary/server-
  streaming/client-streaming/bidirectional modes and `.proto` parsing, response pane with GraphQL summary/headers/
  trailers/body editing/diff/snippets, assertions/extractions runner with
  data files and JSON/JUnit/SARIF reports, history paging/reopen/clear,
  Postman/OpenAPI/cURL/Bruno/Insomnia/Requestly/HAR/.http import/export,
  encrypted team bundles.
- **Rules / Paused / Mocks**: structured rules editor + raw JSON mode + import/
  export + match tester + pause conditions, breakpoints with edit-before-
  continue and auto-resume when conditions do not match, mock library overlay
  and rule application, mock from selected capture.
- **System / Devices / Settings / Plugins**: native macOS/Windows system proxy
  and CA trust toggles, daemon lifecycle/status, remote access + pairing QR/
  link + device revocation, daemon settings, team relay/AI assist settings,
  plugin store/editor/worker runner with request/response transforms and
  run/view/export dialogs, HAR import workspace.
- **Shared tools**: cookie jar, JWT decoder, code snippets, response diff,
  OpenAPI contract validation, exchange explainer, proto schema parser,
  redacted share reports and encrypted team bundles.

Platform/limitation notes:

- gRPC reflection is not wired yet (`.proto` paste/file import is supported).
- OpenAPI YAML uses a compact YAML subset parser in the capture dialog; API
  import uses the `yaml` package.
- Installer/DMG/NSIS packaging with bundled `htk`/`htk.exe` is still the next
  release-engineering step; `npm run package:mac|win` scaffolding exists.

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
