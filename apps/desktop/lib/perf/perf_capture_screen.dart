/// S4 performance surface: a virtualised 50,000-row capture list with a live
/// frame-time / RSS readout.
///
/// Deliberately outside the product navigation tree: it is only mounted by
/// `lib/perf_main.dart` and the S4 integration test. It reuses the exact
/// [CaptureRow] layout and [CaptureColumnHeader] from the design spike so the
/// measured cost is the real row cost.
library;

import 'dart:async';

import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

import '../data/capture_sample.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../screens/capture_row.dart';
import 'frame_monitor.dart';
import 'row_build_stats.dart';

class PerfCaptureScreen extends StatefulWidget {
  const PerfCaptureScreen({
    super.key,
    required this.exchanges,
    this.monitor,
    this.rowStats,
    this.scrollController,
    this.showOverlay = true,
    this.autoScroll = false,
  });

  final List<CapturedExchange> exchanges;

  /// Injected by the integration test. When null the screen owns and starts one.
  final FrameMonitor? monitor;

  /// Injected by the integration test. When null the screen owns one.
  final RowBuildStats? rowStats;

  final ScrollController? scrollController;
  final bool showOverlay;

  /// Endless top-to-bottom scroll for the interactive perf entrypoint.
  final bool autoScroll;

  @override
  State<PerfCaptureScreen> createState() => _PerfCaptureScreenState();
}

class _PerfCaptureScreenState extends State<PerfCaptureScreen> {
  late final FrameMonitor _monitor = widget.monitor ?? FrameMonitor();
  late final bool _ownsMonitor = widget.monitor == null;
  late final RowBuildStats _rowStats = widget.rowStats ?? RowBuildStats();
  late final ScrollController _controller =
      widget.scrollController ?? ScrollController();
  late final bool _ownsController = widget.scrollController == null;
  bool _autoScrollEnabled = false;

