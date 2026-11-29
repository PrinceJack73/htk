import 'dart:convert';
import 'dart:typed_data';

/// Cap on bytes fetched/rendered for one body. Larger bodies stay on the
/// desktop; the detail pane reports truncation.
const int bodyDisplayLimit = 256 * 1024;

enum BodyRenderMode { pretty, raw, hex }

class RenderedBody {
  const RenderedBody({
    required this.mode,
    required this.text,
    required this.truncated,
    required this.binary,
    this.note,
  });

  static const empty = RenderedBody(
    mode: BodyRenderMode.raw,
    text: '',
    truncated: false,
    binary: false,
  );

  final BodyRenderMode mode;
  final String text;
  final bool truncated;
  final bool binary;
  final String? note;

  bool get isEmpty => text.isEmpty;
}

/// Picks a readable rendering for a captured body:
///
/// * JSON content (by `content-type` or shape) → pretty JSON,
/// * text content → UTF-8 text,
/// * anything else → hex dump.
RenderedBody renderBody(
  Uint8List bytes, {
  String? contentType,
  int totalSize = 0,
  bool truncated = false,
}) {
  if (bytes.isEmpty) return RenderedBody.empty;
  final isTruncated = truncated || (totalSize > bytes.length && totalSize > 0);
  final mediaType = (contentType ?? '').toLowerCase();
  final trimmed = _trimAsciiWhitespace(bytes);

  final looksJson =
      mediaType.contains('json') ||
      (trimmed.isNotEmpty && (trimmed.first == 0x7b || trimmed.first == 0x5b));
  if (looksJson) {
    final decoded = _decodeUtf8(bytes);
    if (decoded != null) {
      try {
        final parsed = jsonDecode(decoded);
        final pretty = const JsonEncoder.withIndent('  ').convert(parsed);
        return RenderedBody(
          mode: BodyRenderMode.pretty,
          text: pretty,
          truncated: isTruncated,
          binary: false,
          note: isTruncated
              ? 'Body is larger than the ${_kbLabel(bytes.length)} shown.'
              : null,
        );
      } on FormatException {
        // Invalid JSON: fall through to text/hex.
      }
    }
  }

  final text = _decodeUtf8(bytes);
  if (text != null && !_looksBinary(bytes)) {
    return RenderedBody(
      mode: BodyRenderMode.raw,
      text: text,
      truncated: isTruncated,
      binary: false,
      note: isTruncated
          ? 'Body is larger than the ${_kbLabel(bytes.length)} shown.'
          : null,
    );
  }

  return RenderedBody(
    mode: BodyRenderMode.hex,
    text: hexDump(bytes),
    truncated: isTruncated,
    binary: true,
    note: isTruncated
        ? 'Binary body shown as hex (first ${_kbLabel(bytes.length)}).'
        : 'Binary body shown as hex.',
  );
}

String? _decodeUtf8(Uint8List bytes) {
  try {
    return utf8.decode(bytes, allowMalformed: false);
  } on FormatException {
    return null;
  }
}

bool _looksBinary(Uint8List bytes) {
  final sample = bytes.length > 4096 ? 4096 : bytes.length;
  if (sample == 0) return false;
  var suspicious = 0;
  for (var i = 0; i < sample; i++) {
    final byte = bytes[i];
    if (byte == 0) return true;
    final printable =
        byte == 0x09 ||
        byte == 0x0a ||
        byte == 0x0d ||
        (byte >= 0x20 && byte != 0x7f);
    if (!printable) suspicious++;
  }
  return suspicious / sample > 0.05;
}

Uint8List _trimAsciiWhitespace(Uint8List bytes) {
  var start = 0;
  var end = bytes.length;
  while (start < end && _isSpace(bytes[start])) {
    start++;
  }
  while (end > start && _isSpace(bytes[end - 1])) {
    end--;
  }
  return Uint8List.sublistView(bytes, start, end);
}

bool _isSpace(int byte) =>
    byte == 0x20 || byte == 0x09 || byte == 0x0a || byte == 0x0d;

/// Classic offset / hex / ASCII dump, 16 bytes per row.
String hexDump(Uint8List bytes) {
  final buffer = StringBuffer();
  for (var offset = 0; offset < bytes.length; offset += 16) {
    final end = offset + 16 < bytes.length ? offset + 16 : bytes.length;
    buffer.write(offset.toRadixString(16).padLeft(8, '0'));
    buffer.write('  ');
    for (var i = offset; i < offset + 16; i++) {
      if (i < end) {
        buffer.write(bytes[i].toRadixString(16).padLeft(2, '0'));
      } else {
        buffer.write('  ');
      }
      buffer.write(i == offset + 7 ? '  ' : ' ');
    }
    buffer.write(' ');
    for (var i = offset; i < end; i++) {
      final byte = bytes[i];
      buffer.write(
        byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.',
      );
    }
    if (end < bytes.length) buffer.write('\n');
  }
  return buffer.toString();
}

String _kbLabel(int bytes) {
  if (bytes >= 1024 * 1024) {
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MiB';
  }
  return '${(bytes / 1024).toStringAsFixed(0)} KiB';
}
