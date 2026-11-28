/// S4 performance entrypoint. Not part of the product surface.
///
/// Generates [perfRowCount] synthetic exchanges and shows the capture list with
/// a live frame-time / RSS overlay. Run on macOS with:
///
/// ```
/// flutter run -d macos -t lib/perf_main.dart
/// ```
///
/// The integration-test counterpart is `integration_test/perf_s4_test.dart`;
/// use `tool/perf_s4.sh` for the gated measurement.
library;

import 'package:flutter/widgets.dart';

import 'data/capture_sample.dart';
import 'design/tokens.dart';
import 'perf/frame_monitor.dart';
import 'perf/perf_capture_screen.dart';
import 'perf/row_build_stats.dart';

/// Rows generated for the S4 fixture.
const int perfRowCount = 50000;

void main() {
  runApp(PerfApp(exchanges: generateCaptures(perfRowCount), autoScroll: true));
}

/// Root for the perf surface. Mirrors the product root (a [WidgetsApp], never
/// `MaterialApp`) so the measured tree matches the product tree.
class PerfApp extends StatelessWidget {
  const PerfApp({
    super.key,
    required this.exchanges,
    this.monitor,
    this.rowStats,
    this.scrollController,
    this.showOverlay = true,
    this.autoScroll = false,
  });

  final List<CapturedExchange> exchanges;
  final FrameMonitor? monitor;
  final RowBuildStats? rowStats;
  final ScrollController? scrollController;
  final bool showOverlay;
  final bool autoScroll;

  @override
  Widget build(BuildContext context) {
    return WidgetsApp(
      title: 'HTK S4 perf',
      color: const Color(0xFF0A0B0D),
      debugShowCheckedModeBanner: false,
      builder: (context, child) {
        return HtkThemeScope(
          brightness: Brightness.dark,
          child: DefaultTextStyle(
            style: HtkType.body,
            child: PerfCaptureScreen(
              exchanges: exchanges,
              monitor: monitor,
              rowStats: rowStats,
              scrollController: scrollController,
              showOverlay: showOverlay,
              autoScroll: autoScroll,
            ),
          ),
        );
      },
    );
  }
}
