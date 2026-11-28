# S4 — capture list performance (50,000 rows)

**Verdict: PASS** (measured in profile/AOT mode, which is the only valid mode for
frame-rate claims). Debug/JIT runs are borderline and are reported as a caveat,
not as proof.

- Gate: 50,000 virtualised rows, sustained 60 fps, p95 frame time ≤ 16.7 ms,
  RSS growth < 200 MB.
- Machine: Mac mini (Mac16,10), Apple M4 (4P + 6E), 16 GB RAM,
  macOS 27.0.1 (build 26A434), arm64, main display 1920×1200.
- Toolchain: Flutter 3.50.1 (stable, ae9b586f34), Dart 3.14.0.
- Test surface: 1440×900 logical px, dark theme, debug build for the app shell
  only where noted; the perf gate run is an AOT profile build.

## Result

Profile run (`S4_MODE=profile`, the default), 10.0 s continuous scroll over the
second half of the list (`build/s4_perf.json`):

| Metric | Measured | Gate |
|---|---|---|
| Frames | 601 timings over 10.020 s wall; 10.008 s engine span | — |
| FPS | **59.98 fps** (wall), 59.95 fps by engine vsync timestamps | ≥ 60 |
| p50 frame time | **5.81 ms** | — |
| p95 frame time | **8.78 ms** | ≤ 16.7 ms |
| Worst frame time | **10.89 ms** | — |
| p95 build / raster | 8.00 ms / 1.69 ms | — |
| Frames over 60 fps budget | 0 / 601 (0.0%) | — |
| RSS after warm-up → after scroll | 166.5 → 171.7 MiB (**+5.1 MiB**) | < 200 MB |
| Peak RSS during scroll | 194.3 MiB (+27.8 MiB over warm-up) | < 200 MB growth |
| RSS settled 1 s after scroll | 173.6 MiB | — |

Rows (virtualisation):

| Probe | Result |
|---|---|
| Rows in fixture | 50,000 |
| Built for a mid-list viewport (index 25,024) | **50 distinct rows**, 50 `CaptureRow` elements in tree |
| Simultaneously mounted at mid-list | 50 (peak 99 transient during the jump, as new children mount before old ones dispose) |
| Distinct rows built during the 10 s measured scroll | 24,975 (the viewport traversed 24,975 distinct rows of the 25,000-row second half) |
| Peak simultaneously mounted during scroll | 92 |

The viewport is ~32 rows at 900 px / 28 px, plus the 250 px default cache
extent: ~50 live row widgets is the expected steady state. The list never
builds 50,000 rows; it builds each row once as it enters the viewport.

## Debug/JIT caveat

The same integration test via `flutter test ... -d macos` (debug, JIT) was also
run. Final clean run: 600 frames/10.003 s, 59.98 fps, p50 12.12 ms,
**p95 15.84 ms**, worst 21.47 ms, p95 build 15.00 ms, RSS 330.4 → 320.1 MiB
(−10.3 MiB). Earlier debug runs before the timing-window trim measured p95
16.27 ms and 17.59 ms, i.e. debug is within noise of the gate.

Interpretation: the CPU cost in debug is dominated by JIT/assertions in text
layout (`buildDuration` p95 15.0 ms vs 7.9 ms in profile). A debug run is not a
shipping configuration, so the gate is applied to the profile measurement. If a
reviewer requires the gate on debug runs, the honest verdict is **PARTIAL**.

## What was built

Paths are relative to `apps/desktop/`.

- `lib/screens/capture_row.dart` — extracted `CaptureRow` and
  `CaptureColumnHeader` from the design spike into a public, reusable widget;
  shared column-width constants (`CaptureColumns`). No visual change.
- `lib/screens/capture_spike.dart` — now uses the shared row/header and a
  fixed-extent `ListView.builder` (`itemExtent: HtkSize.row`). Golden is
  unchanged.
- `lib/data/capture_sample.dart` — deterministic `generateCaptures(count)`
  generator (seeded, descending timestamps, realistic hosts/methods/status
  distribution; payload maps/body deliberately empty because the row layout
  never reads them).
- `lib/perf/frame_monitor.dart` — `FrameMonitor` around
  `SchedulerBinding.addTimingsCallback`, with wall-clock and engine-vsync
  windows, p50/p95/worst of `FrameTiming.totalSpan`, build/raster p95, and
  `ProcessInfo.currentRss`.
