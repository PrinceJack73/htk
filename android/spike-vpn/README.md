# spike-vpn — Android S2 spike

Minimal Android app proving `VpnService.setHttpProxy` routing into the HTK core.
Built without Gradle (`aapt2` + `javac` + `d8` + `apksigner`) so the spike has no
AGP/build-tooling surface.

## Build

```sh
./build.sh [path/to/ca.pem]          # defaults to $TMPDIR/htk-android/ca/ca.pem
adb install -r build/htk-spike.apk
adb shell am start -n tools.htk.spike/.MainActivity --ez start_vpn true
```

The app bundles the CA as `res/raw/htk_ca.pem` and trusts it via
`res/xml/network_security_config.xml`, so its own HTTPS requests work without a
system-wide install.

## What it does

- `MainActivity` requests VPN consent, starts the service, and can fetch
  `https://example.com` to prove app-level CA trust.
- `HtkVpnService` establishes a proxy-only VPN: one address, **no IPv4 routes**,
  and `setHttpProxy("10.0.2.2", 8081)` pointing at the host-side core. Traffic
  that is not proxied stays on the underlying network.

## Known limits

- Proxy runs on the host. Phase 5 moves it into this process (Rust `cdylib` + JNI).
- No foreground notification yet; targetSdk 34+ requires a foreground service
  type (`specialUse`) before `startForeground`.
- Certificate trust: see `docs/phase-0/s2-android-report.md` — Android 14+ reads
  CAs from the Conscrypt APEX, not `/system/etc/security/cacerts`.
