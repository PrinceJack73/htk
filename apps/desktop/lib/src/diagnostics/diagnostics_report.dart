/// Redacted, copyable diagnostics for bug reports.
///
/// The report is assembled from values the UI already holds plus the tail of
/// `~/.htk/app.log` and `~/.htk/daemon.managed.log`. Logs are read
/// asynchronously and bounded, so a huge or missing file can neither freeze the
/// UI nor produce an unbounded attachment.
///
/// Secrets never leave the machine through this path: settings keys that name a
/// credential are replaced with `[redacted]`, and common bearer/token/password
/// shapes in log lines are scrubbed. The user's home directory is abbreviated to
/// `~` so paths stay useful without exposing a username.
library;

import 'dart:convert';
import 'dart:io';

import '../platform/platform_paths.dart';
import 'app_log.dart';

/// How many tail lines of each log the report includes.
const int diagnosticsLogLines = 200;

/// Upper bound on bytes read from each log, independent of line count.
const int diagnosticsLogMaxBytes = 256 * 1024;

/// Keys whose values are credentials, not diagnostics.
final RegExp _sensitiveKey = RegExp(
  r'(token|secret|passw(or)?d|api[_-]?key|authorization|cookie|credential|'
  r'private[_-]?key|client[_-]?secret|bearer|session[_-]?key)',
  caseSensitive: false,
);

final List<RegExp> _logSecretPatterns = [
  // `Authorization: Bearer abc` and bare `Bearer abc`.
  RegExp(r'(bearer\s+)[A-Za-z0-9._~+/=-]+', caseSensitive: false),
  // `authorization: Basic abc`, `Cookie: session=…`.
  RegExp(
    r'((?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)'
    r'[^\r\n]+',
    caseSensitive: false,
  ),
  // `token=abc`, `password=hunter2`, `api_key=…`, quoted or unquoted.
  RegExp(
    r'''(\b(?:access[_-]?token|refresh[_-]?token|token|secret|password|'''
    r'''passwd|api[_-]?key)\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)''',
    caseSensitive: false,
  ),
];

/// `20261129T120000Z`, the UTC stamp used in the export filename.
String diagnosticsFileStamp(DateTime generatedAt) {
  final utc = generatedAt.toUtc();
  String two(int value) => value.toString().padLeft(2, '0');
  return '${utc.year}${two(utc.month)}${two(utc.day)}T'
      '${two(utc.hour)}${two(utc.minute)}${two(utc.second)}Z';
}

/// `~/Downloads` (created lazily by [writeDiagnosticsFile]); a temp directory
/// is the fallback when HOME is unavailable.
String defaultDiagnosticsDirectory({String? home}) {
  final resolved = home ?? userHomeDirectory;
  if (resolved == null || resolved.isEmpty) return Directory.systemTemp.path;
  return '$resolved${Platform.pathSeparator}Downloads';
}

/// Read at most [maxBytes] from the end of [path] and return the last
/// [maxLines] non-empty-terminated lines. Missing/unreadable files are an empty
/// list, never an exception.
Future<List<String>> readLogTail(
  String path, {
  int maxLines = diagnosticsLogLines,
  int maxBytes = diagnosticsLogMaxBytes,
}) async {
  RandomAccessFile? handle;
  try {
    final file = File(path);
    final stat = await file.stat();
    if (stat.type != FileSystemEntityType.file || stat.size <= 0) {
      return const [];
    }
    final start = stat.size > maxBytes ? stat.size - maxBytes : 0;
    handle = await file.open();
    await handle.setPosition(start);
    var text = utf8.decode(
      await handle.read(stat.size - start),
      allowMalformed: true,
    );
    if (start > 0) {
      // The first line is almost certainly partial; drop it.
      final newline = text.indexOf('\n');
      text = newline < 0 ? '' : text.substring(newline + 1);
    }
    final lines = text.split('\n');
    if (lines.isNotEmpty && lines.last.isEmpty) lines.removeLast();
    if (lines.length <= maxLines) return lines;
    return lines.sublist(lines.length - maxLines);
  } catch (_) {
    return const [];
  } finally {
    try {
      await handle?.close();
    } catch (_) {
      // Closing diagnostics IO must not fail the report.
    }
  }
}

/// Parse the daemon settings document and replace credential values. Invalid
/// JSON is reported without echoing the document, which may contain secrets.
String redactSettingsJson(String? raw, {String? home, String? error}) {
  if (error != null && error.isNotEmpty) return '(unavailable: $error)';
  if (raw == null || raw.trim().isEmpty) return '(not connected)';
  Object? decoded;
  try {
    decoded = jsonDecode(raw);
  } catch (_) {
    return '(settings document is not valid JSON; contents omitted)';
  }
  final redacted = _redactValue(decoded, home);
  return const JsonEncoder.withIndent('  ').convert(redacted);
}

Object? _redactValue(Object? value, String? home) {
  if (value is Map) {
    return <String, Object?>{
      for (final entry in value.entries)
        '${entry.key}': _sensitiveKey.hasMatch('${entry.key}')
            ? '[redacted]'
            : _redactValue(entry.value, home),
    };
  }
  if (value is List) {
    return [for (final item in value) _redactValue(item, home)];
  }
  if (value is String) return _abbreviateHome(value, home);
  return value;
}

String _abbreviateHome(String value, String? home) {
  if (home == null || home.isEmpty) return value;
  return value.replaceAll(home, '~');
}

