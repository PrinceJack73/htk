# Desktop 0.6 — manual QA checklist

Run against the packaged `htk-0.6.3-10-macos-universal.dmg` (or a release build of
`apps/desktop` with the bundled daemon). Tick a box only when the expected result
is observed; leave it unticked and record the failure otherwise. Use a disposable
`~/.htk` or back it up first, because several checks create sessions, collections
and Keychain items.

Legend: `⌘` = Command. Checks marked **[destructive]** change system state and
must be reverted.

## 0. Install and first launch

- [ ] **Q0.1** Open the DMG, drag **HTK** to Applications, launch it.
  Expected: the window opens at ~1280×820, the rail shows Capture, and the
  daemon starts (no OFFLINE banner after a few seconds).
- [ ] **Q0.2** Quit and relaunch; resize/move the window first.
  Expected: the previous frame is restored and clamped on-screen.
- [ ] **Q0.3** Open **Settings** → About.
  Expected: app version `0.6.3+10`, daemon version `0.6.3`, and the daemon/CA/store
  paths are visible.

## 1. Capture and HTTPS

- [ ] **C1** In **System**, trust the CA and enable the system proxy (approve the
  proxy admin prompt). Visit `https://example.com` in Safari or Chrome.
  Expected: the request appears in Capture with status 200 and `h2`; no
  certificate warning is shown.
- [ ] **C2** Visit a plain `http://` site.
  Expected: it is captured and the inspector shows method, URL, status, size,
  duration, request/response headers and a readable body.
- [ ] **C3** Use **Pretty / Raw / Hex** and **Copy** / **Save** on a JSON body.
  Expected: the JSON tree expands/collapses, raw text matches, hex is stable, and
  Save writes a timestamped file to Downloads.
- [ ] **C4** Select a request whose response body was larger than the capture cap.
  Expected: the inspector shows the byte count and a clear truncated/no-blob note,
  not an empty pane.
- [ ] **C5** Open **Overview** and copy the URL and `curl` command.
  Expected: both copy without error; hop-by-hop headers are omitted from the curl
  command.
- [ ] **C6** Scroll away from the bottom, then back; toggle **Follow**.
  Expected: Follow turns off when scrolling up, back on at the bottom, and new rows
  scroll into view only when Follow is on.
- [ ] **C7** Disconnect the daemon (quit it) while the app is open.
  Expected: the connection banner shows RECONNECTING/OFFLINE, the proxy safety bar
  offers **Disable proxy**, and recovery works after the daemon returns.

## 2. Proxy and CA

- [ ] **P1** In **System**, toggle the system proxy off and on.
  Expected: `networksetup` state follows the toggle and the status refreshes
  without a restart.
- [ ] **P2** Remove the CA, then trust it again.
  Expected: HTTPS capture stops after removal (browser certificate error) and
  resumes after trust; no admin prompt for the user-domain trust write.
- [ ] **P3** Quit the app while the proxy is on.
  Expected: the app disables the proxy it enabled; if it cannot, the UI warns and
  `htk system-proxy off` remains the documented recovery.
- [ ] **P4** **[destructive]** With the daemon stopped, run `htk system-proxy off`.
  Expected: the system proxy is disabled and normal browsing recovers.

## 3. Rules and mocks

- [ ] **R1** Create a rule matching `example.com` that sets a request header and a
  response header; Save. Reload the site.
  Expected: captured request/response show the added headers; unsaved edits are not
  applied.
- [ ] **R2** Create a mock response (status 418, JSON body) for a host; request it.
  Expected: the client receives 418 and the body, the origin is not contacted, and
  the exchange is captured as a mock.
- [ ] **R3** Add a `*.suffix` host match, a `host_regex` and a `path_contains`
  criterion; use the **Match tester**.
  Expected: only rules matching all configured criteria are listed, in evaluation
  order, with the first mock short-circuiting later rules.
- [ ] **R4** Export the rules document, change it, and Import it.
  Expected: Export copies valid JSON; Import rejects malformed JSON and accepts a
  valid document; nothing persists until Save.
- [ ] **R5** Add a scripted WebSocket mock (`mock_websocket`) with two text frames
  and `close_after`.
  Expected: a WS client gets 101, the frames in order, and a normal close.

## 4. Breakpoints

