# ADR-0005 — rustls-only TLS, boring behind a flag

**Status:** accepted · Phase 0

## Context

The core must build for macOS (arm64/x64), Windows (x64), Linux (x64), Android (arm64/armv7/x64) and iOS (arm64 + simulator). It also needs to terminate TLS with per-host leaf certificates, act as a TLS client to origins, and — for some targets — imitate a browser's TLS fingerprint.

Cross-compiling OpenSSL for six targets (plus NDK quirks and iOS bitcode rules) is the single most common way Rust mobile projects stall.

## Decision

- **`rustls`** for all TLS: MITM termination and origin connections. No OpenSSL, no `native-tls`, anywhere in the dependency tree (CI enforces via `cargo deny`).
- **`rcgen`** for the CA and per-host leaf certificates; ECDSA P-256 keys, 397-day leaf validity, cached per-host and rotated on demand.
- **`webpki-roots`** for origin trust by default, with an opt-in "use system trust store" mode on desktop.
- **Fingerprint impersonation** (JA3/JA4) is a separate, feature-gated module using **`boring`**, desktop-only in v1, and never enabled on mobile by default.
- **`quinn`** (rustls-based) for HTTP/3, deferred to v1.1.
- Cipher/version policy is explicit and tested: TLS 1.2 + 1.3, ALPN `h2`/`http/1.1`, no renegotiation.

## Consequences

- One TLS stack everywhere; mobile cross-compiles stay boring.
- Predictable certificate behaviour and a small attack surface.
- Cost: rustls does not do everything OpenSSL does; some exotic origins (legacy ciphers, client-cert edge cases) may need fallbacks documented in the compatibility matrix.
- Cost: `boring` is a second, heavier TLS build for desktop impersonation — isolated behind a Cargo feature so mobile builds never see it.