/// Scrub credential-shaped values and abbreviate HOME in one log line.
String redactLogLine(String line, {String? home}) {
  var redacted = line;
  for (final pattern in _logSecretPatterns) {
    redacted = redacted.replaceAllMapped(pattern, (match) {
      final prefix = match.group(1) ?? '';
      return '$prefix[redacted]';
    });
  }
  return _abbreviateHome(redacted, home);
}

/// Everything the report needs. Construct it on the UI isolate, then await
/// [render]; the file reads happen off the widget build path.
class DiagnosticsReport {
  DiagnosticsReport({
    required this.generatedAt,
    required this.appVersion,
    required this.appBuild,
    this.daemonVersion,
    required this.daemonState,
    this.daemonPid,
    required this.connected,
    this.reconnecting = false,
    this.recording = false,
    this.sessionId,
    this.sessionCount = 0,
    this.rowCount = 0,
    this.pausedCount = 0,
    this.droppedEvents = 0,
    this.grpcEndpoint,
    this.proxyEndpoint,
    this.h3Endpoint,
    required this.paths,
    this.settingsJson,
    this.settingsError,
    this.appLogPath,
    this.daemonLogPath,
    this.home,
    this.logLines = diagnosticsLogLines,
    this.logMaxBytes = diagnosticsLogMaxBytes,
  });

  final DateTime generatedAt;
  final String appVersion;
  final String appBuild;
  final String? daemonVersion;
  final String daemonState;
  final int? daemonPid;
  final bool connected;
  final bool reconnecting;
  final bool recording;
  final String? sessionId;
  final int sessionCount;
  final int rowCount;
  final int pausedCount;
  final int droppedEvents;
  final String? grpcEndpoint;
  final String? proxyEndpoint;
  final String? h3Endpoint;

  /// Ordered label → path. Values are shown verbatim (HOME is abbreviated).
  final Map<String, String> paths;
  final String? settingsJson;
  final String? settingsError;
  final String? appLogPath;
  final String? daemonLogPath;
  final String? home;
  final int logLines;
  final int logMaxBytes;

  /// Render the complete report, including bounded log tails.
  Future<String> render() async {
    final logs = await Future.wait([
      if (appLogPath != null)
        readLogTail(appLogPath!, maxLines: logLines, maxBytes: logMaxBytes)
      else
        Future<List<String>>.value(const []),
      if (daemonLogPath != null)
        readLogTail(daemonLogPath!, maxLines: logLines, maxBytes: logMaxBytes)
      else
        Future<List<String>>.value(const []),
    ]);
    final appLog = logs[0];
    final daemonLog = logs[1];

    final state = StringBuffer()
      ..writeln('HTK diagnostics')
      ..writeln('Generated: ${generatedAt.toUtc().toIso8601String()} (UTC)')
      ..writeln('App: $appVersion (build $appBuild)')
      ..writeln('Daemon: ${daemonVersion ?? 'not reported'}')
      ..writeln(
        'OS: ${Platform.operatingSystem} ${Platform.operatingSystemVersion}',
      )
      ..writeln('Dart: ${Platform.version}')
      ..writeln()
      ..writeln('Daemon state: $daemonState')
      ..writeln('Daemon pid: ${daemonPid ?? 'n/a'}')
      ..writeln(
        'Connection: ${connected ? 'connected' : 'offline'}'
        '${reconnecting ? ' (reconnecting)' : ''}',
      )
      ..writeln('Recording: ${recording ? 'yes' : 'no'}')
      ..writeln('Session: ${sessionId ?? 'none'}')
      ..writeln()
      ..writeln('Endpoints:')
      ..writeln('  gRPC: ${grpcEndpoint ?? 'not connected'}')
      ..writeln('  Proxy: ${proxyEndpoint ?? 'not connected'}')
      ..writeln('  HTTP/3: ${h3Endpoint ?? 'disabled'}')
      ..writeln()
      ..writeln('Counts:')
      ..writeln('  rows: $rowCount')
      ..writeln('  sessions: $sessionCount')
      ..writeln('  paused: $pausedCount')
      ..writeln('  dropped events: $droppedEvents')
      ..writeln()
      ..writeln('Paths:');
    for (final entry in paths.entries) {
      state.writeln('  ${entry.key}: ${entry.value}');
    }
    state
      ..writeln()
      ..writeln('Settings (secrets redacted):')
      ..writeln(
        redactSettingsJson(settingsJson, home: home, error: settingsError),
      )
      ..writeln()
      ..writeln('Recent app log (last $logLines lines):');
    _writeLog(state, appLog, home);
    state
      ..writeln()
      ..writeln('Recent daemon log (last $logLines lines):');
    _writeLog(state, daemonLog, home);
    return _abbreviateHome(state.toString(), home);
  }

  static void _writeLog(StringBuffer out, List<String> lines, String? home) {
    if (lines.isEmpty) {
      out.writeln('(no log lines)');
      return;
    }
    for (final line in lines) {
      out.writeln(redactLogLine(line, home: home));
    }
  }
}

/// Write [text] as `htk-diagnostics-<UTC stamp>.txt` into [directory].
///
/// The directory is created when missing. Returns the absolute file path.
Future<String> writeDiagnosticsFile({
  required String directory,
  required DateTime generatedAt,
  required String text,
}) async {
  final dir = Directory(directory);
  await dir.create(recursive: true);
  final path =
      '${dir.path}${Platform.pathSeparator}'
      'htk-diagnostics-${diagnosticsFileStamp(generatedAt)}.txt';
  await File(path).writeAsString(text, flush: true);
  return path;
}

/// The default app log path (`~/.htk/app.log`); tests can inject another.
String get defaultAppLogPath => appLogPath;
