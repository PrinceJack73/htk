import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/frame_detail_pane.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';

WebSocketFrame _frame({
  int sequence = 1,
  bool clientToServer = true,
  int opcode = 1,
  int length = 0,
  String preview = '',
  bool truncated = false,
  String blobId = '',
  bool payloadTruncated = false,
  int? payloadSize,
  int? messageFirstSequence,
  int? messageBytes,
  bool reassembled = false,
}) {
  return WebSocketFrame(
    sequence: Int64(sequence),
    clientToServer: clientToServer,
    opcode: opcode,
    length: Int64(length),
    timestampMs: Int64(1700000000000),
    preview: utf8.encode(preview),
    truncated: truncated,
    payloadBlobId: blobId,
    payloadTruncated: payloadTruncated,
    payloadSize: payloadSize == null ? null : Int64(payloadSize),
    messageFirstSequence: Int64(messageFirstSequence ?? sequence),
    messageBytes: Int64(messageBytes ?? length),
    reassembled: reassembled,
  );
}

Widget _pane(
  WebSocketFrame frame, {
  required Future<Uint8List> Function(String blobId) loadPayload,
  String? saveDirectory,
}) {
  return HtkThemeScope(
    brightness: Brightness.dark,
    child: Directionality(
      textDirection: TextDirection.ltr,
      child: MediaQuery(
        data: const MediaQueryData(size: Size(1200, 800)),
        child: Align(
          alignment: Alignment.topLeft,
          child: SizedBox(
            width: 1100,
            height: 700,
            child: FrameDetailPane(
              frame: frame,
              loadPayload: loadPayload,
              saveDirectory: saveDirectory,
            ),
          ),
        ),
      ),
    ),
  );
}

Future<Uint8List> Function(String) _returns(String text) =>
    (_) async => Uint8List.fromList(utf8.encode(text));

