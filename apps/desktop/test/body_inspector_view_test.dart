import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/body_inspector_view.dart';

const String _onePixelPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUA'
    'AXpeqz8AAAAASUVORK5CYII=';

Uint8List _png() => base64Decode(_onePixelPngBase64);

Uint8List _utf8(String value) => Uint8List.fromList(utf8.encode(value));

Uint8List _latin1(String value) => Uint8List.fromList(latin1.encode(value));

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

Widget _view(
  Uint8List bytes, {
  String? contentType,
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
}
