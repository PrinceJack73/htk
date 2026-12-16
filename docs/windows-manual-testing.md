# HTK for Windows — complete manual feature test guide

Applies to **HTK 0.10.20 (build 42)**, Windows x64, with the bundled daemon
**htk 0.10.20** (`dist\htk-0.10.20-windows-x64\htk_desktop.exe` + `htk.exe`).

Use this document to test every user-facing feature one case at a time. Test
IDs are stable (`SYS-02`, `CAP-04`, …), so failures can be reported by ID.

- Tick a checkbox only when **every** expected result in that case is observed.
- Leave it unticked and copy the ID into the **Results log** at the end when
  anything differs.
- Cases marked **[destructive]** change machine state (system proxy,
  certificate store, login item). Revert them after the test.
- Cases marked **[internet]** need an external site/service; if the network is
  unavailable, mark them **Blocked**, not **Fail**.
- Cases marked **[advanced]** need extra tooling (an HTTP/3-capable client,
  gRPC server, companion phone) and are optional for a first pass.
- Cases marked **[known gap]** are expected to fail or be unavailable on the
  current Windows build; verify the limitation is clean (no crash/corruption)
  and record it rather than treating it as a regression.

Record the test run:

| Field | Value |
|---|---|
| Tester | |
| Date | |
| Windows version / build (`winver`) | |
| App bundle path | `dist\htk-0.10.20-windows-x64\` |
| Browser used | Edge / Chrome / other: |
| Test origin running? | Yes / No |

## 0. Before testing

### 0.1 Known Windows limitations (read first)

These are current platform gaps, not test failures:

1. **WebView-hosted surfaces — [known gap].** The desktop app uses
   `webview_flutter` for Monaco and plugin hooks, but this dependency set has
   no Windows implementation (`webview_flutter_windows` is not included).
   Affected surfaces:
   - Capture → **Body → Edit** (response editing before Replay).
   - API builder → **Body** tab for **Raw**, **JSON**, and **GraphQL**
     (query/variables editors), and GraphQL schema completion.
   - **Run plugin**, **View with plugin**, **Export with plugin**, and API
     automatic request/response plugin transforms.

   Everything else in this guide is expected to work. For the API client, use
   GET requests, **Base64**/**Multipart** bodies (native editors), captured
   **Send to API** drafts, Params, Headers, Auth, Tests, Settings, Comments,
   Runner, imports/exports, environments and history. Do not test Raw/JSON/
   GraphQL body editing until a Windows WebView host is added.
2. **Menu bar mode** is macOS-only and intentionally hidden in Windows
   Settings. Tray icon + **Close to tray** are the Windows equivalent.
3. **HTTP/3** is a direct QUIC endpoint (`https://127.0.0.1:8443`), not routed
   through the system HTTP proxy.
4. **gRPC, GraphQL, Digest, OAuth and WebSocket** need a suitable origin
   (`[advanced]` / `[internet]` where noted); they are not Windows-specific
   gaps.
5. The automated `flutter test` suite was written on macOS; 7 assertions that
   assume `/` paths or macOS golden images fail when the suite itself runs on
   Windows. That does not affect the packaged app.

### 0.2 Files and state used by the Windows app

| Location | Purpose |
|---|---|
| `%USERPROFILE%\.htk\config.json` | Daemon settings (proxy, HTTP/3, limits) |
| `%USERPROFILE%\.htk\rules.json` | Interception rules |
| `%USERPROFILE%\.htk\capture.jsonl` / `store\` | Captured exchanges / SQLite store + blobs |
| `%USERPROFILE%\.htk\ca\ca.pem` | Capture CA certificate (private key alongside) |
| `%USERPROFILE%\.htk\daemon-token` | gRPC bearer token |
| `%USERPROFILE%\.htk\app.log` / `daemon.managed.log` | App / supervisor-daemon logs |
| `%USERPROFILE%\.htk\views.json` | Saved capture filters |
| `%USERPROFILE%\.htk\annotations.json` | Per-exchange notes and tags |
| `%USERPROFILE%\.htk\mocks.json` / `pause_conditions.json` | Mock library / desktop breakpoint conditions |
| `%USERPROFILE%\.htk\cookies.json` | Browser-cookie helper jar |
| `%USERPROFILE%\.htk\plugins.json` | Plugin registry |
| `%USERPROFILE%\.htk\api-environments\` / `api-globals.json` | API client environments and globals |
| `%USERPROFILE%\.htk\collections\` / `api-history.db` | Saved API collections / history |
| `%USERPROFILE%\.htk\api-cookies.json` | API client cookie jar |
| `%USERPROFILE%\.htk\team_share.json` / `ai_assist.json` | Team relay and AI-assist non-secret settings |
| `%USERPROFILE%\.htk\devices.json` / `remote\` | Companion remote-access state |
| Windows Credential Manager | API/AI/team/relay secrets, stored as generic credentials named `HTK:<account>` |
| `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` | `ProxyEnable` and `ProxyServer` |
| `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\HTK` | Launch at login entry |
| `HKCU\Software\HTK\Desktop` | Window/app preference (`CloseToTray`) |
| Windows `CurrentUser\Root` certificate store | Trusted capture CA |

### 0.3 Clean reset before a test pass

Close HTK from the window **X** or tray **Quit HTK** first so it can stop its
daemon and disable any proxy it enabled. Then run in PowerShell from the
release folder:

```powershell
# 1. Make sure old processes are gone (only if a previous run is stuck)
Get-Process htk_desktop, htk -ErrorAction SilentlyContinue | Stop-Process -Force

# 2. Back up existing HTK state instead of deleting it permanently
$htkDir = Join-Path $env:USERPROFILE ".htk"
$backup = Join-Path $env:USERPROFILE (".htk.backup-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
if (Test-Path $htkDir) { Move-Item $htkDir $backup }

# 3. Reset system proxy, login item and tray preference
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v HTK /f 2>$null
reg delete "HKCU\Software\HTK" /f 2>$null

# 4. Remove a test-trusted HTK CA (only if it exists)
Get-ChildItem Cert:\CurrentUser\Root |
  Where-Object { $_.Subject -like "*HTK2 Local Debug CA*" } |
  Remove-Item -Force
```

To restore the backup after testing, close HTK, remove the new `.htk`, reset
proxy/trust as above, and rename `$backup` back to `.htk`.

### 0.4 Start the local test origin (recommended)

Appendix A contains a dependency-free Node.js HTTP origin on
`http://127.0.0.1:18080` with `/json`, `/echo`, `/status/<code>`, `/slow`,
`/redirect`, `/redirect-loop`, `/set-cookie`, `/gzip`, `/large`, `/oauth/token`
and `/sse`. Start it in a separate PowerShell window:

```powershell
node .\htk-test-origin.js
# HTK test origin on http://127.0.0.1:18080
```

Useful commands (from the release folder; remove `NO_PROXY` if curl bypasses
the explicit proxy):

```powershell
Remove-Item Env:NO_PROXY -ErrorAction SilentlyContinue
$env:HTK = ".\htk.exe"
curl.exe -sS -x http://127.0.0.1:8081 http://127.0.0.1:18080/json
curl.exe -sS -x http://127.0.0.1:8081 --cacert "$env:USERPROFILE\.htk\ca\ca.pem" https://example.com/
```

---

## 1. Launch, window and packaging

- [ ] **WIN-01 — Packaged app launches**
  - **Steps:** From `dist\htk-0.10.20-windows-x64\`, run `.\htk_desktop.exe`.
  - **Expected:** Window titled **HTK** opens centered at about 1280×820;
    the taskbar button and notification-area icon use the HTK icon; the app
    is responsive and shows the rail (Capture, API, Rules, Paused, System,
    Devices, Settings) and dark UI.

- [ ] **WIN-02 — First launch starts the bundled daemon automatically**
  - **Steps:** Start from a clean state (0.3) and launch `htk_desktop.exe`.
    Wait up to ~15 seconds on the first-run card.
  - **Expected:** The setup card reports **Daemon: Connected** on
    `127.0.0.1:8081`; the footer shows `daemon 127.0.0.1:8090` and a recording
    session. `Get-Process htk,htk_desktop` shows both processes from the
    release folder. `%USERPROFILE%\.htk\daemon.managed.log` names the started
    `htk.exe`; `app.log` contains `first frame rendered`. TCP ports 8081 and
    8090 are listening.

- [ ] **WIN-03 — Cold-start reconnect has no stuck offline state**
  - **Steps:** With no daemon and no `.htk` folder, launch the app and leave
    the machine otherwise idle until the daemon starts.
  - **Expected:** If the first gRPC connect happens before the token exists,
    the screen retries automatically once the supervisor reports ready; the
    result is the connected first-run card/capture list, not a permanent
    OFFLINE screen requiring manual **Retry**.

- [ ] **WIN-04 — Minimum size and resizing layout**
  - **Steps:** Drag the window smaller until it stops shrinking; try widths
    around 960×600, then widen to 1440×1000; maximize and restore.
  - **Expected:** The window cannot be made smaller than about 960×600
    logical pixels. No panels overflow or become unreachable; the rail stays
    at the left, header/footer remain intact, and Flutter does not paint
    yellow/black overflow stripes.

- [ ] **WIN-05 — Version and metadata**
  - **Steps:** Open **Settings** and inspect App/Daemon version; in Explorer
    open `htk_desktop.exe` → Properties → Details; run `.\htk.exe --version`.
    Also check `Settings → Appearance` and theme switching later.
  - **Expected:** App version `0.10.20 (42)`, daemon version `0.10.20`,
    executable product name `HTK`, file/product version `0.10.20+42`;
    `htk --version` prints `htk 0.10.20`.

- [ ] **WIN-06 — Clean exit from the window**
  - **Steps:** With the app connected and the system proxy **Off**, close the
    window with **X**. Wait 4 seconds.
  - **Expected:** `htk_desktop.exe` and its owned `htk.exe` both exit; ports
    8081/8090 are freed; no tray icon is left behind; relaunching starts a new
    daemon cleanly.

---

## 2. First-run setup, System page and Windows integration

- [ ] **SET-01 — Setup card content and Skip**
  - **Steps:** On the first-run card, inspect the three numbered steps.
    Click **Skip**; when traffic is still empty, inspect the capture empty
    state.
  - **Expected:** Card lists **Daemon**, **HTTPS certificate** and
    **System proxy**, with **Trust certificate**, **Enable proxy**,
    **System settings** and **Skip**. Skip replaces the card with a compact
    **Capture is ready** strip explaining the missing setup and an **Open
    setup** button; **System** in the header still opens the System page.

- [ ] **SET-02 — System page status**
  - **Steps:** Open **System** (header button, rail certificate icon, or
    Ctrl+4 / command palette).
  - **Expected:** Rows show **Daemon process — Running — 127.0.0.1:8081**;
    **System proxy — Windows (current user) · 127.0.0.1:8081 — Off/On**;
    **HTTPS certificate — `C:\Users\<you>\.htk\ca\ca.pem` — Trusted or Not
    trusted**; **Restart daemon** and **Refresh** buttons. No macOS wording.

- [ ] **SET-03 — Enable the Windows system proxy**
  - **Steps:** In System click **Enable** (or **Enable proxy** on the setup
    card). Wait for the status to refresh. Verify the registry:
    `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable`
    and `/v ProxyServer`. Visit `http://example.com` (or another non-local
    HTTP site) in Edge/Chrome and return to Capture.
  - **Expected:** `ProxyEnable = 0x1`, `ProxyServer =
    http=127.0.0.1:8081;https=127.0.0.1:8081`. System page shows **On** and
    the button becomes **Disable**. The browser page loads without a proxy
    error and the request appears in the capture list with status 200.