- [ ] **B1** Add a request breakpoint rule; make a request while **Paused** is open.
  Expected: the request is held, the Paused page lists it, and Continue forwards it.
- [ ] **B2** Edit a paused request header and body before Continue.
  Expected: the origin receives the edits and the recorded exchange shows them.
- [ ] **B3** Resolve a paused request with **Abort**.
  Expected: the client gets an error/502, the exchange is recorded as aborted, and
  the UI returns to the list.
- [ ] **B4** Add a response breakpoint, change status/body, Continue.
  Expected: the client receives the overridden status/body.
- [ ] **B5** Leave a breakpoint unresolved for the configured timeout (120 s default).
  Expected: the exchange continues unchanged after the timeout.
- [ ] **B6** Pause on another rail section.
  Expected: the rail badge increments without navigating; opening Paused shows the
  request; resolving refreshes immediately.

## 5. Replay and HAR

- [ ] **H1** Replay a captured GET from the inspector; add/remove a header and edit
  the body for a POST.
  Expected: the origin receives the overrides, and the replay appears as a new row
  in the active session.
- [ ] **H2** Export a session as HAR from the session picker.
  Expected: `~/Downloads/htk-<session>.har` is written and is valid HAR 1.2 with
  request/response headers, bodies and trailers where present.
- [ ] **H3** Import that HAR from the session picker (paste or path).
  Expected: a closed session is created and selected, with the same request count
  and readable bodies.
- [ ] **H4** Import a malformed HAR.
  Expected: an inline error names the problem and no partial session is created.

## 6. Sessions

- [ ] **S1** Start a session, record traffic, pause, resume, stop.
  Expected: counts continue across pause/resume and the session closes with final
  counts.
- [ ] **S2** Open the session picker; rename a historical session.
  Expected: the trimmed name appears in the picker and command bar.
- [ ] **S3** Delete a historical session (confirm).
  Expected: it disappears and the active session is selected; deleting the active
  session is disabled/rejected.
- [ ] **S4** Select an old session with more than 500 exchanges; press **Load older**.
  Expected: the next page prepends, order and selection are preserved, and the
  header shows `N of total`.
- [ ] **S5** Search for a header value and use **Load more**.
  Expected: matches page in, `N of total` is shown, and Clear restores the session.

## 7. WebSockets

- [ ] **W1** Open a WS exchange and inspect the Frames tab.
  Expected: direction/opcode/size/preview columns are correct and Refresh picks up
  new frames.
- [ ] **W2** Filter by direction and kind, then search **Preview** and **Full payload**.
  Expected: filters compose, text/hex searches return `N of total`, and a
  reassembled message appears once with the `reassembled` tag.
- [ ] **W3** Open a frame detail.
  Expected: Text/JSON/Hex, Copy and Save work; a fragmented continuation points at
  its message start.
- [ ] **W4** Compose a text frame and a ping while the socket is live.
  Expected: the frame is sent, appears with an `injected` tag, and is searchable.
- [ ] **W5** Enable **Fragments**, send 3 text frames, then repeat with binary.
  Expected: the origin receives one assembled message, the capture shows one reassembled
  `injected` message (continuations listed but payload/preview only), and full-payload
  search matches it once. A ping with Fragments is rejected inline.
- [ ] **W6** Close the origin/client while the Frames tab and composer are open.
  Expected: within ~1 s the composer shows the closed state and Send is disabled without
  a manual Refresh; a race-time send fails inline.
- [ ] **W7** Try **Edit & send** on a closed socket.
  Expected: the action is disabled or fails inline with a clear liveness error.

## 8. SSE

- [ ] **E1** Open an exchange whose response is `text/event-stream`.
  Expected: an **Events** tab appears; events list oldest-first with sequence/name/
  id/size/preview and a LIVE badge while the stream is open.
- [ ] **E2** Keep the stream open; select a stored event, then a live event.
  Expected: the detail pane shows full data via Pretty/Raw/Hex, metadata is correct,
  and selection survives new events/Refresh.
- [ ] **E3** Refresh after the stream closes.
  Expected: stored events and the final buffered body remain available.
- [ ] **E4** Run the automated SSE tests (`cargo test -p htk-core --test sse` and the
  `h3_client_event_stream` case in `--test h3_client`).
  Expected: h1, h2 and h3 client cases pass (live events before close, final body, stored rows).
