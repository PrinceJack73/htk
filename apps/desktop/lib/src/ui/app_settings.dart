/// Daemon settings document shared with `GetSettings`/`SetSettings`.
///
/// Mirrors the Rust `AppSettings` JSON. The daemon validates on save; the UI
/// still parses defensively so an older daemon or a hand-edited file cannot
/// break the settings page.
library;

import 'dart:convert';

class AppSettings {
  const AppSettings({
    required this.maxSessions,
    required this.maxSessionExchanges,
    required this.maxFramePayloadBytes,
    required this.maxExchangePayloadBytes,
    required this.pauseTimeoutSecs,
    this.pauseBodyLimitBytes = 10 * 1024 * 1024,
    required this.h3Listen,
    this.h3Svcb = true,
    this.h3ZeroRtt = true,
    this.h3Push = true,
    required this.upstreamCas,
    required this.maxBodyBytes,
  });

  final int maxSessions;
  final int maxSessionExchanges;
  final int maxFramePayloadBytes;
  final int maxExchangePayloadBytes;
  final int pauseTimeoutSecs;
  final int pauseBodyLimitBytes;
  final String h3Listen;
  final bool h3Svcb;
  final bool h3ZeroRtt;
  final bool h3Push;
  final List<String> upstreamCas;
  final int maxBodyBytes;

  static const defaults = AppSettings(
    maxSessions: 50,
    maxSessionExchanges: 20000,
    maxFramePayloadBytes: 1048576,
    maxExchangePayloadBytes: 33554432,
    pauseTimeoutSecs: 120,
    pauseBodyLimitBytes: 10 * 1024 * 1024,
    h3Listen: '127.0.0.1:8443',
    h3Svcb: true,
    h3ZeroRtt: true,
    h3Push: true,
    upstreamCas: [],
    maxBodyBytes: 1048576,
  );

  static int _int(Object? value, int fallback) {
    if (value is int) return value;
    if (value is num) return value.toInt();
    if (value is String) return int.tryParse(value.trim()) ?? fallback;
    return fallback;
  }

  static bool _switch(Object? value, bool fallback) {
    if (value is bool) return value;
    if (value is String) {
      final text = value.trim().toLowerCase();
      if (text == 'on' || text == 'true' || text == '1') return true;
      if (text == 'off' || text == 'false' || text == '0') return false;
    }
    return fallback;
  }

  factory AppSettings.fromJson(Object? json) {
    if (json is! Map) return defaults;
    final fallback = defaults;
    final cas = json['upstream_cas'];
    return AppSettings(
      maxSessions: _int(json['max_sessions'], fallback.maxSessions),
      maxSessionExchanges: _int(
        json['max_session_exchanges'],
        fallback.maxSessionExchanges,
      ),
      maxFramePayloadBytes: _int(
        json['max_frame_payload_bytes'],
        fallback.maxFramePayloadBytes,
      ),
      maxExchangePayloadBytes: _int(
        json['max_exchange_payload_bytes'],
        fallback.maxExchangePayloadBytes,
      ),
      pauseTimeoutSecs: _int(
        json['pause_timeout_secs'],
        fallback.pauseTimeoutSecs,
      ),
      pauseBodyLimitBytes: _int(
        json['pause_body_limit_bytes'],
        fallback.pauseBodyLimitBytes,
      ),
      h3Listen: json['h3_listen'] is String
          ? json['h3_listen'] as String
          : fallback.h3Listen,
      h3Svcb: _switch(json['h3_svcb'], fallback.h3Svcb),
      h3ZeroRtt: _switch(json['h3_0rtt'], fallback.h3ZeroRtt),
      h3Push: _switch(json['h3_push'], fallback.h3Push),
      upstreamCas: cas is List
          ? [
              for (final item in cas)
                if (item is String && item.trim().isNotEmpty) item.trim(),
            ]
          : const [],
      maxBodyBytes: _int(json['max_body_bytes'], fallback.maxBodyBytes),
    );
  }

  /// Null on malformed JSON.
  static AppSettings? parse(String? document) {
    if (document == null || document.trim().isEmpty) return null;
    try {
      return AppSettings.fromJson(jsonDecode(document));
    } catch (_) {
      return null;
    }
  }