- [ ] **SET-04 — Disable the Windows system proxy**
  - **Steps:** In System click **Disable**; check the registry again; browse a
    site that was not open before.
  - **Expected:** `ProxyEnable = 0x0`; System shows **Off** and **Enable**;
    new browser traffic is no longer captured by HTK while the daemon keeps
    listening on 8081.

- [ ] **SET-05 — Trust the capture CA** **[destructive]**
  - **Steps:** In System click **Trust CA** (or **Trust certificate**). On
    the Windows **Security Warning** dialog confirm the publisher
    `HTK2 Local Debug CA` and click **Yes**. Wait for the page to refresh.
    Check `Get-ChildItem Cert:\CurrentUser\Root | Where-Object Subject -like
    '*HTK2*'`. Browse `https://example.com` and run the HTTPS curl command
    from 0.4.
  - **Expected:** Status changes to **Trusted**, button becomes **Remove
    trust**, the certificate is present in `CurrentUser\Root`, curl via the
    proxy succeeds with `--cacert`, and browser HTTPS loads without a
    certificate warning. The HTTPS request is captured with protocol `h2`
    (or `http/1.1` depending on origin).

- [ ] **SET-06 — Cancel the CA trust prompt**
  - **Steps:** Click **Remove trust** (confirm removal) so the CA is not
    trusted, then click **Trust CA** and choose **No** on the Windows Security
    Warning. Wait for the busy state to end and click **Refresh**.
  - **Expected:** The app returns to an idle state, reports the certificate
    is **Not trusted** (and shows the command failure/error inline if
    displayed), and no HTK CA exists in `CurrentUser\Root`. The app remains
    responsive and can retry.

- [ ] **SET-07 — Remove CA trust** **[destructive]**
  - **Steps:** Click **Remove trust**, confirm **Yes** on the Windows **Root
    Certificate Store** deletion prompt, then Refresh. Try `https://example.com`
    through the system proxy before re-trusting.
  - **Expected:** Status becomes **Not trusted**, the certificate disappears
    from `CurrentUser\Root`, and HTTPS interception stops working (browser
    shows a certificate error) until **Trust CA** is completed again. Click
    **Trust CA** and confirm to restore trust for the remaining tests.

- [ ] **SET-08 — Restart daemon owned by the app**
  - **Steps:** In System click **Restart daemon**. Observe the busy state,
    then compare the PID in the log/status before and after; make a request
    after reconnect.
  - **Expected:** Button disables while busy, old owned daemon exits, a new
    `htk.exe` starts and is adopted by the app, the PID changes, the app
    reconnects without manual steps, and requests capture again. The old
    daemon is not left running.

- [ ] **SET-09 — External daemon is never killed**
  - **Steps:** Close HTK. Start `.\htk.exe daemon --grpc 127.0.0.1:8090`
    manually in PowerShell. Launch `htk_desktop.exe` (it should adopt the
    existing daemon). Open **Settings** and click **Restart daemon**, then try
    from **System**.
  - **Expected:** The app connects to the external daemon. Restart reports
    that the daemon was started outside HTK and is not stopped/restarted; the
    external PID stays alive; the app does not reconnect-loop. Close the app
    and stop the manual daemon with `Stop-Process -Name htk -Force` when done.

- [ ] **SET-10 — Closing the app disables a proxy it enabled**
  - **Steps:** From a clean state, launch HTK, enable the system proxy in the
    app, make one captured request, then close HTK via **X**.
  - **Expected:** On exit the app turns `ProxyEnable` back to `0`, stops its
    owned daemon, and frees ports 8081/8090. Normal browsing continues
    without HTK.

- [ ] **SET-11 — Recovery with the CLI** **[destructive]**
  - **Steps:** Enable the proxy through the app, then force-kill only the app
    (`Stop-Process -Name htk_desktop -Force`; leave or kill `htk`). Check
    `ProxyEnable` (it may still be 1). From the release folder run
    `.\htk.exe system-proxy off`; check the registry and browse a site.
  - **Expected:** CLI prints `system proxy off for Windows (current user)`;
    `ProxyEnable = 0`; browsing works again. Stop any remaining `htk`
    process if you killed the app this way, then relaunch HTK normally.

- [ ] **SET-12 — Refresh and orphan-proxy banner**
  - **Steps:** With the proxy on and daemon running, stop only the daemon
    (`Stop-Process -Name htk -Force`). Observe the app for a few seconds.
    Start the daemon again (or use Settings → Restart daemon) and click
    **Refresh**.
  - **Expected:** While offline, the capture area shows the disconnected
    state and, because a loopback proxy is still enabled, an orphan-proxy
    warning with **Disable proxy**. Disabling it sets `ProxyEnable=0`.
    Reconnecting recovers Capture/System without restarting the app.

---

## 3. Capture list, filters, notes and navigation

- [ ] **CAP-01 — Capture HTTP request from the local origin**
  - **Steps:** With the local origin running, send the HTTP curl command from
    0.4 (`/json`). Return to Capture.
  - **Expected:** A new row appears with time, method `GET`, status `200`,
    host/path `127.0.0.1:18080/json`, response size and duration; the row
    selects/opens in the inspector. The footer/count updates.

- [ ] **CAP-02 — Capture HTTPS request**
  - **Steps:** With CA trusted and proxy enabled (or using curl `-x` +
    `--cacert`), request `https://example.com/` and the local origin’s
    `http://127.0.0.1:18080/json` via a browser.
  - **Expected:** Rows show lock/`h2` (for an HTTP/2 origin) and `http/1.1`
    as appropriate, decrypted URL/path, response status and body preview.

- [ ] **CAP-03 — Follow live rows**
  - **Steps:** Send several requests with the list at the bottom; scroll up a
    little and send another; scroll back to the bottom.
  - **Expected:** **Follow** is on at the bottom and new rows scroll into
    view. Scrolling away turns Follow off (no forced scroll); returning to
    the bottom turns it on again. Manual toggle works.

- [ ] **CAP-04 — Pause and resume capture**
  - **Steps:** Click **Pause** in the command bar; send a request through the
    proxy; click **Pause** again (now Resume); send another request.
  - **Expected:** While paused, the button reads Resume and traffic still
    passes through but is not added to the capture list. Resuming records new
    requests and keeps the same session.

- [ ] **CAP-05 — Stop and start sessions from the command bar**
  - **Steps:** Click **Stop** (square) in the command bar; send a request;
    click **New session** (plus/play icon); confirm if asked; send another
    request.
  - **Expected:** Stop closes/ends the current recording session; existing
    rows stay visible and the header/footer indicates closed/not recording.
    New session creates a `desktop HH:mm` session (confirming first if one is
    active), clears the list, records new traffic, and appears in the session
    picker.

- [ ] **CAP-06 — Search stored captures**
  - **Steps:** Focus search with **Ctrl+F** or click the search box; type a
    host (`example.com`), a status (`200`/`418`), a header value, or a path.
    For a long session (more than 100 matches) click **Load more**. Press
    **Esc** or **Clear search**.
  - **Expected:** Results match method/URL/host/status/headers; banner/count
    shows `N of total`; **Load more** appends the next page without duplicates
    and keeps selection; Esc/Clear restores the session list.

- [ ] **CAP-07 — Method, status-class and host filters**
  - **Steps:** Use the filter bar under the list: choose **Any/GET/POST/PUT/
    PATCH/DELETE/Other**, status class **2xx/3xx/4xx/5xx**, and type part of
    a host in **host contains…**. Combine filters and click **Clear filters**.
  - **Expected:** Only rows satisfying all active filters are shown; the
    count reflects visible/total; Clear filters restores all rows; filters
    compose correctly with search results.

- [ ] **CAP-08 — Saved views**
  - **Steps:** Set a filter combination (method/status/host), click
    **Views**, enter a name and save. Change filters, then apply the saved
    view. Restart the app and reopen **Views**. Delete the view.
  - **Expected:** Views persist in `%USERPROFILE%\.htk\views.json`, applying
    one restores its filter fields, deleting removes it, and a malformed file
    falls back to an empty list without crashing.

- [ ] **CAP-09 — Notes and tags**
  - **Steps:** Select an exchange, open Overview, find **Notes & tags**; type
    a note and tags such as `login, smoke test`; save/apply. Observe tag chips
    above the list. Click a tag chip, then **Clear tag filters** (command
    palette/filter bar). Restart the app and reselect the exchange.
  - **Expected:** Note/tags appear on the exchange and in
    `annotations.json`; duplicate tags collapse case-insensitively; chips
    show counts and filter rows (OR semantics) while combining with other
    filters; clearing restores rows; tags survive restart and survive search
    results from the same session.

- [ ] **CAP-10 — Empty, missing and truncated bodies**
  - **Steps:** Capture responses: `/status/204` (empty), `/large` (large
    body), and a response larger than the configured body cap (for example
    POST `/echo` with >1 MiB upload or lower **Max body bytes** in Settings
    and restart). Select each row and inspect Body.
  - **Expected:** Empty shows an explicit no-body state; stored bodies render;
    bodies beyond the capture/blob cap show byte counts and a clear
    not-stored/truncated note (not a blank pane); request bodies load lazily
    when viewing the Request side.

- [ ] **CAP-11 — Paging, jump to request and Load older**  **[optional: needs > 500 rows]**
  - **Steps:** In a session with more than 500 exchanges, open the row-area
    paging bar; enter a 1-based request number in **Go to request #** and
    press **Go**. Also press **Load older**.
  - **Expected:** Paging loads older 500-row pages, selects and scrolls to the
    requested row, shows total/fraction counts, preserves filters/selection,
    and rejects out-of-range or non-numeric input without changing the list.

- [ ] **CAP-12 — Reconnect and offline states**
  - **Steps:** Stop the daemon while Capture is open; send requests (they
    fail); start the daemon again or use **Retry**.
  - **Expected:** Header/footer show reconnecting/offline and the connection
    panel explains the state; **Retry** attempts an immediate reconnect.
    Once the daemon is reachable, events resume without duplicating rows.

- [ ] **CAP-13 — Keyboard shortcuts**
  - **Steps:** Press `?`, `Ctrl+K`, `Ctrl+F`, `Esc`, `Ctrl+1`…`Ctrl+8`,
    `Up/Down`, and `j`/`k` with the capture list focused. Also try them while
    a text field is focused.
  - **Expected:** `?` opens the shortcut reference; `Ctrl+K` opens the command
    palette over the app; `Ctrl+F` focuses search and Esc clears/closes;
    `Ctrl+1..8` switch Capture, Rules, Paused, System, Devices, Settings,
    Import HAR, API; Up/Down and j/k move selection (clamped, visible) only
    when no text field owns the keyboard; Escape closes overlays/clears
    search; section shortcuts still work from text fields.

- [ ] **CAP-14 — Command palette**
  - **Steps:** Press `Ctrl+K`, type `proxy`, `session`, `theme`, `pair`, or
    `plugin`; move with Up/Down; press Enter. Open it again and press Esc.
  - **Expected:** Palette filters grouped real actions, disabled actions are
    skipped, Enter runs the highlighted action, Esc/Ctrl+K closes, focus
    returns to the screen. Groups include Capture, API, Rules, Paused, System,
    Devices, Settings, Sessions, Appearance and plugin actions.

- [ ] **CAP-15 — Accessibility, tooltips and text selection**
  - **Steps:** Tab through the rail and toolbar; hover icon-only buttons then
    focus them by keyboard; drag-select text in a header/body, Ctrl+A,
    Ctrl+C; check a screen reader if available.
  - **Expected:** Focus ring is visible; hover tooltip appears (~350 ms) and
    focus tooltip appears immediately with shortcut chips; Enter/Space
    activate controls and disabled controls are skipped; text selection and
    copy work in fields, headers and body views; semantics announce labels,
    selected/toggled and disabled states.

