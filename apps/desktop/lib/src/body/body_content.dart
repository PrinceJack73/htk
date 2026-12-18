/// Content-aware body helpers.
///
/// Pure Dart only: no Flutter widgets, no platform channels and no new
/// packages. Decompression of gzip/deflate gRPC messages uses `dart:io`
/// (`gzip`/`zlib`), so this library is for native desktop/mobile, not web.
/// The body inspector uses these to decide how to render a captured
/// request or response body and to turn common encodings (JSON, multipart,
/// gRPC frames) into inspectable values.
library;

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

/// How a captured body should be presented.
enum BodyKind {
  json,
  text,
  html,
  xml,
  image,
  form,
  multipart,
  grpc,
  protobuf,
  binary,
}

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
    if (type.contains('protobuf')) return BodyKind.protobuf;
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

/// Decodes [text] as JSON while distinguishing valid JSON `null` from failure.
///
/// A leading UTF-8 BOM is tolerated because browsers and some APIs emit one.
({bool valid, Object? value}) tryDecodeJson(String text) {
  final source = _jsonSource(text);
  if (source.isEmpty) return (valid: false, value: null);
  try {
    return (valid: true, value: jsonDecode(source));
  } on FormatException {
    return (valid: false, value: null);
  }
}

/// True when [text] is valid JSON according to `dart:convert`.
///
/// A leading UTF-8 BOM is tolerated because browsers and some APIs emit one.
bool isJson(String text) => tryDecodeJson(text).valid;

/// Decodes [text] as JSON, returning null when it is not valid JSON.
///
/// JSON `null` is also valid, so callers that need to distinguish the two
/// should use [tryDecodeJson] or check [isJson] first.
Object? decodeJson(String text) => tryDecodeJson(text).value;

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
  final decoded = tryDecodeJson(text);
  if (!decoded.valid) return null;
  return prettyJson(decoded.value);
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
  const GrpcMessage({
    required this.compressed,
    required this.payload,
    this.decompressed = false,
    this.decompressionError,
  });

  /// Whether bit 0 of the frame flag was set (the payload may be compressed).
  final bool compressed;

  /// Message bytes, excluding the five-byte frame header. When
  /// [decompressed] is true these are the inflated bytes.
  final Uint8List payload;

  /// Whether [payload] was inflated according to `grpc-encoding`.
  final bool decompressed;

  /// Why inflation failed for a compressed message, or null. The payload
  /// stays compressed so the caller can fall back to hex.
  final String? decompressionError;
}

