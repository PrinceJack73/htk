# UI direction — "Obsidian & Signal"

**Status:** accepted for Phase 0. This document is binding for v1; deviations need a design review note.

## The problem with the obvious approach

Flutter's defaults are Material: rounded filled buttons, elevation shadows, ripple, 56 px app bars, generous padding, Roboto. A dev tool built from those parts reads as "a mobile app on the desktop" and immediately feels slower and less precise than the tools it competes with (Charles, Proxyman, Wireshark, Linear, Raycast).

HTK2 must feel like a **precision instrument**: dense, quiet, keyboard-first, fast. Closer to a terminal-adjacent IDE than to a settings app.

## Principles

1. **Data is the interface.** Chrome (toolbars, rails, headers) stays under 96 px combined. Content gets the pixels.
2. **One accent, used sparingly.** The accent means "live" or "selected" — never decoration. Method/status colours are semantic, not brand.
3. **Hairlines, not shadows.** 1 px borders at 8–12% opacity. No elevation, no Material shadows. Exactly one blur surface (the command palette) to create focus.
4. **Type does the hierarchy.** Two families, five sizes, tight tracking. No weight above 600 for UI text.
5. **Motion is feedback, not ornament.** 90–160 ms, `easeOutCubic`, opacity/position only. No bounce, no scale-in, no ripple.
6. **Every action is reachable without the mouse.** `⌘K` palette, single-key mode switches, `j/k` row navigation, `⌘F` scoped search.
7. **Instant or honest.** Anything over 120 ms shows a determinate state ("indexing 40%"), never a spinner.

## Palette

Dark is the default; light is a first-class theme, not an afterthought.
The appearance preference is System / Dark / Light, persisted in
`~/.htk/ui.json`; System follows the macOS appearance, the rail contrast
button flips dark/light instantly, and Settings exposes all three. The native
window chrome and the bundled Monaco editor follow the same choice.

| Token | Dark | Light | Use |
|---|---|---|---|
| `bg.canvas` | `#0A0B0D` | `#F7F8FA` | App background |
| `bg.surface` | `#111317` | `#FFFFFF` | Panels |
| `bg.raised` | `#171A20` | `#FFFFFF` | Selected row, hover |
| `bg.overlay` | `#1C2027` | `#FFFFFF` | Popovers, palette |
| `border.hairline` | `#24282F` | `#E4E7EC` | Dividers, panel edges |
| `border.strong` | `#333941` | `#C9CFD8` | Focused input |
| `text.primary` | `#E8EAED` | `#10131A` | Values, headings |
| `text.secondary` | `#9BA3AF` | `#5A6270` | Labels, metadata |
| `text.tertiary` | `#6B7280` | `#8A93A0` | Hints, timestamps |
| `signal` | `#C8F751` | `#4F7A00` | Live capture, selection, primary action |
| `signal.dim` | `#2A3312` | `#EDF6D8` | Signal background tint |
| `info` | `#6EA8FE` | `#2563EB` | Informational |
| `warn` | `#F5B65C` | `#B45309` | Throttled, retried |
| `danger` | `#F26D6D` | `#DC2626` | Errors, blocked |
| `method.get` | `#6EA8FE` | `#2563EB` | |
| `method.post` | `#C8F751` | `#4F7A00` | |
| `method.put` | `#F5B65C` | `#B45309` | |
| `method.delete` | `#F26D6D` | `#DC2626` | |
| `method.patch` | `#C4A5FF` | `#7C3AED` | |

Semantic colour is deliberately distinct from the brand accent so "live" never gets confused with "POST".

## Typography

| Role | Family | Size / line / tracking | Use |
|---|---|---|---|
| Display | Inter Display (or Inter) 600 | 22 / 28 / -0.4 | Empty states, onboarding headlines |
| UI | Inter 450–550 | 13 / 18 / -0.1 | Default control and body text |
| Label | Inter 500 | 11 / 14 / +0.4, uppercase | Column headers, section labels |
| Data | JetBrains Mono 450 | 12.5 / 16 / 0 | URLs, headers, bodies, numbers |
| Numeric | JetBrains Mono 500, `tabular-nums` | 12 / 14 | Timings, sizes, counts |

Body/URL text is **always monospace** — it is data, and alignment matters more than reading comfort. Never truncate a URL silently; fade the tail and reveal on hover/focus.

## Metrics

- Grid: 4 px. Spacing scale 4 / 8 / 12 / 16 / 24 / 32 / 48.
- Row height: 28 px compact, 32 px comfortable (user setting).
- Rail: 48 px. Command bar: 44 px. Status bar: 24 px.
- Panel radii: 8 px (panels), 6 px (controls), 999 px (chips only).
- Focus ring: 1 px `border.strong` + 2 px offset, never a glow.
- Minimum hit target 28×28; icon glyphs 16 px at 1.5 px stroke.