  Map<String, Object?> toJson() => {
    'max_sessions': maxSessions,
    'max_session_exchanges': maxSessionExchanges,
    'max_frame_payload_bytes': maxFramePayloadBytes,
    'max_exchange_payload_bytes': maxExchangePayloadBytes,
    'pause_timeout_secs': pauseTimeoutSecs,
    'pause_body_limit_bytes': pauseBodyLimitBytes,
    'h3_listen': h3Listen,
    'h3_svcb': h3Svcb ? 'on' : 'off',
    'h3_0rtt': h3ZeroRtt ? 'on' : 'off',
    'h3_push': h3Push ? 'on' : 'off',
    'upstream_cas': upstreamCas,
    'max_body_bytes': maxBodyBytes,
  };

  String encode() => const JsonEncoder.withIndent('  ').convert(toJson());

  AppSettings copyWith({
    int? maxSessions,
    int? maxSessionExchanges,
    int? maxFramePayloadBytes,
    int? maxExchangePayloadBytes,
    int? pauseTimeoutSecs,
    int? pauseBodyLimitBytes,
    String? h3Listen,
    bool? h3Svcb,
    bool? h3ZeroRtt,
    bool? h3Push,
    List<String>? upstreamCas,
    int? maxBodyBytes,
  }) => AppSettings(
    maxSessions: maxSessions ?? this.maxSessions,
    maxSessionExchanges: maxSessionExchanges ?? this.maxSessionExchanges,
    maxFramePayloadBytes: maxFramePayloadBytes ?? this.maxFramePayloadBytes,
    maxExchangePayloadBytes:
        maxExchangePayloadBytes ?? this.maxExchangePayloadBytes,
    pauseTimeoutSecs: pauseTimeoutSecs ?? this.pauseTimeoutSecs,
    pauseBodyLimitBytes: pauseBodyLimitBytes ?? this.pauseBodyLimitBytes,
    h3Listen: h3Listen ?? this.h3Listen,
    h3Svcb: h3Svcb ?? this.h3Svcb,
    h3ZeroRtt: h3ZeroRtt ?? this.h3ZeroRtt,
    h3Push: h3Push ?? this.h3Push,
    upstreamCas: upstreamCas ?? this.upstreamCas,
    maxBodyBytes: maxBodyBytes ?? this.maxBodyBytes,
  );

  /// Client-side sanity check mirroring the daemon's important bounds. The
  /// daemon remains the authority; this only catches obvious typos early.
  String? validate() {
    if (maxSessions < 0) return 'Max sessions must be 0 or more';
    if (maxSessionExchanges < 0) return 'Max exchanges must be 0 or more';
    if (maxFramePayloadBytes < 0) return 'Frame budget must be 0 or more';
    if (maxExchangePayloadBytes < 0) return 'Exchange budget must be 0 or more';
    if (pauseTimeoutSecs < 1 || pauseTimeoutSecs > 3600) {
      return 'Pause timeout must be between 1 and 3600 seconds';
    }
    if (maxBodyBytes < 0) return 'Body budget must be 0 or more';
    if (pauseBodyLimitBytes < 0) {
      return 'Paused response buffer must be 0 or more';
    }
    final h3 = h3Listen.trim();
    if (h3.isNotEmpty && h3 != 'off') {
      final parsed = Uri.tryParse('http://$h3');
      if (parsed == null ||
          parsed.host.isEmpty ||
          !parsed.hasPort ||
          parsed.port <= 0) {
        return 'HTTP/3 listener must be host:port or off';
      }
    }
    for (final path in upstreamCas) {
      if (path.trim().isEmpty) return 'Upstream CA paths must not be empty';
    }
    return null;
  }

  @override
  bool operator ==(Object other) =>
      other is AppSettings &&
      other.maxSessions == maxSessions &&
      other.maxSessionExchanges == maxSessionExchanges &&
      other.maxFramePayloadBytes == maxFramePayloadBytes &&
      other.maxExchangePayloadBytes == maxExchangePayloadBytes &&
      other.pauseTimeoutSecs == pauseTimeoutSecs &&
      other.pauseBodyLimitBytes == pauseBodyLimitBytes &&
      other.h3Listen == h3Listen &&
      other.maxBodyBytes == maxBodyBytes &&
      other.upstreamCas.length == upstreamCas.length &&
      List.generate(
        upstreamCas.length,
        (index) => other.upstreamCas[index] == upstreamCas[index],
      ).every((same) => same);

  @override
  int get hashCode => Object.hash(
    maxSessions,
    maxSessionExchanges,
    maxFramePayloadBytes,
    maxExchangePayloadBytes,
    pauseTimeoutSecs,
    pauseBodyLimitBytes,
    h3Listen,
    maxBodyBytes,
    Object.hashAll(upstreamCas),
  );
}