- [ ] **E5** Add a response breakpoint to an event stream, then continue it.
  Expected: no events appear while paused; after Continue the buffered events appear and
  the final body is stored.
- [ ] **E6** Stream more than 10,000 events (or lower the cap in a unit test).
  Expected: the newest 10,000 stored events remain with monotonic sequences, live delivery
  never stops, and one warning counts the evictions.

## 9. HTTP/3

- [ ] **X1** Start with the default h3 listener and send an h3 request to
  `https://127.0.0.1:8443` trusting the CA.
  Expected: the request is captured with `protocol=h3`; SETTINGS/headers are readable.
- [ ] **X2** Stream a multi-MiB upload over h3.
  Expected: the origin receives all bytes; capture respects `max_body_bytes` without
  truncating the relay.
- [ ] **X3** Exercise SVCB/Alt-Svc discovery against an h3-capable origin
  (`--h3-svcb off` compares).
  Expected: with SVCB on the upstream uses h3; off falls back after the documented
  cache/suppression window.
- [ ] **X4** Repeat a bodyless GET/HEAD to allow 0-RTT; force a rejection if possible.
  Expected: the request succeeds and is retried once at 1-RTT; non-idempotent
  requests never use 0-RTT.
- [ ] **X5** Use an origin that pushes, with `--h3-push on`, then off.
  Expected: on, a child exchange (`client=h3-push`, `parent_exchange_id`) is
  recorded; off, the promise/push is ignored and the main exchange is intact.
- [ ] **X6** Open a WebSocket over h3 (RFC 9220).
  Expected: the listener answers 200, frames relay and are captured; a plain CONNECT
  or unknown protocol gets 501.

## 10. Appearance, tooltips, accessibility, palette

- [ ] **A1** Switch System / Dark / Light in Settings and via the rail contrast button.
  Expected: the theme applies immediately and survives relaunch (System follows macOS).
- [ ] **A2** Tab through the rail and product controls.
  Expected: every control is reachable, focus rings are visible, Enter/Space
  activate, and disabled controls are skipped.
- [ ] **A3** Hover an icon-only control, then focus it with the keyboard.
  Expected: the tooltip appears after ~350 ms on hover and immediately on focus,
  naming the section/action and any shortcut.
- [ ] **A4** Press `?`, then `⌘K`.
  Expected: the shortcut reference and command palette open over the current page
  (no second window); Up/Down, Enter and Escape work; focus returns on close.
- [ ] **A5** Use `⌘1…8`, `⌘F`, `Esc`, Up/Down, `j`/`k` and `⌘K`.
  Expected: sections switch, search focuses/clears, row selection moves and stays
  visible, and keys are ignored while a text field has focus (except section keys).
- [ ] **A6** Enable VoiceOver and inspect the rail/buttons/toggles.
  Expected: labels, `selected`/`toggled` and `enabled: false` states are announced.

## 11. API client — collections and builder

- [ ] **N1** Create a collection, add a folder and a request, rename/delete items.
  Expected: the tree updates, searches, expands/collapses, and changes persist after
  relaunch through the daemon.
- [ ] **N2** Build a request with query params, headers, a JSON body and Basic auth;
  Send.
  Expected: the origin sees the resolved URL/headers/body; the response pane shows
  status/time/size/protocol, headers and Pretty/Raw/Hex.
- [ ] **N3** Switch methods and use **Send to API** from a captured exchange.
  Expected: the captured method/URL/headers/body become a draft; framing/hop-by-hop
  headers are dropped and inline query rows become Params.
- [ ] **N4** Edit a draft, switch rail sections, return.
  Expected: unsaved edits are preserved and the unsaved dot is shown.
- [ ] **N5** Try multipart with a file and GraphQL with variables.
  Expected: multipart sends text/file rows with a generated boundary; GraphQL sends
  a JSON `{query, variables}` body as `application/json`; missing files validate
  inline.

## 12. API client — environments, secrets, auth

- [ ] **V1** Create an environment and globals; use `{{var}}` in URL/headers/body.
  Expected: precedence is request → environment → collection → globals; unresolved
  names stay literal and are listed; `\{{name}}` sends a literal `{{name}}`.
