import 'dart:convert';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/frame_composer.dart';
import 'package:htk_desktop/screens/frame_list.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';

WebSocketFrame _frame({
  required int sequence,
  bool clientToServer = true,
  int opcode = 1,
  String preview = '',
  String blobId = '',
  int length = 0,
  bool injected = false,
}) {
  return WebSocketFrame(
    sequence: Int64(sequence),
    clientToServer: clientToServer,
    opcode: opcode,
    length: Int64(length),
    timestampMs: Int64(1700000000000 + sequence),
    preview: utf8.encode(preview),
    payloadBlobId: blobId,
    payloadSize: Int64(length),
    messageFirstSequence: Int64(sequence),
    messageBytes: Int64(length),
    injected: injected,
  );
}

class _Harness {
  _Harness(this.frames);

  List<WebSocketFrame> frames;
  bool live = true;
  String exchangeId = 'ex_ws';
  int refreshes = 0;
  final List<FrameDraft> sent = [];
  WebSocketFrame? result;
  Object? error;
  final Map<String, String> blobs = {};

  Widget build() {
    return HtkThemeScope(
      brightness: Brightness.dark,
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: const MediaQueryData(size: Size(1200, 1400)),
          child: Align(
            alignment: Alignment.topLeft,
            child: SizedBox(
              width: 900,
              height: 1300,
              child: FrameList(
                exchangeId: exchangeId,
                frames: frames,
                loading: false,
                error: null,
                live: live,
                maxPayloadBytes: 1024,
                onRefresh: () => refreshes++,
                loadPayload: (blobId) async =>
                    Uint8List.fromList(utf8.encode(blobs[blobId] ?? '')),
                searchPayload: (exchangeId, query) async => WsFramePage(
                  frames: frames,
                  total: frames.length,
                  matched: frames.length,
                ),
                onSendFrame: (draft) async {
                  sent.add(draft);
                  final failure = error;
                  if (failure != null) throw failure;
                  return result;
                },
              ),
            ),
          ),
        ),
      ),
    );
  }
}

Finder _composerPayload() => find.descendant(
  of: find.byKey(const ValueKey('ws-composer-payload')),
  matching: find.byType(EditableText),
);

Future<void> _enter(WidgetTester tester, String text) async {
  await tester.tap(_composerPayload());
  await tester.pump();
  await tester.enterText(_composerPayload(), text);
  await tester.pump();
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await tester.pump();
}