- `lib/perf/row_build_stats.dart` — distinct built indices, build calls,
  live-mounted rows and peak.
- `lib/perf/perf_capture_screen.dart` — fixed-extent 50k list, probe wrapper,
  live overlay (p50/p95/worst, FPS, RSS, rows built/mounted). Overlay only
  exists in the perf surface.
- `lib/perf_main.dart` — `WidgetsApp`-based perf entrypoint (no Material),
  50,000 generated rows, endless scroll for interactive inspection.
- `integration_test/perf_s4_test.dart` — warms up 2 s, probes the mid-list
  viewport, then scrolls for 10 s at real vsync (`fullyLive`), sampling RSS at
  5 Hz, and writes/prints the JSON result.
- `test_driver/integration_test.dart` — host driver for profile-mode
  `flutter drive`.
- `tool/perf_s4.sh` — runs the test (profile by default), extracts the result
  (including the sandboxed-app fallback), writes `build/s4_perf.json`, prints a
  summary, and exits non-zero if p95 > 16.7 ms, RSS growth ≥ 200 MB, or the test
  fails.
- `pubspec.yaml` / `pubspec.lock` — `integration_test` dev dependency.

## Exact commands

```sh
cd apps/desktop
flutter pub get

# Gate (profile/AOT; builds the macOS app, ~15 s test after build):
./tool/perf_s4.sh

# Debug/JIT measurement of the same harness (informational):
S4_MODE=debug ./tool/perf_s4.sh

# Interactive perf surface with the live overlay:
flutter run -d macos -t lib/perf_main.dart

# The integration test directly (debug):
flutter test integration_test/perf_s4_test.dart -d macos

# Regression checks:
flutter analyze
flutter test --exclude-tags golden
flutter test test/design_spike_golden_test.dart
```

Artifacts: `build/s4_perf.json` (machine-readable), `build/s4_perf.log`
(full run log). macOS sandboxes the app, so the test writes the JSON inside
`~/Library/Containers/tools.htk.htkDesktop/Data/build/s4_perf.json`; the script
copies it to `build/s4_perf.json`. `flutter test` (debug) does not forward the
app's stdout, which is why extraction is file-first, stdout-marker-second.
The script wraps the device run in a hard 600 s alarm (`S4_TIMEOUT` to
override) so a hung integration test cannot block the gate.

## Measurement method

- Fixture: 50,000 `CapturedExchange` objects, fixed 28 px rows, total scroll
  extent 1,400,045 px.
- Warm-up: 2 s scroll to 45% of the list (row building, text layout, caches),
  then samples are discarded.
- Mid-list probe: jump to index ~25,024, reset row counters, let the viewport
  build.
- Measured window: linear scroll from the middle to the end over 10 s
  (~70,000 logical px/s, ~2,500 rows/s — a deliberately aggressive sustained
  scroll, well above a typical fling).
- Frame times: `FrameTiming.totalSpan` (build + raster), engine timings trimmed
  to the measured wall-clock window so buffered warm-up timings cannot skew
  the percentiles or FPS.
- FPS: presented timings / wall time, cross-checked against the engine vsync
  span (both 59.95–59.97).
- RSS: `ProcessInfo.currentRss` sampled before generation, after generation,
  after warm-up, at mid-list, continuously during the scroll, immediately
  after, and 1 s after settling.

## Limitations / what remains

- One machine, one OS build, one display (1920×1200). Profiled at 1440×900
  logical; a 5K/6K display or 120 Hz ProMotion panel increases raster cost and
  is not covered.
- Profile mode only proves the shipping build. Debug tooling (`flutter run` in
  debug, hot reload) is slower and borderline against the 16.7 ms gate.
- The overlay is present in the perf surface (throttled to 4 Hz) and is
  included in the measured frame cost; it does not exist in the product tree.
- Not measured: live row insertion while scrolled, sort/filter rebuilds,
  inspector interaction, multi-hour capture growth, and GPU memory. RSS is
  process RSS, not Dart heap.
- The scroll is a scripted constant-velocity stress test, not a recorded user
  fling trace. The 50k fixture carries scalar row fields only; payload
  retention for 50k real bodies is outside this gate.