  @override
  void initState() {
    super.initState();
    if (_ownsMonitor) _monitor.start();
    if (widget.autoScroll) {
      _autoScrollEnabled = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _runAutoScroll());
    }
  }

  @override
  void dispose() {
    _autoScrollEnabled = false;
    if (_ownsMonitor) _monitor.dispose();
    if (_ownsController) _controller.dispose();
    super.dispose();
  }

  Future<void> _runAutoScroll() async {
    await Future<void>.delayed(const Duration(milliseconds: 400));
    while (mounted && _autoScrollEnabled) {
      final position = _controller.positions.isEmpty
          ? null
          : _controller.position;
      if (position == null ||
          !position.hasContentDimensions ||
          position.maxScrollExtent <= 0) {
        await Future<void>.delayed(const Duration(milliseconds: 100));
        continue;
      }
      try {
        await _controller.animateTo(
          position.maxScrollExtent,
          duration: const Duration(seconds: 8),
          curve: Curves.linear,
        );
        if (!mounted || !_autoScrollEnabled) return;
        await _controller.animateTo(
          0,
          duration: const Duration(seconds: 8),
          curve: Curves.linear,
        );
      } catch (_) {
        // Controller detached or disposed while animating: nothing to drive.
        return;
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ColoredBox(
      color: c.canvas,
      child: Column(
        children: [
          _PerfCommandBar(totalRows: widget.exchanges.length),
          const Hairline(),
          Expanded(
            child: Stack(
              children: [
                ListView.builder(
                  controller: _controller,
                  padding: EdgeInsets.zero,
                  // Fixed extent: only visible rows (+ cache) are built.
                  itemExtent: HtkSize.row,
                  itemCount: widget.exchanges.length,
                  itemBuilder: (context, index) {
                    _rowStats.recordBuild(index);
                    return _ProbedCaptureRow(
                      stats: _rowStats,
                      index: index,
                      exchange: widget.exchanges[index],
                      selected: index == 0,
                    );
                  },
                ),
                if (widget.showOverlay)
                  Positioned(
                    right: HtkSpace.x3,
                    bottom: HtkSpace.x3,
                    child: PerfOverlay(
                      monitor: _monitor,
                      rowStats: _rowStats,
                      totalRows: widget.exchanges.length,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Counts mounts so the overlay can report live row-widget counts.
class _ProbedCaptureRow extends StatefulWidget {
  const _ProbedCaptureRow({
    required this.stats,
    required this.index,
    required this.exchange,
    required this.selected,
  });

  final RowBuildStats stats;
  final int index;
  final CapturedExchange exchange;
  final bool selected;

  @override
  State<_ProbedCaptureRow> createState() => _ProbedCaptureRowState();
}

class _ProbedCaptureRowState extends State<_ProbedCaptureRow> {
  @override
  void initState() {
    super.initState();
    widget.stats.recordMount(widget.index);
  }

  @override
  void didUpdateWidget(covariant _ProbedCaptureRow oldWidget) {
    super.didUpdateWidget(oldWidget);
    // Sliver elements can be reused for a different index on a jump.
    if (oldWidget.index != widget.index) {
      widget.stats.recordUnmount(oldWidget.index);
      widget.stats.recordMount(widget.index);
    }
  }

  @override
  void dispose() {
    widget.stats.recordUnmount(widget.index);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return CaptureRow(exchange: widget.exchange, selected: widget.selected);
  }
}

class _PerfCommandBar extends StatelessWidget {
  const _PerfCommandBar({required this.totalRows});

  final int totalRows;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: HtkSize.commandBar,
      color: c.surface,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          StatusDot(color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text('S4 PERF', style: HtkType.label.copyWith(color: c.signal)),
          const SizedBox(width: HtkSpace.x3),
          Text(
            '$totalRows rows · ${HtkSize.row.toInt()} px fixed extent',
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
          const Spacer(),
          Text(
            'engine timings · debug build',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
        ],
      ),
    );
  }
}

/// Live p50/p95/worst frame time, FPS, RSS and virtualisation counters.
class PerfOverlay extends StatefulWidget {
  const PerfOverlay({
    super.key,
    required this.monitor,
    required this.rowStats,
    required this.totalRows,
  });

  final FrameMonitor monitor;
  final RowBuildStats rowStats;
  final int totalRows;

  @override
  State<PerfOverlay> createState() => _PerfOverlayState();
}

class _PerfOverlayState extends State<PerfOverlay> {
  DateTime _lastRefresh = DateTime.fromMillisecondsSinceEpoch(0);

  @override
  void initState() {
    super.initState();
    SchedulerBinding.instance.addTimingsCallback(_onTimings);
  }

  @override
  void dispose() {
    SchedulerBinding.instance.removeTimingsCallback(_onTimings);
    super.dispose();
  }

  void _onTimings(List<FrameTiming> timings) {
    final now = DateTime.now();
    if (now.difference(_lastRefresh) < const Duration(milliseconds: 250)) {
      return;
    }
    _lastRefresh = now;
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final report = widget.monitor.report();
    final hasFrames = report.frameCount > 0;
    final frameColor = !hasFrames
        ? c.textTertiary
        : report.meetsFrameGate
        ? c.signal
        : c.danger;
    final stats = widget.rowStats;
    final rssMb = currentRssBytes() / (1024 * 1024);

    String ms(double value) =>
        hasFrames ? '${value.toStringAsFixed(1)} ms' : '—';

    return IgnorePointer(
      child: Container(
        width: 224,
        padding: const EdgeInsets.fromLTRB(
          HtkSpace.x3,
          HtkSpace.x2,
          HtkSpace.x3,
          HtkSpace.x3,
        ),
        decoration: BoxDecoration(
          color: c.overlay,
          borderRadius: const BorderRadius.all(HtkRadius.panel),
          border: Border.all(color: c.hairline),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                StatusDot(color: hasFrames ? c.signal : c.textTertiary),
                const SizedBox(width: 6),
                Text(
                  'S4 PERF',
                  style: HtkType.label.copyWith(color: c.textPrimary),
                ),
                const Spacer(),
                Text(
                  hasFrames ? 'LIVE' : 'IDLE',
                  style: HtkType.numeric.copyWith(
                    color: hasFrames ? c.signal : c.textTertiary,
                    fontSize: 10,
                  ),
                ),
              ],
            ),
            const SizedBox(height: HtkSpace.x2),
            _MetricRow(
              label: 'p50 frame',
              value: ms(report.p50TotalMs),
              color: frameColor,
            ),
            _MetricRow(
              label: 'p95 frame',
              value: ms(report.p95TotalMs),
              color: frameColor,
            ),
            _MetricRow(
              label: 'worst',
              value: ms(report.worstTotalMs),
              color: c.textSecondary,
            ),
            _MetricRow(
              label: 'fps',
              value: hasFrames ? report.fps.toStringAsFixed(1) : '—',
              color: frameColor,
            ),
            _MetricRow(
              label: 'rss',
              value: '${rssMb.toStringAsFixed(0)} MB',
              color: c.textSecondary,
            ),
            const SizedBox(height: HtkSpace.x1),
            const Hairline(),
            const SizedBox(height: HtkSpace.x1),
            _MetricRow(
              label: 'rows built',
              value: '${stats.uniqueRowsBuilt} / ${widget.totalRows}',
              color: c.textSecondary,
            ),
            _MetricRow(
              label: 'mounted',
              value: '${stats.mountedRows} (peak ${stats.peakMountedRows})',
              color: c.textSecondary,
            ),
          ],
        ),
      ),
    );
  }
}

class _MetricRow extends StatelessWidget {
  const _MetricRow({
    required this.label,
    required this.value,
    required this.color,
  });

  final String label;
  final String value;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 1),
      child: Row(
        children: [
          SizedBox(width: 82, child: HtkLabel(label)),
          Expanded(
            child: Text(
              value,
              textAlign: TextAlign.right,
              maxLines: 1,
              softWrap: false,
              style: HtkType.numeric.copyWith(color: color),
            ),
          ),
        ],
      ),
    );
  }
}
