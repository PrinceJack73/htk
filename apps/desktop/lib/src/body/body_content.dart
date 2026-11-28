/// Content-aware body helpers.
///
/// Pure Dart only: no Flutter widgets, no platform channels and no new
/// packages. The body inspector uses these to decide how to render a captured
/// request or response body and to turn common encodings (JSON, multipart,
/// gRPC frames) into inspectable values.
library;

import 'dart:convert';
import 'dart:typed_data';

/// How a captured body should be presented.
enum BodyKind { json, text, html, xml, image, form, multipart, grpc, binary }

/// Detects a [BodyKind] from the declared content type, falling back to
/// sniffing the bytes when the type is missing or uninformative.
///
/// The content type always wins: `application/json` with nonsense bytes is
/// still [BodyKind.json], because that is how the sender described it.
BodyKind detectBodyKind(String? contentType, Uint8List bytes) {
  final type = _essence(contentType);
  if (type.isNotEmpty) {
    // gRPC before generic json: application/grpc+proto is not JSON.
    if (type.startsWith('application/grpc')) return BodyKind.grpc;
    if (type.startsWith('multipart/')) return BodyKind.multipart;
    if (type == 'application/x-www-form-urlencoded') return BodyKind.form;
    if (type == 'text/html' || type == 'application/xhtml+xml') {
      return BodyKind.html;
    }
    // image/svg+xml must be an image, not XML.
    if (type.startsWith('image/')) return BodyKind.image;
    if (type == 'text/xml' ||
        type == 'application/xml' ||
        type.endsWith('+xml')) {
      return BodyKind.xml;
    }
    if (type == 'application/json' || type.endsWith('+json')) {
      return BodyKind.json;
    }
    // Any other declared text type is just text; do not second-guess it with
    // JSON sniffing.
    if (type.startsWith('text/')) return BodyKind.text;
  }
  return _sniff(bytes);
}

/// True when [text] is valid JSON according to `dart:convert`.
///
/// A leading UTF-8 BOM is tolerated because browsers and some APIs emit one.
bool isJson(String text) {
  final source = _jsonSource(text);
  if (source.isEmpty) return false;
  try {
    jsonDecode(source);
    return true;
  } on FormatException {
    return false;
  }
}

/// Decodes [text] as JSON, returning null when it is not valid JSON.
///
/// JSON `null` is also valid, so callers that need to distinguish the two
/// should check [isJson] first.
Object? decodeJson(String text) {
  try {
    return jsonDecode(_jsonSource(text));
  } on FormatException {
    return null;
  }
}

/// Pretty-prints a decoded JSON value with two-space indentation.
String prettyJson(Object? value) {
  try {
    return const JsonEncoder.withIndent('  ').convert(value);
  } catch (_) {
    // Non-JSON values (NaN, cycles from a caller) should not crash the view.
    return '$value';
  }
}

/// Pretty-prints raw JSON [text], or null when it is not valid JSON.
String? prettyPrintJson(String text) {
  if (!isJson(text)) return null;
  return prettyJson(decodeJson(text));
}

/// One decoded part of a `multipart/*` body.
class MultipartPart {
  const MultipartPart({
    required this.headers,
    required this.name,
    required this.filename,
    required this.contentType,
    required this.body,
  });

  /// Header names are lower-cased; values are trimmed.
  final Map<String, String> headers;

  /// The `name` parameter of `Content-Disposition`, or an empty string.
  final String name;

  /// The `filename` parameter of `Content-Disposition`, if present.
  final String? filename;

  /// The part's own `Content-Type`, if present.
  final String? contentType;

  /// Exact part bytes (the delimiter line endings are not included).
  final Uint8List body;
}

