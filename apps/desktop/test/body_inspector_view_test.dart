import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/body_inspector_view.dart';
import 'package:htk_desktop/src/grpc/proto_schema.dart';
import 'package:htk_desktop/src/grpc/proto_schema_store.dart';

const String _onePixelPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUA'
    'AXpeqz8AAAAASUVORK5CYII=';

Uint8List _png() => base64Decode(_onePixelPngBase64);

Uint8List _utf8(String value) => Uint8List.fromList(utf8.encode(value));

Uint8List _latin1(String value) => Uint8List.fromList(latin1.encode(value));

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

List<int> _pbBytesField(int number, List<int> bytes) => [
  ..._pbKey(number, 2),
  ..._varint(bytes.length),
  ...bytes,
];

Widget _view(
  Uint8List bytes, {
  String? contentType,
  String? contentEncoding,
  String? saveDirectory,
  bool allowSave = true,
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1000, 800)),
      child: SizedBox(
        width: 1000,
        height: 800,
        child: BodyInspectorView(
          bytes: bytes,
          contentType: contentType,
          contentEncoding: contentEncoding,
          saveDirectory: saveDirectory,
          allowSave: allowSave,
        ),
      ),
    ),
  ),
);

void main() {
  testWidgets('shows the header and pretty/raw text', (tester) async {
    await tester.pumpWidget(_view(_utf8('hello'), contentType: 'text/plain'));
    await tester.pump();

    expect(find.byKey(const ValueKey('body-kind')), findsOneWidget);
    expect(find.text('TEXT'), findsOneWidget);
    expect(find.text('text/plain'), findsOneWidget);
    expect(find.text('5 B'), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('body-mode-raw')));
    await tester.pump();

    expect(find.byKey(const ValueKey('body-raw-text')), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);
  });

  testWidgets('raw text replaces malformed UTF-8', (tester) async {
    await tester.pumpWidget(
      _view(Uint8List.fromList([0x68, 0x69, 0xFF]), contentType: 'text/plain'),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('body-mode-raw')));
    await tester.pump();

    expect(find.textContaining('\uFFFD'), findsOneWidget);
  });

  testWidgets('JSON tree expands and collapses nodes', (tester) async {
    const source = '{"user":{"name":"Ada","roles":["admin","dev"]},"ok":true}';
    await tester.pumpWidget(
      _view(_utf8(source), contentType: 'application/json'),
    );
    await tester.pump();

    expect(find.text('JSON'), findsOneWidget);
    expect(find.textContaining('object · 2 keys'), findsWidgets);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root/user')), findsOneWidget);
    expect(find.textContaining('"Ada"'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('json-toggle-root/user')));
    await tester.pump();
    expect(find.textContaining('"Ada"'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('json-toggle-root/user/roles')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('json-toggle-root/user/roles')));
    await tester.pump();
    expect(find.textContaining('"admin"'), findsOneWidget);
    expect(find.textContaining('"dev"'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('json-toggle-root')));
    await tester.pump();
    expect(find.byKey(const ValueKey('json-toggle-root/user')), findsNothing);
  });

  testWidgets('text/plain wins over JSON-looking bytes', (tester) async {
    await tester.pumpWidget(_view(_utf8('{"a":1}'), contentType: 'text/plain'));
    await tester.pump();

    expect(find.text('TEXT'), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsNothing);
    expect(find.text('{"a":1}'), findsOneWidget);
  });

  testWidgets('image kind renders Image with dimensions and size', (
    tester,
  ) async {
    await tester.pumpWidget(_view(_png(), contentType: 'image/png'));
    await tester.pump();

    expect(find.byType(Image), findsOneWidget);
    expect(find.byKey(const ValueKey('body-image')), findsOneWidget);
    expect(find.text('1 × 1 px'), findsOneWidget);
    expect(find.text('68 B'), findsNWidgets(2));
  });

  testWidgets('multipart parts show headers, text and binary previews', (
    tester,
  ) async {
    final body = _latin1(
      '--XyZ\r\n'
      'Content-Disposition: form-data; name="note"\r\n'
      'Content-Type: text/plain\r\n'
      '\r\n'
      'hello\r\n'
      '--XyZ\r\n'
      'Content-Disposition: form-data; name="file"; filename="data.bin"\r\n'
      'Content-Type: application/octet-stream\r\n'
      '\r\n'
      '\x00\x01\x02\xff\r\n'
      '--XyZ--\r\n',
    );

    await tester.pumpWidget(
      _view(body, contentType: 'multipart/form-data; boundary=XyZ'),
    );
    await tester.pump();

    expect(find.text('MULTIPART'), findsOneWidget);
    expect(find.byKey(const ValueKey('multipart-part-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('multipart-part-1')), findsOneWidget);
    expect(find.text('note'), findsOneWidget);
    expect(find.text('file'), findsOneWidget);
    expect(find.text('data.bin'), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);
    expect(find.textContaining('binary · 4 B'), findsOneWidget);
    expect(find.text('content-disposition'), findsNWidgets(2));
  });

  testWidgets('form bodies render a key/value table', (tester) async {
    await tester.pumpWidget(
      _view(
        _utf8('name=Ada+Lovelace&role=admin&empty='),
        contentType: 'application/x-www-form-urlencoded',
      ),
    );
    await tester.pump();

    expect(find.text('FORM'), findsOneWidget);
    expect(find.byKey(const ValueKey('form-row-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('form-row-2')), findsOneWidget);
    expect(find.text('name'), findsOneWidget);
    expect(find.text('Ada Lovelace'), findsOneWidget);
    expect(find.text('role'), findsOneWidget);
    expect(find.text('admin'), findsOneWidget);
    expect(find.text('empty'), findsOneWidget);
  });

  testWidgets('gRPC messages show flags, lengths, JSON and hex', (
    tester,
  ) async {
    final bytes = Uint8List.fromList([
      ..._frame(utf8.encode('{"ok":true}'), compressed: true),
      ..._frame([0x00, 0x01, 0x02, 0xFF]),
    ]);
    await tester.pumpWidget(_view(bytes, contentType: 'application/grpc'));
    await tester.pump();

    expect(find.text('GRPC'), findsOneWidget);
    expect(find.byKey(const ValueKey('grpc-message-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('grpc-message-1')), findsOneWidget);
    expect(find.text('Message 0'), findsOneWidget);
    expect(find.text('Message 1'), findsOneWidget);
    expect(find.text('compressed'), findsOneWidget);
    expect(find.text('uncompressed'), findsOneWidget);
    expect(find.text('JSON'), findsOneWidget);
    expect(find.text('HEX'), findsOneWidget);
    expect(find.textContaining('"ok"'), findsOneWidget);
    expect(find.textContaining('00 01 02 ff'), findsOneWidget);
  });

  testWidgets('gRPC-Web text decodes base64 frames', (tester) async {
    final framed = Uint8List.fromList([
      ..._frame(utf8.encode('{"ok":true}')),
      ..._frame(utf8.encode('second')),
    ]);
    await tester.pumpWidget(
      _view(
        _utf8(base64.encode(framed)),
        contentType: 'application/grpc-web-text+proto',
      ),
    );
    await tester.pump();

    expect(find.text('GRPC'), findsOneWidget);
    expect(find.byKey(const ValueKey('grpc-web-text')), findsOneWidget);
    expect(find.textContaining('base64 decoded'), findsOneWidget);
    expect(find.byKey(const ValueKey('grpc-message-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('grpc-message-1')), findsOneWidget);
    expect(find.textContaining('"ok"'), findsOneWidget);
    expect(find.textContaining('No trailer frame'), findsOneWidget);
  });

  testWidgets('gRPC gzip messages are decompressed with a note', (
    tester,
  ) async {
    final compressed = gzip.encode(utf8.encode('{"message":"hello grpc"}'));
    await tester.pumpWidget(
      _view(
        Uint8List.fromList(_frame(compressed, compressed: true)),
        contentType: 'application/grpc+proto',
        contentEncoding: 'gzip',
      ),
    );
    await tester.pump();

    expect(find.byKey(const ValueKey('grpc-decompressed')), findsOneWidget);
    expect(find.textContaining('grpc-encoding: gzip'), findsOneWidget);
    expect(find.text('decompressed'), findsOneWidget);
    expect(find.textContaining('"message"'), findsOneWidget);
    expect(find.textContaining('hello grpc'), findsOneWidget);
  });

  testWidgets('gRPC unsupported encoding falls back to hex with a note', (
    tester,
  ) async {
    await tester.pumpWidget(
      _view(
        Uint8List.fromList(_frame([0x1B, 0x2E, 0x00, 0xFF], compressed: true)),
        contentType: 'application/grpc+proto',
        contentEncoding: 'br',
      ),
    );
    await tester.pump();

    expect(
      find.textContaining('Unsupported grpc-encoding "br"'),
      findsOneWidget,
    );
    expect(find.textContaining('1b 2e 00 ff'), findsOneWidget);
  });

  testWidgets('gRPC malformed compressed data shows hex, not an exception', (
    tester,
  ) async {
    await tester.pumpWidget(
      _view(
        Uint8List.fromList(_frame([1, 2, 3, 4, 5], compressed: true)),
        contentType: 'application/grpc+proto',
        contentEncoding: 'gzip',
      ),
    );
    await tester.pump();

    expect(find.textContaining('Could not decompress'), findsOneWidget);
    expect(find.textContaining('01 02 03 04 05'), findsOneWidget);
  });

  testWidgets('gRPC-Web trailer frames render as a field table', (
    tester,
  ) async {
    final bytes = Uint8List.fromList([
      ..._frame([1, 2, 3]),
      ..._trailerFrame('grpc-status: 0\r\ngrpc-message: OK\r\n'),
    ]);
    await tester.pumpWidget(
      _view(bytes, contentType: 'application/grpc-web+proto'),
    );
    await tester.pump();

    expect(find.byKey(const ValueKey('grpc-trailers')), findsOneWidget);
    expect(find.text('grpc-status'), findsOneWidget);
    expect(find.text('grpc-message'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('grpc-trailers')),
        matching: find.text('OK'),
      ),
      findsOneWidget,
    );
    expect(find.textContaining('No trailer frame'), findsNothing);
  });

  testWidgets('gRPC-Web bad base64 shows the decode error and fallback', (
    tester,
  ) async {
    await tester.pumpWidget(
      _view(_utf8('not base64!!!'), contentType: 'application/grpc-web-text'),
    );
    await tester.pump();

    expect(find.textContaining('Invalid base64'), findsOneWidget);
    expect(find.byKey(const ValueKey('body-truncated')), findsOneWidget);
  });

  testWidgets('gRPC-Web URL-safe base64 is rejected clearly', (tester) async {
    await tester.pumpWidget(
      _view(_utf8('ab-_'), contentType: 'application/grpc-web-text'),
    );
    await tester.pump();

    expect(find.textContaining('URL-safe'), findsOneWidget);
  });

  testWidgets('gRPC notes trailing bytes from a truncated frame', (
    tester,
  ) async {
    final bytes = Uint8List.fromList([
      ..._frame([9]),
      0,
      0,
      0,
    ]);
    await tester.pumpWidget(_view(bytes, contentType: 'application/grpc-web'));
    await tester.pump();

    expect(find.textContaining('3 trailing bytes'), findsOneWidget);
    expect(find.byKey(const ValueKey('grpc-message-0')), findsOneWidget);
  });

  testWidgets('protobuf wire tree shows fields and expands nested messages', (
    tester,
  ) async {
    final bytes = Uint8List.fromList([
      ..._pbVarintField(1, 150),
      ..._pbBytesField(2, utf8.encode('hello')),
      ..._pbBytesField(3, _pbVarintField(1, 7)),
    ]);
    await tester.pumpWidget(
      _view(bytes, contentType: 'application/x-protobuf'),
    );
    await tester.pump();

    expect(find.text('PROTOBUF'), findsOneWidget);
    expect(find.text('wire'), findsOneWidget);
    expect(find.text('field 1'), findsOneWidget);
    expect(find.textContaining('150'), findsOneWidget);
    expect(find.textContaining('"hello"'), findsOneWidget);
    expect(find.textContaining('message · 1 field'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('wire-toggle-protobuf/2')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('wire-toggle-protobuf/2')));
    await tester.pump();

    expect(find.text('field 1'), findsNWidgets(2));
    expect(find.textContaining('7  0x'), findsOneWidget);
  });

  testWidgets('declared protobuf bodies that are text stay readable', (
    tester,
  ) async {
    await tester.pumpWidget(
      _view(_utf8('plain text'), contentType: 'application/x-protobuf'),
    );
    await tester.pump();

    expect(find.text('PROTOBUF'), findsOneWidget);
    expect(find.text('plain text'), findsOneWidget);
    expect(find.text('wire'), findsNothing);
    expect(find.byKey(const ValueKey('body-pretty-text')), findsOneWidget);
  });

  testWidgets('malformed protobuf falls back to a note and hex', (
    tester,
  ) async {
    await tester.pumpWidget(
      _view(
        Uint8List.fromList([0x08, 0x80]),
        contentType: 'application/x-protobuf',
      ),
    );
    await tester.pump();

    expect(find.textContaining('Malformed protobuf'), findsOneWidget);
    expect(find.byKey(const ValueKey('body-truncated')), findsOneWidget);
    expect(find.textContaining('08 80'), findsOneWidget);
  });

  testWidgets('binary gRPC payloads render as a protobuf wire tree', (
    tester,
  ) async {
    final bytes = Uint8List.fromList(_frame(_pbVarintField(1, 150)));
    await tester.pumpWidget(_view(bytes, contentType: 'application/grpc'));
    await tester.pump();

    expect(find.text('WIRE'), findsOneWidget);
    expect(find.text('field 1'), findsOneWidget);
    expect(find.textContaining('150'), findsOneWidget);
  });

  testWidgets('hex mode shows offsets and an ASCII gutter', (tester) async {
    await tester.pumpWidget(
      _view(_utf8('Hello, body!'), contentType: 'text/plain'),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('body-mode-hex')));
    await tester.pump();

    expect(find.byKey(const ValueKey('body-hex-text')), findsOneWidget);
    expect(find.textContaining('00000000'), findsOneWidget);
    expect(find.textContaining('|Hello, body!|'), findsOneWidget);
  });

  testWidgets('copy writes raw and hex text and confirms inline', (
    tester,
  ) async {
    final calls = <MethodCall>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') calls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    await tester.pumpWidget(_view(_utf8('hello'), contentType: 'text/plain'));
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('body-copy')));
    await tester.pump();
    await tester.pump();

    expect(calls, hasLength(1));
    expect((calls.single.arguments as Map)['text'], 'hello');
    expect(find.byKey(const ValueKey('body-copied')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('body-mode-hex')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('body-copy')));
    await tester.pump();
    await tester.pump();

    expect(calls, hasLength(2));
    expect((calls.last.arguments as Map)['text'], contains('00000000'));

    await tester.pump(const Duration(milliseconds: 1600));
    expect(find.byKey(const ValueKey('body-copied')), findsNothing);
  });

  testWidgets('save writes a timestamped file and shows the path', (
    tester,
  ) async {
    final directory = Directory.systemTemp.createTempSync('htk-body-widget');
    addTearDown(() {
      if (directory.existsSync()) directory.deleteSync(recursive: true);
    });

    await tester.pumpWidget(
      _view(
        _utf8('hello'),
        contentType: 'text/plain',
        saveDirectory: directory.path,
      ),
    );
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('body-save')));
    await tester.pump();

    final files = directory.listSync().whereType<File>().toList();
    expect(files, hasLength(1));
    final name = files.single.path.split(Platform.pathSeparator).last;
    expect(name, matches(RegExp(r'^body-\d+\.txt$')));
    expect(files.single.readAsStringSync(), 'hello');
    expect(find.textContaining(directory.path), findsOneWidget);
  });

  testWidgets('save uses the kind extension and can be hidden', (tester) async {
    final directory = Directory.systemTemp.createTempSync('htk-body-ext');
    addTearDown(() {
      if (directory.existsSync()) directory.deleteSync(recursive: true);
    });

    await tester.pumpWidget(
      _view(_png(), contentType: 'image/png', saveDirectory: directory.path),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('body-save')));
    await tester.pump();

    final files = directory.listSync().whereType<File>().toList();
    expect(files.single.path, endsWith('.png'));

    await tester.pumpWidget(
      _view(_utf8('hello'), contentType: 'text/plain', allowSave: false),
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('body-save')), findsNothing);
  });

  testWidgets('large JSON bodies cap the tree and show a note', (tester) async {
    final source = '{"a":"${'x' * (260 * 1024)}"}';
    await tester.pumpWidget(
      _view(_utf8(source), contentType: 'application/json'),
    );
    await tester.pump();

    expect(find.byKey(const ValueKey('body-truncated')), findsOneWidget);
    expect(find.textContaining('JSON tree limited'), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsNothing);
  });

  testWidgets('empty bodies show an empty state', (tester) async {
    await tester.pumpWidget(_view(Uint8List(0)));
    await tester.pump();

    expect(find.byKey(const ValueKey('body-empty')), findsOneWidget);
    expect(find.text('TEXT'), findsOneWidget);
    expect(find.text('0 B'), findsOneWidget);
  });

  testWidgets('gRPC messages decode with an imported proto schema', (
    tester,
  ) async {
    const source = '''
      syntax = "proto3";
      message Ping {
        string text = 1;
        int32 count = 2;
      }
    ''';
    final schema = ProtoSchema.parse(source);
    ProtoSchemaStore.instance.apply(
      schema,
      'Ping',
      sourceName: 'ping.proto',
      source: source,
    );
    addTearDown(ProtoSchemaStore.instance.clear);

    final bytes = Uint8List.fromList(
      _frame([
        ..._pbBytesField(1, utf8.encode('hello grpc')),
        ..._pbVarintField(2, 3),
      ]),
    );
    await tester.pumpWidget(
      _view(bytes, contentType: 'application/grpc+proto'),
    );
    await tester.pump();

    expect(find.byKey(const ValueKey('proto-schema-bar')), findsOneWidget);
    expect(find.text('proto schema'), findsOneWidget);
    expect(find.textContaining('ping.proto'), findsOneWidget);
    expect(find.textContaining('Ping'), findsWidgets);
    expect(find.byKey(const ValueKey('grpc-schema-text')), findsOneWidget);
    expect(find.textContaining('text: "hello grpc"'), findsOneWidget);
    expect(find.textContaining('count: 3'), findsOneWidget);
    expect(find.text('WIRE'), findsNothing);
  });

  testWidgets('protobuf bodies decode with an imported proto schema', (
    tester,
  ) async {
    const source = '''
      syntax = "proto3";
      package demo;
      message Item {
        string id = 1;
        bool active = 2;
      }
    ''';
    ProtoSchemaStore.instance.apply(
      ProtoSchema.parse(source),
      'demo.Item',
      sourceName: 'item.proto',
      source: source,
    );
    addTearDown(ProtoSchemaStore.instance.clear);

    final bytes = Uint8List.fromList([
      ..._pbBytesField(1, utf8.encode('abc')),
      ..._pbVarintField(2, 1),
    ]);
    await tester.pumpWidget(
      _view(bytes, contentType: 'application/x-protobuf'),
    );
    await tester.pump();

    expect(
      find.byKey(const ValueKey('protobuf-schema-message')),
      findsOneWidget,
    );
    expect(find.textContaining('Item'), findsWidgets);
    expect(find.byKey(const ValueKey('protobuf-schema-text')), findsOneWidget);
    expect(find.textContaining('id: "abc"'), findsOneWidget);
    expect(find.textContaining('active: true'), findsOneWidget);
    expect(find.text('field 1'), findsNothing);
  });

  testWidgets('clearing the schema falls back to the generic wire tree', (
    tester,
  ) async {
    const source = 'message Ping { string text = 1; }';
    final schema = ProtoSchema.parse(source);
    ProtoSchemaStore.instance.apply(schema, 'Ping', sourceName: 'ping.proto');
    addTearDown(ProtoSchemaStore.instance.clear);

    final bytes = Uint8List.fromList(
      _frame([..._pbBytesField(1, utf8.encode('hello'))]),
    );
    await tester.pumpWidget(
      _view(bytes, contentType: 'application/grpc+proto'),
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('grpc-schema-text')), findsOneWidget);

    ProtoSchemaStore.instance.clear();
    await tester.pump();

    expect(find.byKey(const ValueKey('grpc-schema-text')), findsNothing);
    expect(find.byKey(const ValueKey('proto-schema-import')), findsOneWidget);
    expect(find.text('WIRE'), findsOneWidget);
  });
}
