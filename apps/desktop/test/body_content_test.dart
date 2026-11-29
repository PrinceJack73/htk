import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/body/body_content.dart';

Uint8List _latin1(String text) => Uint8List.fromList(latin1.encode(text));

Uint8List _bytes(List<int> values) => Uint8List.fromList(values);

Uint8List _frame(
  List<int> payload, {
  bool compressed = false,
  bool trailer = false,
}) {
  final builder = BytesBuilder();
  builder.addByte(trailer ? 0x80 : (compressed ? 1 : 0));
  final length = payload.length;
  builder.add([
    (length >> 24) & 0xFF,
    (length >> 16) & 0xFF,
    (length >> 8) & 0xFF,
    length & 0xFF,
  ]);
  builder.add(payload);
  return builder.toBytes();
}

Uint8List _trailerFrame(String block) =>
    _frame(utf8.encode(block), trailer: true);

List<int> _pbKey(int number, int wireType) => _varint((number << 3) | wireType);

List<int> _varint(int value) {
  final out = <int>[];
  var remaining = value;
  while (remaining >= 0x80) {
    out.add((remaining & 0x7F) | 0x80);
    remaining >>= 7;
  }
  out.add(remaining);
  return out;
}

List<int> _pbVarintField(int number, int value) => [
  ..._pbKey(number, 0),
  ..._varint(value),
];

List<int> _pbFixed32Field(int number, int value) => [
  ..._pbKey(number, 5),
  value & 0xFF,
  (value >> 8) & 0xFF,
  (value >> 16) & 0xFF,
  (value >> 24) & 0xFF,
];

List<int> _pbFixed64Field(int number, int value) => [
  ..._pbKey(number, 1),
  for (var shift = 0; shift < 64; shift += 8) (value >> shift) & 0xFF,
];

List<int> _pbBytesField(int number, List<int> bytes) => [
  ..._pbKey(number, 2),
  ..._varint(bytes.length),
  ...bytes,
];

