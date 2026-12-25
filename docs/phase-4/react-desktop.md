# Phase 4 — React desktop migration

**Branch:** `feat/react-desktop-ui` · **Status:** full UI surface ported; packaging + cutover remaining

The Flutter desktop app in `apps/desktop` remains the shipping app for
`0.10.x`. The React + Electron app in `apps/desktop-react` is introduced beside
it so screens can be ported against the same Rust daemon without breaking the
release path.

## Decisions

- **Electron, not Tauri**, for Windows/macOS parity: one Chromium rendering
  engine for Tailwind, motion and Monaco/CodeMirror; mature native APIs for
  tray/menu-bar, proxy/CA integration and installers.
- **Main-process ownership of the daemon and gRPC**: the renderer stays
  sandboxed and talks only through `window.htk` (`shared/contract.ts`). This
  mirrors the Flutter supervisor rules: adopt an external daemon, spawn/stop
  only an owned one, bearer token from `~/.htk/daemon-token`.
- **Design system continuity**: Obsidian & Signal tokens are the source of
  truth (`docs/design/tokens.json` → `apps/desktop-react/src/index.css`). beUI
  supplies selected motion primitives; core controls remain custom/fast so the
  tool stays dense and keyboard-first.
- **Incremental vertical slices**: each slice must work against the real daemon
  and be verifiable, leaving placeholders where a slice has not landed.

## Ported UI surface

- **Shell**: command bar, rail, status bar, command palette, shortcuts, themes,
  desktop settings, tray/menu-bar actions.
- **Capture**: sessions, paging/search/views/filters/annotations, virtualized
  rows, replay/edit, full inspector tabs, WebSocket frames, SSE events,
  advanced body viewer, capture tools/dialogs.
- **API client**: collections + environments/secrets, all request tabs (typed params + bulk edit), GraphQL
  workspace/schema, saved gRPC requests with all four call modes, response tools, runner/tests/extractions,
  history, imports/exports, team bundles, Monaco editors.
- **Rules/Paused/Mocks**: structured rule editor, match tester, pause conditions,
  breakpoint edit-before-continue, mock library and mocks-from-capture.
- **System/Devices/Settings/Plugins**: native proxy/CA controls, pairing QR,
  daemon/local settings, plugin runner/transforms and tool dialogs.

## Remaining work

- gRPC server reflection target lookup (`.proto` import is available).
- Electron Builder packaging scripts bundling `htk`/`htk.exe` for macOS and
  Windows with signing/notarization/verifier parity.
- Final visual/accessibility QA and cutover from `apps/desktop`.

## Verification

```sh
cd apps/desktop-react
npm run typecheck
npm test
npm run build
npm run dev   # end-to-end against the local htk daemon
```

Electron was smoke-tested against the Rust daemon in development and production
builds: daemon spawn/status, live capture and advanced body rendering, API
send, GraphQL + Monaco workspace, Rules structured editor, Paused/System/
Devices/Settings/HAR pages, command palette, mocks overlay, Send-to-API and
theme switching. `npm run typecheck`, `npm test` (160 tests) and `npm run
build` are green.
