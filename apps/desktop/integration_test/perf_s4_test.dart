/// S4 gate: 50,000 capture rows at 60 fps sustained, with bounded RSS growth.
///
/// Runs the real perf surface on macOS, scrolls it for ~10 s at real vsync,
/// collects engine [FrameTiming]s plus process RSS, and emits a machine-readable
/// result. `tool/perf_s4.sh` runs this test, parses the result and applies the
/// gate (p95 frame time <= 16.7 ms, RSS growth < 200 MB).
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/perf/frame_monitor.dart';
import 'package:htk_desktop/perf/row_build_stats.dart';
import 'package:htk_desktop/perf_main.dart';
import 'package:htk_desktop/screens/capture_row.dart';

const int _rowCount = 50000;
const Duration _warmup = Duration(seconds: 2);
const Duration _measureWindow = Duration(seconds: 10);
const int _rssLimitBytes = 200 * 1024 * 1024;

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  // Draw every frame the framework schedules, at real vsync, while the test
  // awaits wall-clock time. Without this the binding only draws pumped frames
  // and no sustained animation is measured.
  binding.framePolicy = LiveTestWidgetsFlutterBindingFramePolicy.fullyLive;

  testWidgets('S4: 50k capture rows hold the 60 fps budget while scrolling', (
    tester,
  ) async {
    await binding.setSurfaceSize(const Size(1440, 900));
    addTearDown(() => binding.setSurfaceSize(null));

    final startedAt = DateTime.now().toUtc();
    final rssAtLaunch = currentRssBytes();

    final exchanges = generateCaptures(_rowCount);
    final rssAfterGenerate = currentRssBytes();

    final monitor = FrameMonitor();
    final rowStats = RowBuildStats();
    final controller = ScrollController();
    addTearDown(() {
      monitor.dispose();
      controller.dispose();
    });

    await tester.pumpWidget(
      PerfApp(
        exchanges: exchanges,
        monitor: monitor,
        rowStats: rowStats,
        scrollController: controller,
      ),
    );
    await _wait(const Duration(milliseconds: 600));

    final maxExtent = _maxScrollExtent(controller);
    final totalExtent = maxExtent + 900;

    // Warm-up: exercise row building and text layout, then discard the samples.
    await controller.animateTo(
      maxExtent * 0.45,
      duration: _warmup,
      curve: Curves.linear,
    );
    await _wait(const Duration(milliseconds: 300));
    final rssAfterWarmup = currentRssBytes();

    // Virtualisation probe: reset, jump to the exact middle, and see what the
    // lazy list builds for one mid-list viewport.
    rowStats.reset();
    controller.jumpTo(maxExtent * 0.5);
    await _wait(const Duration(milliseconds: 500));
    final rowsAtMiddle = rowStats.toJson(_rowCount)
      ..['capture_row_elements_in_tree'] = find
          .byType(CaptureRow, skipOffstage: false)
          .evaluate()
          .length;
    final rssAtMiddle = currentRssBytes();

    // Measured window: continuous scroll through the second half of the list.
    rowStats.reset();
    var peakRss = rssAfterWarmup;
    final sampler = Timer.periodic(const Duration(milliseconds: 200), (_) {
      final sample = currentRssBytes();
      if (sample > peakRss) peakRss = sample;
    });
    monitor.start();
    await controller.animateTo(
      maxExtent,
      duration: _measureWindow,
      curve: Curves.linear,
    );
    monitor.stop();
    sampler.cancel();
    // Let queued engine timings arrive before snapshotting.
    await _wait(const Duration(milliseconds: 400));
    final rowsDuringScroll = rowStats.toJson(_rowCount);
    final rssAfterScroll = currentRssBytes();

    // Secondary observation: RSS once the list is idle and the frame loop has
    // quiesced enough for the allocator to settle.
    await _wait(const Duration(seconds: 1));
    final rssSettled = currentRssBytes();

    final report = monitor.report();
    final growthBytes = rssAfterScroll - rssAfterWarmup;
    final framePass = report.meetsFrameGate;
    final rssPass = growthBytes < _rssLimitBytes;
    final verdict = framePass && rssPass
        ? 'PASS'
        : (framePass || rssPass)
        ? 'PARTIAL'
        : 'FAIL';

    final result = <String, Object?>{
      'spike': 'S4',
      'generated_at': startedAt.toIso8601String(),
      'finished_at': DateTime.now().toUtc().toIso8601String(),
      'host': <String, Object?>{
        'os': Platform.operatingSystemVersion,
        'dart': Platform.version,
        'local_time': DateTime.now().timeZoneName,
      },
      'run': <String, Object?>{
        'command': kDebugMode
            ? 'flutter test integration_test/perf_s4_test.dart -d macos'
            : 'flutter drive --driver=test_driver/integration_test.dart '
                  '--target=integration_test/perf_s4_test.dart -d macos --profile',
        'debug_mode': kDebugMode,
        'frame_policy': 'fullyLive',
        'surface_logical_px': <String, Object?>{'width': 1440, 'height': 900},
      },
      'fixture': <String, Object?>{
        'rows': _rowCount,
        'row_height_px': 28.0,
        'scroll_extent_px': _round(totalExtent, 1),
        'warmup_seconds': _warmup.inMilliseconds / 1000,
        'measured_seconds': _measureWindow.inMilliseconds / 1000,
      },
      'frames': report.toJson(),
      'rss': <String, Object?>{
        'at_launch_bytes': rssAtLaunch,
        'after_generate_bytes': rssAfterGenerate,
        'after_warmup_bytes': rssAfterWarmup,
        'at_middle_bytes': rssAtMiddle,
        'after_scroll_bytes': rssAfterScroll,
        'peak_during_scroll_bytes': peakRss,
        'settled_after_scroll_bytes': rssSettled,
        'generation_growth_bytes': rssAfterGenerate - rssAtLaunch,
        'growth_bytes': growthBytes,
        'growth_mb': _round(growthBytes / (1024 * 1024), 2),
        'peak_growth_over_warmup_bytes': peakRss - rssAfterWarmup,
        'limit_bytes': _rssLimitBytes,
        'limit_mb': 200,
      },
      'rows_at_middle': rowsAtMiddle,
      'rows_during_scroll': rowsDuringScroll,
      'gate': <String, Object?>{
        'p95_budget_ms': _round(frameBudget60Ms, 3),
        'p95_pass': framePass,
        'rss_limit_bytes': _rssLimitBytes,
        'rss_pass': rssPass,
        'verdict': verdict,
      },
    };

    final json = JsonEncoder.withIndent('  ').convert(result);
    final savedPath = _persist(json);
    if (savedPath != null) {
      stdout.writeln('S4_PERF_JSON_PATH=$savedPath');
    }
    stdout.writeln('S4_PERF_JSON_BEGIN');
    stdout.writeln(jsonEncode(result));
    stdout.writeln('S4_PERF_JSON_END');
    stdout.writeln(
      'S4 summary: ${report.frameCount} frames, '
      'p50 ${report.p50TotalMs.toStringAsFixed(2)} ms, '
      'p95 ${report.p95TotalMs.toStringAsFixed(2)} ms, '
      'worst ${report.worstTotalMs.toStringAsFixed(2)} ms, '
      '${report.fps.toStringAsFixed(1)} fps, '
      'RSS ${rssAfterWarmup ~/ (1024 * 1024)} -> ${rssAfterScroll ~/ (1024 * 1024)} MB '
      '(+${(growthBytes / (1024 * 1024)).toStringAsFixed(1)} MB), '
      'rows built at middle ${rowsAtMiddle['unique_rows_built']} '
      '(mounted ${rowsAtMiddle['mounted_rows']}), verdict $verdict',
    );

    // Sanity only: the gate itself is enforced by tool/perf_s4.sh so a failing
    // perf run still produces a result file and a readable summary.
    expect(
      report.frameCount,
      greaterThan(100),
      reason: 'too few frames captured',
    );
    expect(rowsAtMiddle['unique_rows_built'] as int, lessThan(_rowCount));
  });
}

Future<void> _wait(Duration duration) => Future<void>.delayed(duration);

double _maxScrollExtent(ScrollController controller) {
  if (controller.positions.isEmpty) return 0;
  final position = controller.position;
  return position.hasContentDimensions ? position.maxScrollExtent : 0;
}

String? _persist(String json) {
  final candidates = <File>[
    if (Platform.environment['S4_PERF_OUTPUT'] case final String path)
      File(path),
    File('build/s4_perf.json'),
    File('${Directory.systemTemp.path}/s4_perf.json'),
  ];
  for (final file in candidates) {
    try {
      file.parent.createSync(recursive: true);
      file.writeAsStringSync(json);
      return file.path;
    } on FileSystemException {
      continue;
    }
  }
  return null;
}

double _round(double value, int digits) =>
    double.parse(value.toStringAsFixed(digits));