## Components (custom — never Material defaults)

| Component | Instead of | Notes |
|---|---|---|
| `HtkCommandBar` | `AppBar` | 44 px, inline global filter, capture toggle, live counter |
| `HtkIconRail` | `NavigationRail` | 48 px, tooltip on hover/focus, no labels |
| `HtkTooltip` | Material `Tooltip` | Overlay-anchored hint in the current palette, 350 ms hover delay (immediate on keyboard focus), optional shortcut chip; also the accessibility label for icon-only controls |
| `HtkSplit` | `Row` + manual | Draggable 1 px dividers, double-click to reset |
| `HtkDataGrid` | `DataTable` | Virtualized, resizable columns, sticky header |
| `MethodPill` | `Chip` | 3 px radius, 10 px mono uppercase, 8% tinted background |
| `StatusDot` | icons | 6 px dot + number, colour by class |
| `HtkTextField` | `TextField` decor | No underline, 1 px border, mono input |
| `HtkButton` | `ElevatedButton` | 28 px, text-only or 1 px outline; signal fill only for one primary action per view |
| `HtkPopover` | `Card`/`Dialog` | 1 px border, 12% backdrop blur, 120 ms fade |
| `HtkToast` | `SnackBar` | Bottom-left, 24 px above status bar, no action buttons |
| `Waterfall` | `LinearProgressIndicator` | Custom painter, 2 px bars, hover readout |

Rules: no `AppBar`, `Card`, `ElevatedButton`, `FloatingActionButton`, `Drawer`, `SnackBar`, `Chip`, default `TextField`, or ripple anywhere in the product. A CI lint (`custom_lint` rule in `ui_kit`) enforces the banned widget list from Phase 1.

## Motion

| Event | Duration | Curve |
|---|---|---|
| Hover / focus | 90 ms | easeOutCubic |
| Panel open / close | 140 ms | easeOutCubic |
| Command palette | 160 ms | easeOutCubic |
| Row insert (live) | 120 ms fade + 4 px slide | easeOutCubic |
| Theme switch | 200 ms | linear on colours only |

Respect `MediaQuery.disableAnimations`; never animate layout on capture-update paths.

## Sound & haptics

None. No startup sound, no capture blips. A debugging tool must be silent.

## Accessibility

- Contrast ≥ 4.5:1 for all text (accent on dark is 11:1).
- Every control is keyboard-focusable with a visible ring: 1 px `signal`, two
  pixels outside the control, never a glow and never confused with hover
  (`bg.raised`) or selection (`signal.dim`). Enter/Space activate the focused
  control; disabled controls are skipped by Tab.
- Icon-only controls keep a screen-reader name even though they have no label
  (the rail's tooltip is its semantic label). `HtkButton` exposes `button` +
  `enabled` + its label, `RailButton`/`HtkTab` add `selected`, and `HtkToggle`
  exposes `toggled`. Focus also shows the tooltip, so the hint is not
  mouse-only.
- The command palette (`⌘K` / `Ctrl+K`) is the keyboard directory of every real
  action, grouped and filterable, with shortcut chips where a shortcut exists.
- Shortcuts implemented in the live screen:

  | Keys | Action |
  |---|---|
  | `⌘K` / `Ctrl+K` | Open/close the command palette |
  | `⌘1` … `⌘7` | Capture, Rules, Paused, System, Devices, Settings, Import HAR |
  | `⌘F` | Focus capture search |
  | `↑` / `↓` | Previous / next capture row |
  | `j` / `k` | Previous / next capture row when the list owns focus |
  | `Tab` / `⇧Tab` | Move focus |
  | `↵` / `Space` | Activate the focused control |
  | `Esc` | Close palette/help/views, then clear search |
  | `?` | Shortcut reference overlay |

  `j`/`k`, `?` and the row keys never fire while a text field owns focus.
- Row announcements are throttled to avoid flooding.
- No colour-only meaning: method pills carry text, status carries a number.
- Text scaling up to 150% without clipping at the 28 px compact row (rows grow).

## References (what "good" looks like)

Linear (density + command palette), Raycast (focus, one accent), Proxyman (domain fit), Zed (typography + split panes), Warp (data-first blocks). None of them use stock platform UI; that is the point.

## Phase 0 acceptance

- Design tokens implemented in `apps/desktop/lib/design/tokens.dart`.
- One rendered screen (capture list + inspector) produced from real Flutter widgets, reviewed against this document.
- No Material component appears in the render.
