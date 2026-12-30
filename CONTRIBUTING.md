# Contributing to HTK

Thanks for helping improve HTK. Please read this guide and the
[security model](docs/security-model.md) before opening a pull request.

## Prerequisites

- **Rust:** stable toolchain and Cargo (see `core/Cargo.toml`)
- **Node.js:** 22+ and npm (for `apps/desktop-react`)
- **Flutter:** stable channel (for `apps/desktop` and `apps/mobile`)
- Platform build tools for macOS/Windows/Linux packaging you test

## Development setup

### Rust core and daemon

```sh
cd core
cargo test
cargo run -p htk-cli -- --help
```

### React + Electron desktop app

```sh
cd apps/desktop-react
npm ci
npm run typecheck
npm test
npm run build
npm run dev
```

Packaging requires the host daemon binary first:

```sh
cargo build --release --manifest-path core/Cargo.toml \
  --target aarch64-apple-darwin -p htk-cli
cd apps/desktop-react
npm run package:mac
```

### Flutter desktop / mobile

```sh
cd apps/desktop && flutter pub get && flutter analyze && flutter test
cd apps/mobile && flutter pub get && flutter analyze && flutter test
```

## Pull requests

- Keep changes focused and include tests for bug fixes and new behavior.
- Run the relevant checks before submitting:
  - Rust: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`,
    `cargo test` (from `core`)
  - React: `npm run typecheck`, `npm test`, `npm run build` (from
    `apps/desktop-react`)
  - Flutter: `flutter analyze`, `flutter test --exclude-tags golden` (from the
    relevant Flutter app)
- Do not commit secrets, API keys, CA private keys, captured traffic, local
  `.env` files or signing certificates. Use synthetic test fixtures.
- Update documentation when user-visible behavior, configuration or packaging
  changes.
- Follow the existing code style and keep unrelated refactors out of the PR.

## Provenance and licensing

HTK is released under **AGPL-3.0-or-later**. By contributing you agree that your
contribution may be distributed under that license.

HTK follows a clean-room provenance policy (see
[`docs/adr/0006-clean-room-licensing.md`](docs/adr/0006-clean-room-licensing.md)).
Do not copy source code, bundled JavaScript or extracted application code from
other HTTP debugging tools or proprietary implementations. Confirm this in the
pull request template.

## Security issues

Do not report vulnerabilities in public issues. Follow
[`SECURITY.md`](SECURITY.md).

## Community

By participating you agree to follow [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
