/// Pure helpers behind the capture-screen actions: copy-as-cURL, absolute
/// URLs, relative session times and keyboard row stepping.
///
/// Kept free of widgets so each rule can be unit-tested directly.
library;

/// Request headers that never belong on a replayed `curl` line: they are
/// either hop-by-hop or recomputed by the client/transport.
const curlSkippedHeaders = <String>{
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
};

/// The absolute URL for a capture row.
///
/// Pass [scheme] when the row knows it (the live source does). Otherwise the
/// scheme is inferred: loopback hosts almost always speak plain HTTP during
/// local development, everything else is assumed to be HTTPS.
String capturedUrl({
  required String host,
  required String path,
  String? scheme,
}) {
  if (host.isEmpty) return path;
  // Already absolute (the daemon gives us a full URL when parsing failed).
  if (host.contains('://')) return host;
  final resolved = scheme ?? (_isLoopback(host) ? 'http' : 'https');
  return '$resolved://$host$path';
}

bool _isLoopback(String host) {
  final lower = host.toLowerCase();
  return lower == 'localhost' ||
      lower.startsWith('localhost:') ||
      lower == '127.0.0.1' ||
      lower.startsWith('127.0.0.1:') ||
      lower == '::1' ||
      lower == '[::1]' ||
      lower.startsWith('[::1]');
}

/// Quotes [value] for a POSIX shell as a single-quoted string. Embedded single
/// quotes are closed, escaped (`'\''`) and reopened, which is always safe.
String shellQuote(String value) => "'${value.replaceAll("'", r"'\''")}'";

/// A single-line `curl` command for a captured request.
///
/// Headers are emitted in capture order. Skipped:
///  * hop-by-hop/transport headers listed in [curlSkippedHeaders],
///  * HTTP/2 pseudo-headers (names beginning with `:`),
///  * values containing a single quote or a line break — escaping them would
///    make the copied line harder to read and rarely matches user intent.
///
/// [body] is included as `--data-raw` when supplied. Callers that share
/// reports must pass an already-redacted body.
String buildCurlCommand({
  required String method,
  required String url,
  Map<String, String> headers = const {},
  String? body,
}) {
  final buffer = StringBuffer(
    'curl -X ${method.toUpperCase()} ${shellQuote(url)}',
  );
  for (final entry in headers.entries) {
    final name = entry.key;
    final lower = name.toLowerCase();
    if (name.isEmpty || lower.startsWith(':')) continue;
    if (curlSkippedHeaders.contains(lower)) continue;
    final value = entry.value;
    if (value.contains("'") || value.contains('\n') || value.contains('\r')) {
      continue;
    }
    buffer.write(' -H ${shellQuote('$name: $value')}');
  }
  if (body != null && body.isNotEmpty) {
    buffer.write(' --data-raw ${shellQuote(body)}');
  }
  return buffer.toString();
}

/// Compact relative label for a session start.
///
/// `now` under a minute, then `Nm ago`, `Nh ago`, `Nd ago` up to six days.
/// Anything older falls back to a local `YYYY-MM-DD` date. Future timestamps
/// (clock skew) also read as `now`.
String relativeTimeLabel(DateTime time, {DateTime? now}) {
  final reference = now ?? DateTime.now();
  final delta = reference.difference(time);
  if (delta.inMinutes < 1) return 'now';
  if (delta.inHours < 1) return '${delta.inMinutes}m ago';
  if (delta.inDays < 1) return '${delta.inHours}h ago';
  if (delta.inDays < 7) return '${delta.inDays}d ago';
  String two(int value) => value.toString().padLeft(2, '0');
  return '${time.year}-${two(time.month)}-${two(time.day)}';
}

/// Next selection index for an Up/Down press.
///
/// Selection is clamped, not wrapped: pressing Up at the first row stays on
/// the first row (same for Down on the last). With nothing selected, Down
/// starts at the first row and Up at the last.
int steppedSelection({
  required int current,
  required int delta,
  required int count,
}) {
  if (count <= 0) return -1;
  if (current < 0) return delta < 0 ? count - 1 : 0;
  return (current + delta).clamp(0, count - 1);
}
