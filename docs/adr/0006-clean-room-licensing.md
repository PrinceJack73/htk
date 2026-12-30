# ADR-0006 — Clean-room implementation, AGPL boundary

**Status:** accepted · Phase 0
**Decision update:** the repository is released under
AGPL-3.0-or-later (see [`LICENSE`](../../LICENSE)), matching the Rust workspace
metadata in `core/Cargo.toml` and the desktop package metadata. The
clean-room provenance rules below remain in force for every contribution.

## Context

The reference product (HTTP Toolkit) is AGPL-3.0-or-later. Reading or reusing its source, bundled JS, or extracted application code would make HTK2 a derivative work and force AGPL on the whole product — including the mobile apps and any hosted service.

## Decision

- **No reference source code is read, copied, or adapted.** Behaviour is specified from: public documentation, published HAR/HTTP standards, the public UI (black-box observation), and hand-written fixtures.
- Fixtures live in `core/tests/fixtures/har/` and are authored from the HTTP RFCs (9110/9112/9113/9114, 6455) plus observed behaviour of *servers and browsers*, not of the reference app's code.
- The artifact review performed in Phase 0 was **static and behavioural only** (file layout, versions, feature presence). No code was extracted into this repository; extracted temp files were deleted.
- Any contribution that appears to originate from the reference implementation is rejected in review; contributors confirm provenance in the PR template.
- The project is licensed under AGPL-3.0-or-later; see the decision update above.

## Consequences

- Contributors and maintainers must preserve the clean-room provenance record.
- Some behaviours may be approximated rather than cloned.
- The explicit provenance process (PR checkbox + review) must be enforced.
- Before any public release, maintainers should complete their own legal and
  trademark review; this ADR records project policy, not legal advice.
