# ADR-0003 — SQLite + content-addressed blob store

**Status:** accepted · Phase 0 — implemented (`Store`)

## Context

Captures routinely reach hundreds of MB (large bodies, long sessions), and the UI must search, filter and reopen them instantly. The reference product keeps a lot of this in memory/JSON, which is why huge captures degrade.

## Decision

- **Metadata:** SQLite in WAL mode — one row per exchange, indexes on `host`, `method`, `status`, `started_at`, `duration_ms`. Full-text search via **FTS5** over URL + selected headers (never whole bodies by default).
- **Bodies:** content-addressed store on disk (`blobs/<sha256[0..2]>/<sha256>`), zstd-compressed, deduplicated by hash. Requests reference `blob_id`.
- **Retention:** per-session policy (size cap, TTL, "drop bodies over N MB"). Eviction deletes blobs only when refcount hits zero.
- **Migrations:** versioned SQL migrations, forward-only, run by the daemon at startup with a backup checkpoint.

Implemented in `core/crates/htk-core/src/store.rs`; bodies are capped at 1 MiB per exchange by default and
`Content-Encoding` is preserved (decoded at the UI/blob layer). The UI never loads a body it is not displaying; large bodies are `mmap`ed and rendered by line range.

## Consequences

- Sessions survive restarts and open in constant-ish time.
- Searching 1 M rows is a query, not a scan.
- Cost: schema migrations are a permanent maintenance surface.
- Cost: two storage locations to keep consistent on crash; mitigated by write-blob-then-commit-row ordering and a startup integrity check.
