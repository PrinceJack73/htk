/// Domain models shared by the client, controller and widgets.
///
/// Generated protobuf types stay at the connection layer; widgets never import
/// `lib/src/proto` so they can be driven by fakes in tests.
library;

enum SessionPhase { recording, paused, closed, unspecified }

class SessionInfo {
  const SessionInfo({
    required this.id,
    required this.name,
    required this.startedAt,
    required this.endedAt,
    required this.phase,
    required this.requestCount,
    required this.bytesCaptured,
  });

  final String id;
  final String name;
  final DateTime? startedAt;
  final DateTime? endedAt;
  final SessionPhase phase;
  final int requestCount;
  final int bytesCaptured;

  bool get isRecording => phase == SessionPhase.recording;
  bool get isPaused => phase == SessionPhase.paused;
  bool get isOpen => isRecording || isPaused;

  SessionInfo copyWith({
    SessionPhase? phase,
    int? requestCount,
    int? bytesCaptured,
  }) {
    return SessionInfo(
      id: id,
      name: name,
      startedAt: startedAt,
      endedAt: endedAt,
      phase: phase ?? this.phase,
      requestCount: requestCount ?? this.requestCount,
      bytesCaptured: bytesCaptured ?? this.bytesCaptured,
    );
  }

  String get stateLabel => switch (phase) {
    SessionPhase.recording => 'Recording',
    SessionPhase.paused => 'Paused',
    SessionPhase.closed => 'Closed',
    SessionPhase.unspecified => 'Unknown',
  };
}

class SessionPage {
  const SessionPage({required this.sessions});
  final List<SessionInfo> sessions;
}

class ExchangePage {
  const ExchangePage({required this.exchanges, required this.total});
  final List<ExchangeView> exchanges;
  final int total;
}

class HeaderEntry {
  const HeaderEntry({
    required this.name,
    required this.value,
    this.sensitive = false,
  });

  final String name;
  final String value;
  final bool sensitive;

  String get displayValue => sensitive ? '•••••• (redacted)' : value;

  String get text => sensitive ? '$name: ••••••' : '$name: $value';
}

class BodyRefInfo {
  const BodyRefInfo({required this.blobId, required this.size});

  final String blobId;
  final int size;
}

class CaptureStatsInfo {
  const CaptureStatsInfo({
    required this.totalRequests,
    required this.totalBytes,
    required this.activeConnections,
    required this.droppedEvents,
  });

  static const empty = CaptureStatsInfo(
    totalRequests: 0,
    totalBytes: 0,
    activeConnections: 0,
    droppedEvents: 0,
  );

  final int totalRequests;
  final int totalBytes;
  final int activeConnections;
  final int droppedEvents;
}

/// One request/response pair, built up from live capture events or a stored
/// row. Mutable because events arrive in pieces.
class ExchangeView {
  ExchangeView({
    required this.id,
    this.method = '',
    this.url = '',
    this.status = 0,
    this.startedAt,
    this.durationMs = 0,
    this.requestBodyBytes = 0,
    this.responseBodyBytes = 0,
    this.tls = false,
    this.httpVersion = '',
    this.completed = false,
    this.failed = false,
    this.error,
    List<HeaderEntry>? requestHeaders,
    List<HeaderEntry>? responseHeaders,
    this.requestBody,
    this.responseBody,
  }) : requestHeaders = requestHeaders ?? <HeaderEntry>[],
       responseHeaders = responseHeaders ?? <HeaderEntry>[];

  final String id;
  String method;
  String url;
  int status;
  DateTime? startedAt;
  int durationMs;
  int requestBodyBytes;
  int responseBodyBytes;
  bool tls;
  String httpVersion;
  bool completed;
  bool failed;
  String? error;
  List<HeaderEntry> requestHeaders;
  List<HeaderEntry> responseHeaders;
  BodyRefInfo? requestBody;
  BodyRefInfo? responseBody;

  Uri? get uri => Uri.tryParse(url);

  String get host => uri?.host.isNotEmpty == true ? uri!.host : '';

  String get path {
    final parsed = uri;
    if (parsed == null) return url;
    final path = parsed.path.isEmpty ? '/' : parsed.path;
    return parsed.hasQuery ? '$path?${parsed.query}' : path;
  }

  String get statusLabel => status == 0 ? '—' : '$status';

  int get totalBytes => requestBodyBytes + responseBodyBytes;
}

String methodLabel(String method) {
  final value = method.toUpperCase();
  return value.isEmpty ? '—' : value;
}