/// Parses a multipart body using the boundary declared in [contentType].
///
/// Tolerates CRLF and bare-LF line endings, a preamble/epilogue, quoted
/// boundaries, quoted parameter values and missing headers. Malformed input
/// yields an empty list rather than an exception.
List<MultipartPart> parseMultipart(String contentType, Uint8List bytes) {
  try {
    final boundary = _boundaryOf(contentType);
    if (boundary == null || boundary.isEmpty || bytes.isEmpty) return const [];

    // Latin-1 maps every byte 1:1 to a code unit, so string indices remain
    // byte offsets and binary part bodies can be sliced without re-encoding.
    final text = latin1.decode(bytes);
    final delimiter = '--$boundary';
    final delimiters = <_Delimiter>[];

    var search = 0;
    while (true) {
      final index = text.indexOf(delimiter, search);
      if (index < 0) break;
      search = index + delimiter.length;
      // A delimiter is only a delimiter at the start of a line.
      if (index > 0 && text.codeUnitAt(index - 1) != 0x0A) continue;

      var cursor = index + delimiter.length;
      var closing = false;
      if (text.startsWith('--', cursor)) {
        closing = true;
        cursor += 2;
      }
      while (cursor < text.length) {
        final unit = text.codeUnitAt(cursor);
        if (unit != 0x20 && unit != 0x09) break;
        cursor++;
      }

      final int contentStart;
      if (text.startsWith('\r\n', cursor)) {
        contentStart = cursor + 2;
      } else if (cursor < text.length && text.codeUnitAt(cursor) == 0x0A) {
        contentStart = cursor + 1;
      } else if (cursor >= text.length) {
        contentStart = cursor;
      } else {
        // Not actually a boundary line (for example `--boundaryXYZ`).
        continue;
      }

      delimiters.add(_Delimiter(index, contentStart, closing));
      if (closing) break;
      search = contentStart;
    }

    final parts = <MultipartPart>[];
    for (var i = 0; i < delimiters.length; i++) {
      final current = delimiters[i];
      if (current.closing) continue;
      final next = i + 1 < delimiters.length ? delimiters[i + 1] : null;
      final end = next?.start ?? text.length;
      if (end < current.contentStart) continue;

      var bodyEnd = end;
      // The line break before the next delimiter belongs to the boundary,
      // not to the part body.
      if (bodyEnd > current.contentStart &&
          text.codeUnitAt(bodyEnd - 1) == 0x0A) {
        bodyEnd--;
        if (bodyEnd > current.contentStart &&
            text.codeUnitAt(bodyEnd - 1) == 0x0D) {
          bodyEnd--;
        }
      } else if (bodyEnd > current.contentStart &&
          text.codeUnitAt(bodyEnd - 1) == 0x0D) {
        bodyEnd--;
      }

      final part = _parsePart(
        text.substring(current.contentStart, bodyEnd),
        bytes,
        current.contentStart,
      );
      if (part != null) parts.add(part);
    }
    return parts;
  } catch (_) {
    // A body is untrusted input; never let a malformed one break the viewer.
    return const [];
  }
}

/// One gRPC length-prefixed message.
class GrpcMessage {
  const GrpcMessage({required this.compressed, required this.payload});

  /// Whether bit 0 of the frame flag was set (the payload may be compressed).
  final bool compressed;

  /// Message bytes, excluding the five-byte frame header.
  final Uint8List payload;
}

/// Splits a gRPC body into messages.
///
/// Each frame is one flag byte plus a big-endian uint32 length. Frames with a
/// truncated header or payload, or trailing bytes, are ignored rather than
/// treated as errors.
List<GrpcMessage> parseGrpcFrames(Uint8List bytes) {
  final messages = <GrpcMessage>[];
  var offset = 0;
  while (offset + 5 <= bytes.length) {
    final compressed = (bytes[offset] & 0x01) != 0;
    final length =
        (bytes[offset + 1] << 24) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 8) |
        bytes[offset + 4];
    final end = offset + 5 + length;
    if (end > bytes.length) break;
    messages.add(
      GrpcMessage(
        compressed: compressed,
        payload: Uint8List.sublistView(bytes, offset + 5, end),
      ),
    );
    offset = end;
  }
  return messages;
}