/// Splits a gRPC body into messages.
///
/// Each frame is one flag byte plus a big-endian uint32 length. Frames with a
/// truncated header or payload, or trailing bytes, are ignored rather than
/// treated as errors.
///
/// This treats every frame as a message. Use [decodeGrpcBody] for gRPC-Web
/// bodies, which also decodes base64 `-text` content and separates trailer
/// frames.
List<GrpcMessage> parseGrpcFrames(Uint8List bytes) {
  final messages = <GrpcMessage>[];
  var offset = 0;
  while (offset + 5 <= bytes.length) {
    final compressed = (bytes[offset] & 0x01) != 0;
    final length = _uint32be(bytes, offset + 1);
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

/// True when [contentType] is a gRPC-Web type (binary or `-text`).
bool isGrpcWebContentType(String? contentType) =>
    _essence(contentType).startsWith('application/grpc-web');

/// True when [contentType] is the base64 `gRPC-Web text` variant.
bool isGrpcTextContentType(String? contentType) =>
    _essence(contentType).startsWith('application/grpc-web-text');

/// True when [contentType] declares a protobuf message payload.
///
/// Covers `application/protobuf`, `application/x-protobuf`,
/// `application/vnd.google.protobuf` and similar vendor types. gRPC bodies
/// are framed, so they are reported by [detectBodyKind] as gRPC instead.
bool isProtobufContentType(String? contentType) =>
    _essence(contentType).contains('protobuf');

/// A decoded gRPC or gRPC-Web body.
class GrpcBody {
  const GrpcBody({
    required this.messages,
    this.trailers = const {},
    this.trailingBytes = 0,
    this.web = false,
    this.textEncoded = false,
    this.encoding,
    this.decompressed = false,
    this.compressionError,
    this.error,
  });

  /// Complete messages, in order. Trailer frames are not included.
  final List<GrpcMessage> messages;

  /// Fields from the (last) gRPC-Web trailer frame, lower-cased names.
  final Map<String, String> trailers;

  /// Bytes after the last complete frame, usually a partial frame header or
  /// payload. They are ignored rather than reported as an error.
  final int trailingBytes;

  /// Whether the content type is gRPC-Web rather than native gRPC.
  final bool web;

  /// Whether the body was base64 (`gRPC-Web text`) and decoded first.
  final bool textEncoded;

  /// Normalized `grpc-encoding` header value (`gzip`, `deflate`, `identity`,
  /// or an unsupported token), or null when the header was absent.
  final String? encoding;

  /// True when at least one compressed message was inflated.
  final bool decompressed;

  /// Why the body could not be inflated (unsupported encoding). Per-message
  /// failures are on [GrpcMessage.decompressionError].
  final String? compressionError;

  /// Decode failure for `-text` bodies (invalid or URL-safe base64).
  final String? error;

  bool get hasTrailerFrame => trailers.isNotEmpty;
}

/// Decodes a native gRPC or gRPC-Web body, including base64 `-text` bodies and
/// gRPC-Web trailer frames.
///
/// [encoding] is the `grpc-encoding` header value. When a message has its
/// compressed bit set, `gzip` and `deflate` payloads are inflated before they
/// are returned. `identity` (or no header) means the flagged payload is already
/// uncompressed. Any other encoding is reported in
/// [GrpcBody.compressionError] and the compressed bytes are kept, so the
/// renderer can fall back to hex.
///
/// Never throws: malformed base64 becomes [GrpcBody.error], malformed
/// compressed data becomes [GrpcMessage.decompressionError], and partial or
/// trailing frames are counted in [GrpcBody.trailingBytes].
GrpcBody decodeGrpcBody(
  String? contentType,
  Uint8List bytes, {
  String? encoding,
}) {
  final web = isGrpcWebContentType(contentType);
  final textEncoded = isGrpcTextContentType(contentType);
  var framing = bytes;

  if (textEncoded) {
    final decoded = _decodeGrpcWebText(bytes);
    if (decoded.error != null) {
      return GrpcBody(
        messages: const [],
        web: web,
        textEncoded: true,
        encoding: _normalizeGrpcEncoding(encoding),
        error: decoded.error,
      );
    }
    framing = decoded.bytes ?? Uint8List(0);
  }

  final normalized = _normalizeGrpcEncoding(encoding);
  final inflation = _grpcInflater(normalized);
  final messages = <GrpcMessage>[];
  final trailers = <String, String>{};
  var anyDecompressed = false;
  var offset = 0;
  while (offset + 5 <= framing.length) {
    final flag = framing[offset];
    final length = _uint32be(framing, offset + 1);
    final start = offset + 5;
    final end = start + length;
    if (end > framing.length) break;
    final payload = Uint8List.sublistView(framing, start, end);
    if (web && (flag & 0x80) != 0) {
      _parseGrpcTrailerBlock(payload, trailers);
    } else {
      final compressed = (flag & 0x01) != 0;
      if (compressed && inflation != null) {
        final inflated = _inflateGrpcMessage(payload, normalized!, inflation);
        if (inflated.error == null) {
          anyDecompressed = true;
          messages.add(
            GrpcMessage(
              compressed: true,
              payload: inflated.bytes!,
              decompressed: true,
            ),
          );
        } else {
          messages.add(
            GrpcMessage(
              compressed: true,
              payload: payload,
              decompressionError: inflated.error,
            ),
          );
        }
      } else {
        // identity/absent means the flag is a no-op; unsupported encodings
        // keep the raw bytes and carry the body-level error.
        messages.add(GrpcMessage(compressed: compressed, payload: payload));
      }
    }
    offset = end;
  }

  return GrpcBody(
    messages: messages,
    trailers: trailers,
    trailingBytes: framing.length - offset,
    web: web,
    textEncoded: textEncoded,
    encoding: normalized,
    decompressed: anyDecompressed,
    compressionError: _grpcEncodingError(normalized, inflation),
  );
}

String? _normalizeGrpcEncoding(String? encoding) {
  final value = encoding?.split(';').first.trim().toLowerCase();
  if (value == null || value.isEmpty) return null;
  return value;
}

typedef _GrpcInflater = List<int> Function(List<int> bytes);

_GrpcInflater? _grpcInflater(String? encoding) {
  return switch (encoding) {
    'gzip' => gzip.decode,
    'deflate' => zlib.decode,
    _ => null,
  };
}

String? _grpcEncodingError(String? encoding, _GrpcInflater? inflation) {
  if (encoding == null || inflation != null) return null;
  if (encoding == 'identity') return null;
  return 'Unsupported grpc-encoding "$encoding"; showing the compressed '
      'bytes. gzip and deflate are supported.';
}

({Uint8List? bytes, String? error}) _inflateGrpcMessage(
  Uint8List payload,
  String encoding,
  _GrpcInflater inflater,
) {
  try {
    return (bytes: Uint8List.fromList(inflater(payload)), error: null);
  } catch (_) {
    // A body is untrusted input; a broken compressed message must not break
    // the viewer.
    return (
      bytes: null,
      error:
          'Could not decompress the gRPC message with "$encoding"; '
          'showing the compressed bytes.',
    );
  }
}

/// Decodes the standard-base64 body of a `gRPC-Web text` request.
///
/// Whitespace is ignored and missing padding is tolerated. URL-safe base64 is
/// rejected because gRPC-Web specifies the standard alphabet.
({Uint8List? bytes, String? error}) _decodeGrpcWebText(Uint8List bytes) {
  var text = utf8.decode(bytes, allowMalformed: true);
  text = text.replaceAll(RegExp(r'\s+'), '');
  if (text.isEmpty) return (bytes: Uint8List(0), error: null);
  if (text.contains('-') || text.contains('_')) {
    return (
      bytes: null,
      error:
          'URL-safe base64 is not supported for gRPC-Web text; '
          'the body must use standard base64.',
    );
  }
  final remainder = text.length % 4;
  if (remainder == 1) {
    return (bytes: null, error: 'Invalid base64 in gRPC-Web text body.');
  }
  if (remainder != 0) {
    text = text.padRight(text.length + (4 - remainder), '=');
  }
  try {
    return (bytes: base64.decode(text), error: null);
  } on FormatException {
    return (bytes: null, error: 'Invalid base64 in gRPC-Web text body.');
  }
}

/// Parses an HTTP/1-style trailer block from a gRPC-Web trailer frame.
void _parseGrpcTrailerBlock(Uint8List payload, Map<String, String> trailers) {
  final text = utf8.decode(payload, allowMalformed: true);
  for (final rawLine in text.split('\n')) {
    var line = rawLine;
    if (line.endsWith('\r')) line = line.substring(0, line.length - 1);
    if (line.isEmpty) continue;
    final colon = line.indexOf(':');
    if (colon <= 0) continue;
    final name = line.substring(0, colon).trim().toLowerCase();
    final value = line.substring(colon + 1).trim();
    if (name.isNotEmpty) trailers[name] = value;
  }
}

// ---------------------------------------------------------------------------
// Schema-less protobuf wire decoding
// ---------------------------------------------------------------------------

/// Human-readable name for a protobuf wire type (`0`, `1`, `2`, `5`).
String protobufWireTypeLabel(int wireType) => switch (wireType) {
  0 => 'varint',
  1 => '64-bit',
  2 => 'length-delimited',
  5 => '32-bit',
  _ => 'wire $wireType',
};

/// One field decoded from a protobuf message without a schema.
///
/// Exactly one of [varint], [fixed], [text], [bytes] or [message] is set,
/// according to [wireType].
class ProtobufField {
  const ProtobufField({
    required this.number,
    required this.wireType,
    this.varint,
    this.fixed,
    this.text,
    this.bytes,
    this.message,
    this.truncated = false,
  });

  /// Field number from the key (always at least 1).
  final int number;

  /// Wire type: 0 (varint), 1 (64-bit), 2 (length-delimited) or 5 (32-bit).
  final int wireType;

  /// Value for wire type 0.
  final int? varint;

  /// Value for wire types 1 and 5, little-endian.
  final int? fixed;

  /// Printable UTF-8 value for a length-delimited field, if it was text.
  final String? text;

  /// Raw value for a length-delimited field that was neither text nor a
  /// cleanly nested message.
  final Uint8List? bytes;

  /// Nested fields when the length-delimited bytes parsed as a message.
  final List<ProtobufField>? message;

  /// True when a nested message was not decoded because a depth or field cap
  /// was reached.
  final bool truncated;
}

/// Result of [decodeProtobuf].
class ProtobufDecode {
  const ProtobufDecode({
    required this.fields,
    required this.consumed,
    this.error,
    this.truncated = false,
  });

  /// Fields decoded before the end of the message or the first error.
  final List<ProtobufField> fields;

  /// Number of bytes consumed from the input.
  final int consumed;

  /// Why decoding stopped before the end, or null for a complete message.
  final String? error;

  /// True when a depth or field cap stopped decoding early.
  final bool truncated;

  /// True when the whole input decoded without malformed bytes.
  bool get isComplete => error == null && !truncated;
}

const int _maxProtobufFieldNumber = 0x1FFFFFFF;

/// Decodes a protobuf wire-format message without a schema.
///
/// Supports wire types 0 (varint), 1 (64-bit), 2 (length-delimited) and 5
/// (32-bit). Length-delimited values are shown as text when printable, as a
/// nested message when the bytes decode cleanly, and as raw bytes otherwise.
/// Malformed input yields a [ProtobufDecode.error] plus any fields decoded so
/// far; this function never throws.
ProtobufDecode decodeProtobuf(
  Uint8List bytes, {
  int maxDepth = 8,
  int maxFields = 512,
}) {
  final budget = _ProtobufBudget(maxFields < 0 ? 0 : maxFields);
  final reader = _ProtobufReader(bytes, budget);
  return reader.readMessage(0, maxDepth < 0 ? 0 : maxDepth);
}

class _ProtobufBudget {
  _ProtobufBudget(this.max);

  final int max;
  int count = 0;
}

class _ProtobufReader {
  _ProtobufReader(this.bytes, this.budget);

  final Uint8List bytes;
  final _ProtobufBudget budget;
  int offset = 0;

  ProtobufDecode readMessage(int depth, int maxDepth) {
    final fields = <ProtobufField>[];
    String? error;
    var truncated = false;

    while (offset < bytes.length) {
      if (budget.count >= budget.max) {
        truncated = true;
        break;
      }
      final keyOffset = offset;
      final key = _readVarint();
      if (key == null) {
        error = 'Truncated field key at byte $keyOffset.';
        break;
      }
      final number = key >> 3;
      final wireType = key & 0x07;
      if (number < 1 || number > _maxProtobufFieldNumber) {
        error = 'Invalid field number $number at byte $keyOffset.';
        break;
      }
      if (wireType != 0 && wireType != 1 && wireType != 2 && wireType != 5) {
        error =
            'Unsupported wire type $wireType for field $number '
            'at byte $keyOffset.';
        break;
      }

      budget.count++;

      switch (wireType) {
        case 0:
          final varintValue = _readVarint();
          if (varintValue == null) {
            error = 'Truncated varint for field $number.';
            return _finish(fields, error, truncated);
          }
          fields.add(
            ProtobufField(
              number: number,
              wireType: wireType,
              varint: varintValue,
            ),
          );
        case 1:
          if (offset + 8 > bytes.length) {
            error = 'Truncated 64-bit value for field $number.';
            return _finish(fields, error, truncated);
          }
          final fixed64Value = _readFixed(8);
          fields.add(
            ProtobufField(
              number: number,
              wireType: wireType,
              fixed: fixed64Value,
            ),
          );
        case 5:
          if (offset + 4 > bytes.length) {
            error = 'Truncated 32-bit value for field $number.';
            return _finish(fields, error, truncated);
          }
          final fixed32Value = _readFixed(4);
          fields.add(
            ProtobufField(
              number: number,
              wireType: wireType,
              fixed: fixed32Value,
            ),
          );
        case 2:
          final lengthValue = _readVarint();
          if (lengthValue == null) {
            error = 'Truncated length for field $number.';
            return _finish(fields, error, truncated);
          }
          if (lengthValue < 0 || lengthValue > bytes.length - offset) {
            error =
                'Length $lengthValue for field $number runs past the end of '
                'the message.';
            return _finish(fields, error, truncated);
          }
          final start = offset;
          final end = start + lengthValue;
          offset = end;
          final payload = Uint8List.sublistView(bytes, start, end);
          final parsed = _decodeLengthDelimited(
            payload,
            number: number,
            depth: depth,
            maxDepth: maxDepth,
          );
          fields.add(parsed.field);
          if (parsed.truncated) truncated = true;
      }
    }

    return _finish(fields, error, truncated);
  }

  _LengthDelimited _decodeLengthDelimited(
    Uint8List payload, {
    required int number,
    required int depth,
    required int maxDepth,
  }) {
    if (payload.isEmpty) {
      return _LengthDelimited(
        ProtobufField(number: number, wireType: 2, bytes: payload),
      );
    }
    final text = _printableText(payload);
    if (text != null) {
      return _LengthDelimited(
        ProtobufField(number: number, wireType: 2, text: text),
      );
    }
    if (depth < maxDepth) {
      final nested = _ProtobufReader(payload, budget);
      final result = nested.readMessage(depth + 1, maxDepth);
      if (result.error == null &&
          result.consumed == payload.length &&
          result.fields.isNotEmpty) {
        return _LengthDelimited(
          ProtobufField(
            number: number,
            wireType: 2,
            message: result.fields,
            truncated: result.truncated,
          ),
          truncated: result.truncated,
        );
      }
    }
    return _LengthDelimited(
      ProtobufField(
        number: number,
        wireType: 2,
        bytes: payload,
        truncated: depth >= maxDepth,
      ),
      truncated: depth >= maxDepth,
    );
  }

  ProtobufDecode _finish(
    List<ProtobufField> fields,
    String? error,
    bool truncated,
  ) => ProtobufDecode(
    fields: fields,
    consumed: offset,
    error: error,
    truncated: truncated,
  );

  /// Reads a base-128 varint. Returns null when truncated or longer than ten
  /// bytes. Values that do not fit a signed 64-bit int keep their bits; the
  /// UI renders them as unsigned.
  int? _readVarint() {
    var result = 0;
    for (var index = 0; index < 10; index++) {
      if (offset >= bytes.length) return null;
      final byte = bytes[offset++];
      if (index < 9) {
        result |= (byte & 0x7F) << (7 * index);
      } else {
        // Only one bit of the tenth byte belongs to a 64-bit value.
        result |= (byte & 0x01) << 63;
      }
      if ((byte & 0x80) == 0) return result;
    }
    return null;
  }

  /// Reads [count] little-endian bytes as an int (truncated to 64 bits).
  int _readFixed(int count) {
    var value = 0;
    for (var index = 0; index < count; index++) {
      value |= bytes[offset + index] << (8 * index);
    }
    offset += count;
    return value;
  }
}

class _LengthDelimited {
  const _LengthDelimited(this.field, {this.truncated = false});

  final ProtobufField field;
  final bool truncated;
}

/// Returns [bytes] as text when every rune is printable, otherwise null.
String? _printableText(Uint8List bytes) {
  final String text;
  try {
    text = utf8.decode(bytes);
  } on FormatException {
    return null;
  }
  for (final rune in text.runes) {
    if (rune == 0x7F) return null;
    if (rune < 0x20 && rune != 0x09 && rune != 0x0A && rune != 0x0D) {
      return null;
    }
  }
  return text;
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

int _uint32be(Uint8List bytes, int offset) =>
    (bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3];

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
