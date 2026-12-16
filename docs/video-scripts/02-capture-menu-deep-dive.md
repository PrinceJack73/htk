# HTK for Windows — Capture Menu Deep Dive

**Voiceover:** Microsoft David (Windows built-in TTS), synthetic narration.
**Video:** 1920x1080, 30 fps, burned captions, H.264/AAC MP4, plus separate SRT and voiceover audio.

## 1. Capture screen overview

- Source clip: `v2-01` (31.0s before narration extension)
- Final segment duration: 32.4s (voiceover 32.0s)

- This is the Capture screen, the main workspace in HTK.
- The top bar shows connection and recording status, the current session, and quick controls to stop or start a new session.
- On the right are search, System setup, Pause capture, and Follow live traffic.
- Below, the filter bar narrows requests by method, status class, host, and tags. Views saves combinations as named presets.
- The left column lists time, method, status, host and path, size and duration. The right pane inspects whichever request you select.

## 2. Live traffic, Pause, Resume and Follow

- Source clip: `v2-02` (30.0s before narration extension)
- Final segment duration: 30.0s (voiceover 23.8s)

- New requests appear live at the bottom as they complete.
- Pause temporarily stops recording while still letting traffic pass through the proxy. The footer shows paused.
- I'll send a request while paused. It isn't captured. Resume continues the same session and captures new traffic.
- Follow keeps the list scrolled to the newest request. Scrolling away disables it automatically, and returning to the bottom turns it back on.

## 3. Search and filters

- Source clip: `v2-03` (21.0s before narration extension)
- Final segment duration: 21.0s (voiceover 17.3s)

- Search queries the daemon across stored requests: methods, URLs, hosts, status, headers, and bodies.
- Typing status finds five matching requests and shows the matched and total counts.
- Escape clears the search. The method, status and host controls on the left filter the visible list.

## 4. Saved views

- Source clip: `v2-04` (32.1s before narration extension)
- Final segment duration: 32.1s (voiceover 21.9s)

- Client-side filters can be combined. Here the list is narrowed to POST requests, showing two of sixteen.
- Open Views to save the current combination as a named preset.
- I'll save this as Posts. It appears with Apply and Delete actions, stored locally in views dot json.
- Apply restores the saved filters later, even after switching sessions or restarting the app.

## 5. Notes and tags

- Source clip: `v2-05` (15.2s before narration extension)
- Final segment duration: 15.2s (voiceover 12.4s)

- Notes and tags are saved per request, keyed by session and exchange.
- I'll add a note and tags, then Save notes.
- A green Saved marker confirms the local annotation, and tag counts appear above the list.

## 6. Filter by tag

- Source clip: `v2-06` (13.3s before narration extension)
- Final segment duration: 13.3s (voiceover 8.8s)

- Clicking a tag chip filters the list with OR semantics. Here only the tagged 500 response remains.
- Clicking it again clears the tag filter.

## 7. Copy URL, Copy as cURL and Copy as code

- Source clip: `v2-07` (27.0s before narration extension)
- Final segment duration: 30.3s (voiceover 29.8s)

- The Overview toolbar starts with Copy URL and Copy as cURL for quick reproduction.
- Copy as opens a generator with cURL, HTTPie, JavaScript fetch, Python requests and httpx, Go, Rust reqwest, raw HTTP, plus pytest, Jest and Go test.
- The captured request's credentials are redacted, and the preview is local-only. Nothing is sent anywhere.
- More actions, including Explain, Compare, Contract, and Mock, sit alongside it.

## 8. Explain a request locally

- Source clip: `v2-08` (14.4s before narration extension)
- Final segment duration: 14.4s (voiceover 13.1s)

- Explain opens a local-only summary with the likely cause, safe evidence, and next checks.
- Authorization and cookie values are hidden, and query tokens are redacted.
- Ask model is optional and always previews what would be sent.

## 9. Edit headers and Replay

- Source clip: `v2-09` (19.3s before narration extension)
- Final segment duration: 19.3s (voiceover 16.2s)

- In Headers, request headers can be edited for the next replay. An edited badge tracks changes, and each row can be reset.
- I changed X-Demo to original-edited, and click Replay.
- HTK sends the stored request with the override and appends a new exchange to the active session.

## 10. Body viewer

- Source clip: `v2-10` (19.4s before narration extension)
- Final segment duration: 19.4s (voiceover 15.7s)

- The Body tab renders the response by content type.
- Pretty shows an expandable JSON tree, Raw shows the exact text, and Hex shows bytes with offsets.
- Copy and Save are available at the top right. The Request switch lets you inspect the request body separately.