void main() {
  group('detectBodyKind', () {
    test('detects declared content types', () {
      expect(
        detectBodyKind('application/json; charset=utf-8', _bytes([])),
        BodyKind.json,
      );
      expect(
        detectBodyKind('application/problem+json', _bytes([])),
        BodyKind.json,
      );
      expect(
        detectBodyKind('application/grpc+proto', _bytes([])),
        BodyKind.grpc,
      );
      expect(detectBodyKind('application/grpc', _bytes([])), BodyKind.grpc);
      expect(
        detectBodyKind('multipart/form-data; boundary=x', _bytes([])),
        BodyKind.multipart,
      );
      expect(
        detectBodyKind('application/x-www-form-urlencoded', _bytes([])),
        BodyKind.form,
      );
      expect(
        detectBodyKind('text/html; charset=UTF-8', _bytes([])),
        BodyKind.html,
      );
      expect(
        detectBodyKind('application/xhtml+xml', _bytes([])),
        BodyKind.html,
      );
      expect(detectBodyKind('application/atom+xml', _bytes([])), BodyKind.xml);
      expect(detectBodyKind('text/xml', _bytes([])), BodyKind.xml);
      expect(detectBodyKind('image/png', _bytes([])), BodyKind.image);
      expect(detectBodyKind('image/svg+xml', _bytes([])), BodyKind.image);
    });

    test('content type wins over the bytes', () {
      final json = _bytes(utf8.encode('{"ok":true}'));
      expect(detectBodyKind('text/plain', json), BodyKind.text);
      expect(
        detectBodyKind('application/json', _bytes([0, 1, 2])),
        BodyKind.json,
      );
      expect(detectBodyKind('application/json', _bytes([])), BodyKind.json);
      expect(detectBodyKind('image/png', _bytes([])), BodyKind.image);
    });

    test('sniffs JSON without a content type', () {
      expect(
        detectBodyKind(null, _bytes(utf8.encode('{"a":1}'))),
        BodyKind.json,
      );
      expect(
        detectBodyKind(null, _bytes(utf8.encode('  [1, 2, 3]\n'))),
        BodyKind.json,
      );
      expect(
        detectBodyKind(null, _bytes(utf8.encode('\uFEFF{"a":1}'))),
        BodyKind.json,
      );
    });

    test('falls back to text and binary', () {
      expect(detectBodyKind(null, _bytes([])), BodyKind.text);
      expect(
        detectBodyKind(null, _bytes(utf8.encode('hello, world'))),
        BodyKind.text,
      );
      expect(detectBodyKind(null, _bytes(utf8.encode('héllo'))), BodyKind.text);
      // A lone JSON string is not singled out as JSON.
      expect(
        detectBodyKind(null, _bytes(utf8.encode('"hello"'))),
        BodyKind.text,
      );
      expect(detectBodyKind(null, _bytes([0x00, 0x01, 0x02])), BodyKind.binary);
      expect(detectBodyKind(null, _bytes([0xC3, 0x28])), BodyKind.binary);
      expect(
        detectBodyKind('application/octet-stream', _bytes(utf8.encode('text'))),
        BodyKind.text,
      );
    });
  });

  group('JSON helpers', () {
    test('recognises valid JSON and rejects malformed input', () {
      expect(isJson('{"a":1}'), isTrue);
      expect(isJson(' [] '), isTrue);
      expect(isJson('null'), isTrue);
      expect(isJson('true'), isTrue);
      expect(isJson('42'), isTrue);
      expect(isJson('"text"'), isTrue);
      expect(isJson('{"a":1,}'), isFalse);
      expect(isJson("{'a':1}"), isFalse);
      expect(isJson('NaN'), isFalse);
      expect(isJson(''), isFalse);
      expect(isJson('   '), isFalse);
      expect(isJson('\uFEFF{"a":1}'), isTrue);
    });

    test('decodes values and tolerates failures', () {
      expect(decodeJson('{"a":1}'), {'a': 1});
      expect(decodeJson('[1,2]'), [1, 2]);
      expect(decodeJson('"x"'), 'x');
      expect(decodeJson('null'), isNull);
      expect(decodeJson('not json'), isNull);
      expect(decodeJson(''), isNull);
    });

    test('pretty prints nested JSON and preserves escapes', () {
      expect(
        prettyPrintJson('{"a":1,"b":[1,2]}'),
        '{\n'
        '  "a": 1,\n'
        '  "b": [\n'
        '    1,\n'
        '    2\n'
        '  ]\n'
        '}',
      );
      expect(prettyPrintJson('null'), 'null');
      expect(prettyPrintJson('not json'), isNull);
      expect(prettyPrintJson('{"x":"\\u00e9"}'), contains('é'));
      expect(prettyPrintJson('{"a":1,"a":2}'), contains('"a": 2'));
    });

    test('prettyJson falls back for non-JSON values', () {
      expect(prettyJson({'a': 1}), contains('"a": 1'));
      expect(prettyJson(double.nan), isNotEmpty);
    });
  });

  group('parseMultipart', () {
    test('parses text and binary parts with CRLF', () {
      final body = _latin1(
        'preamble\r\n'
        '--AaB03x\r\n'
        'Content-Disposition: form-data; name="note"\r\n'
        'Content-Type: text/plain\r\n'
        '\r\n'
        'hello\r\n'
        '--AaB03x\r\n'
        'Content-Disposition: form-data; name="file"; filename="data.bin"\r\n'
        'Content-Type: application/octet-stream\r\n'
        '\r\n'
        '\x00\x01\x02\xff\r\n'
        '--AaB03x--\r\n'
        'epilogue',
      );

      final parts = parseMultipart(
        'multipart/form-data; boundary=AaB03x',
        body,
      );

      expect(parts, hasLength(2));
      expect(parts[0].name, 'note');
      expect(parts[0].filename, isNull);
      expect(parts[0].contentType, 'text/plain');
      expect(parts[0].headers['content-disposition'], contains('form-data'));
      expect(utf8.decode(parts[0].body), 'hello');

      expect(parts[1].name, 'file');
      expect(parts[1].filename, 'data.bin');
      expect(parts[1].contentType, 'application/octet-stream');
      expect(parts[1].body, [0x00, 0x01, 0x02, 0xFF]);
    });

    test('accepts quoted boundaries and bare LF line endings', () {
      final body = _latin1(
        '--a b\n'
        'Content-Disposition: form-data; name="x"\n'
        '\n'
        'line1\n'
        'line2\n'
        '--a b--\n',
      );
      final parts = parseMultipart('multipart/form-data; boundary="a b"', body);
      expect(parts, hasLength(1));
      expect(parts.single.name, 'x');
      expect(utf8.decode(parts.single.body), 'line1\nline2');
    });

    test('keeps boundary-like text that is not at the start of a line', () {
      final body = _latin1(
        '--b\r\n'
        'Content-Disposition: form-data; name="x"\r\n'
        '\r\n'
        'hello--b world\r\n'
        '--b--\r\n',
      );
      final parts = parseMultipart('multipart/form-data; boundary=b', body);
      expect(parts, hasLength(1));
      expect(utf8.decode(parts.single.body), 'hello--b world');
    });

    test('tolerates missing headers and empty parts', () {
      final body = _latin1(
        '--b\r\n'
        '\r\n'
        'value\r\n'
        '--b\r\n'
        '\r\n'
        '\r\n'
        '--b--\r\n',
      );
      final parts = parseMultipart('multipart/form-data; boundary=b', body);
      expect(parts, hasLength(2));
      expect(parts[0].name, '');
      expect(utf8.decode(parts[0].body), 'value');
      expect(parts[1].body, isEmpty);
    });

    test('decodes an RFC 5987 filename', () {
      final body = _latin1(
        '--b\r\n'
        "Content-Disposition: form-data; name=\"f\"; filename*=UTF-8''caf%C3%A9.txt\r\n"
        '\r\n'
        'x\r\n'
        '--b--\r\n',
      );
      final parts = parseMultipart('multipart/form-data; boundary=b', body);
      expect(parts.single.filename, 'café.txt');
    });

    test('never throws on malformed input', () {
      expect(parseMultipart('', _latin1('anything')), isEmpty);
      expect(
        parseMultipart('multipart/form-data', _latin1('anything')),
        isEmpty,
      );
      expect(
        parseMultipart('multipart/form-data; boundary=b', _bytes([0, 1, 2])),
        isEmpty,
      );
      expect(
        parseMultipart(
          'multipart/form-data; boundary=b',
          _latin1('--b\r\nbroken header\r\n\r\nbody\r\n--b--'),
        ),
        hasLength(1),
      );
    });
  });

  group('parseGrpcFrames', () {
    test('splits messages and reads the compressed flag', () {
      final bytes = Uint8List.fromList([
        ..._frame(utf8.encode('{"ok":true}'), compressed: true),
        ..._frame([0x00, 0x01, 0xFF]),
        ..._frame([]),
      ]);
      final messages = parseGrpcFrames(bytes);
      expect(messages, hasLength(3));
      expect(messages[0].compressed, isTrue);
      expect(utf8.decode(messages[0].payload), '{"ok":true}');
      expect(messages[1].compressed, isFalse);
      expect(messages[1].payload, [0x00, 0x01, 0xFF]);
      expect(messages[2].payload, isEmpty);
    });

    test('ignores the compressed bit beyond bit 0', () {
      final bytes = _bytes([0x02, 0, 0, 0, 1, 0x41]);
      final messages = parseGrpcFrames(bytes);
      expect(messages.single.compressed, isFalse);
      expect(messages.single.payload, [0x41]);
    });

    test('tolerates partial headers and payloads', () {
      final complete = _frame([1, 2, 3]);
      expect(parseGrpcFrames(_bytes([1, 2, 3, 4])), isEmpty);
      expect(
        parseGrpcFrames(Uint8List.fromList([...complete, 0, 0, 0])),
        hasLength(1),
      );
      expect(parseGrpcFrames(_bytes([0, 0, 0, 0, 5, 1, 2])), isEmpty);
      expect(parseGrpcFrames(_bytes([0, 0xFF, 0xFF, 0xFF, 0xFF, 0])), isEmpty);
      expect(parseGrpcFrames(_bytes([])), isEmpty);
    });
  });

  group('gRPC-Web', () {
    test('detects gRPC-Web and protobuf content types', () {
      for (final type in [
        'application/grpc-web',
        'application/grpc-web+proto',
        'application/grpc-web-text',
        'application/grpc-web-text+proto',
      ]) {
        expect(detectBodyKind(type, _bytes([])), BodyKind.grpc, reason: type);
      }
      expect(
        isGrpcWebContentType('application/grpc-web-text+proto; charset=utf-8'),
        isTrue,
      );
      expect(isGrpcWebContentType('application/grpc+proto'), isFalse);
      expect(isGrpcTextContentType('application/grpc-web-text'), isTrue);
      expect(isGrpcTextContentType('application/grpc-web'), isFalse);

      for (final type in [
        'application/protobuf',
        'application/x-protobuf',
        'application/vnd.google.protobuf',
        'application/vnd.google.protobuf; proto=htk.v1.Event',
      ]) {
        expect(
          detectBodyKind(type, _bytes([])),
          BodyKind.protobuf,
          reason: type,
        );
        expect(isProtobufContentType(type), isTrue, reason: type);
      }
      expect(isProtobufContentType('application/json'), isFalse);
    });

    test('decodes binary frames and a trailer frame', () {
      final bytes = Uint8List.fromList([
        ..._frame([1, 2, 3]),
        ..._frame(utf8.encode('second')),
        ..._trailerFrame('grpc-status: 0\r\ngrpc-message: OK\r\n'),
      ]);
      final body = decodeGrpcBody('application/grpc-web+proto', bytes);

      expect(body.web, isTrue);
      expect(body.textEncoded, isFalse);
      expect(body.error, isNull);
      expect(body.messages, hasLength(2));
      expect(body.messages[0].payload, [1, 2, 3]);
      expect(utf8.decode(body.messages[1].payload), 'second');
      expect(body.trailers['grpc-status'], '0');
      expect(body.trailers['grpc-message'], 'OK');
      expect(body.hasTrailerFrame, isTrue);
      expect(body.trailingBytes, 0);
    });

    test('decodes base64 text bodies with whitespace', () {
      final framed = Uint8List.fromList([
        ..._frame(utf8.encode('{"a":1}')),
        ..._frame([0x00, 0xFF]),
      ]);
      final encoded = base64.encode(framed);
      final body = decodeGrpcBody(
        'application/grpc-web-text+proto',
        _bytes(
          utf8.encode(
            '\n${encoded.substring(0, 10)} ${encoded.substring(10)}\r\n',
          ),
        ),
      );

      expect(body.textEncoded, isTrue);
      expect(body.error, isNull);
      expect(body.messages, hasLength(2));
      expect(utf8.decode(body.messages[0].payload), '{"a":1}');
      expect(body.messages[1].payload, [0x00, 0xFF]);
    });

    test('tolerates missing base64 padding', () {
      final framed = Uint8List.fromList(_frame([1]));
      final encoded = base64.encode(framed).replaceAll('=', '');
      final body = decodeGrpcBody(
        'application/grpc-web-text',
        _bytes(utf8.encode(encoded)),
      );
      expect(body.error, isNull);
      expect(body.messages.single.payload, [1]);
    });

    test('rejects URL-safe base64 with a clear message', () {
      final body = decodeGrpcBody(
        'application/grpc-web-text',
        _bytes(utf8.encode('ab-_')),
      );
      expect(body.messages, isEmpty);
      expect(body.error, contains('URL-safe'));
    });

    test('reports bad base64 without throwing', () {
      final body = decodeGrpcBody(
        'application/grpc-web-text',
        _bytes(utf8.encode('not base64!!!')),
      );
      expect(body.messages, isEmpty);
      expect(body.error, contains('Invalid base64'));
    });

    test('counts trailing bytes after a truncated frame', () {
      final bytes = Uint8List.fromList([
        ..._frame([9]),
        0x00,
        0x00,
        0x00,
      ]);
      final body = decodeGrpcBody('application/grpc-web', bytes);
      expect(body.messages, hasLength(1));
      expect(body.trailingBytes, 3);

      final truncatedPayload = decodeGrpcBody(
        'application/grpc-web',
        _bytes([0x00, 0x00, 0x00, 0x00, 0x09, 0x01]),
      );
      expect(truncatedPayload.messages, isEmpty);
      expect(truncatedPayload.trailingBytes, 6);
    });

    test('native gRPC keeps the same framing rules', () {
      final body = decodeGrpcBody(
        'application/grpc+proto',
        Uint8List.fromList(_frame([4, 5])),
      );
      expect(body.web, isFalse);
      expect(body.messages.single.payload, [4, 5]);
      expect(body.trailers, isEmpty);
    });
  });

  group('gRPC compression', () {
    test('inflates gzip messages and notes the encoding', () {
      final plain = utf8.encode('{"message":"hello grpc"}');
      final compressed = gzip.encode(plain);
      final body = decodeGrpcBody(
        'application/grpc+proto',
        Uint8List.fromList(_frame(compressed, compressed: true)),
        encoding: 'gzip',
      );

      expect(body.error, isNull);
      expect(body.compressionError, isNull);
      expect(body.encoding, 'gzip');
      expect(body.decompressed, isTrue);
      expect(body.messages.single.compressed, isTrue);
      expect(body.messages.single.decompressed, isTrue);
      expect(body.messages.single.decompressionError, isNull);
      expect(utf8.decode(body.messages.single.payload), utf8.decode(plain));
    });

    test('inflates deflate (zlib) messages', () {
      final plain = utf8.encode('deflated grpc payload');
      final compressed = zlib.encode(plain);
      final body = decodeGrpcBody(
        'application/grpc-web+proto',
        Uint8List.fromList([
          ..._frame(compressed, compressed: true),
          ..._frame(utf8.encode('plain')),
        ]),
        encoding: 'deflate',
      );

      expect(body.compressionError, isNull);
      expect(body.decompressed, isTrue);
      expect(utf8.decode(body.messages[0].payload), utf8.decode(plain));
      expect(body.messages[0].decompressed, isTrue);
      // Unflagged messages are left alone.
      expect(body.messages[1].compressed, isFalse);
      expect(body.messages[1].decompressed, isFalse);
      expect(utf8.decode(body.messages[1].payload), 'plain');
    });

    test('identity and an absent header treat flagged bytes as plain', () {
      for (final encoding in [null, 'identity']) {
        final body = decodeGrpcBody(
          'application/grpc+proto',
          Uint8List.fromList(_frame(utf8.encode('plain'), compressed: true)),
          encoding: encoding,
        );
        expect(body.compressionError, isNull, reason: '$encoding');
        expect(body.decompressed, isFalse, reason: '$encoding');
        expect(utf8.decode(body.messages.single.payload), 'plain');
      }
    });

    test('unsupported encodings keep raw bytes and explain why', () {
      final payload = [0x1B, 0x2E, 0x00, 0xFF];
      final body = decodeGrpcBody(
        'application/grpc+proto',
        Uint8List.fromList(_frame(payload, compressed: true)),
        encoding: 'br',
      );

      expect(body.encoding, 'br');
      expect(body.decompressed, isFalse);
      expect(body.compressionError, contains('br'));
      expect(body.compressionError, contains('gzip'));
      expect(body.messages.single.compressed, isTrue);
      expect(body.messages.single.decompressed, isFalse);
      expect(body.messages.single.payload, payload);
    });

    test('malformed compressed data does not throw', () {
      final payload = [0x01, 0x02, 0x03, 0x04, 0x05];
      final body = decodeGrpcBody(
        'application/grpc+proto',
        Uint8List.fromList(_frame(payload, compressed: true)),
        encoding: 'gzip',
      );

      expect(body.error, isNull);
      expect(body.decompressed, isFalse);
      expect(body.messages.single.decompressed, isFalse);
      expect(body.messages.single.decompressionError, contains('gzip'));
      expect(body.messages.single.payload, payload);
    });

    test('a bad message does not hide good ones in the same body', () {
      final good = gzip.encode(utf8.encode('good'));
      final body = decodeGrpcBody(
        'application/grpc+proto',
        Uint8List.fromList([
          ..._frame(good, compressed: true),
          ..._frame([0xFF, 0x00], compressed: true),
        ]),
        encoding: 'gzip',
      );

      expect(body.decompressed, isTrue);
      expect(utf8.decode(body.messages[0].payload), 'good');
      expect(body.messages[1].decompressionError, isNotNull);
      expect(body.messages[1].payload, [0xFF, 0x00]);
    });
  });

  group('decodeProtobuf', () {
    test('decodes varints, fixed32, fixed64, text and nested messages', () {
      final bytes = Uint8List.fromList([
        ..._pbVarintField(1, 150),
        ..._pbFixed32Field(2, 0x01020304),
        ..._pbFixed64Field(3, 0x0102030405060708),
        ..._pbBytesField(4, utf8.encode('hello')),
        ..._pbBytesField(5, _pbVarintField(1, 7)),
        ..._pbBytesField(6, [0x00, 0xFF]),
      ]);
      final decoded = decodeProtobuf(bytes);

      expect(decoded.error, isNull);
      expect(decoded.truncated, isFalse);
      expect(decoded.isComplete, isTrue);
      expect(decoded.consumed, bytes.length);
      expect(decoded.fields, hasLength(6));

      expect(decoded.fields[0].number, 1);
      expect(decoded.fields[0].wireType, 0);
      expect(decoded.fields[0].varint, 150);

      expect(decoded.fields[1].wireType, 5);
      expect(decoded.fields[1].fixed, 0x01020304);

      expect(decoded.fields[2].wireType, 1);
      expect(decoded.fields[2].fixed, 0x0102030405060708);

      expect(decoded.fields[3].wireType, 2);
      expect(decoded.fields[3].text, 'hello');

      expect(decoded.fields[4].wireType, 2);
      expect(decoded.fields[4].message, hasLength(1));
      expect(decoded.fields[4].message!.single.number, 1);
      expect(decoded.fields[4].message!.single.varint, 7);

      expect(decoded.fields[5].wireType, 2);
      expect(decoded.fields[5].bytes, [0x00, 0xFF]);
    });

    test('reads multi-byte varints and length prefixes', () {
      final bytes = Uint8List.fromList(_pbVarintField(2, 300));
      final decoded = decodeProtobuf(bytes);
      expect(decoded.fields.single.number, 2);
      expect(decoded.fields.single.varint, 300);
    });

    test('keeps the raw bytes of an empty length-delimited field', () {
      final decoded = decodeProtobuf(Uint8List.fromList([0x0A, 0x00]));
      expect(decoded.error, isNull);
      expect(decoded.fields.single.bytes, isEmpty);
      expect(decoded.fields.single.message, isNull);
    });

    test('reports malformed input and keeps decoded fields', () {
      final partial = decodeProtobuf(
        Uint8List.fromList([..._pbVarintField(1, 1), 0x08, 0x80]),
      );
      expect(partial.fields, hasLength(1));
      expect(partial.error, contains('Truncated varint'));

      expect(
        decodeProtobuf(_bytes([0x00, 0x01])).error,
        contains('Invalid field number'),
      );
      expect(
        decodeProtobuf(_bytes([0x0B])).error,
        contains('Unsupported wire type'),
      );
      expect(
        decodeProtobuf(_bytes([0x0A, 0x05, 0x01, 0x02])).error,
        contains('runs past the end'),
      );
      expect(
        decodeProtobuf(_bytes([0x09, 0x01])).error,
        contains('Truncated 64-bit'),
      );
      expect(
        decodeProtobuf(_bytes([0x0D, 0x01])).error,
        contains('Truncated 32-bit'),
      );
      expect(decodeProtobuf(_bytes([])).error, isNull);
      expect(decodeProtobuf(_bytes([])).fields, isEmpty);
    });

    test('never throws on arbitrary bytes', () {
      for (var seed = 0; seed < 256; seed++) {
        final bytes = Uint8List.fromList(
          List.generate(24, (index) => (seed * 31 + index * 17) & 0xFF),
        );
        expect(() => decodeProtobuf(bytes), returnsNormally);
      }
    });

    test('caps recursion depth', () {
      var nested = _pbVarintField(1, 1);
      for (var i = 0; i < 4; i++) {
        nested = _pbBytesField(1, nested);
      }
      final decoded = decodeProtobuf(Uint8List.fromList(nested), maxDepth: 1);

      expect(decoded.truncated, isTrue);
      expect(decoded.fields.single.message, isNotNull);
      final level = decoded.fields.single.message!.single;
      expect(level.message, isNull);
      expect(level.bytes, isNotNull);
      expect(level.truncated, isTrue);
    });

    test('caps the total number of fields', () {
      final bytes = <int>[for (var i = 0; i < 20; i++) ..._pbVarintField(1, i)];
      final decoded = decodeProtobuf(Uint8List.fromList(bytes), maxFields: 5);
      expect(decoded.fields, hasLength(5));
      expect(decoded.truncated, isTrue);
      expect(decoded.error, isNull);
      expect(decoded.consumed, 10);
    });

    test('names wire types', () {
      expect(protobufWireTypeLabel(0), 'varint');
      expect(protobufWireTypeLabel(1), '64-bit');
      expect(protobufWireTypeLabel(2), 'length-delimited');
      expect(protobufWireTypeLabel(5), '32-bit');
      expect(protobufWireTypeLabel(3), 'wire 3');
    });
  });

  group('hexDump', () {
    test('formats offsets, hex bytes and an ASCII gutter', () {
      final dump = hexDump(_bytes(List.generate(17, (index) => index)));
      final lines = dump.split('\n');
      expect(lines, hasLength(2));
      expect(
        lines[0],
        '00000000  00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f'
        '  |................|',
      );
      expect(lines[1], startsWith('00000010  10 '));
      expect(lines[1], endsWith('|.|'));
    });

    test('replaces non-printable bytes in the gutter', () {
      final dump = hexDump(_bytes([0x00, 0x09, 0x0A, 0x1F, 0x20, 0x7E, 0x7F]));
      expect(dump, contains('|.... ~.|'));
    });

    test('truncates at maxBytes with a note', () {
      final dump = hexDump(
        _bytes(List.generate(32, (index) => 0x41)),
        maxBytes: 20,
      );
      expect(dump, contains('00000000'));
      expect(dump, contains('00000010'));
      expect(dump, isNot(contains('00000020')));
      expect(dump, endsWith('… truncated: showing 20 of 32 bytes'));
    });

    test('handles empty input and zero limits', () {
      expect(hexDump(_bytes([])), '');
      expect(
        hexDump(_bytes([1, 2]), maxBytes: 0),
        '… truncated: showing 0 of 2 bytes',
      );
    });
  });

  group('describeBytes', () {
    test('uses capture-list units', () {
      expect(describeBytes(0), '0 B');
      expect(describeBytes(512), '512 B');
      expect(describeBytes(1024), '1.0 kB');
      expect(describeBytes(1536), '1.5 kB');
      expect(describeBytes(1024 * 1024), '1.0 MB');
      expect(describeBytes(1024 * 1024 * 1024), '1.0 GB');
      expect(describeBytes(-4), '0 B');
    });
  });

  group('isProbablyText', () {
    test('distinguishes text from binary', () {
      expect(isProbablyText(_bytes([])), isTrue);
      expect(isProbablyText(_bytes(utf8.encode('hello'))), isTrue);
      expect(isProbablyText(_bytes([0x00, 0x41])), isFalse);
      expect(isProbablyText(_bytes([0xFF, 0xFE])), isFalse);
      expect(isProbablyText(_bytes([0x01])), isFalse);
    });
  });
}