Future<void> _pump(WidgetTester tester, _Harness harness) async {
  tester.view.physicalSize = const Size(1200, 1400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(harness.build());
}

void main() {
  testWidgets('compose panel opens from the Frames header', (tester) async {
    final harness = _Harness([_frame(sequence: 0, preview: 'first')]);
    await _pump(tester, harness);

    expect(find.byKey(const ValueKey('ws-composer')), findsNothing);
    await _tap(tester, find.byKey(const ValueKey('frame-compose-open')));

    expect(find.byKey(const ValueKey('ws-composer')), findsOneWidget);
    expect(find.byKey(const ValueKey('ws-composer-live')), findsOneWidget);
    // The panel closes again from its own Close button.
    await _tap(tester, find.byKey(const ValueKey('ws-composer-close')));
    expect(find.byKey(const ValueKey('ws-composer')), findsNothing);
  });

  testWidgets('sending appends the captured injected frame', (tester) async {
    final harness = _Harness([
      _frame(sequence: 0, preview: 'first'),
      _frame(sequence: 1, clientToServer: false, preview: 'second'),
    ]);
    harness.result = _frame(
      sequence: 9,
      clientToServer: true,
      preview: 'composed live',
      length: 13,
      injected: true,
    );
    await _pump(tester, harness);

    await _tap(tester, find.byKey(const ValueKey('frame-compose-open')));
    await _enter(tester, 'composed live');
    await _tap(tester, find.byKey(const ValueKey('ws-composer-send')));
    await tester.pump();

    expect(harness.sent, hasLength(1));
    expect(utf8.decode(harness.sent.single.payload), 'composed live');
    expect(find.byKey(const ValueKey('frame-row-9')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('frame-injected-9')),
      findsOneWidget,
      reason: 'injected rows are tagged',
    );
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('frame-count'))).data,
      '2 frames',
      reason: 'the fetched count is unchanged; the row is appended locally',
    );
  });

  testWidgets('an appended frame obeys the direction filter', (tester) async {
    final harness = _Harness([_frame(sequence: 0, preview: 'first')]);
    harness.result = _frame(
      sequence: 5,
      clientToServer: false,
      preview: 'downstream',
      length: 10,
    );
    await _pump(tester, harness);

    await _tap(tester, find.byKey(const ValueKey('frame-compose-open')));
    await _tap(
      tester,
      find.byKey(const ValueKey('ws-composer-direction-server')),
    );
    await _enter(tester, 'downstream');
    await _tap(tester, find.byKey(const ValueKey('ws-composer-send')));

    // Client→Server filter hides the injected server frame.
    await _tap(
      tester,
      find.byKey(const ValueKey('frame-filter-direction-clientToServer')),
    );
    expect(find.byKey(const ValueKey('frame-row-5')), findsNothing);

    await _tap(
      tester,
      find.byKey(const ValueKey('frame-filter-direction-all')),
    );
    expect(find.byKey(const ValueKey('frame-row-5')), findsOneWidget);
  });

  testWidgets('edit & send copies the selected frame into the composer', (
    tester,
  ) async {
    final harness = _Harness([
      _frame(
        sequence: 2,
        clientToServer: false,
        preview: 'stored',
        blobId: 'blob-a',
        length: 10,
      ),
    ])..blobs['blob-a'] = 'from the blob';
    await _pump(tester, harness);
    await tester.pump();

    await _tap(tester, find.byKey(const ValueKey('frame-row-2')));
    await _tap(tester, find.byKey(const ValueKey('frame-edit-and-send')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('ws-composer')), findsOneWidget);
    expect(
      tester.widget<EditableText>(_composerPayload()).controller.text,
      'from the blob',
    );

    await _tap(tester, find.byKey(const ValueKey('ws-composer-send')));
    final draft = harness.sent.single;
    expect(draft.clientToServer, isFalse);
    expect(draft.opcode, 1);
    expect(utf8.decode(draft.payload), 'from the blob');
    // The stored capture is untouched.
    expect(harness.frames.single.preview, utf8.encode('stored'));
  });

  testWidgets('selection survives a send', (tester) async {
    final harness = _Harness([
      _frame(sequence: 0, preview: 'locked frame'),
      _frame(sequence: 1, clientToServer: false, preview: 'other'),
    ]);
    harness.result = _frame(
      sequence: 7,
      preview: 'extra',
      length: 5,
      injected: true,
    );
    await _pump(tester, harness);

    await _tap(tester, find.byKey(const ValueKey('frame-row-0')));
    await _tap(tester, find.byKey(const ValueKey('frame-compose-open')));
    await _enter(tester, 'extra');
    await _tap(tester, find.byKey(const ValueKey('ws-composer-send')));

    expect(
      find.descendant(
        of: find.byKey(const ValueKey('frame-detail-slot')),
        matching: find.textContaining('locked frame'),
      ),
      findsOneWidget,
      reason: 'the detail pane still inspects the selected frame',
    );
  });

  testWidgets('a closed tunnel never offers edit & send', (tester) async {
    final harness =
        _Harness([
            _frame(sequence: 0, preview: 'stored', blobId: 'blob-a', length: 6),
          ])
          ..live = false
          ..blobs['blob-a'] = 'stored';
    await _pump(tester, harness);
    await tester.pump();

    await _tap(tester, find.byKey(const ValueKey('frame-row-0')));
    expect(find.byKey(const ValueKey('frame-edit-and-send')), findsNothing);

    await _tap(tester, find.byKey(const ValueKey('frame-compose-open')));
    expect(find.byKey(const ValueKey('ws-composer-closed')), findsOneWidget);

    await _enter(tester, 'hello');
    await _tap(tester, find.byKey(const ValueKey('ws-composer-send')));
    expect(harness.sent, isEmpty);
  });

  testWidgets('send errors stay inline and append nothing', (tester) async {
    final harness = _Harness([_frame(sequence: 0, preview: 'first')])
      ..error = StateError('WebSocket tunnel is not live');
    await _pump(tester, harness);

    await _tap(tester, find.byKey(const ValueKey('frame-compose-open')));
    await _enter(tester, 'hello');
    await _tap(tester, find.byKey(const ValueKey('ws-composer-send')));
    await tester.pump();

    expect(find.byKey(const ValueKey('ws-composer-error')), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-row-1')), findsNothing);
  });

  testWidgets('a live tunnel refreshes liveness once per second', (
    tester,
  ) async {
    final harness = _Harness([_frame(sequence: 0, preview: 'first')]);
    await _pump(tester, harness);
    expect(harness.refreshes, 0);

    await tester.pump(const Duration(seconds: 1));
    expect(harness.refreshes, 1);
    await tester.pump(const Duration(seconds: 2));
    expect(harness.refreshes, 3);
  });

  testWidgets('liveness stops when the tunnel closes', (tester) async {
    final harness = _Harness([_frame(sequence: 0, preview: 'first')]);
    await _pump(tester, harness);
    await tester.pump(const Duration(seconds: 1));
    expect(harness.refreshes, 1);

    harness.live = false;
    await _pump(tester, harness);
    await tester.pump(const Duration(seconds: 3));
    expect(harness.refreshes, 1, reason: 'no timer after the close');
    expect(find.byKey(const ValueKey('ws-composer-closed')), findsNothing);
    await _tap(tester, find.byKey(const ValueKey('frame-compose-open')));
    expect(find.byKey(const ValueKey('ws-composer-closed')), findsOneWidget);
  });

  testWidgets('changing exchange restarts the timer and disposing stops it', (
    tester,
  ) async {
    final harness = _Harness([_frame(sequence: 0, preview: 'first')]);
    await _pump(tester, harness);
    await tester.pump(const Duration(seconds: 1));
    expect(harness.refreshes, 1);

    harness.exchangeId = 'ex_other';
    await _pump(tester, harness);
    await tester.pump(const Duration(seconds: 1));
    expect(harness.refreshes, 2, reason: 'the timer restarts for the new tab');

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 3));
    expect(harness.refreshes, 2, reason: 'dispose cancels the timer');
  });
}