- [ ] **V2** Mark a variable secret, save, and reopen the environment.
  Expected: the editor shows `••••`, JSON contains no plaintext, and a send resolves
  the value from the Keychain at send time.
- [ ] **V3** Configure Bearer, API-key (header and query) and Digest auth; send.
  Expected: Authorization/header/query rows are correct; Digest succeeds after one
  authenticated retry; `Inherit`/`None` behave as labelled.
- [ ] **V4** Configure OAuth 2.0 client-credentials, then password grant.
  Expected: a token is fetched, cached for the run until `expires_in`, and never
  shown in history/reports; a failed token request shows an inline error.
- [ ] **V5** Enable cookies, receive `Set-Cookie`, then send a second request.
  Expected: the cookie is sent on the matching domain/path and survives relaunch via
  `~/.htk/api-cookies.json`.
- [ ] **V6** Run the headless runner with `HTK_SECRET_*` and `--secrets-file`.
  Expected: values resolve; `--secrets env` never consults the Keychain; missing
  secrets warn by name without values; reports contain no secret values.

## 13. API client — runner, data, extraction

- [ ] **T1** Open the **Runner** tab, run a collection with iterations.
  Expected: requests run in saved order, rows stream with status/duration, and the
  summary shows `N passed / M failed`; Stop stops promptly.
- [ ] **T2** Run with a CSV data file (quoted commas/newlines) and a JSON array.
  Expected: row count drives iterations, iteration variables override environment/
  collection but not request variables; a bad file shows inline validation.
- [ ] **T3** Add an `extract` row (JSON path, header and status) feeding a later
  request.
  Expected: later requests see the extracted values in the same iteration; values
  reset per iteration and never mutate the saved collection.
- [ ] **T4** Run the headless equivalent with `--data`, `--iterations`,
  `--fail-fast`, `--report json:` and `--report junit:`.
  Expected: exit codes 0/1/2 match pass/failure/config error; reports contain
  per-iteration/per-request results; an existing report is overwritten with a
  warning; report URLs are redacted.
- [ ] **T5** Run collections twice into the same Downloads folder, then use
  `htk api send --request ./req.json` (and once with `--json`).
  Expected: reports are `htk-run-<collection>-<UTC timestamp>.json` and never
  overwrite (`-1`, `-2` only on a same-second collision); `api send` prints
  status/protocol/duration/size/headers/body (or one JSON object), exits 0 for a
  4xx, 1 on a transport error, 2 on config errors, and writes no history/report.

## 14. API client — assertions, import/export

- [ ] **G1** Add status, duration, header, body-contains, JSON-path and content-type
  assertions; make one fail.
  Expected: the Tests view shows pass/fail with expected/actual/description and a
  summary; a failing assertion fails the request/run.
- [ ] **G2** Import a Postman v2.1 collection with request-level test scripts, then
  export it and re-import.
  Expected: folders, requests, params, headers, bodies and common auth round-trip;
  common `pm.*` status/time/header/JSON-path/body checks become Tests rows, script
  lines that cannot be mapped warn without echoing code; Extract rules and
  declarative tests are omitted on export with a warning.
- [ ] **G3** Import a Postman environment with secret flags.
  Expected: secret values are masked/empty in JSON and require re-entry; non-secret
  values import.
- [ ] **G4** Import an OpenAPI 3.0 and a 3.1 document from the collection toolbar,
  once as JSON and once as YAML (anchors allowed, `.yaml`/`.yml` paths, or pasted);
  also try malformed YAML.
  Expected: YAML produces the same collection as the equivalent JSON; tags become
  folders, `servers[0].url` becomes `baseUrl`, params/bodies/auth are mapped,
  warnings are listed; malformed YAML is rejected clearly.
- [ ] **G5** Send a request with a JSON body containing nested `password`,
  `access_token` and arrays; inspect API History. Then send a multipart request
  with a text field named `password` and a file field.
  Expected: values under sensitive keys are `[redacted]`, keys/structure remain,
  non-sensitive values are untouched, the multipart text value is masked and the
  file path/filename remain readable. Response bodies are not rewritten.

## 15. Window, menu bar, login item

- [ ] **M1** Close the window with close-to-tray enabled.
  Expected: the window hides and the menu-bar item remains; reopening restores it.
- [ ] **M2** Toggle **Menu-bar mode**.
  Expected: the Dock icon hides/shows and the menu-bar item stays reachable.
