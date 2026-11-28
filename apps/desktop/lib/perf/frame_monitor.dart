/// Frame-timing and memory instrumentation for the S4 capture-list spike.
///
/// This lives outside the product surface and is only imported by the perf
/// entrypoint and the integration test.
library;

import 'dart:io';
import 'dart:ui' show FramePhase;

import 'package:flutter/scheduler.dart';

/// Current resident set size of this process, in bytes.
///
/// On macOS this is the task's physical footprint as reported by the kernel,
/// which is the number Activity Monitor calls "Memory".
int currentRssBytes() => ProcessInfo.currentRss;

/// Frame budget for 60 fps, in milliseconds.
const double frameBudget60Ms = 1000 / 60;

/// Collects [FrameTiming]s emitted by the engine and summarises them.
///
/// The engine delivers timings in batches, so [frames] is only as fresh as the
/// last callback. [report] snapshots whatever has arrived.
class FrameMonitor {
  final List<FrameTiming> _timings = <FrameTiming>[];
  final Stopwatch _clock = Stopwatch();
  bool _listening = false;

  /// Number of raw frame timings received since the last [reset].
  int get frameCount => _timings.length;

  /// Wall-clock time spent recording, excluding time before [start] and after
  /// [stop].
  Duration get elapsed => _clock.elapsed;

  bool get isRunning => _clock.isRunning;

  /// Clears all samples, starts the wall clock and subscribes to the engine.
  void start() {
    _timings.clear();
    _clock
      ..reset()
      ..start();
    if (!_listening) {
      SchedulerBinding.instance.addTimingsCallback(_onTimings);
      _listening = true;
    }
  }

  /// Stops the wall clock but keeps the subscription so [report] is stable.
  void stop() {
    _clock.stop();
  }

  /// Clears samples and restarts timing without touching the subscription.
  void reset() {
    _timings.clear();
    _clock
      ..reset()
      ..start();
  }

  /// Detaches from the engine. Call from `dispose`.
  void dispose() {
    if (_listening) {
      SchedulerBinding.instance.removeTimingsCallback(_onTimings);
      _listening = false;
    }
    _clock.stop();
  }

  void _onTimings(List<FrameTiming> timings) {
    _timings.addAll(timings);
  }

  /// Snapshot of the samples collected so far.
  FrameReport report() => FrameReport.fromTimings(_timings, _clock.elapsed);
}

/// Immutable summary of a measurement window.
class FrameReport {
  const FrameReport({
    required this.frameCount,
    required this.elapsed,
    required this.engineSpan,
    required this.p50TotalMs,
    required this.p95TotalMs,
    required this.worstTotalMs,
    required this.p95BuildMs,
    required this.p95RasterMs,
    required this.overBudgetFrames,
  });

  factory FrameReport.fromTimings(List<FrameTiming> timings, Duration elapsed) {
    if (timings.isEmpty) {
      return FrameReport(
        frameCount: 0,
        elapsed: elapsed,
        engineSpan: Duration.zero,
        p50TotalMs: 0,
        p95TotalMs: 0,
        worstTotalMs: 0,
        p95BuildMs: 0,
        p95RasterMs: 0,
        overBudgetFrames: 0,
      );
    }

    // The engine delivers timings in batches that can include frames from
    // before `start()`. Keep only the most recent `elapsed` worth of frames so
    // the sample window matches the measured wall-clock window.
    var window = timings;
    if (timings.length > 1 && elapsed > Duration.zero) {
      final lastVsync = timings.last.timestampInMicroseconds(
        FramePhase.vsyncStart,
      );
      final cutoff = lastVsync - elapsed.inMicroseconds;
      window = timings
          .where(
            (t) => t.timestampInMicroseconds(FramePhase.vsyncStart) >= cutoff,
          )
          .toList(growable: false);
    }

    final totalMs = <double>[];
    final buildMs = <double>[];
    final rasterMs = <double>[];
    var overBudget = 0;
    for (final timing in window) {
      final total = timing.totalSpan.inMicroseconds / 1000;
      totalMs.add(total);
      buildMs.add(timing.buildDuration.inMicroseconds / 1000);
      rasterMs.add(timing.rasterDuration.inMicroseconds / 1000);
      if (total > frameBudget60Ms) overBudget++;
    }

    final firstVsync = window.first.timestampInMicroseconds(
      FramePhase.vsyncStart,
    );
    final lastVsync = window.last.timestampInMicroseconds(
      FramePhase.vsyncStart,
    );

    return FrameReport(
      frameCount: window.length,
      elapsed: elapsed,
      engineSpan: Duration(microseconds: lastVsync - firstVsync),
      p50TotalMs: _percentile(totalMs, 0.50),
      p95TotalMs: _percentile(totalMs, 0.95),
      worstTotalMs: totalMs.reduce((a, b) => a > b ? a : b),
      p95BuildMs: _percentile(buildMs, 0.95),
      p95RasterMs: _percentile(rasterMs, 0.95),
      overBudgetFrames: overBudget,
    );
  }

  final int frameCount;
  final Duration elapsed;

  /// Time between the first and last engine vsync timestamps in the window.
  final Duration engineSpan;
  final double p50TotalMs;
  final double p95TotalMs;
  final double worstTotalMs;
  final double p95BuildMs;
  final double p95RasterMs;

  /// Frames whose build + raster span exceeded the 60 fps budget.
  final int overBudgetFrames;

  double get elapsedSeconds => elapsed.inMicroseconds / 1e6;

  double get engineSpanSeconds => engineSpan.inMicroseconds / 1e6;

  /// Presented frames per second across the measured wall-clock window.
  double get fps => elapsedSeconds <= 0 ? 0 : frameCount / elapsedSeconds;

  /// Frames per second across the engine's own vsync timestamps. If this
  /// differs from [fps], timings leaked across a window boundary.
  double get fpsEngine =>
      engineSpanSeconds <= 0 ? 0 : (frameCount - 1) / engineSpanSeconds;

  /// Fraction of frames over the 60 fps budget.
  double get overBudgetRatio =>
      frameCount == 0 ? 0 : overBudgetFrames / frameCount;

  bool get meetsFrameGate => frameCount > 0 && p95TotalMs <= frameBudget60Ms;

  Map<String, Object?> toJson() => <String, Object?>{
    'frame_count': frameCount,
    'elapsed_seconds': _round(elapsedSeconds, 3),
    'engine_span_seconds': _round(engineSpanSeconds, 3),
    'fps': _round(fps, 2),
    'fps_engine': _round(fpsEngine, 2),
    'frame_budget_ms': _round(frameBudget60Ms, 3),
    'total_ms': <String, Object?>{
      'p50': _round(p50TotalMs, 3),
      'p95': _round(p95TotalMs, 3),
      'worst': _round(worstTotalMs, 3),
    },
    'build_ms_p95': _round(p95BuildMs, 3),
    'raster_ms_p95': _round(p95RasterMs, 3),
    'over_budget_frames': overBudgetFrames,
    'over_budget_ratio': _round(overBudgetRatio, 4),
  };

  static double _percentile(List<double> values, double p) {
    if (values.isEmpty) return 0;
    final sorted = List<double>.of(values)..sort();
    final index = ((sorted.length - 1) * p)
        .round()
        .clamp(0, sorted.length - 1)
        .toInt();
    return sorted[index];
  }

  static double _round(double value, int digits) =>
      double.parse(value.toStringAsFixed(digits));
}