/// Renders up to [maxBytes] of [bytes] as a classic hex dump.
///
/// One row per 16 bytes: an eight-digit offset, the hex bytes and an ASCII
/// gutter where non-printable bytes become `.`. When the input is longer than
/// [maxBytes], a one-line truncation note is appended.
String hexDump(Uint8List bytes, {int maxBytes = 256 * 1024}) {
  final limit = maxBytes < 0 ? 0 : maxBytes;
  final shown = bytes.length <= limit ? bytes.length : limit;
  final buffer = StringBuffer();

  for (var offset = 0; offset < shown; offset += 16) {
    final end = offset + 16 <= shown ? offset + 16 : shown;
    final slots = <String>[];
    final ascii = StringBuffer();
    for (var slot = 0; slot < 16; slot++) {
      final index = offset + slot;
      if (index < end) {
        final byte = bytes[index];
        slots.add(byte.toRadixString(16).padLeft(2, '0'));
        ascii.write(
          byte >= 0x20 && byte <= 0x7E ? String.fromCharCode(byte) : '.',
        );
      } else {
        slots.add('  ');
      }
    }
    final hexOffset = offset.toRadixString(16).padLeft(8, '0');
    buffer.writeln('$hexOffset  ${slots.join(' ')}  |$ascii|');
  }

  if (shown < bytes.length) {
    if (buffer.isNotEmpty) buffer.writeln();
    buffer.write('… truncated: showing $shown of ${bytes.length} bytes');
  }

  final rendered = buffer.toString();
  return rendered.endsWith('\n')
      ? rendered.substring(0, rendered.length - 1)
      : rendered;
}

/// Human-readable byte count using the same units as the capture list.
String describeBytes(int length) {
  final count = length < 0 ? 0 : length;
  if (count < 1024) return '$count B';
  const units = ['kB', 'MB', 'GB', 'TB'];
  var value = count / 1024;
  var unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return '${value.toStringAsFixed(1)} ${units[unit]}';
}

