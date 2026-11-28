# ADR-0004 — Flutter with a custom design system

**Status:** accepted · Phase 0

## Context

The UI must feel like a precision instrument, not a mobile app on the desktop, and one codebase must serve macOS, Windows, Linux, Android and iOS. Two axes were considered:

- **UI toolkit:** Flutter vs. web (React/Tauri) vs. native per platform.
- **Visual language:** Material defaults vs. a product-owned design system.

Web/Tauri would bring the best text-editor ecosystem, but cannot share the mobile companion codebase. Native per-platform is out of reach for a small team.

## Decision

1. **Flutter** for every client, with `flutter_adaptive_scaffold` and platform-conditional navigation (rail on desktop, bottom bar on mobile).
2. A **product-owned design system** in `packages/ui_kit`: custom tokens, typography (Inter + JetBrains Mono), custom primitives (`HtkCommandBar`, `HtkDataGrid`, `HtkSplit`, `MethodPill`, …). **Material widgets are banned** in product surfaces — `AppBar`, `Card`, `ElevatedButton`, `Chip`, `SnackBar`, `Drawer`, ripples.
3. Only `ThemeData` defaults for text/icon/scrollbar behaviour are used; everything visible is built from primitives.
4. The **one** exception: Monaco runs inside a `webview_flutter` pane for the editor, because Flutter has no equivalent. The seam is styled to match the design system.

Enforcement: a `custom_lint` rule in `ui_kit` flags banned widget constructors in `apps/*`; design review checks the golden screenshots in CI.

## Consequences

- One design language, one codebase, five targets.
- Distinctive UI is possible without fighting Material.
- Cost: every control is ours to build and maintain (est. 25–35 primitives).
- Cost: text editing and HTML preview rely on an embedded WebView; accessibility must be tested on desktop, where Flutter is weakest.
- Cost: the team must resist "just use a Material widget" on deadline pressure — the lint exists for that reason.

## Rejected alternatives

- **Material defaults with a theme:** fastest, and exactly the outcome we are trying to avoid.
- **Cupertino-only:** closer to native macOS, but unusable on Windows/Linux and just as stock-feeling.
- **React/Tauri:** better editor ergonomics, but forfeits the shared mobile codebase that motivated choosing Flutter.
