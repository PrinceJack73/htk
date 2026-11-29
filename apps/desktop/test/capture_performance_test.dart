import 'dart:convert';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/frame_list.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';
import 'package:htk_desktop/src/ui/capture_filter.dart';

CapturedExchange _row(int index) => CapturedExchange(
  time: '14:00:00.000',
  method: index.isEven ? 'GET' : 'POST',
  status: index % 3 == 0 ? 500 : 200,
  host: index % 4 == 0 ? 'api.example.com' : 'other.test',
  path: '/item/$index',
  size: '1 B',
  durationMs: 4,
  requestHeaders: const {},
  responseHeaders: const {},
  responseBody: '',
);

WebSocketFrame _frame(int sequence, {bool binary = false}) => WebSocketFrame(
  sequence: Int64(sequence),
  clientToServer: sequence.isEven,
  opcode: binary ? 2 : 1,
  length: Int64(8),
  preview: Uint8List.fromList(utf8.encode('frame-$sequence')),
  truncated: false,
  payloadBlobId: 'blob-$sequence',
  payloadSize: Int64(8),
);

Widget _frameList({
  required List<WebSocketFrame> frames,
  required int Function(String) loads,
  required String? Function(String) loadedBlob,
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1440, 900)),
      child: SizedBox(
        width: 1000,
        height: 900,
        child: FrameList(
          exchangeId: 'ws_perf',
          frames: frames,
          loading: false,
          error: null,
          onRefresh: () {},
          loadPayload: (blobId) async {
            loads(blobId);
            loadedBlob(blobId);
            return Uint8List.fromList(utf8.encode('payload'));
          },
          searchPayload: (exchangeId, query) async =>
              const WsFramePage(frames: [], total: 0, matched: 0),
        ),
      ),
    ),
  ),
);

void main() {
  test('filters 50k rows in one pass with source-index remapping', () {
    final rows = List<CapturedExchange>.generate(50000, _row);
    const filter = CaptureFilter(
      method: CaptureMethodFilter.get,
      status: CaptureStatusFilter.success,
      host: 'API.',
    );

    final stopwatch = Stopwatch()..start();
    final visible = filter.applyIndexed(rows);
    stopwatch.stop();

    // Multiples of four that are even and not divisible by three.
    expect(visible, isNotEmpty);
    expect(visible.first.index, 4);
    expect(visible.last.index, 49996);
    expect(visible.every((entry) => entry.index % 4 == 0), isTrue);
    expect(visible.every((entry) => filter.matches(entry.exchange)), isTrue);
    expect(visible.length, 8333);
    expect(stopwatch.elapsed, lessThan(const Duration(seconds: 2)));
  });

  testWidgets('10k frames stay virtualised, filter and select lazily', (
    tester,
  ) async {
    final stopwatch = Stopwatch()..start();
    final frames = [
      for (var i = 0; i < 10000; i++) _frame(i, binary: i % 5 == 0),
    ];
    var payloadLoads = 0;
    String? loadedBlob;

    await tester.pumpWidget(
      _frameList(
        frames: frames,
        loads: (_) => ++payloadLoads,
        loadedBlob: (blob) => loadedBlob = blob,
      ),
    );
    await tester.pump();

    Finder builtRows() => find.byWidgetPredicate(
      (widget) =>
          widget.key is ValueKey<String> &&
          (widget.key! as ValueKey<String>).value.startsWith('frame-row-'),
      skipOffstage: false,
    );

    expect(find.text('10000 frames'), findsOneWidget);
    expect(builtRows().evaluate().length, lessThan(150));

    // No payload is fetched until a frame is selected.
    expect(payloadLoads, 0);

    // Kind filter (8,000 text frames) is a single pass and still virtualised.
    await tester.tap(find.byKey(const ValueKey('frame-filter-kind-text')));
    await tester.pump();
    expect(find.text('8000 of 10000 visible'), findsOneWidget);
    expect(builtRows().evaluate().length, lessThan(150));
    expect(payloadLoads, 0);

    // Search reduces the visible set without materialising the other rows.
    await tester.enterText(
      find.byKey(const ValueKey('frame-search')),
      'frame-9999',
    );
    await tester.pump();
    expect(find.text('1 of 10000 visible'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('frame-row-9999')),
        matching: find.text('frame-9999'),
      ),
      findsOneWidget,
    );
    expect(builtRows().evaluate().length, lessThan(150));
    expect(payloadLoads, 0);

    // Selecting the only visible frame lazily loads just that payload.
    await tester.tap(find.byKey(const ValueKey('frame-row-9999')));
    await tester.pump();
    await tester.pump();
    expect(payloadLoads, 1);
    expect(loadedBlob, 'blob-9999');

    // Refresh replaces the list and invalidates the sequence lookup without
    // rebuilding all rows or reloading the selected payload.
    await tester.pumpWidget(
      _frameList(
        frames: [...frames, _frame(10000)],
        loads: (_) => ++payloadLoads,
        loadedBlob: (blob) => loadedBlob = blob,
      ),
    );
    await tester.pump();
    expect(find.text('10001 frames'), findsOneWidget);
    expect(find.text('1 of 10001 visible'), findsOneWidget);
    expect(builtRows().evaluate().length, lessThan(150));
    expect(payloadLoads, 1);

    stopwatch.stop();
    expect(stopwatch.elapsed, lessThan(const Duration(seconds: 5)));
  });
}