void main() {
  testWidgets('renders text payload with header facts', (tester) async {
    final frame = _frame(
      sequence: 4,
      opcode: 1,
      length: 19,
      blobId: 'blob-1',
      payloadSize: 19,
    );
    await tester.pumpWidget(
      _pane(frame, loadPayload: _returns('hello websocket!')),
    );
    await tester.pump();

    expect(find.text('Client → Server'), findsOneWidget);
    final opcode = tester.widget<Text>(
      find.byKey(const ValueKey('frame-opcode')),
    );
    expect(opcode.data, 'Text');
    expect(find.text('19 B'), findsOneWidget);
    expect(find.text('payload 19 B'), findsOneWidget);
    expect(find.textContaining('hello websocket!'), findsOneWidget);
    expect(find.text('Copied'), findsNothing);
  });

  testWidgets('pretty-prints JSON and hides JSON for non-JSON', (tester) async {
    final frame = _frame(blobId: 'blob-json');
    await tester.pumpWidget(
      _pane(frame, loadPayload: _returns('{"b":2,"a":[1,2]}')),
    );
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('frame-tab-json')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('frame-tab-json')));
    await tester.pump();

    expect(find.textContaining('"a": [\n    1,\n    2\n  ]'), findsOneWidget);
    expect(find.textContaining('"b": 2'), findsOneWidget);

    // A non-JSON frame hides the tab and falls back to Text.
    await tester.pumpWidget(
      _pane(_frame(blobId: 'blob-text'), loadPayload: _returns('plain text')),
    );
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('frame-tab-json')), findsNothing);
    expect(find.textContaining('plain text'), findsOneWidget);
    expect(find.textContaining('"a"'), findsNothing);
  });

  testWidgets('renders an offset/hex/ASCII dump for binary bytes', (
    tester,
  ) async {
    final bytes = Uint8List.fromList([0x00, 0x01, 0x41, 0xff, 0x20, 0x7e]);
    await tester.pumpWidget(
      _pane(
        _frame(opcode: 2, blobId: 'blob-bin', length: bytes.length),
        loadPayload: (_) async => bytes,
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('frame-tab-hex')));
    await tester.pump();

    expect(find.textContaining('00000000'), findsOneWidget);
    expect(find.textContaining('00 01 41 ff 20 7e'), findsOneWidget);
    expect(find.textContaining('|..A. ~|'), findsOneWidget);
  });

  testWidgets('preview-only frame explains missing or truncated payload', (
    tester,
  ) async {
    await tester.pumpWidget(
      _pane(
        _frame(opcode: 1, preview: 'partial preview', truncated: true),
        loadPayload: _returns('unused'),
      ),
    );
    await tester.pump();

    expect(find.text('Payload truncated at capture'), findsOneWidget);
    expect(find.textContaining('partial preview'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-copy')), findsNothing);

    await tester.pumpWidget(
      _pane(
        _frame(opcode: 1, preview: 'small preview'),
        loadPayload: _returns('unused'),
      ),
    );
    await tester.pump();

    expect(find.text('Payload not captured'), findsOneWidget);
    expect(find.textContaining('small preview'), findsOneWidget);
  });

  testWidgets('shows loader errors and retries', (tester) async {
    var attempts = 0;
    await tester.pumpWidget(
      _pane(
        _frame(blobId: 'blob-flaky'),
        loadPayload: (_) async {
          attempts++;
          if (attempts == 1) throw const SocketException('offline');
          return Uint8List.fromList(utf8.encode('recovered payload'));
        },
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('Could not load payload'), findsOneWidget);
    expect(find.textContaining('offline'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('frame-retry')));
    await tester.pump();
    await tester.pump();

    expect(attempts, 2);
    expect(find.textContaining('recovered payload'), findsOneWidget);
    expect(find.text('Could not load payload'), findsNothing);
  });

  testWidgets('copy writes the current mode to the clipboard', (tester) async {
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

    await tester.pumpWidget(
      _pane(_frame(blobId: 'blob-copy'), loadPayload: _returns('hello')),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('frame-copy')));
    await tester.pump();
    await tester.pump();

    expect(calls, hasLength(1));
    expect((calls.single.arguments as Map)['text'], 'hello');
    expect(find.text('Copied'), findsOneWidget);

    await tester.pump(const Duration(milliseconds: 1600));
    await tester.pump();
    expect(find.text('Copied'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('frame-tab-hex')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('frame-copy')));
    await tester.pump();
    await tester.pump();

    expect(calls, hasLength(2));
    expect((calls.last.arguments as Map)['text'], '68 65 6c 6c 6f');
    await tester.pump(const Duration(milliseconds: 1600));
  });

  testWidgets('save writes a file and shows its path', (tester) async {
    final directory = (await tester.runAsync(
      () => Directory.systemTemp.createTemp('htk-ws-frame-'),
    ))!;
    addTearDown(() => directory.deleteSync(recursive: true));

    await tester.pumpWidget(
      _pane(
        _frame(sequence: 7, blobId: 'blob-save'),
        loadPayload: _returns('{"a":1}'),
        saveDirectory: directory.path,
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('frame-tab-json')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('frame-save')));
    await tester.pump();

    final file = File('${directory.path}/ws-frame-7.json');
    expect(file.existsSync(), isTrue);
    expect(file.readAsStringSync(), '{\n  "a": 1\n}');
    expect(find.textContaining(file.path), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-saved-path')), findsOneWidget);
  });

  testWidgets('notes how much of a truncated stored payload remains', (
    tester,
  ) async {
    await tester.pumpWidget(
      _pane(
        _frame(
          blobId: 'blob-cut',
          length: 100,
          payloadSize: 5,
          payloadTruncated: true,
        ),
        loadPayload: (_) async => Uint8List.fromList(utf8.encode('first')),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.textContaining('Stored first 5 B of 100 B'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-truncated-note')), findsOneWidget);
    expect(find.text('first'), findsOneWidget);
  });

  testWidgets('shows the complete payload and tag for a reassembled message', (
    tester,
  ) async {
    await tester.pumpWidget(
      _pane(
        _frame(
          sequence: 0,
          opcode: 1,
          length: 5,
          blobId: 'blob-message',
          payloadSize: 11,
          messageBytes: 11,
          reassembled: true,
        ),
        loadPayload: _returns('hello world'),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('reassembled'), findsOneWidget);
    expect(find.text('message 11 B'), findsOneWidget);
    expect(find.text('5 B'), findsOneWidget);
    expect(find.textContaining('hello world'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-truncated-note')), findsNothing);
  });

  testWidgets('notes a reassembled message truncated by the capture budget', (
    tester,
  ) async {
    await tester.pumpWidget(
      _pane(
        _frame(
          sequence: 0,
          opcode: 1,
          length: 4,
          blobId: 'blob-cut-message',
          payloadSize: 4,
          payloadTruncated: true,
          messageBytes: 8,
          reassembled: true,
        ),
        loadPayload: (_) async => Uint8List.fromList(utf8.encode('abcd')),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.textContaining('Stored first 4 B of 8 B'), findsOneWidget);
  });

  testWidgets('continuation frames point at the message payload', (
    tester,
  ) async {
    await tester.pumpWidget(
      _pane(
        _frame(
          sequence: 1,
          opcode: 0,
          length: 5,
          preview: 'world',
          messageFirstSequence: 0,
          messageBytes: 11,
          reassembled: true,
        ),
        loadPayload: _returns('unused'),
      ),
    );
    await tester.pump();

    expect(find.text('Continuation fragment'), findsOneWidget);
    expect(find.textContaining('message #0'), findsWidgets);
    expect(find.textContaining('complete 11 B payload'), findsOneWidget);
    expect(find.textContaining('partial preview'), findsNothing);
    expect(find.text('world'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-copy')), findsNothing);
  });
}
