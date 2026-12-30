# Third-party notices

HTK is licensed under AGPL-3.0-or-later. It also includes or depends on the
following third-party components. This file is a summary; always retain the
upstream license files and notices when redistributing binaries.

## Bundled assets and code

| Component | License | Location / notes |
| --- | --- | --- |
| **Inter / InterDisplay** fonts | SIL Open Font License 1.1 | `apps/desktop/assets/fonts/`, `apps/desktop-react/src/assets/fonts/`, `apps/mobile/assets/fonts/` — Copyright The Inter Project Authors |
| **JetBrains Mono** fonts | SIL Open Font License 1.1 | Same font directories — Copyright JetBrains s.r.o. |
| **Monaco Editor** (vendored Flutter assets) | MIT | `apps/desktop/assets/monaco/LICENSE`, `ThirdPartyNotices.txt` |
| **beUI / ui-components** motion primitives | MIT (per project README; verify upstream license on update) | Based on `beui.dev` / `starc007/ui-components`, adapted under `apps/desktop-react/src/components/motion/` |
| **h3** (temporary fork) | See `core/vendor/h3/LICENSE` | `core/vendor/h3/`, with changes documented in `PATCHES.md` |

## Direct dependencies

Licenses are provided by the upstream packages in `node_modules` /
`Cargo.lock` / pub caches. Major direct dependencies include:

- **Electron**, **React**, **React DOM**, **Mux/Motion**, **Tailwind CSS**,
  **Vite**, **TypeScript**, **Monaco Editor**, **TanStack Virtual**,
  **next-themes**, **lucide-react**, **clsx**, **tailwind-merge**,
  **@grpc/grpc-js**, **@grpc/proto-loader**, **yaml**, **uqr**
- Rust crates from `core/Cargo.lock` (including `tokio`, `hyper`, `tonic`,
  `prost`, `rustls`, `quinn`, `rusqlite`, `serde`, `clap`, `axum`)
- Flutter/Dart packages from `apps/desktop/pubspec.lock` and
  `apps/mobile/pubspec.lock`

Before distributing a release binary, generate a complete dependency license
report (for example with `npx license-checker --summary` in
`apps/desktop-react`, `cargo-about` for Rust, and Flutter's license tooling) and
include the full license texts required by those licenses in the installer or
application notices.

## No warranty

Third-party components are provided under their own licenses and without
warranty. This summary is not legal advice; maintainers should review license
obligations for their distribution.
