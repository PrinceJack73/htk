import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/body/body_content.dart';

Uint8List _latin1(String text) => Uint8List.fromList(latin1.encode(text));

Uint8List _bytes(List<int> values) => Uint8List.fromList(values);

Uint8List _frame(List<int> payload, {bool compressed = false}) {
  final builder = BytesBuilder();
  builder.addByte(compressed ? 1 : 0);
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
