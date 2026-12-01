/// Timing segments for the Overview timeline.
library;

import '../../data/capture_sample.dart';

enum TimelinePhase { dns, connect, tls, ttfb, download, total }

class TimelineSegment {
  const TimelineSegment({
    required this.label,
    required this.ms,
    required this.phase,
  });

  final String label;
  final int ms;
  final TimelinePhase phase;
}

/// Phase breakdown when the live daemon reported one, otherwise the total
/// duration available from stored sessions.
List<TimelineSegment> timelineSegments(CapturedExchange exchange) {
  final phases = <TimelineSegment>[
    if (exchange.dnsMs > 0)
      TimelineSegment(
        label: 'DNS',
        ms: exchange.dnsMs,
        phase: TimelinePhase.dns,
      ),
    if (exchange.connectMs > 0)
      TimelineSegment(
        label: 'Connect',
        ms: exchange.connectMs,
        phase: TimelinePhase.connect,
      ),
    if (exchange.tlsMs > 0)
      TimelineSegment(
        label: 'TLS',
        ms: exchange.tlsMs,
        phase: TimelinePhase.tls,
      ),
    if (exchange.ttfbMs > 0)
      TimelineSegment(
        label: 'TTFB',
        ms: exchange.ttfbMs,
        phase: TimelinePhase.ttfb,
      ),
    if (exchange.downloadMs > 0)
      TimelineSegment(
        label: 'Download',
        ms: exchange.downloadMs,
        phase: TimelinePhase.download,
      ),
  ];
  if (phases.isNotEmpty) return phases;
  if (exchange.durationMs <= 0) return const [];
  return [
    TimelineSegment(
      label: 'Total',
      ms: exchange.durationMs,
      phase: TimelinePhase.total,
    ),
  ];
}