/// Heuristic for whether [bytes] should be shown as text.
///
/// Valid UTF-8 without NULs and without a significant share of control
/// characters qualifies. This is deliberately conservative so random binary
/// data does not fill the viewer with replacement characters.
bool isProbablyText(Uint8List bytes) {
  if (bytes.isEmpty) return true;
  final String text;
  try {
    text = utf8.decode(bytes);
  } on FormatException {
    return false;
  }
  var controls = 0;
  for (final rune in text.runes) {
    if (rune == 0x00) return false;
    if (rune < 0x20 && rune != 0x09 && rune != 0x0A && rune != 0x0D) {
      controls++;
    } else if (rune == 0x7F) {
      controls++;
    }
  }
  return controls == 0 || controls * 100 <= text.length * 2;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

class _Delimiter {
  const _Delimiter(this.start, this.contentStart, this.closing);

  final int start;
  final int contentStart;
  final bool closing;
}

class _PartHeaderSplit {
  const _PartHeaderSplit(this.headerEnd, this.bodyStart);

  final int headerEnd;
  final int bodyStart;
}

MultipartPart? _parsePart(String segment, Uint8List bytes, int offset) {
  final split = _splitPart(segment);
  final headerText = split == null ? '' : segment.substring(0, split.headerEnd);
  final bodyStart = split?.bodyStart ?? 0;

  final headers = <String, String>{};
  for (final rawLine in headerText.split('\n')) {
    var line = rawLine;
    if (line.endsWith('\r')) line = line.substring(0, line.length - 1);
    if (line.isEmpty) continue;
    final colon = line.indexOf(':');
    if (colon <= 0) continue;
    final name = line.substring(0, colon).trim().toLowerCase();
    if (name.isEmpty) continue;
    headers[name] = line.substring(colon + 1).trim();
  }

  final disposition = _parseParameters(headers['content-disposition']);
  final bodyLength = (segment.length - bodyStart).clamp(
    0,
    bytes.length - offset,
  );
  final payload = bodyLength <= 0
      ? Uint8List(0)
      : Uint8List.sublistView(
          bytes,
          offset + bodyStart,
          offset + bodyStart + bodyLength,
        );

  return MultipartPart(
    headers: headers,
    name: disposition['name'] ?? '',
    filename: disposition['filename'],
    contentType: headers['content-type'],
    body: payload,
  );
}

/// Finds the blank line separating headers from the body using LF or CRLF.
_PartHeaderSplit? _splitPart(String segment) {
  var position = 0;
  while (position <= segment.length) {
    final newline = segment.indexOf('\n', position);
    if (newline < 0) return null;
    var line = segment.substring(position, newline);
    if (line.endsWith('\r')) line = line.substring(0, line.length - 1);
    if (line.isEmpty) {
      return _PartHeaderSplit(position, newline + 1);
    }
    position = newline + 1;
  }
  return null;
}

Map<String, String> _parseParameters(String? value) {
  final result = <String, String>{};
  if (value == null) return result;

  var index = value.indexOf(';');
  if (index < 0) return result;

  while (index < value.length) {
    index++; // skip ';'
    while (index < value.length && _isSpace(value.codeUnitAt(index))) {
      index++;
    }
    final keyStart = index;
    while (index < value.length) {
      final unit = value.codeUnitAt(index);
      if (unit == 0x3D || unit == 0x3B || _isSpace(unit)) break; // = ; space
      index++;
    }
    final key = value.substring(keyStart, index).trim().toLowerCase();
    while (index < value.length && _isSpace(value.codeUnitAt(index))) {
      index++;
    }
    if (key.isEmpty ||
        index >= value.length ||
        value.codeUnitAt(index) != 0x3D) {
      final next = value.indexOf(';', index);
      if (next < 0) break;
      index = next;
      continue;
    }
    index++; // skip '='
    while (index < value.length && _isSpace(value.codeUnitAt(index))) {
      index++;
    }

    final buffer = StringBuffer();
    if (index < value.length && value.codeUnitAt(index) == 0x22) {
      index++; // skip opening quote
      while (index < value.length) {
        final unit = value.codeUnitAt(index);
        if (unit == 0x5C && index + 1 < value.length) {
          buffer.writeCharCode(value.codeUnitAt(index + 1));
          index += 2;
          continue;
        }
        if (unit == 0x22) {
          index++;
          break;
        }
        buffer.writeCharCode(unit);
        index++;
      }
      // Move past anything up to the next parameter.
      final next = value.indexOf(';', index);
      index = next < 0 ? value.length : next;
    } else {
      final next = value.indexOf(';', index);
      final end = next < 0 ? value.length : next;
      buffer.write(value.substring(index, end).trim());
      index = end;
    }
    if (key.isNotEmpty) result[key] = buffer.toString();
  }

  // RFC 5987 extended filename, if present.
  final extended = result['filename*'];
  if (extended != null) {
    final marker = extended.indexOf("''");
    final encoded = marker >= 0 ? extended.substring(marker + 2) : extended;
    try {
      result['filename'] = Uri.decodeComponent(encoded);
    } catch (_) {
      // Keep the plain filename parameter when percent-decoding fails.
    }
  }
  return result;
}

bool _isSpace(int unit) => unit == 0x20 || unit == 0x09;

String? _boundaryOf(String contentType) {
  final match = RegExp(
    r'''boundary\s*=\s*(?:"([^"]*)"|([^;]*))''',
    caseSensitive: false,
  ).firstMatch(contentType);
  if (match == null) return null;
  final quoted = match.group(1);
  if (quoted != null) return quoted;
  final value = match.group(2)?.trim();
  return value == null || value.isEmpty ? null : value;
}

String _essence(String? contentType) {
  if (contentType == null) return '';
  final semicolon = contentType.indexOf(';');
  final value = semicolon < 0
      ? contentType
      : contentType.substring(0, semicolon);
  return value.trim().toLowerCase();
}

String _jsonSource(String text) {
  var source = text.trim();
  if (source.startsWith('\uFEFF')) source = source.substring(1).trimLeft();
  return source;
}

BodyKind _sniff(Uint8List bytes) {
  if (bytes.isEmpty) return BodyKind.text;
  if (!isProbablyText(bytes)) return BodyKind.binary;
  final text = utf8.decode(bytes);
  final candidate = _jsonSource(text);
  if (candidate.startsWith('{') || candidate.startsWith('[')) {
    final value = decodeJson(text);
    if (value is Map || value is List) return BodyKind.json;
  }
  return BodyKind.text;
}
