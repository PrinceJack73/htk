# S2 — Android interception: **PASS (with caveats)**

**Date:** 2026-11-28 · **Device:** Pixel_6_Pro AVD, Android 17 (API 37), arm64, userdebug
**Host:** macOS 27.0.1 arm64 · **Core:** `htk-cli proxy` on the host (`0.0.0.0:8081`)

## What was proven

| # | Claim | Evidence |
|---|---|---|
| 1 | Android app HTTPS can be intercepted by the Rust core | Chrome loaded `https://example.com` and `https://example.org`; both appear in `capture.jsonl` with `tls: true` and status 200 |
| 2 | `VpnService` + `setHttpProxy` delivers app traffic to the proxy | VPN network reported `HttpProxy: [10.0.2.2] 8081`; with the global proxy explicitly set to `:0`, new Chrome requests were still captured |
| 3 | Per-app CA trust via `network-security-config` works | The spike app's own `HttpURLConnection` request to `https://example.com` returned 200 while trusting only the generated CA bundled as `res/raw/htk_ca.pem` |
| 4 | No tun reader is required for a proxy-only VPN | With no IPv4 routes added, non-HTTP traffic stayed on the underlying Wi-Fi network instead of blackholing |

## What failed, and why it matters

### Android 14+ does not read `/system/etc/security/cacerts`

Installing the CA the classic way (root + writable system + push + `chmod 644` + reboot) placed the file at
`/system/etc/security/cacerts/ae71946e.0`, but Chrome still failed every TLS handshake with
`net_error -202` (`ERR_CERT_AUTHORITY_INVALID`).

The runtime trust store is the Conscrypt APEX:

```
/apex/com.android.conscrypt/cacerts   (145 entries, read-only loop mount)
```

A tmpfs overlay over that path in the `adb shell` mount namespace was visible to the shell but **not** to
Chrome's process, so it did not fix trust. This is the single most important Android finding of Phase 0:

- system-wide CA trust on modern Android needs an image-level or mount-namespace-aware install, or a
  writable-system image built with the cert baked in;
- the practical product path is **user CA install + apps that trust user CAs**, plus per-app trust for our
  own companion UI, with honest documentation of the limits.

For the spike, Chrome was launched with `--ignore-certificate-errors` (device is `ro.debuggable=1`, so
`/data/local/tmp/chrome-command-line` is honoured) to isolate routing from trust.

### Hardening already applied (S1d)

Chunked request bodies, tolerant TLS shutdown, and header redaction are fixed; see `spike-log.md`.

### Consequences recorded for Phase 5 (ADR-0007)

1. **CA distribution is a product decision, not an implementation detail.** Plan for user-cert install,
   in-app trust config, and a clear "this app pins certificates / ignores user CAs" message.
2. **Proxy-only VPN is viable and cheap**, but the current shape (no IPv4 route, proxy on the host)
   assumes an underlying network. On cellular-only or captive portals it needs a tun reader or explicit
   route policy.
3. **On-device core is not yet proven.** The proxy ran on the host (`10.0.2.2`). Moving it into the
   `VpnService` process (Rust `cdylib` + JNI) is a build-system task, not a protocol risk — schedule it
   early in Phase 5, not Phase 0.
4. **Foreground service type is mandatory** at targetSdk 34+: `startForeground` without a type throws
   `MissingForegroundServiceTypeException`. Phase 5 needs `specialUse` (or the appropriate type) plus the
   matching permission and a notification.

### Also observed: strict TLS shutdown

Several Google endpoints abort TLS without `close_notify`, and `rustls` reports
`UnexpectedEof`; the spike returns 502 and logs `upstream failed`. Chrome hides it by retrying, but the
real engine must treat a missing `close_notify` after a complete response as a tolerated truncation, not a
hard failure. **Fixed in S1d** (see `spike-log.md`).

## How to reproduce

```sh
# 1. host proxy (binds all interfaces so the emulator can reach 10.0.2.2)
cd core && cargo run -p htk-cli -- proxy --listen 0.0.0.0:8081 \
  --ca-dir "$TMPDIR/htk-android/ca" --capture "$TMPDIR/htk-android/capture.jsonl"

# 2. emulator with a writable system partition (needed for the classic CA path)
emulator -avd Pixel_6_Pro -writable-system

# 3. spike app (no Gradle)
cd android/spike-vpn && ./build.sh
adb install -r build/htk-spike.apk
adb shell am start -n tools.htk.spike/.MainActivity --ez start_vpn true

# 4. Chrome (debug build flag only because system trust is blocked on API 37)
adb shell 'echo "chrome --ignore-certificate-errors" > /data/local/tmp/chrome-command-line'
adb shell am start -a android.intent.action.VIEW -d https://example.org

# 5. inspect
python3 -c "import json;[print(json.loads(l)['url'], json.loads(l)['status']) for l in open('$TMPDIR/htk-android/capture.jsonl')]"
```

Stop the VPN with `adb shell am force-stop tools.htk.spike`; remove the Chrome flag with
`adb shell rm -f /data/local/tmp/chrome-command-line`.

## Verdict

**S2 passes** the gate "one real app's HTTPS traffic captured on a device" — proven with Chrome through a
`VpnService` proxy while the global proxy was disabled. The open risk is not interception, it is
**certificate trust on Android 14+**, which is now a Phase 5 design item with evidence behind it.