---

## 4. Inspector, body viewer, replay and share tools

- [ ] **INS-01 — Inspector tabs and Overview facts**
  - **Steps:** Select a captured `/json` exchange and inspect **Overview**,
    **Headers**, **Body** and (when present) **Frames**/**Events**.
  - **Expected:** Overview shows method, full URL, status, duration, size,
    protocol/timing and all action buttons. The Main tabs switch without
    losing selection; body loads lazily if needed.

- [ ] **INS-02 — Copy URL, Copy as cURL and Copy as code**
  - **Steps:** In Overview click **Copy URL**, **Copy as cURL**, then **Copy
    as…**. Test each format in the picker (cURL, HTTPie, fetch, Python
    requests, Go, Rust reqwest, raw HTTP; then pytest, Jest, Go test), copy
    one and paste into Notepad. Use a captured POST `/echo` with a body and
    headers as well.
  - **Expected:** Copy actions confirm inline; URL copies exact absolute URL.
    cURL omits hop-by-hop/framing headers and quotes sensitive values.
    **Copy as…** previews a complete snippet/test using the captured method,
    URL, headers and body. Copy as code is for local use (not the redacted
    share path) and says so if applicable.

- [ ] **INS-03 — Timeline and diagnosis**
  - **Steps:** Look at Overview timing for a normal request, a
    `/slow?ms=2000` request, a `/status/500`, a `/status/401` response and a
    `/redirect-loop` (or redirect) capture.
  - **Expected:** Timing bar/legend shows DNS/connect/TLS/TTFB/download when
    reported (otherwise total); diagnosis lists plausible findings for slow
    requests, 5xx/4xx, auth challenge, redirect loops or other applicable
    heuristics. Findings are advisory and based only on captured data.

- [ ] **INS-04 — Local Explain**
  - **Steps:** With a failed/slow/redirect/auth request selected, click
    **Explain**. Inspect headline, summary, Likely cause, Evidence, Next
    checks. Click **Copy**; also open it from `Ctrl+K → Explain selected
    exchange`.
  - **Expected:** Explainer opens locally with no network call, redacts
    sensitive query values and `Location` URLs, never shows Authorization or
    cookie values, and Copy states/contains the same local explanation.

- [ ] **INS-05 — Response diff (Compare)**
  - **Steps:** Send the same request twice with a changed response (for
    example edit the local origin or request `/status/200` then
    `/status/418` on the same path by changing the mock/rule). On the later
    exchange click **Compare** (or `Ctrl+K → Compare with previous
    response`); click **Copy diff**.
  - **Expected:** Dialog finds the previous matching request and shows status,
    header and body differences as `- previous` / `+ current`; Copy copies
    the diff; very long bodies show a truncation note. With no earlier match
    a clear explanatory empty state appears.

- [ ] **INS-06 — OpenAPI contract validation**
  - **Steps:** Select the captured `GET http://127.0.0.1:18080/json`; click
    **Contract** (or `Ctrl+K → Validate against OpenAPI contract`); paste the
    OpenAPI YAML from Appendix B (JSON or YAML both accepted; a file path is
    also accepted). Close and reopen the dialog to confirm the loaded spec is
    remembered. Then edit the spec to require a missing property (or wrong
    type) and validate again.
  - **Expected:** Matching request/response passes or lists concrete
    contract findings (missing required fields, type mismatch, undocumented
    path/method/status/media type); malformed input shows an inline error;
    findings are labeled technical checks, not a security/compliance audit.

- [ ] **INS-07 — Share report with redaction**
  - **Steps:** Select an exchange containing sensitive data: send
    `curl.exe -sS -x http://127.0.0.1:8081 -H "Authorization: Bearer supersecret123" -H "Cookie: session=abcd1234" "http://127.0.0.1:18080/json?token=querysecret&x=1"`.
    Click **Share report** (Overview button or Ctrl+K). Switch between
    **Markdown** and **HTML**, inspect preview, click **Copy**, then **Save**.
  - **Expected:** Preview exactly matches copied/saved content; files save to
    `Downloads` (`htk-share-*` / share report filename). `supersecret123`,
    `abcd1234` and `querysecret` are replaced by `[redacted]` in headers,
    URL/query, JSON/form fields and Bearer/JWT-shaped text while non-secret
    fields remain; bodies are capped (~64 KiB), binary bodies omitted; report
    includes method, URL, status, timing, headers/body preview, cURL, session/
    app metadata. If team comments exist on an API request they can appear
    when opted in.

- [ ] **INS-08 — Headers tab editing and reset**
  - **Steps:** Open **Headers** for a request. Edit a captured request header,
    add a header with **Add header**, remove a row, reset one row and
    **Reset all**. Click **Replay** and inspect the new row / local origin
    `/echo`.
  - **Expected:** Edits are per-exchange drafts (captured data is not
    mutated), edited count updates, reset/revert works, response headers stay
    read-only. The replayed request carries only the saved edits and appears
    as a new row in the active session; framing/hop-by-hop headers are not
    editable or are dropped.

- [ ] **INS-09 — Replay**
  - **Steps:** With the local origin running, click **Replay** on a GET
    response and on a POST `/echo` without edits; then add/remove a request
    header and replay again. Observe list.
  - **Expected:** Replay sends the stored method/URL/headers/body directly to
    the origin; a new exchange row appears in the active session with the
    new response; errors are shown inline if the origin is down.

- [ ] **INS-10 — Response Body viewer**
  - **Steps:** For `/json`, `/gzip`, `/large`, `/echo` POST and `/status/418`,
    open **Body**; switch **Pretty / Raw / Hex**; expand/collapse JSON tree
    nodes; test **Copy** and **Save**; check images (capture an image URL such
    as `https://httpbin.org/image/png` if internet is available) and binary.
  - **Expected:** JSON tree is expandable/collapsible and Pretty matches Raw
    data; Hex is stable; gzip response body is decoded for reading; images
    preview; Copy confirms inline; Save writes a timestamped file into
    `Downloads` (create directory if needed); caps/truncation notes appear for
    oversized bodies.

- [ ] **INS-11 — Request side of Body tab**
  - **Steps:** On a captured POST `/echo` with a body, open **Body**, switch
    to **Request**, let it load, and switch back to Response; copy/save.
  - **Expected:** Request body loads lazily and renders like the response
    (Pretty/Raw/Hex); missing/no-body/loading/error states are explicit with
    Retry on failure; switching exchanges resets to Response/View.

- [ ] **INS-12 — Session card: JWT detection and decoder**
  - **Steps:** Generate a dummy JWT and send it through the proxy (commands
    below). Select the exchange, inspect the **Session** card in Overview,
    then click **View** and copy.
  - **Expected:** Card detects the JWT in `Authorization`, shows algorithm
    (`HS256`), subject (`alice`) and expiry/`expires in…`; **View** opens the
    local decoder with header/payload and Copy; signature is not verified and
    no data leaves the machine.

    ```powershell
    $h = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"alg":"HS256","typ":"JWT"}')).TrimEnd('=').Replace('+','-').Replace('/','_')
    $p = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"sub":"alice","exp":4070908800}')).TrimEnd('=').Replace('+','-').Replace('/','_')
    curl.exe -sS -x http://127.0.0.1:8081 -H "Authorization: Bearer $h.$p.demo" http://127.0.0.1:18080/json
    ```

- [ ] **INS-13 — Cookies, Set-Cookie attributes and Cookie jar**
  - **Steps:** Send a request with `-H "Cookie: session=abc; theme=dark"` to
    `http://127.0.0.1:18080/set-cookie` through the proxy (or visit it via
    the browser). In Overview inspect request cookies and response
    `Set-Cookie` attributes (Secure/HttpOnly/SameSite/Domain/Path/expiry);
    open **Cookie jar** from the Session card. Add/edit/delete a cookie,
    import captured cookies, switch Host/All views, click **Copy** (Cookie
    header), and reopen the app.
  - **Expected:** Request cookie values and parsed `Set-Cookie` attributes are
    displayed, with expired cookies marked. Cookie jar persists to
    `%USERPROFILE%\.htk\cookies.json`, Host/All views filter correctly, Copy
    puts a valid `Cookie:` header on the clipboard, and rejected/invalid
    imports show feedback.

- [ ] **INS-14 — Capture Body Edit and API plugin runs** **[known gap]**
  - **Steps:** In Capture → Body click **Edit**; in plugins try **Run
    plugin**, **View with plugin**, **Export with plugin**.
  - **Expected:** Because this build has no Windows WebView plugin, these
    Monaco/WebView surfaces cannot initialize. Record as **Blocked — known
    Windows gap**; verify the app does not corrupt captured data or hang. Use
    header edits/Replay for request overrides until a Windows WebView host
    exists.

---

## 5. Rules, mocks and breakpoints

- [ ] **RUL-01 — Create and save request/response rewrite rules**
  - **Steps:** Open **Rules** (rail rules icon or Ctrl+2). Add a rule matching
    `127.0.0.1` (or `*.example.com`), method `GET`, path `/json`. In request
    actions add a header (e.g. `X-HTK-Rule: yes`), remove a header if present,
    test response header set, status override, and UTF-8 body replacement.
    Click **Apply/Save**. Send `/echo`/`/json` through the proxy and inspect
    the captured/replayed result and the local origin echo. Edit the rule
    again without saving and send another request.
  - **Expected:** After Save, matching requests carry the request header and
    receive the response overrides (header/status/body). Unsaved edits are not
    applied until Save. Reload shows saved state; invalid fields show inline
    validation.

- [ ] **RUL-02 — Matching criteria, regex, delay and ordering**
  - **Steps:** Create rules using exact host, `*.suffix`, `*`, `host_regex`,
    method, `path_contains`, `path_regex`, and a **Delay** value. Use
    **Test** (Match tester) with method/host/path values. Reorder rules with
    up/down controls.
  - **Expected:** Match tester lists matching rules in evaluation order with
    their actions; first mock short-circuits later rules; delay adds visible
    latency to a proxied request; saved array order is the order used after
    reload.

- [ ] **RUL-03 — Rule import/export**
  - **Steps:** Click **Export** on Rules, paste clipboard into a file. Modify
    or corrupt the JSON and use **Import**. Then import a valid modified
    document and Save.
  - **Expected:** Export copies the full valid rules document; malformed JSON
    is rejected with an error and does not replace the live rules; valid
    import replaces the list in memory and takes effect only after Save.

- [ ] **RUL-04 — Static mock response from a rule**
  - **Steps:** Add a rule for host `mock.test` (or local origin path) with a
    mock response: status `418`, header `Content-Type: application/json`,
    body `{"mock":true}`. Send a request to that host/path through the proxy
    using curl `-x` (for a non-existent host like `http://mock.test/anything`).
  - **Expected:** Client receives HTTP 418 with the configured body/header;
    the origin is not contacted for a mock; the exchange is captured and
    identifiable as a mock; body replacement Base64 toggle works for binary
    content.

- [ ] **RUL-05 — Create a mock from captured traffic + Mocks panel**
  - **Steps:** Select a captured `GET /json` exchange; in Overview click
    **Mock** (or `Ctrl+K → Mock selected response`). Inspect the Mocks panel
    that opens. Disable, re-enable, delete the mock; confirm
    `%USERPROFILE%\.htk\mocks.json` and the Rules list. Restart the app.
  - **Expected:** A mock is created from captured status/headers/body (framing
    headers omitted), saved to `mocks.json`, merged into live rules with a
    `mock:` id prefix without deleting hand-written rules. Toggles/delete
    update the ready/persisted list; disabled mocks stay stored; hand rules
    survive re-apply/restart.

- [ ] **RUL-06 — Stateful mock response sequence**
  - **Steps:** In a rule, expand **Response sequence**, add 3 responses with
    distinct statuses/body (e.g. 200/201/204 or different JSON bodies), save,
    and send the same matching request 4 times.
  - **Expected:** Responses cycle in order (1 → 2 → 3 → 1) per matching
    request; the cursor is concurrency-safe; restarting/reloading rules
    resets the sequence to response 1.

- [ ] **RUL-07 — WebSocket mock**
  - **Steps:** In a rule add a WebSocket mock with subprotocol if desired,
    two ordered frames (one text, one base64/binary) and a `close_after`
    frame. Connect a WS client to the matching `ws://` URL through the proxy
    (you can use a browser console on `ws://127.0.0.1:18080/ws` with system
    proxy on, or any WS client that honors the proxy).
  - **Expected:** Client completes upgrade (`101`), receives the configured
    frames in order, then a normal close after the configured count; exchange
    is captured as WebSocket.

- [ ] **BRK-01 — Request breakpoint: pause and continue with edits**
  - **Steps:** Add a rule with request pause enabled for a local-origin path
    (e.g. `/echo`), Save. Send a request through the proxy (use curl/background
    or a second terminal so the app stays usable). Open **Paused** (Ctrl+3),
    select it, edit/add a request header and body (use UTF-8 text; Base64 for
    binary), click **Continue**. Inspect the captured result and origin echo.
  - **Expected:** Request is held before reaching the origin and appears in
    Paused with direction/status metadata. Rails/page auto-show or badge
    counts the pause. Continue forwards the edited request; origin sees the
    modifications; recorded exchange reflects edits.

- [ ] **BRK-02 — Abort a paused request**
  - **Steps:** Repeat BRK-01, but click **Abort**.
  - **Expected:** The client receives a failure/502-style response; exchange
    is recorded as aborted; the item leaves Paused and the UI returns to the
    list; no hang.

- [ ] **BRK-03 — Response breakpoint: override status/body**
  - **Steps:** Add a rule pausing on the response direction for `/json`;
    send the request; edit response status (e.g. 202), header and body (or
    Base64 for binary); **Continue**.
  - **Expected:** Origin already produced its response, but the client
    receives the overridden status/headers/body; the captured exchange shows
    the modified response; without edits Continue passes it unchanged.

- [ ] **BRK-04 — Conditional breakpoints**
  - **Steps:** Create a pause rule and add **Pause conditions** in Rules
    (URL/host, header, body text, response status range). Save. Trigger a
    request that does **not** match a condition (e.g. wrong status/header)
    and then one that does.
  - **Expected:** Non-matching pauses auto-continue on the desktop and do not
    remain in Paused; matching pauses remain in Paused for manual decision.
    Clear conditions restores unconditional pausing; conditions persist in
    `pause_conditions.json` while rule JSON stays compatible.

- [ ] **BRK-05 — Pause timeout and body-size cap**
  - **Steps:** Set **Breakpoint timeout (s)** to a small value (e.g. 5) and
    **Breakpoint body bytes** low in Settings; save and **Restart daemon**.
    Pause a request and leave it unresolved for >5 s. Also send a body larger
    than the cap while paused.
  - **Expected:** Unresolved pause continues unchanged after the timeout;
    oversized body is truncated to the configured cap with a clear marker.

- [ ] **BRK-06 — Paused badge behavior across sections**
  - **Steps:** While on another rail section (e.g. API or Settings), trigger
    a breakpoint. Observe the rail badge; open Paused; resolve it; trigger
    another while staying on Paused.
  - **Expected:** Badge increments without forcing navigation on other
    sections; opening Paused lists it; resolving refreshes immediately and
    clears/reduces the badge; an already-open Paused page shows a new item.
    Leaving Paused does not re-open it for an unchanged pause.

---

## 6. Sessions and HAR import/export

- [ ] **HAR-01 — Export a session as HAR**
  - **Steps:** Open the session picker from the command bar, click the
    export action (download icon/tooltip **Export HAR**) on a historical or
    active session. Check `Downloads`.
  - **Expected:** `Downloads\htk-<safe-session-name>.har` is created (Downloads
    created if missing); file is valid HAR 1.2 with requests/responses,
    headers, bodies and trailers; JSON parses cleanly.

- [ ] **HAR-02 — Import HAR from paste or path**
  - **Steps:** Open **Import HAR** (rail book icon, Ctrl+7, or command
    palette). Paste the exported HAR JSON or enter its full path, optionally
    set a session name, click **Import**. Then import the same file with a
    malformed edit.
  - **Expected:** Valid HAR creates a closed session, selects it, and shows
    the same request count/readable bodies. Malformed HAR shows an inline
    error naming the problem and creates no partial session.

- [ ] **HAR-03 — Import HAR from clipboard**
  - **Steps:** Copy a HAR JSON to the clipboard (e.g. from Chrome DevTools
    Network → Export/“Copy all as HAR”, or the file from HAR-01). Press
    Ctrl+K → **Import HAR from clipboard**.
  - **Expected:** Import HAR page opens prefilled with the clipboard content
    and auto-imports it; resulting closed session is selected and visible.

- [ ] **HAR-04 — Rename/delete sessions in the picker**
  - **Steps:** Open the session picker. Rename a historical session inline;
    enter blank whitespace to verify validation. Delete a historical session
    and confirm. Observe the active/current session.
  - **Expected:** Trimmed non-empty rename appears in picker/header and
    persists. Delete asks for confirmation; deleting a historical session
    selects the active session. Deleting the active session is prevented or
    disabled. Relative times/current marker display correctly.

- [ ] **HAR-05 — Session retention settings** **[optional]**
  - **Steps:** In Settings set **Max finished sessions** and **Max exchanges
    per session** to small values, Save, Restart daemon, create more sessions
    than the cap, stop them, and inspect the picker/disk.
  - **Expected:** Older finished sessions/exchanges are pruned at startup and
    when a session stops according to settings; `0` disables the limit;
    active session isn’t pruned mid-capture.

---

## 7. WebSockets, SSE, HTTP/2 and HTTP/3

### WebSockets

For live WS traffic, use an echo endpoint (for example
`wss://echo.websocket.org` or `wss://ws.postman-echo.com/raw`) from a browser
tab while system proxy is enabled; the app must capture the HTTP upgrade
(`101`) exchange. A local `ws://` origin also works if you have one.

- [ ] **WS-01 — Capture WebSocket and inspect Frames tab**
  - **Steps:** Open a page/console that connects to a WS echo endpoint and
    send a couple of messages (text and binary if possible). Select the `101`
    exchange and click **Frames**.
  - **Expected:** Frames tab lists Seq, Dir, Opcode, Size and Preview; Refresh
    fetches new frames while open; live sockets auto-refresh about once per
    second; frames show client→server / server→client direction.

- [ ] **WS-02 — Frame filters and search**
  - **Steps:** Filter by direction (All, Client→Server, Server→Client) and
    kind (All, Text, Binary, Control); click search and try **Preview**
    scope, then **Full payload** scope with text or even-length hex bytes
    (up to the indexed payload cap). Combine with filters, then Clear.
  - **Expected:** List updates locally/against daemon; banner shows `N of
    total matching`; reassembled messages appear once with **reassembled**
    tag and continuation frames are not duplicate hits; selection survives
    Refresh; filter-specific empty state offers Clear.

- [ ] **WS-03 — Frame detail views and copy/save**
  - **Steps:** Select a text frame, a JSON-looking payload and a binary
    frame; switch **Text/JSON/Hex** where offered; click **Copy** and
    **Save**. Select the first frame of a fragmented message and a
    continuation frame.
  - **Expected:** Detail shows header facts (sequence, direction, opcode,
    `message N B`, `reassembled`, `fragment #N`, `injected` tags); Copy/Save
    produce `ws-frame-<seq>.txt/json/bin` in Downloads; opening first frame of
    a fragmented message loads the full reassembled payload and reports
    truncation against message size; continuation points to the message
    start.

- [ ] **WS-04 — Compose a single live frame**
  - **Steps:** With the WS socket still live, click **Compose** in the Frames
    header. Choose direction Client→Server / Server→Client, kinds Text,
    Binary (base64), Ping, Pong. Send a valid text frame and a ping; try
    invalid base64 and an oversized control payload (>125 B).
  - **Expected:** Valid frames send immediately; returned captured frame is
    appended with an **injected** tag and survives Refresh; origin/client
    behavior reflects the send; Compose shows inline validation errors for
    bad base64/length. **Send** (`Ctrl+Enter` if shown) works, **Close**
    (Esc) closes the composer.

- [ ] **WS-05 — Fragmented send and closed-socket state**
  - **Steps:** In Compose enable **Fragments**, choose count 3, send a text
    payload and repeat with Binary. Try Ping with Fragments enabled. Then
    close the origin/client socket while Frames is open and try to send.
  - **Expected:** Fragmented send delivers one assembled message in order
    (first opcode, continuations follow, only last FIN); capture shows one
    reassembled **injected** message, searchable once; Ping with Fragments is
    rejected inline. Within ~1 s of the socket closing, composer shows closed
    state and Send/Edit & send are disabled; a race-time send fails inline.

- [ ] **WS-06 — Edit & send from frame detail**
  - **Steps:** Select a captured text or binary frame, click **Edit & send**,
    modify payload, send; try on a closed socket and on a control frame.
  - **Expected:** Editor opens prefilled from the frame payload blob; send
    injects a new frame tagged **injected** without mutating stored capture;
    closed socket or unsupported control payload shows clear disabled/error
    state.

### Server-Sent Events

- [ ] **SSE-01 — Capture and inspect an event stream**
  - **Steps:** With the local origin running, open
    `http://127.0.0.1:18080/sse` via curl (`-N -x http://127.0.0.1:8081`) or
    browser with system proxy on. Select the exchange and open **Events**.
  - **Expected:** Response `text/event-stream` exchange gets an **Events**
    tab; events appear oldest-first with sequence, event name, id, size and
    data preview; LIVE badge shows while open; selecting a stored or live
    event shows full data with **Pretty/Raw/Hex**, metadata and Copy/Save.

- [ ] **SSE-02 — Refresh after stream closes**
  - **Steps:** After the 8-event `/sse` stream finishes, click **Refresh**,
    select events, and check the Body tab.
  - **Expected:** Stored events remain selectable with correct metadata;
    Refresh does not lose selection/total; final buffered body remains
    available in Body; errors/states are explicit if no events exist.

### HTTP/2 and HTTP/3

- [ ] **H2-01 — HTTP/2 capture indicator**
  - **Steps:** Request an HTTP/2-capable HTTPS origin (e.g.
    `https://example.com/` or `https://www.google.com/`) through the proxy
    with CA trusted. Inspect row badge and Overview.
  - **Expected:** Row/Overview shows `h2` protocol badge and correct
    headers/body; HTTP/1.1-only origins show `http/1.1`.

- [ ] **H3-01 — Direct HTTP/3 endpoint** **[advanced]**
  - **Steps:** Ensure `--h3-listen` is not `off` (default
    `127.0.0.1:8443`). Using an HTTP/3-capable client trusting
    `%USERPROFILE%\.htk\ca\ca.pem`, send a request to the QUIC endpoint at
    `https://127.0.0.1:8443` using absolute-form or an `:authority` header
    (see `README.md → HTTP/3 clients`).
  - **Expected:** Daemon logs `HTTP/3 listener listening` on startup; the
    exchange appears in Capture with protocol `h3`; headers/body decode;
    response body caps follow settings without truncating relayed bytes. A
    plain UDP/QUIC non-HTTP/3 packet is rejected.

- [ ] **H3-02 — HTTP/3 settings**
  - **Steps:** In Settings edit **HTTP/3 listener** (or set it to `off`),
    toggle **SVCB discovery**, **HTTP/3 0-RTT**, **HTTP/3 server push**, Save,
    Restart daemon. Check `%USERPROFILE%\.htk\config.json`. Restore listener
    `127.0.0.1:8443` and restart.
  - **Expected:** Values persist; `off` stops the UDP listener after
    restart; invalid listener text is rejected inline before RPC; restoring
    restarts the listener. (SVCB/0-RTT/push protocol behavior is
    `[advanced]`; verify settings and daemon startup at minimum.)

- [ ] **H3-03 — WebSocket over HTTP/3, push, 0-RTT** **[advanced]**
  - **Steps:** Use an HTTP/3 origin with WebSocket extended CONNECT
    (RFC 9220), a push-capable origin, and bodyless GET/HEAD for 0-RTT
    against the direct QUIC endpoint; inspect exchanges and settings.
  - **Expected:** Extended CONNECT upgrades/resumes and frames capture; push
    responses appear as child exchanges with `client=h3-push` and
    `parent_exchange_id`; bodyless idempotent requests may use 0-RTT with one
    1-RTT retry on rejection; non-idempotent requests never use 0-RTT.

---

## 8. gRPC and GraphQL

gRPC tests need a gRPC server (local or an echo service such as a reflection-
enabled public gRPC endpoint) and optionally a `.proto` file. Use `[advanced]`
for server-dependent cases.

- [ ] **GRPC-01 — Schema import for protobuf/gRPC decoding**
  - **Steps:** Capture or open a gRPC exchange (or raw protobuf body). On its
    Body bar click the schema/gRPC action, open **Paste / path**, paste a
    small `.proto` file (Appendix C) or a path to it, choose the root
    message. Inspect the gRPC/protobuf body views. Use **Clear/Change** to
    switch/remove the session-local schema.
  - **Expected:** Captured protobuf/gRPC frames show frame boundaries,
    compression/trailer flags and side tags (`proto`, `wire`, `trailer
    frame` etc.); fields decode with schema names/scalars/enums; schema is
    session-local and selectable/copyable; malformed `.proto` shows inline
    error without crashing.

- [ ] **GRPC-02 — Server reflection** **[advanced]**
  - **Steps:** Open the schema dialog → **Server reflection**, enter a
    reflection-enabled `host:port`, choose TLS on/off and optional
    `key: value` metadata; load services and select a method. Repeat with an
    unreachable host and wrong metadata.
  - **Expected:** Services/methods are listed, `FileDescriptorProto` files
    are converted into the same schema model, and choosing a method selects
    its input/output message root. Reflection failures show clear errors and
    leave the rest of the app usable.

- [ ] **GRPC-03 — gRPC stream composer** **[advanced]**
  - **Steps:** In the API page click **gRPC stream**, choose schema/method,
    enter JSON payload, choose compression (identity/gzip/deflate), optional
    deadline and transport (Auto/HTTP/2/HTTP/3). Send. Try an invalid JSON
    payload and a non-existent target.
  - **Expected:** JSON encodes to protobuf, gRPC frames are sent over the
    selected transport; dialog shows response headers, decoded messages as
    they arrive (for server streaming), trailers, `grpc-status`/
    `grpc-message`, duration, byte counts; compression is honored and inbound
    compressed messages decompressed; errors/deadlines are shown inline.

- [ ] **GRPC-04 — gRPC bidi/client streaming composer** **[advanced]**
  - **Steps:** Open **gRPC bidi** in the API page; add/send multiple JSON
    messages, half-close the send side, observe received streamed messages.
    Test an error status and redirect if your server supports them.
  - **Expected:** Multiple encoded frames are sent in order; half-close ends
    request stream; responses render as they arrive with headers/trailers/
    status/errors; transport selector Auto/h2/h3 behaves and reports
    protocol; malformed message JSON is rejected inline.

- [ ] **GRPC-05 — Capture gRPC through proxy** **[advanced]**
  - **Steps:** With system proxy on, run a gRPC client (`grpcurl` configured
    for HTTP proxy or an app using the proxy) against an origin.
  - **Expected:** gRPC call appears as an exchange with decodable body using
    schema or schema-less wire fallback; trailers (`grpc-status`,
    `grpc-message`) display in Headers/Body as captured; raw binary remains
    copy/saveable.

- [ ] **GQL-01 — GraphQL request body editor and schema fetch** **[known gap]**
  - **Steps:** Create a new API request, open **Body**, choose **GraphQL**.
    (Optional) click **Fetch schema** against a GraphQL endpoint.
  - **Expected:** The query and variables panes are Monaco-hosted and are a
    **known Windows WebView gap**; record as Blocked if they do not render.
    `Fetch schema` itself is testable only if the query editor loads.

- [ ] **GQL-02 — GraphQL response summary and recursive validation**
  - **Steps:** Send a GraphQL POST body through the proxy using curl (no
    Monaco needed), e.g. to a public endpoint
    `https://countries.trevorblades.com/graphql` with
    `-H "Content-Type: application/json" --data '{"query":"{ country(code: \"IN\") { name capital } }"}'`
    (use proxy/`--cacert` as in 0.4). Select the exchange and inspect the
    response Body area above the body; repeat with a query containing an
    invalid field or a non-2xx response.
  - **Expected:** A compact **GraphQL response** summary checks HTTP status,
    JSON/envelope shape, `errors`, null data and partial success, and (when
    a fetched schema exists for that API draft) nested fields/enums/
    nullability/fragments with path-based findings; non-JSON or malformed
    envelopes show a warning/fail, not a crash.

- [ ] **GQL-03 — Persisted queries** **[advanced] / [known gap for manual editor]**
  - **Steps:** In the API GraphQL body, enter an Apollo-style SHA-256
    `extensions.persistedQuery` id and send to an origin that logs the body.
  - **Expected:** Request body carries the persisted-query envelope instead
    of full query text; invalid SHA-256 id is rejected inline. Manual entry
    depends on the Monaco editor gap above.

---

## 9. API testing client

Use the local test origin in Appendix A. The API page is rail icon `send`
(also `Ctrl+K → Go to API`, Ctrl+8). Remember the WebView/Monaco limitation
for Raw/JSON/GraphQL editors (0.1): test native fields and use GET, Base64 or
Multipart bodies, or captured **Send to API** drafts.

### Collections, builder and response

- [ ] **API-01 — Collections, folders and requests CRUD**
  - **Steps:** Open **API**. Create a collection (`New`), add a folder
    (`Folder`), add a request (`Request`), rename items, delete a request/
    folder/collection (confirm). Use sidebar search and expand/collapse.
  - **Expected:** Tree updates immediately, search filters items, actions
    show inline confirmation/undo or delete confirmation, and state persists
    in `%USERPROFILE%\.htk\collections\<id>.json` across app restart.

- [ ] **API-02 — Build and send a GET request, Save and drafts**
  - **Steps:** New request: method `GET`, URL
    `http://127.0.0.1:18080/json`. Open **Params**, add a query row
    (`x=1`), open **Headers**, add `X-Test: htk`. Click **Send**. Click
    **Save**. Edit the URL without saving and note the unsaved dot; switch to
    Capture and back to API.
  - **Expected:** URL query rows and Params stay synchronized; Send returns
    status/time/size/protocol and the JSON response body without going
    through the capture proxy; Save persists; unsaved edits survive rail
    switching and show an unsaved indicator. Invalid URL shows inline error
    on Send without crashing.

- [ ] **API-03 — Request body modes (native + known gaps)**
  - **Steps:** Test **None**, **Base64** (`aGVsbG8=`), and **Multipart**
    (Add text + Add file rows with a real file path, change filename/content
    type, enabled toggle, reorder/remove). Send to `/echo` POST. Try a
    missing file path. Then click **Raw**, **JSON**, and **GraphQL** Body
    tabs.
  - **Expected:** None sends no body; Base64 sends decoded bytes; Multipart
    sends generated boundary with text/file parts, validates missing files
    inline, and origin `/echo` shows the values. Raw/JSON/GraphQL editor tabs
    are **Blocked — known Windows WebView gap** (record them; do not fail
    unrelated cases for this).

- [ ] **API-04 — Authentication types**
  - **Steps:** With requests to `GET http://127.0.0.1:18080/json` (echoes
    headers when using `/echo`), test Auth tab values: **Inherit**, **None**,
    **Basic**, **Bearer**, **API key** (Add to Header and Query), **OAuth 2.0**
    (client credentials and password grants; use token URL
    `http://127.0.0.1:18080/oauth/token`; also Refresh token grant if
    offered), and **Digest** (`[internet/advanced]` against a digest-capable
    origin). Set collection auth and verify request Inherit vs None. Check
    History rows.
  - **Expected:** Inherit uses collection auth; None suppresses it; Basic
    sends `Authorization: Basic …`, Bearer sends `Authorization: Bearer …`;
    API key appears as the named header or query parameter; OAuth exchanges
    credentials for a token from the token endpoint, caches it in memory
    until expiry, sends it as Bearer, and never shows token/secret values in
    history; failed token calls show inline errors; Digest succeeds with one
    authenticated retry when supported.

- [ ] **API-05 — Environments, globals, variables and secret storage**
  - **Steps:** Open the environment selector, create an environment
    `Local` with `baseUrl=http://127.0.0.1:18080` and a secret variable
    `apiSecret` (mark secret, enter value). Manage globals and add
    `who=world`. In a request use `{{baseUrl}}/echo`,
    `{{apiSecret}}` and `{{who}}` in URL/header/query; test a request-local
    variable overriding the environment, environment overriding collection/
    globals, unresolved `{{missing}}` and escaped `\{{literal}}`. Save the
    environment and inspect `api-environments\*.json` and
    `api-globals.json`. Restart the app and Send again. Remove/clear a
    secret.
  - **Expected:** Precedence is request → environment → collection →
    globals; hover/visual variable preview distinguishes resolved/secret/
    undefined; unresolved names stay literal and are listed/warned;
    `\{{literal}}` sends literal `{{literal}}`. Secret values are saved in
    Windows Credential Manager (`HTK:api.environment.<envId>.<key>` etc.) and
    displayed as `••••`/masked in JSON; no plaintext in environment JSON or
    exports; sends resolve the secret at send time and survive app restart;
    removing a secret deletes/clears the credential.

- [ ] **API-06 — Settings tab and cookie jar**
  - **Steps:** In an API request open **Settings**: toggle Follow redirects,
    Verify TLS certificates, Cookie jar, Attach local cookie jar, inspect the
    Cookie context field, choose Timeout and HTTP version; observe plugin
    hook toggles if plugins exist. Then request
    `http://127.0.0.1:18080/set-cookie` twice with cookies enabled and inspect
    `/echo`. Check `%USERPROFILE%\.htk\api-cookies.json`.
  - **Expected:** Settings persist with the request and are honored on Send;
    redirect policy affects a `/redirect` request; TLS verify off allows a
    self-signed HTTPS origin (with warning); cookie jar stores Set-Cookie by
    context and sends it on matching later requests; cookie context scopes
    jars per collection/context; toggles validate/disable clearly when no
    local cookie exists.

- [ ] **API-07 — API response pane**
  - **Steps:** Send requests returning JSON, `/gzip`, `/status/418`, and an
    unreachable host. Inspect response **Body**, **Headers**, **Trailers**
    tabs and action buttons (Copy URL, Copy/Save body).
  - **Expected:** Status, duration, size, protocol, redirects shown; Body
    renders like the capture viewer (Pretty/Raw/Hex, JSON tree, Copy/Save);
    response headers/trailers are selectable/copyable; transport/TLS errors
    appear inline without clearing the draft.

- [ ] **API-08 — API history and redaction**
  - **Steps:** Open **History**; inspect recent sends, reopen one into the
    builder, page **Load more** if many, click **Clear** and confirm. Send a
    request containing nested JSON keys `password`, `access_token`,
    Authorization/Cookie headers, sensitive query params and multipart text
    field `password`; inspect history.
  - **Expected:** History lists method/URL/status/time; reopening prefills a
    draft; Clear empties with confirmation. Sensitive values are `[redacted]`
    in history rows while structure/non-sensitive values remain; response
    bodies aren't rewritten; paging and caps work.

### Tests, extraction and runner

- [ ] **API-09 — Assertions and Extract rows**
  - **Steps:** In a request’s **Tests** tab add assertions covering status
    equals/range/class, duration, header exists/equals/contains, body
    contains/JSON equality, JSONPath exists/equals/contains, and content
    type. Add **extract** rows (JSON path, header, status). Send once passing
    and once failing (e.g. expect 201 against `/json` 200). Use extracted
    values in a later request URL/header.
  - **Expected:** Assertions evaluate after send; Tests view shows pass/fail,
    expected/actual and description plus summary; a failing assertion marks
    the request failed; Extract rows capture values into run scope for later
    requests without mutating the saved collection; invalid rows show inline
    validation and extraction failures show warnings, not request failures.

- [ ] **API-10 — In-app collection runner, data files and reports**
  - **Steps:** Open the API sidebar **Runner** tab. Choose a collection or
    folder, iterations and an optional data file (create `rows.csv` and
    `rows.json` from Appendix D), toggle stop-on-failure, click **Run** then
    **Stop** on a longer run. Use a request using `{{name}}` from data. After
    a completed run export reports in the available formats (JSON, JUnit XML,
    SARIF 2.1.0) to `Downloads`.
  - **Expected:** Requests run in saved tree order, row results stream with
    status/duration/assertion result/extracted or missing variable info,
    iteration data overrides env/collection/globals but not request vars,
    summary shows passed/failed counts; Stop halts promptly; Stop-on-failure
    stops after first failure; report files are timestamped and never
    overwrite existing ones (collision suffixes), URLs/sensitive query
    parameters masked, and report parses as JSON/XML/SARIF.

- [ ] **API-11 — Chained requests across a run**
  - **Steps:** Request A `/json` extracts `userId` from `user.id`; Request B
    uses `{{userId}}` in URL or header (e.g. `/echo?id={{userId}}`). Run the
    collection with 2 iterations/data rows and inspect results.
  - **Expected:** Request B receives the value extracted in Request A within
    the same iteration; extracted values reset per iteration and data rows
    reapply; run-scoped values don't leak into the saved collection.

### Imports, exports and collaboration

- [ ] **API-12 — Unified Import menu and auto-detect**
  - **Steps:** Click **Import** on the API toolbar; verify options
    **Auto-detect**, **Postman collection**, **OpenAPI 3**, **.http file**,
    **Insomnia export**. Choose Auto-detect, paste each Appendix B sample
    (Postman, OpenAPI YAML, `.http`, Insomnia) or path, optional name, click
    **Detect & import**. Also paste unknown text and click from each specific
    importer option.
  - **Expected:** Auto-detect opens only the matching importer dialog
    prefilled (no second dialog opens behind it), imported collection is
    saved/selected with folders/requests/params/headers/bodies/auth mapped;
    unsupported/unknown input shows a clear error. Each explicit importer
    accepts paste or path and reports warnings for lossy/unsupported parts
    (e.g., Postman scripts become declarative Tests where possible, unknown
    script lines warn value-free).

- [ ] **API-13 — Postman environment import/export**
  - **Steps:** In the environment manager use **Import** with a Postman
    environment JSON containing secret-looking keys and normal values
    (export one from the app first, or edit it to include a secret), then
    **Export**. Check the JSON.
  - **Expected:** Non-secret values import; secret values are kept masked/
    empty in JSON and require re-entry (stored only in Credential Manager);
    export contains no plaintext secrets and round-trips normal variables.

- [ ] **API-14 — Export Postman collection**
  - **Steps:** Use API toolbar **Export** on a saved collection, reading the
    generated file under `Downloads` (dialog/status confirms path), then
    re-import it.
  - **Expected:** Writes `htk-<collection>.postman.json` (or documented
    export name) with folders/requests/params/headers/bodies/auth/comments;
    importing it recreates an equivalent collection; declarative tests/
    Extract rules omitted with warning where unsupported.

- [ ] **API-15 — Team comments**
  - **Steps:** Open a request’s **Comments** tab; add author/comment text
    (and a second comment). Save collection; export/import Postman; restart
    app.
  - **Expected:** Comments persist in the collection document and Postman
    round-trip; comments include author/time; a shared report (where opted
    in) can include a redacted Team comments section.

- [ ] **API-16 — Encrypted team bundle export/import**
  - **Steps:** Click **Team bundle** in the API page. Export all/selected
    collections with a passphrase; inspect the saved `.htkb` envelope JSON
    (no plaintext collection names/comments). Start a new/empty collection
    state (or use a copy), click **Team bundle → Import**, paste envelope or
    file path, enter a wrong passphrase (error, no change), then correct
    passphrase; review preview counts/names, confirm import. Test a colliding
    id (import twice) and malformed/tampered envelope.
  - **Expected:** AES-GCM-256/PBKDF2-HMAC-SHA256 envelope created locally
    with no secrets/environments/history/cookies included; wrong passphrase
    or tampered input fails cleanly with no plaintext/partial import; correct
    passphrase previews collection names/counts and imports with collision
    renaming and merge summary.

- [ ] **API-17 — Self-hosted encrypted team link**
  - **Steps:** In Settings → **Team sharing (optional)** set a relay URL to a
    local relay you start:
    `.\htk.exe share-server --listen 127.0.0.1:9000 --data "$env:TEMP\htk-share-test" --token localrelaytoken`.
    Save settings with bearer token `localrelaytoken`; enable relay sharing.
    In **Team bundle**, upload a bundle (passphrase), copy the share link.
    Import by pasting the link in another bundle import (or after clearing
    collections), enter passphrase. Also test wrong relay token, corrupt link,
    relay not running, and local envelope import.
  - **Expected:** Relay stores opaque encrypted envelopes under random
    capability ids with TTL/size/auth behavior; upload succeeds only with
    correct bearer token (when configured) and sharing enabled; link imports
    by fetching/decrypting the envelope and shows the same preview/import
    flow; bad token/expired/unknown link/offline relay produce clear inline
    errors without leaking passphrases. Stop the relay process when done and
    disable/clear team sharing token if you don't want it retained.

---

## 10. Plugins and AI assist

- [ ] **PLG-01 — Plugin registry management**
  - **Steps:** Open **Settings → Plugins** (or `Ctrl+K → Manage plugins`).
    Click **Add plugin**, fill Name, Description, Hooks (e.g. `exchange`),
    Enabled and Source JavaScript (valid hook:
    `async function hook(input) { return { ok: true, length: input.exchange.response.body.length }; }`),
    Save. Edit, toggle Enabled off/on, Delete (confirm). Restart app.
  - **Expected:** Plugins persist in `%USERPROFILE%\.htk\plugins.json`; edit/
    toggle/delete update immediately; required fields/hook ids validate
    inline; malformed storage is tolerated; sandbox label/detail is shown as
    best-effort, not a hard security boundary.

- [ ] **PLG-02 — Manual plugin hooks and API transforms** **[known gap]**
  - **Steps:** With a plugin containing `exchange`, `view`, `export`,
    `request`/`response` hooks and an enabled plugin, try toolbar/Overview
    **Run plugin**, **View with plugin**, **Export with plugin**, then API
    Settings tab plugin transforms and `Ctrl+K` actions.
  - **Expected:** These execute through the WebView harness, which has no
    Windows implementation in this build — record as **Blocked — known
    Windows gap**. No captured exchange should be mutated; verify UI shows a
    controlled error or no host rather than crashing if it opens. Plugin
    registry CRUD (PLG-01) remains testable.

- [ ] **AI-01 — AI assist settings and secret storage**
  - **Steps:** Open **Settings → AI assist (optional)**. It is off by
    default. Enable, enter a Provider base URL (e.g.
    `https://api.openai.com/v1`), Model and API key; Save. Inspect
    `ai_assist.json` and Windows Credential Manager entries. Restart and
    reopen. Click **Remove key** and clear/replace values. Try invalid config
    (enabled without model/key) and Save.
  - **Expected:** Off by default; URL/model saved without API key; API key
    stored only in Windows Credential Manager (`HTK:...`), shows stored
    status/placeholder and write-only field; validation errors are inline;
    Remove key deletes credential and updates status; saved settings survive
    restart.

- [ ] **AI-02 — Explain → Ask model preview and send** **[internet/advanced]**
  - **Steps:** Select a captured exchange, click **Explain**, then **Ask
    model** (or the optional-model section). With AI off/missing key, observe
    the message. With valid provider/key, inspect the preview showing exact
    redacted prompt, host and model; press **Cancel** once, then **Send**.
    Also test an unreachable base URL or invalid key.
  - **Expected:** Preview is mandatory before any network call; only the
    local explanation text (redacted; no bodies/header values) is sent to
    the configured provider; Cancel sends nothing; reply is labeled
    fallible and can be copied with **Copy reply**; provider/auth/rate-limit/
    timeout/TLS failures show inline without exposing the key.

---

## 11. Devices and phone pairing

- [ ] **DEV-01 — Devices page and remote access**
  - **Steps:** Open **Devices** (rail device icon or `Ctrl+K → Go to
    Devices`). With daemon connected, inspect Remote access card, listen
    address, paired count and copyable TLS fingerprint. Enter invalid listen
    addresses (`localhost`, port `0`, port `70000`) and Save. Enable remote
    access (default `0.0.0.0:8091`), Save/Apply, restart app and reopen. Stop
    the daemon while Devices is open.
  - **Expected:** Card reports Off/listening state, `0.0.0.0:8091`, fingerprint
    and paired count; **Copy** copies the colon-separated SHA-256
    fingerprint; invalid addresses show inline validation and make no RPC;
    enabling persists and reports **Listening on …**; offline shows explicit
    **Daemon offline** states with controls disabled and no uncaught errors.

- [ ] **DEV-02 — Pairing offer, QR code, link, expiry**
  - **Steps:** With remote access off, click **Start pairing** (expect clear
    guidance). Enable remote access and Save. Click **Start pairing**.
    Inspect one-time code, host:port, TLS fingerprint, countdown, QR code and
    copyable `htk://pair?host=…&port=…&id=…&code=…&fp=…` link; click Copy and
    decode/check fields match. Let the code expire (or use **Refresh** after
    expiry) and then **Cancel**.
  - **Expected:** Off state tells you to enable remote access first; when
    enabled, offer shows live `m:ss` expiry, offline QR, code/host/fingerprint
    and matching link; after expiry **Expired** appears and QR dims; Refresh
    issues a new offer/countdown; Cancel hides it. `Ctrl+K → Pair a phone`
    switches to Devices and starts pairing.

- [ ] **DEV-03 — Paired devices and revoke** **[optional: needs paired phone]**
  - **Steps:** Pair the Android/iOS companion using the link/QR/code. Return
    to Devices; inspect device row (name, kind, paired/last seen) and click
    **Revoke** → Cancel, then Revoke → Confirm. Reconnect the phone.
  - **Expected:** Device row displays metadata; Revoke asks for
    confirmation, Cancel keeps it, confirming removes it and shows a notice;
    revoked device can no longer connect (gRPC returns unauthenticated).

---

## 12. Appearance, Settings, diagnostics and accessibility

- [ ] **SET-01 — Settings overview and paths**
  - **Steps:** Open **Settings** (rail gear or Ctrl+6). Inspect Status/paths,
    App version, Daemon version/ownership/pid, Daemon control, Diagnostics,
    Team sharing, AI assist, Appearance, Plugins, Application and Daemon
    settings sections. Compare paths with the actual files.
  - **Expected:** Shows `127.0.0.1:8081 Connected`, `127.0.0.1:8443 Direct`
    (or listener state), store/CA/views/plugins paths under
    `C:\Users\<you>\.htk`, app `0.10.20 (42)`, daemon `0.10.20`, managed pid;
    all sections scroll/render without overflow.

- [ ] **SET-02 — Daemon settings validation, save, reload and restart**
  - **Steps:** Edit numeric settings one at a time with invalid values
    (non-number, negative, out-of-range) and click **Save**; then set a small
    valid value (e.g. Max finished sessions 25), Save, inspect
    `%USERPROFILE%\.htk\config.json`, click **Reload**, then **Restart
    daemon** and reopen Settings. Also test **HTTP/3 listener**, booleans
    (SVCB/0-RTT/push), **Upstream CA paths** (valid PEM path or invalid path)
    and **Max body bytes**.
  - **Expected:** Invalid values are rejected inline before RPC; valid Save
    writes config and shows status; Reload restores saved values; restart
    applies settings (and logs/validates invalid upstream CA paths without
    crashing the UI); flags/values survive restart.

- [ ] **SET-03 — Appearance (System / Dark / Light)**
  - **Steps:** In Settings → Appearance click **System**, **Dark**, **Light**;
    click the rail contrast button between Devices and Settings; check
    `%USERPROFILE%\.htk\ui.json`; restart app. On Windows change
    Settings → Personalization → Colors app mode (Dark/Light) while
    Appearance is System.
  - **Expected:** Theme changes immediately; Dark/Light persist across
    restart; System follows the Windows app theme; rail contrast button
    toggles dark/light matching the current appearance; native title bar
    follows the selected appearance (dark title bar in dark, light in light).

- [ ] **SET-04 — Application startup and tray settings**
  - **Steps:** In Settings → Application toggle **Launch at login** and
    **Close to tray** on/off. Check registry keys (`HKCU\...\Run\HTK` and
    `HKCU\Software\HTK\Desktop\CloseToTray`) and relaunch the app. Verify the
    **Menu bar mode** toggle is absent on Windows.
  - **Expected:** Launch at login writes `"<full path>\htk_desktop.exe"` under
    Run\HTK and removes it when off; Close to tray persists and keeps HTK
    running when the window is closed (tested in §13); no macOS menu-bar mode
    toggle is shown; no “native menu bar shell unavailable” message (tray
    shell is available).

- [ ] **DG-01 — Diagnostics copy and export**
  - **Steps:** Open Settings → **Diagnostics**; click **Copy diagnostics** and
    paste into Notepad; click **Export diagnostics** and inspect the saved
    path under Downloads. Inspect the report content.
  - **Expected:** Copy/Export status confirms success; report includes app/
    daemon versions, Windows/Dart info, daemon ownership/pid, connection/
    session state, endpoints, counts, paths with home shown as `~`, settings
    JSON with credential-shaped values `[redacted]`, and last 200 lines/
    256 KiB of app/daemon logs with bearer/cookie/token/password shapes
    scrubbed. Export writes
    `Downloads\htk-diagnostics-<UTC timestamp>.txt` and displays the path.

- [ ] **DG-02 — Diagnostics resilience**
  - **Steps:** Rename `app.log` away or make it missing, then copy
    diagnostics; create an oversized log (>256 KiB) and try again.
  - **Expected:** Missing logs are reported explicitly but the report still
    copies; oversized logs are truncated by byte/line caps; UI stays
    responsive.

- [ ] **DG-03 — Restart daemon from Settings**
  - **Steps:** With the managed daemon running, click **Restart daemon** under
    Settings → Daemon control; observe status/spinner and check the new PID.
  - **Expected:** Same as SET-08: managed daemon restarted once, app
    reconnects, status names new daemon, no duplicate process; external
    daemon produces a refusal instead of being killed.

---

## 13. Windows tray icon, close-to-tray and lifecycle

- [ ] **TRAY-01 — Tray icon presence**
  - **Steps:** Launch HTK, look in the notification area (and overflow `^`
    if hidden). Hover the icon.
  - **Expected:** HTK icon is present; tooltip shows `HTK` (and recording/
    paused suffix when applicable). Icon remains while window is open or
    hidden.

- [ ] **TRAY-02 — Tray menu actions**
  - **Steps:** Right-click the tray icon. Inspect items, then test **Open
    HTK**, **Pause capture** / **Resume capture**, **Toggle system proxy**,
    **Launch at login**, **Close to tray**, and **Quit HTK** at the end.
    Observe checkmarks and paused request count.
  - **Expected:** Menu lists Open HTK, Pause/Resume capture, N paused
    requests (disabled/grayed when 0), Toggle system proxy (checked when
    on), Launch at login (checked when enabled), Close to tray (checked when
    enabled), Quit HTK. Actions update app state, checks and registry; Open
    restores/shows the window; Pause/Resume drives capture; Toggle proxy
    runs the same Enable/Disable path as the app; tray icon reflects state.

- [ ] **TRAY-03 — Close to tray**
  - **Steps:** Enable **Close to tray** in Settings (or tray). Click the
    window **X**. Then click the tray icon/menu **Open HTK**. Disable Close
    to tray and click X again.
  - **Expected:** With Close to tray on, X hides the window; app and daemon
    keep running (and captured traffic/list state is preserved); tray Open
    restores the window. With it off, X exits normally and cleans up the
    owned daemon (unless proxy on — then proxy is disabled too, SET-10).

- [ ] **TRAY-04 — Quit from tray cleans up**
  - **Steps:** Enable system proxy via the app. Right-click tray → **Quit
    HTK**. Wait up to 4 s. Check `Get-Process htk_desktop,htk`, registry
    ProxyEnable, ports 8081/8090 and the tray icon.
  - **Expected:** App exits, owned daemon exits, app disables the proxy it
    enabled, ports free, tray icon disappears (no ghost icon needs hovering
    to clear). If app is hung, the native fallback quits after ~3 s (then use
    `htk system-proxy off` if needed).

- [ ] **TRAY-05 — Launch at login end-to-end**
  - **Steps:** Enable **Launch at login**; sign out/in (or just inspect Run
    key and optionally simulate a login by running the command in the key).
    Disable it afterward.
  - **Expected:** Run key contains quoted path to `htk_desktop.exe`; toggling
    off deletes the value; registry persists across restart of app; login
    launch starts HTK normally (window appears). Clean up by disabling before
    finishing.

- [ ] **TRAY-06 — Taskbar/Explorer restart resilience**  **[optional]**
  - **Steps:** With HTK running and tray icon visible, restart
    `explorer.exe` (Task Manager → Windows Explorer → Restart), or wait for
    Explorer restart.
  - **Expected:** Tray icon is re-added automatically after Explorer
    restarts; app window and captures keep working.

---

## 14. Headless CLI and recovery commands

Run from the release folder. The bundled CLI shares `%USERPROFILE%\.htk`
with the app. For daemon-conflicting tests use alternate ports as shown.

> **Windows transport note:** On Windows the CLI has no Unix-domain socket.
> Pass `--grpc 127.0.0.1:8090 --token-file "$env:USERPROFILE\.htk\daemon-token"`
> to every client subcommand (`tail`, `sessions`, `start`, `pause`, `resume`,
> `stop`, `rules`, `search`, `replay`, `export`, `import`, `get-blob`,
> `api run`), or use the alternate port/token shown in CLI-02. The desktop app
> already does this automatically.

- [ ] **CLI-01 — Version/help and token connectivity**
  - **Steps:** Run `.\htk.exe --version`, `.\htk.exe --help`, then with the
    app/daemon connected run the daemon subcommands like
    `.\htk.exe sessions --grpc 127.0.0.1:8090 --token-file "$env:USERPROFILE\.htk\daemon-token"`.
  - **Expected:** Version `htk 0.10.20`; help lists proxy, bench, system-proxy,
    daemon, tail, sessions, replay, export, import, search, get-blob, api,
    share-server, rules, start/stop/pause/resume, etc.; CLI connects to the
    TCP gRPC control plane with the bearer token and lists sessions.

- [ ] **CLI-02 — Manual daemon on alternate ports and tail**
  - **Steps:** In one PowerShell window start:
    `.\htk.exe daemon --grpc 127.0.0.1:8092 --proxy 127.0.0.1:8083 --h3-listen off`
    (add `--ca-dir "$env:TEMP\htk-cli-ca" --capture "$env:TEMP\htk-cli-capture.jsonl" --store-dir "$env:TEMP\htk-cli-store" --token-file "$env:TEMP\htk-cli-token" --config "$env:TEMP\htk-cli-config.json" --rules "$env:TEMP\htk-cli-rules.json"` to avoid touching app state).
    In another window run `.\htk.exe tail --grpc 127.0.0.1:8092 --token-file <that token file>`.
    Send a request via `curl.exe -x http://127.0.0.1:8083 http://127.0.0.1:18080/json`.
    Stop with Ctrl+C.
  - **Expected:** Daemon prints proxy/control/CA/store/token info and listens;
    tail streams started/completed events (filters like `--method GET
    --status 2 --host 127.0.0.1` work); Ctrl+C shuts down cleanly and frees
    ports; with `--h3-listen off` no h3 listener starts.

- [ ] **CLI-03 — Session/rule/search/replay/blob/export commands**
  - **Steps:** Against the app daemon or alternate daemon, use:
    `start --name cli-demo`, `pause`, `resume`, `sessions`, `stop`;
    `rules show`, `rules set --file <rules.json>`;
    `search 200 --grpc 127.0.0.1:8090 --token-file ...`;
    `export --session <id> --out "$env:TEMP\cli-session.har"`;
    `import --file "$env:TEMP\cli-session.har" --name "CLI import" --grpc ...`;
    `replay --id <exchange-id> --header "X-CLI: yes" ...`;
    `get-blob --id <blob-id> --out "$env:TEMP\body.bin" --grpc ...`.
  - **Expected:** Each command prints clear human-readable results, updates
    sessions/rules/captures through the daemon, HAR export/import round-trips,
    replay creates a new exchange carrying header overrides, blob bytes match
    the captured body, and invalid arguments/IDs exit non-zero with a useful
    error (no panic).

- [ ] **CLI-04 — Headless API runner and single send**
  - **Steps:** Use a saved collection id (Settings/collection JSON filename
    under `~/.htk/collections`) or a collection file, e.g.
    `.\htk.exe api run col_xxx --grpc 127.0.0.1:8090 --report json:"$env:TEMP\run.json" --report junit:"$env:TEMP\junit.xml"`,
    and with data file `--data rows.csv --iterations 2`, `--fail-fast`,
    `--secrets env --secrets-file secrets.json`, etc. Single send:
    `.\htk.exe api send --request '{"method":"GET","url":"http://127.0.0.1:18080/json"}' --json`.
    Also pass a bad JSON file / missing required field.
  - **Expected:** Runner output summarizes requests/assertions/passed/failed
    with exit 0 (all pass), 1 (assertion/request failure), 2 (usage/config
    error); reports written in JSON/JUnit with per-iteration/per-request
    results and sensitive values scrubbed; `api send` prints status/protocol/
    duration/size/headers/body or one JSON object, exit 0 for HTTP responses
    (even 4xx/5xx), 1 for transport error, 2 for config errors, writes no
    history/report; invalid input exits 2 with clear error.

- [ ] **CLI-05 — Share server**
  - **Steps:** Covered in API-17: start `htk share-server --listen
    127.0.0.1:9000 --data <temp> [--token ...]`; test upload/download/delete
    via the desktop team link flow (and optionally HTTP requests with/without
    token), TTL/size limits, then stop it.
  - **Expected:** Server stores opaque envelopes, serves GET by capability id,
    enforces token for upload/delete when configured, rejects oversized/
    missing/tampered requests with clear status codes and leaves metadata out
    of links (capability URL only). Use only local test data.

- [ ] **CLI-06 — System proxy recovery**
  - **Steps:** Already covered in SET-11; re-run after final cleanup to confirm
    `htk.exe system-proxy off` disables the proxy when the GUI is not
    running.
  - **Expected:** Registry `ProxyEnable=0`; normal browsing restored.

- [ ] **CLI-07 — Standalone proxy/bench**  **[optional]**
  - **Steps:** Run `htk.exe proxy --port 8082 --ca-dir "$env:TEMP\htk-spike-ca" --capture "$env:TEMP\htk-spike.jsonl"`
    and curl through `http://127.0.0.1:8082`; stop it. Optionally run
    `htk.exe bench --requests 50 --concurrency 4 --warmup 5`.
  - **Expected:** Standalone proxy starts, captures exchanges to JSONL, serves
    HTTP/HTTPS; bench prints latency/throughput stats and exits 0.

---

## 15. Minimum smoke path (quick regression)

If you only have 20 minutes, run these cases in order and record results:

1. WIN-01, WIN-02, WIN-06 (launch, auto-daemon, clean exit)
2. SET-03, SET-04, SET-05, SET-07 (system proxy on/off, CA trust/remove)
3. CAP-01, CAP-02, CAP-03, CAP-04 (capture, HTTPS, follow, pause)
4. INS-02, INS-07, INS-08, INS-09 (copy as, redacted share, headers edit/replay)
5. RUL-01, RUL-05, BRK-01 (rule rewrite, mock, request breakpoint)
6. HAR-01, HAR-02 (export/import HAR)
7. API-01, API-02, API-07, API-09, API-10 (collections/GET/history/tests/runner)
8. TRAY-03, TRAY-04 (close-to-tray, tray quit cleanup)
9. DG-01 (diagnostics copy/export)
10. Reset state with 0.3 and disable Launch at login/Close to tray if you changed them.

---

## 16. Results log and sign-off

Copy this table (or add rows) for every failure or blocked known gap.

| Test ID | Result (Pass/Fail/Blocked) | Expected vs actual / notes | Evidence (screenshot, log path) |
|---|---|---|---|
| | | | |
| | | | |
| | | | |
| | | | |
| | | | |
| | | | |

**Expected known limitations to record as Blocked, not Fail**

| Test ID | Reason |
|---|---|
| INS-14, PLG-02 | WebView-hosted Monaco/plugin runner has no Windows plugin in this build |
| API-03 (Raw/JSON/GraphQL editor portion) | Same WebView/Monaco limitation |
| GQL-01, GQL-03 (manual editor portion) | Same WebView/Monaco limitation |
| H3 advanced, GRPC advanced, Digest | Need capable origin/tooling; optional |

**Tester sign-off**

| Item | Result |
|---|---|
| Windows build/version | |
| Release zip SHA-256 (`Get-FileHash dist\htk-0.10.20-windows-x64.zip -Algorithm SHA256`) | |
| Passed / Failed / Blocked counts | |
| System proxy left Off? | Yes / No |
| Test CA removed from CurrentUser Root? | Yes / No |
| Launch at login left Disabled? | Yes / No |
| `.htk` backup restored / removed? | |
| Notes | |

---

## Appendix A — Local test origin (`htk-test-origin.js`)

Requires Node.js on `PATH`. Save as `htk-test-origin.js`, run
`node .\htk-test-origin.js`, and leave the window open.

```js
// htk-test-origin.js — dependency-free local origin for HTK manual tests.
// Run: node htk-test-origin.js   (listens on http://127.0.0.1:18080)
const http = require('http');
const zlib = require('zlib');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1:18080');
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const json = (code, obj, extra = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...extra });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === '/sse') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        res.write(`id: ${n}\nevent: tick\ndata: {"n":${n},"time":"${new Date().toISOString()}"}\n\n`);
        if (n >= 8) { clearInterval(timer); res.end(); }
      }, 500);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (url.pathname === '/slow') {
      const ms = Number(url.searchParams.get('ms') || 1500);
      setTimeout(() => json(200, { slow: true, ms }), ms);
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: '/json' });
      res.end();
      return;
    }
    if (url.pathname === '/redirect-loop') {
      res.writeHead(302, { location: '/redirect-loop' });
      res.end();
      return;
    }
    if (url.pathname === '/set-cookie') {
      json(200, { ok: true, cookieSet: true }, {
        'set-cookie': 'session=abc123; Path=/; HttpOnly; SameSite=Lax',
      });
      return;
    }
    if (url.pathname === '/gzip') {
      const out = zlib.gzipSync(JSON.stringify({ gzip: true, value: 'compressed response' }));
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(out);
      return;
    }
    if (url.pathname.startsWith('/status/')) {
      const code = Number(url.pathname.split('/')[2]) || 200;
      json(code, { status: code, path: url.pathname });
      return;
    }
    if (url.pathname === '/large') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(200000));
      return;
    }
    if (url.pathname === '/oauth/token') {
      // Intentionally does not validate credentials; enough to exercise the
      // OAuth token exchange/caching UI against a local origin.
      json(200, { access_token: 'demo-access-token', token_type: 'Bearer', expires_in: 3600 });
      return;
    }
    if (url.pathname === '/json') {
      json(200, {
        ok: true,
        message: 'hello from local origin',
        user: { id: 7, name: 'Ada' },
        echo: {
          method: req.method,
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          headers: req.headers,
        },
      }, { 'x-origin': 'htk-test' });
      return;
    }
    // Everything else (e.g. /echo) echoes the request back as JSON.
    json(200, {
      ok: true,
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    });
  });
});

server.listen(18080, '127.0.0.1', () => {
  console.log('HTK test origin on http://127.0.0.1:18080');
});
```

Quick checks:

```powershell
curl.exe -sS -x http://127.0.0.1:8081 http://127.0.0.1:18080/json
curl.exe -sS -x http://127.0.0.1:8081 -X POST -H "Content-Type: application/json" --data "{\"hello\":\"world\"}" http://127.0.0.1:18080/echo
```

## Appendix B — Import, contract and auth samples

### B.1 OpenAPI 3 YAML for Contract validation (INS-06)

```yaml
openapi: 3.0.3
info:
  title: Local Demo
  version: 1.0.0
servers:
  - url: http://127.0.0.1:18080
paths:
  /json:
    get:
      operationId: getJson
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                required: [ok, message, user]
                properties:
                  ok: { type: boolean }
                  message: { type: string }
                  user:
                    type: object
                    required: [id, name]
                    properties:
                      id: { type: integer }
                      name: { type: string }
```

To see a failing finding, add a required property that the response does not
have (for example add `missing` to `required`) or change `id` to `type:
string`.

### B.2 `.http` sample (API-12)

```http
@base = http://127.0.0.1:18080

# Local smoke requests
### Get JSON
GET {{base}}/json
Accept: application/json

### Create echo
POST {{base}}/echo
Content-Type: application/json

{
  "name": "Ada",
  "active": true
}
```

### B.3 Postman v2.1 collection sample (API-12 / API-14)

```json
{
  "info": {
    "name": "Postman Demo",
    "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
  },
  "item": [
    {
      "name": "Get JSON",
      "request": {
        "method": "GET",
        "header": [{ "key": "Accept", "value": "application/json" }],
        "url": {
          "raw": "{{baseUrl}}/json?x=1",
          "host": ["{{baseUrl}}"],
          "path": ["json"],
          "query": [{ "key": "x", "value": "1" }]
        }
      }
    },
    {
      "name": "Create echo",
      "request": {
        "method": "POST",
        "header": [{ "key": "Content-Type", "value": "application/json" }],
        "body": { "mode": "raw", "raw": "{\"name\":\"Ada\"}" },
        "url": "{{baseUrl}}/echo"
      }
    }
  ],
  "variable": [
    { "key": "baseUrl", "value": "http://127.0.0.1:18080" }
  ]
}
```

### B.4 Insomnia v4 export sample (API-12)

```json
{
  "_type": "export",
  "__export_format": 4,
  "resources": [
    { "_id": "wrk_1", "_type": "workspace", "name": "Insomnia Demo", "scope": "collection" },
    {
      "_id": "env_1",
      "_type": "environment",
      "parentId": "wrk_1",
      "name": "Base Environment",
      "data": { "base_url": "http://127.0.0.1:18080" }
    },
    { "_id": "fld_1", "_type": "request_group", "parentId": "wrk_1", "name": "Smoke" },
    {
      "_id": "req_1",
      "_type": "request",
      "parentId": "fld_1",
      "name": "Get JSON",
      "method": "GET",
      "url": "{{ _.base_url }}/json",
      "parameters": [{ "name": "x", "value": "1" }],
      "headers": [{ "name": "Accept", "value": "application/json" }],
      "authentication": {}
    },
    {
      "_id": "req_2",
      "_type": "request",
      "parentId": "fld_1",
      "name": "Create echo",
      "method": "POST",
      "url": "{{ _.base_url }}/echo",
      "headers": [{ "name": "Content-Type", "value": "application/json" }],
      "body": { "mimeType": "application/json", "text": "{\"name\":\"Ada\"}" },
      "authentication": {}
    }
  ]
}
```

### B.5 Postman environment sample (API-13)

```json
{
  "id": "env-demo",
  "name": "Local Demo",
  "values": [
    { "key": "baseUrl", "value": "http://127.0.0.1:18080", "enabled": true },
    { "key": "apiSecret", "value": "demo-secret-value", "type": "secret", "enabled": true },
    { "key": "who", "value": "world", "enabled": true }
  ],
  "_postman_variable_scope": "environment"
}
```

### B.6 Digest-capable endpoint (API-04, optional)

If internet is available, `https://httpbin.org/digest-auth/auth/user/pass`
accepts user `user`, password `pass` and returns 401 with a Digest challenge
followed by 200 after the authenticated retry. For HTTP basic/bearer/API-key
checks, use the local origin `/echo` and inspect the echoed headers.

## Appendix C — Minimal gRPC `.proto` sample

```proto
syntax = "proto3";

package demo.v1;

message EchoRequest {
  string message = 1;
  int32 count = 2;
  repeated string tags = 3;
}

message EchoReply {
  string message = 1;
  int32 count = 2;
}

service EchoService {
  rpc Echo(EchoRequest) returns (EchoReply);
  rpc Stream(EchoRequest) returns (stream EchoReply);
}
```

Use this as a schema-import sample for GRPC-01 and as a starting point for a
local gRPC server (for example a small Node/Python/Go server generated from
this proto) for GRPC-03/04.

## Appendix D — Runner data files

`rows.csv`:

```csv
name,role
Ada,admin
Grace,viewer
```

`rows.json`:

```json
[
  { "name": "Ada", "role": "admin" },
  { "name": "Grace", "role": "viewer" }
]
```

Use `{{name}}`/`{{role}}` in a request URL, header or params to verify
iteration data overrides environment/collection/globals, and use Extract
rows in the Tests tab to test chaining between requests.
