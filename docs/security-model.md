# Security model

HTK is a local debugging proxy that can inspect and modify HTTP(S) traffic. It
is a powerful tool, and some features intentionally cross trust boundaries.
This document describes the defaults and the risks to consider before enabling
optional features.

## Local data and defaults

- **CA material:** the generated MITM certificate authority lives in
  `~/.htk/ca`. Anyone with that key can intercept traffic from clients that
  trust the CA. Protect the directory and remove the CA from client trust stores
  when you no longer need it.
- **Captured traffic:** sessions, headers, bodies and blob content live locally
  under `~/.htk/store` (plus any capture files you explicitly export). Treat
  them as sensitive; they can contain credentials and personal data.
- **Daemon control:** the local daemon uses a bearer token in
  `~/.htk/daemon-token` and a local socket `~/.htk/htk.sock` (mode `0600`). Do
  not expose the gRPC control port to untrusted networks.
- **Secret redaction:** sensitive headers (`authorization`, `cookie`,
  `set-cookie`, API keys) are redacted by default. Setting
  `HTK_CAPTURE_SECRETS=1` captures them verbatim; only do this locally when you
  understand the risk.
- **Replay:** replays go directly to the stored origin URL (or your edited URL)
  and bypass the proxy. Editing URLs or headers can send credentials to a
  different host; review the replay editor before sending.

## Network and opt-in features

- **AI/MCP access:** disabled by default. Enabling it grants local AI clients
  scoped access to collections/traffic according to the configured host lists.
  Keep production hosts out of allowed host lists unless you intend to expose
  them.
- **Team sharing/relay:** disabled by default. Encrypted team bundles use a
  passphrase that stays on your machine. Optional shared notes/team comments
  are sent as **plain JSON** to the configured relay over HTTPS; do not put
  secrets in shared notes.
- **AI assist:** disabled by default. When enabled, the configured provider URL
  receives a redacted explanation after a preview and explicit send.
- **Plugins and JavaScript scripts:** sandboxing (including process-level
  sandbox helpers when available) is best-effort and **not a security boundary**
  for untrusted code. Only run plugins and scripts you trust. Requestly npm
  package installation requires explicit consent and runs package lifecycle
  tooling through npm.
- **Breakpoints and rules:** can edit requests/responses in flight and may
  expose captured data in the UI. Review rules before enabling them on shared
  machines.
- **HTTP/3 direct endpoint:** the optional QUIC listener is a direct endpoint,
  not a system-proxy path. Bind it to localhost unless you intentionally need
  remote access.
- **Remote device pairing:** requires an explicit pairing flow and pinned TLS.
  Do not share pairing links or device tokens.

## Accounts, telemetry and updates

- HTK does not include telemetry or analytics.
- No auto-update mechanism is configured in this repository. Releases are
  distributed manually; verify checksums and signatures from a trusted source.
- Integrations you configure (AI providers, self-hosted relays, npm registry,
  etc.) may receive network requests or data according to their own policies.

## Reporting a vulnerability

Please follow [`SECURITY.md`](../SECURITY.md). Do not include live credentials,
production capture data or CA private keys in a public issue.
