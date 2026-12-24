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

Ported and working against the real daemon:

- **Shell**: command bar with live/session status, capture pause/resume, new/stop
  session, command palette (`⌘K`), rail navigation, status bar, keyboard
  shortcuts (`⌘1`–`⌘6`, `⌘8`, `⌘F`, `?`), dark/light/system themes.
- **Capture**: live + historical session exchanges, client-side filters and
  virtualized 28px rows, lazy blob loading, pretty/raw/hex response and request
  bodies, headers, overview.
- **API client**: collections/history sidebar, expandable tree, new collection
  and HTTP/GraphQL requests, request builder (method, URL, params, headers, raw
  /JSON/base64 body, GraphQL query/variables, auth), save, send, response
  body/headers, daemon history.
- **Rules**: load/format/apply the rules JSON document.
- **Paused**: polling list, header/body inspection, continue/abort.
- **System / Settings / Devices**: daemon lifecycle and paths, appearance,
  app/platform info, restart daemon, migration status. Devices is a placeholder.

Not yet ported (next slices):

- Monaco editors, weighted JSON tree, gRPC/GraphQL schema workspaces
- API environments/secrets, imports/exports, runner, tests/extractions
- Structured rules editor, mocks, edit-before-continue at breakpoints
- Native system proxy + CA trust toggles (macOS `networksetup`, Windows
  WinINet / root store), tray/menu-bar shell
- Devices pairing, plugins, team bundles, HAR import
- Electron Builder packaging + bundling `htk` / `htk.exe` for macOS and Windows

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