- [ ] **M3** Toggle **Launch at login** (SMAppService).
  Expected: the macOS Login Items setting reflects the toggle after relaunch.
- [ ] **M4** Use the menu-bar menu to start/stop recording and show the window.
  Expected: actions update the app state and the menu reflects recording/paused.
- [ ] **M5** Quit from the menu bar with the proxy on.
  Expected: the owned daemon stops, the proxy is disabled when the app enabled it,
  and no orphan `htk` process remains.

## 16. Diagnostics, restart and empty states

- [ ] **D1** Open **Settings → Diagnostics** and press **Copy diagnostics**.
  Expected: a status confirms the copy; the clipboard report names the app/daemon
  versions, OS, daemon ownership/pid, connection and session, endpoints, counts,
  paths and the settings JSON. Credential-named settings are `[redacted]`, bearer/
  cookie/token/password text in the log tails is scrubbed, and HOME paths are
  shown as `~`. `~/.htk/app.log` and `~/.htk/daemon.managed.log` contribute at
  most their last 200 lines each.
- [ ] **D2** Press **Export diagnostics**.
  Expected: `~/Downloads/htk-diagnostics-<UTC>.txt` is written with the same
  content and the page shows the saved path. The app stays responsive while the
  report is prepared.
- [ ] **D3** Rename `~/.htk/app.log` away, then copy diagnostics again; repeat with
  a log larger than 256 KiB.
  Expected: copying still succeeds, the missing log section is explicit, and the
  large log is truncated by bytes/lines rather than blocking or exhausting memory.
- [ ] **D4** With the bundled/managed daemon running, press **Restart daemon** in
  Settings and observe System.
  Expected: a spinner/disabled state, the pid changes, the process restarts once,
  the app reconnects, and the status names the new daemon. No second daemon is
  spawned.
- [ ] **D5** Start `htk daemon --grpc 127.0.0.1:8090` yourself (quit the app's
  daemon first), connect, then press **Restart daemon**.
  Expected: a clear “started outside HTK” message; the external process survives,
  the app does not reconnect-loop or kill it, and **Retry** remains available.
- [ ] **D6** On a first run with the CA/proxy incomplete, press **Skip**.
  Expected: a compact **Capture is ready** strip explains the missing step and
  offers **Open setup**, which returns to System. With CA/proxy complete the
  empty state is **Waiting for traffic**, also with an **Open setup** action.
- [ ] **D7** Cold-start the app while the daemon is still binding.
  Expected: the connect panel shows **Connecting** with the spinner instead of
  flashing the first gRPC error, then lands on capture.

## 17. Devices and pairing (mobile-desktop)

Requires a daemon build that implements `PairingService` (`GetRemoteStatus`,
`SetRemoteAccess`, `BeginPairing`, `ListDevices`, `RevokeDevice`). Run the phone
steps against the companion once it is available; the desktop half is verifiable
without one.

- [ ] **DV1** Open **Devices** with the daemon connected. Expected: the Remote
  access card reports **Off — phones cannot connect**, the listen field shows
  `0.0.0.0:8091`, the paired-device count is shown, and the TLS fingerprint is
  present with a working **Copy** action.
- [ ] **DV2** Enable remote access, save, and reopen the page. Expected: the
  status becomes **Listening on …**, the saved listen address persists, and the
  fingerprint stays stable across the reload.
- [ ] **DV3** Enter an invalid listen value (`localhost`, port `0`, port
  `70000`) and press **Save**. Expected: an inline validation message names the
  expected `host:port` form and no RPC is made.
- [ ] **DV4** Stop the daemon (or point the app at none) while Devices is open.
  Expected: an explicit **Daemon offline** banner, all controls disabled, and no
  uncaught error; reconnecting and reopening the page recovers.
- [ ] **DV5** Press **Start pairing**. Expected: a one-time code, `host:port`,
  TLS fingerprint, live `m:ss` expiry countdown, a QR code, and a copyable
  `htk://pair?host=…&port=…&id=…&code=…&fp=…` link appear together. The link
  alone carries the full offer; manual entry uses the code plus host and
  fingerprint.
