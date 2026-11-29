import 'dart:convert';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/frame_composer.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';

WebSocketFrame _frame({
  int sequence = 3,
  bool clientToServer = true,
  int opcode = 1,
  String preview = '',
  String blobId = '',
  int length = 0,
}) {
  return WebSocketFrame(
    sequence: Int64(sequence),
    clientToServer: clientToServer,
    opcode: opcode,
    length: Int64(length),
    preview: utf8.encode(preview),
    payloadBlobId: blobId,
    payloadSize: Int64(length),
  );
}

class _Harness {
  final List<FrameDraft> sent = [];
  int closes = 0;
  Object? error;
  WebSocketFrame? result;
  bool live = true;
  int maxPayloadBytes = defaultMaxFramePayloadBytes;
  WebSocketFrame? seed;
  Future<Uint8List> Function(String blobId)? loadPayload;

  Widget build() {
    return HtkThemeScope(
      brightness: Brightness.dark,
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: const MediaQueryData(size: Size(900, 600)),
          child: Align(
            alignment: Alignment.topLeft,
            child: SizedBox(
              width: 820,
              child: FrameComposer(
                live: live,
                maxPayloadBytes: maxPayloadBytes,
                seed: seed,
                loadPayload: loadPayload,
                onSend: (draft) async {
                  sent.add(draft);
                  final failure = error;
                  if (failure != null) throw failure;
                  return result;
                },
                onClose: () => closes++,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

Finder _payloadField() => find.descendant(
  of: find.byKey(const ValueKey('ws-composer-payload')),
  matching: find.byType(EditableText),
);

Future<void> _enter(WidgetTester tester, String text) async {
  await tester.tap(_payloadField());
  await tester.pump();
  await tester.enterText(_payloadField(), text);
  await tester.pump();
}

Future<void> _tap(WidgetTester tester, Key key) async {
  await tester.tap(find.byKey(key));
  await tester.pump();
}

void main() {
  testWidgets('sends a text frame client→server', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    expect(find.byKey(const ValueKey('ws-composer-live')), findsOneWidget);
    expect(find.byKey(const ValueKey('ws-composer-closed')), findsNothing);

    await _enter(tester, 'hello ws');
    await _tap(tester, const ValueKey('ws-composer-send'));
    await tester.pump();

    expect(harness.sent, hasLength(1));
    final draft = harness.sent.single;
    expect(draft.clientToServer, isTrue);
    expect(draft.opcode, 1);
    expect(utf8.decode(draft.payload), 'hello ws');
    expect(draft.fin, isTrue);
    expect(draft.masked, isTrue, reason: 'h1 client frames are masked');
    expect(find.byKey(const ValueKey('ws-composer-sent')), findsOneWidget);
  });

  testWidgets('decodes a base64 binary payload', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    await _tap(tester, const ValueKey('ws-composer-kind-binary'));
    await _tap(tester, const ValueKey('ws-composer-direction-server'));
    await _enter(tester, 'aGVsbG8=');
    await _tap(tester, const ValueKey('ws-composer-send'));

    final draft = harness.sent.single;
    expect(draft.opcode, 2);
    expect(draft.clientToServer, isFalse);
    expect(draft.payload, utf8.encode('hello'));
    expect(draft.masked, isFalse);
  });

  testWidgets('invalid base64 is reported inline and not sent', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    await _tap(tester, const ValueKey('ws-composer-kind-binary'));
    await _enter(tester, 'not base64!!');
    await _tap(tester, const ValueKey('ws-composer-send'));

    expect(harness.sent, isEmpty);
    final error = tester.widget<Text>(
      find.byKey(const ValueKey('ws-composer-error')),
    );
    expect(error.data, contains('Invalid base64'));
  });

  testWidgets('rejects control payloads above 125 bytes', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    await _tap(tester, const ValueKey('ws-composer-kind-ping'));
    await _enter(tester, 'x' * 126);
    await _tap(tester, const ValueKey('ws-composer-send'));

    expect(harness.sent, isEmpty);
    expect(find.textContaining('at most 125'), findsOneWidget);
  });

  testWidgets('rejects payloads above the daemon cap', (tester) async {
    final harness = _Harness()..maxPayloadBytes = 4;
    await tester.pumpWidget(harness.build());

    await _enter(tester, '12345');
    await _tap(tester, const ValueKey('ws-composer-send'));

    expect(harness.sent, isEmpty);
    expect(find.textContaining('the limit is 4 B'), findsOneWidget);
  });

  testWidgets('closed tunnel disables sending', (tester) async {
    final harness = _Harness()..live = false;
    await tester.pumpWidget(harness.build());

    expect(find.byKey(const ValueKey('ws-composer-closed')), findsOneWidget);
    expect(find.byKey(const ValueKey('ws-composer-live')), findsNothing);

    await _enter(tester, 'hello');
    await _tap(tester, const ValueKey('ws-composer-send'));
    expect(harness.sent, isEmpty);
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('ws-composer-send')))
          .onPressed,
      isNull,
    );
  });

  testWidgets('surface errors from the daemon inline', (tester) async {
    final harness = _Harness()
      ..error = StateError('WebSocket tunnel is not live');
    await tester.pumpWidget(harness.build());

    await _enter(tester, 'hello');
    await _tap(tester, const ValueKey('ws-composer-send'));
    await tester.pump();

    expect(harness.sent, hasLength(1));
    expect(find.textContaining('not live'), findsOneWidget);
    expect(find.byKey(const ValueKey('ws-composer-sent')), findsNothing);
  });

  testWidgets('seeds the editor from a captured frame', (tester) async {
    final harness = _Harness()
      ..seed = _frame(opcode: 2, blobId: 'blob-1', length: 3)
      ..loadPayload = (_) async => Uint8List.fromList([1, 2, 3]);
    await tester.pumpWidget(harness.build());
    await tester.pump();
    await tester.pump();

    expect(find.text('Binary (base64)'), findsWidgets);
    final field = tester.widget<EditableText>(_payloadField());
    expect(field.controller.text, 'AQID');

    await _tap(tester, const ValueKey('ws-composer-send'));
    expect(harness.sent.single.opcode, 2);
    expect(harness.sent.single.payload, [1, 2, 3]);
    expect(harness.sent.single.clientToServer, isTrue);
  });

  testWidgets('seeds text frames from the preview without a blob', (
    tester,
  ) async {
    final harness = _Harness()
      ..seed = _frame(opcode: 1, preview: 'stored text', length: 11);
    await tester.pumpWidget(harness.build());

    expect(
      tester.widget<EditableText>(_payloadField()).controller.text,
      'stored text',
    );
  });

  testWidgets('sends a fragmented message as one atomic draft', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    await _enter(tester, 'abcdef');
    await _tap(tester, const ValueKey('ws-composer-fragments'));
    expect(
      find.byKey(const ValueKey('ws-composer-fragment-count')),
      findsOneWidget,
    );
    await tester.enterText(
      find.descendant(
        of: find.byKey(const ValueKey('ws-composer-fragment-count')),
        matching: find.byType(EditableText),
      ),
      '3',
    );
    await _tap(tester, const ValueKey('ws-composer-send'));

    final draft = harness.sent.single;
    final fragments = draft.fragments!;
    expect(fragments, hasLength(3));
    expect(fragments.map((frame) => frame.opcode), [1, 0, 0]);
    expect(fragments.map((frame) => frame.fin), [false, false, true]);
    expect(
      fragments.map((frame) => utf8.decode(frame.payload)).join(),
      'abcdef',
    );
  });

  testWidgets('control frames cannot be fragmented', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    await _tap(tester, const ValueKey('ws-composer-kind-ping'));
    await _tap(tester, const ValueKey('ws-composer-fragments'));
    await _enter(tester, 'hb');
    await _tap(tester, const ValueKey('ws-composer-send'));

    expect(harness.sent, isEmpty);
    expect(find.textContaining('cannot be fragmented'), findsOneWidget);
  });

  testWidgets('rejects a fragment count below two', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    await _enter(tester, 'abc');
    await _tap(tester, const ValueKey('ws-composer-fragments'));
    await tester.enterText(
      find.descendant(
        of: find.byKey(const ValueKey('ws-composer-fragment-count')),
        matching: find.byType(EditableText),
      ),
      '1',
    );
    await _tap(tester, const ValueKey('ws-composer-send'));

    expect(harness.sent, isEmpty);
    expect(find.textContaining('between 2 and'), findsOneWidget);
  });

  testWidgets('⌘↵ sends and Esc closes', (tester) async {
    final harness = _Harness();
    await tester.pumpWidget(harness.build());

    await _enter(tester, 'keyboard');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
    expect(harness.sent, hasLength(1));
    expect(utf8.decode(harness.sent.single.payload), 'keyboard');

    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(harness.closes, 1);
  });
}
