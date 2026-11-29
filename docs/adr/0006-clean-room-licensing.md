# ADR-0006 — Clean-room implementation, AGPL boundary

**Status:** accepted (pending legal review) · Phase 0
**Decision update (v0.2.0):** the repository now ships under
AGPL-3.0-or-later (see [`LICENSE`](../../LICENSE)), matching the Rust
workspace metadata in `core/Cargo.toml`. The clean-room provenance rules and
the pre-release legal review below are unchanged.

## Context

The reference product (HTTP Toolkit) is AGPL-3.0-or-later. Reading or reusing its source, bundled JS, or extracted application code would make HTK2 a derivative work and force AGPL on the whole product — including the mobile apps and any hosted service.

## Decision

- **No reference source code is read, copied, or adapted.** Behaviour is specified from: public documentation, published HAR/HTTP standards, the public UI (black-box observation), and hand-written fixtures.
- Fixtures live in `core/tests/fixtures/har/` and are authored from the HTTP RFCs (9110/9112/9113/9114, 6455) plus observed behaviour of *servers and browsers*, not of the reference app's code.
- The artifact review performed in Phase 0 was **static and behavioural only** (file layout, versions, feature presence). No code was extracted into this repository; extracted temp files were deleted.
- Any contribution that appears to originate from the reference implementation is rejected in review; contributors confirm provenance in the PR template.
- License for HTK2 is decided separately (proprietary or AGPL) once the business model is settled; the clean-room posture keeps both options open. *(Resolved for v0.2.0: AGPL-3.0-or-later — see the decision update above.)*

## Consequences

- Freedom to choose the license later.
- Cost: slower feature discovery; some behaviours will be approximated rather than cloned.
- Cost: an explicit provenance process (PR checkbox + review) that must actually be enforced.
- Legal review is a Phase 0 exit gate, not a formality.