- [ ] **DV6** Copy the pairing link and decode it (or scan the QR with a phone
  on the same LAN, with no internet access). Expected: host, port, pairing id,
  code and 64-hex fingerprint all match the page; the QR renders fully offline.
- [ ] **DV7** Let the code expire (or start a code with a short TTL), then press
  **Refresh code**. Expected: **Expired** appears and the QR dims; Refresh issues
  a new offer and restarts the countdown. **Cancel** hides the offer.
- [ ] **DV8** With remote access off, press **Start pairing**. Expected: a clear
  “Remote access is off … turn it on and save” message and no offer is created.
  The **Enable** shortcut saves remote access and then allows pairing.
- [ ] **DV9** With at least one paired device, check the row. Expected: name,
  iOS/Android kind, paired and last-seen times, and **Revoke**. Revoke first asks
  for confirmation; Cancel keeps the device; confirming removes it and shows a
  notice. The revoked device can no longer connect.
- [ ] **DV10** Degrade the listener (port already in use, or bind failure) and
  save. Expected: the daemon's error appears on the Remote access card in the
  danger colour; the page stays interactive and a later save can recover.
- [ ] **DV11** Resize the window to 960×600 minimum and open a pairing offer with
  several paired devices. Expected: one scrolling column, no overflow stripes,
  and every action remains reachable.
- [ ] **DV12** Press `⌘K`, choose **Pair a phone**. Expected: the palette closes,
  Devices opens and a pairing offer starts without a second click.

## 18. Companion pairing E2E (automated + simulator smoke)

The desktop half of section 17 is manual. The companion adds a repeatable
end-to-end check against a throwaway daemon on loopback.

- [ ] **E2E1** Build and run the tool:

  ```sh
  export CARGO_TARGET_DIR=/Users/zari/Sources/htk-target
  (cd core && cargo build -p htk-cli --bin htk)
  cd apps/mobile
  HTK_BIN=$CARGO_TARGET_DIR/debug/htk dart run tool/pairing_e2e.dart
  ```

  Expected: every check logs `ok` and the last line is `PASS: 50 checks`
  (exit 0). The run creates no files under `~/.htk`; pass `--keep` to inspect
  its temporary data directory.

- [ ] **E2E2** Confirm the tool covers the failure/revocation paths. Expected:
  wrong fingerprint (pin mismatch, no device created), wrong pairing code
  (rejected, not "revoked"), single-use replay, pause/resume, invalid blob
  (rejected), listener stop ending a live stream, restart on the same port,
  stored-token reconnect, and revoke → `UNAUTHENTICATED`.

- [ ] **E2E3** iOS simulator smoke:

  ```sh
  cd apps/mobile
  flutter build ios --simulator --debug
  xcrun simctl install booted build/ios/iphonesimulator/Runner.app
  xcrun simctl launch booted tools.htk.companion
  xcrun simctl openurl booted 'htk://pair?host=…&port=…&id=…&code=…&fp=…'
  xcrun simctl io booted screenshot pairing.png
  ```

  Expected: the pairing screen renders (no overflow, all fields visible) and
  iOS shows *Open in HTK Companion?* for the link; accepting it prefills the
  paste form. A headless run cannot tap the OS alert; record the screenshot and
  the widget-test result instead.

- [ ] **E2E4** Android build (and emulator/device if attached):

  ```sh
  cd apps/mobile
  flutter build apk --debug
  adb install -r build/app/outputs/flutter-apk/app-debug.apk
  adb shell am start -a android.intent.action.VIEW -d 'htk://pair?…'
  ```

  Expected: the APK builds; with a device the intent prefills the form. No
  emulator was available in the 0.8.0 QA run, so record that limitation.

## 19. Gates (record before sign-off)

- [ ] `cargo fmt --check`
- [ ] `cargo clippy --workspace --all-targets -- -D warnings`
- [ ] `cargo test --workspace`
- [ ] `cargo test -p htk-core --test scale -- --ignored` (once)
- [ ] `cd apps/desktop && flutter analyze`
- [ ] `cd apps/desktop && flutter test`
- [ ] `cd apps/mobile && flutter analyze`
- [ ] `cd apps/mobile && flutter test`
- [ ] `cd apps/mobile && HTK_BIN=… dart run tool/pairing_e2e.dart` (section 18)

Record the build date, macOS version, hardware, and any unticked item with a short
reproduction in the release notes.
