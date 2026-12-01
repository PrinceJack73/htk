/// Response comparison for the selected exchange and its previous match.
library;

import '../../data/capture_sample.dart';

String buildResponseDiff({
  required CapturedExchange previous,
  required CapturedExchange current,
  String? previousBody,
  String? currentBody,
}) {
  final out = StringBuffer()
    ..writeln(
      'Previous: ${previous.method} ${previous.path}  '
      '${previous.status}  ${previous.durationMs} ms',
    )
    ..writeln(
      'Current:  ${current.method} ${current.path}  '
      '${current.status}  ${current.durationMs} ms',
    )
    ..writeln();
  if (previous.status != current.status) {
    out.writeln('Status: ${previous.status} -> ${current.status}');
  } else {
    out.writeln('Status: ${current.status} (unchanged)');
  }

  final headerLines = _headerDiff(
    previous.responseHeaders,
    current.responseHeaders,
  );
  out
    ..writeln()
    ..writeln('Headers');
  if (headerLines.isEmpty) {
    out.writeln('(no header changes)');
  } else {
    out.writeln(headerLines.join('\n'));
  }

  out
    ..writeln()
    ..writeln('Body');
  final body = _bodyDiff(previousBody ?? '', currentBody ?? '');
  out.writeln(body);
  return out.toString();
}

List<String> _headerDiff(
  Map<String, String> previous,
  Map<String, String> current,
) {
  final lines = <String>[];
  final previousLower = {
    for (final entry in previous.entries) entry.key.toLowerCase(): entry,
  };
  final currentLower = {
    for (final entry in current.entries) entry.key.toLowerCase(): entry,
  };
  for (final entry in previous.entries) {
    final other = currentLower[entry.key.toLowerCase()];
    if (other == null) {
      lines.add('- ${entry.key}: ${entry.value}');
    } else if (other.value != entry.value) {
      lines
        ..add('- ${entry.key}: ${entry.value}')
        ..add('+ ${other.key}: ${other.value}');
    }
  }
  for (final entry in current.entries) {
    if (!previousLower.containsKey(entry.key.toLowerCase())) {
      lines.add('+ ${entry.key}: ${entry.value}');
    }
  }
  return lines;
}

String _bodyDiff(String previous, String current, {int maxLines = 800}) {
  if (previous == current) return '(no body changes)';
  final left = _lines(previous);
  final right = _lines(current);
  final truncated = left.length > maxLines || right.length > maxLines;
  final a = left.take(maxLines).toList(growable: false);
  final b = right.take(maxLines).toList(growable: false);

  final n = a.length;
  final m = b.length;
  final dp = List<List<int>>.generate(n + 1, (_) => List<int>.filled(m + 1, 0));
  for (var i = n - 1; i >= 0; i--) {
    for (var j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] == b[j]
          ? dp[i + 1][j + 1] + 1
          : (dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]);
    }
  }

  final out = StringBuffer()
    ..writeln('--- previous')
    ..writeln('+++ current');
  var i = 0;
  var j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] == b[j]) {
      out.writeln(' ${a[i]}');
      i++;
      j++;
    } else if (j < m && (i == n || dp[i][j + 1] >= dp[i + 1][j])) {
      out.writeln('+${b[j]}');
      j++;
    } else if (i < n) {
      out.writeln('-${a[i]}');
      i++;
    }
  }
  if (truncated) {
    out.writeln('… [diff truncated at $maxLines lines]');
  }
  return out.toString();
}

List<String> _lines(String text) {
  if (text.isEmpty) return const [''];
  return text.split('\n');
}
