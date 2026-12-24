# Phase 4 — React desktop migration

**Branch:** `feat/react-desktop-ui` · **Status:** in progress (first vertical slice)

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

## Slice 1 — shell + capture + API + rules/paused (current)

- Electron main/preload, daemon supervisor, `@grpc/grpc-js` client, IPC types.
- React shell: command bar, rail, status bar, shortcuts, BeUI command palette,
  BeUI tabs/tooltips/theme toggle, dark/light/system themes.
- Live Capture: session start/adopt/stop/pause, `StreamEvents` live rows,
  historical session page, virtualized list, filters, body blob viewer,
  headers, overview.
- API client: collection documents parsed/saved with unknown fields preserved,
  tree expand/collapse, HTTP/GraphQL request creation, params/headers/body/auth
  editor, send via `SendApiRequest`, response body/headers, history list.
- Rules JSON load/format/apply; paused list/continue/abort; settings/system
  daemon info; migration roadmap visible in Settings.

## Next slices

1. **Editors + body intelligence**: Monaco/CodeMirror, JSON tree, hex,
   GraphQL schema explorer/validation, gRPC stream/bidi composers.
2. **API completeness**: environments/secrets, imports (Postman/OpenAPI/cURL/
   HAR/Bruno/Requestly), runner/tests/extractions, collection session cookies,
   history reopen.
3. **Traffic tooling gap**: structured rules editor + match tester, mocks,
   breakpoint edit-before-continue, WebSocket/SSE frames, replay with overrides,
   HAR import/export, plugins, team bundles.
4. **Native integration**: macOS menu bar item + proxy/CA via `networksetup`/
   `security`; Windows tray + WinINet/root store; file pickers/drag-drop.
5. **Packaging**: electron-builder targets for DMG/NSIS with universal/arch-
   specific `htk`/`htk.exe`, notarization/signing parity, verifier updates.
6. **Cutover**: make React the default desktop app, archive Flutter only after
   feature parity and release verification.

## Verification

```sh
cd apps/desktop-react
npm run typecheck
npm test
npm run build
npm run dev   # end-to-end against the local htk daemon
```

The first slice was smoke-tested in Electron against the Rust daemon: daemon
adoption/spawn, live capture of a proxied request, blob body rendering, API
collection load, request send and response body, rules document load, command
palette and theme toggle.