## 11. Stop and start sessions

- Source clip: `v2-11` (20.4s before narration extension)
- Final segment duration: 20.4s (voiceover 13.4s)

- The session picker lists recordings with their request counts and state.
- Stop closes the current desktop session. New session starts a fresh one with a timestamped name.
- The picker now shows the new active session and the previous one as closed.

## 12. Export HAR and load a historical session

- Source clip: `v2-12` (16.2s before narration extension)
- Final segment duration: 16.2s (voiceover 14.5s)

- Historical sessions can be renamed, exported as HAR, or deleted.
- I'll export with the download icon. HTK writes htk-desktop.har to Downloads.
- Then selecting the closed session loads its stored exchanges back into the list.

## 13. Import HAR

- Source clip: `v2-13` (10.7s before narration extension)
- Final segment duration: 10.7s (voiceover 8.8s)

- Import HAR accepts a HAR 1.2 document pasted here, or a file path, with an optional session name.
- Import creates a new closed session.

## 14. Command palette and keyboard shortcuts

- Source clip: `v2-14` (16.8s before narration extension)
- Final segment duration: 16.8s (voiceover 14.4s)

- Control K opens the command palette for quick actions. Typing explain filters the list.
- Question mark opens the keyboard shortcut reference.
- On Windows, use Control with one through eight, F and K, plus the arrow keys and j and k.

## Exact narration transcript

This is the Capture screen, the main workspace in HTK.
The top bar shows connection and recording status, the current session, and quick controls to stop or start a new session.
On the right are search, System setup, Pause capture, and Follow live traffic.
Below, the filter bar narrows requests by method, status class, host, and tags. Views saves combinations as named presets.
The left column lists time, method, status, host and path, size and duration. The right pane inspects whichever request you select.

New requests appear live at the bottom as they complete.
Pause temporarily stops recording while still letting traffic pass through the proxy. The footer shows paused.
I'll send a request while paused. It isn't captured. Resume continues the same session and captures new traffic.
Follow keeps the list scrolled to the newest request. Scrolling away disables it automatically, and returning to the bottom turns it back on.

Search queries the daemon across stored requests: methods, URLs, hosts, status, headers, and bodies.
Typing status finds five matching requests and shows the matched and total counts.
Escape clears the search. The method, status and host controls on the left filter the visible list.

Client-side filters can be combined. Here the list is narrowed to POST requests, showing two of sixteen.
Open Views to save the current combination as a named preset.
I'll save this as Posts. It appears with Apply and Delete actions, stored locally in views dot json.
Apply restores the saved filters later, even after switching sessions or restarting the app.

Notes and tags are saved per request, keyed by session and exchange.
I'll add a note and tags, then Save notes.
A green Saved marker confirms the local annotation, and tag counts appear above the list.

Clicking a tag chip filters the list with OR semantics. Here only the tagged 500 response remains.
Clicking it again clears the tag filter.

The Overview toolbar starts with Copy URL and Copy as cURL for quick reproduction.
Copy as opens a generator with cURL, HTTPie, JavaScript fetch, Python requests and httpx, Go, Rust reqwest, raw HTTP, plus pytest, Jest and Go test.
The captured request's credentials are redacted, and the preview is local-only. Nothing is sent anywhere.
More actions, including Explain, Compare, Contract, and Mock, sit alongside it.

Explain opens a local-only summary with the likely cause, safe evidence, and next checks.
Authorization and cookie values are hidden, and query tokens are redacted.
Ask model is optional and always previews what would be sent.

In Headers, request headers can be edited for the next replay. An edited badge tracks changes, and each row can be reset.
I changed X-Demo to original-edited, and click Replay.
HTK sends the stored request with the override and appends a new exchange to the active session.

The Body tab renders the response by content type.
Pretty shows an expandable JSON tree, Raw shows the exact text, and Hex shows bytes with offsets.
Copy and Save are available at the top right. The Request switch lets you inspect the request body separately.

The session picker lists recordings with their request counts and state.
Stop closes the current desktop session. New session starts a fresh one with a timestamped name.
The picker now shows the new active session and the previous one as closed.

Historical sessions can be renamed, exported as HAR, or deleted.
I'll export with the download icon. HTK writes htk-desktop.har to Downloads.
Then selecting the closed session loads its stored exchanges back into the list.

Import HAR accepts a HAR 1.2 document pasted here, or a file path, with an optional session name.
Import creates a new closed session.

Control K opens the command palette for quick actions. Typing explain filters the list.
Question mark opens the keyboard shortcut reference.
On Windows, use Control with one through eight, F and K, plus the arrow keys and j and k.

