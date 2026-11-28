# htk-proto

Draft v1 of the client contract (ADR-0002). **Nothing consumes this yet** — it
is frozen after spikes S1 and S4 so the desktop UI and the daemon are built
against the same shape.

Rules:

- Bodies never inline. Use `BlobRef` + byte ranges (`GetBlobRange`).
- Additive-only within v1.x. Never reuse a field number; `reserved` on removal.
- Every client (Flutter desktop, Android, iOS, CLI, MCP) generates from this file.
- `buf breaking` runs in CI once the first released schema lands.
