# htk-proto

Draft v1 of the client contract (ADR-0002), compiled to Rust types plus a tonic
client and server (`build.rs`). Consumed today by `htk daemon` and `htk tail`;
the desktop and mobile clients generate from the same file.

Rules:

- Bodies never inline. Use `BlobRef` + byte ranges (`GetBlobRange`).
- Additive-only within v1.x. Never reuse a field number; `reserved` on removal.
- Every client (Flutter desktop, Android, iOS, CLI, MCP) generates from this file.
- `buf breaking` runs in CI once the first released schema lands.
