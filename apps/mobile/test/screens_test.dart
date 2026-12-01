import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:grpc/grpc.dart';
import 'package:htk_companion/src/connection/backoff.dart';
import 'package:htk_companion/src/design/widgets.dart';
import 'package:htk_companion/src/model/models.dart';
import 'package:htk_companion/src/proto/htk.pb.dart';
import 'package:htk_companion/src/screens/connection_screen.dart';
import 'package:htk_companion/src/screens/exchange_detail_screen.dart';
import 'package:htk_companion/src/screens/live_screen.dart';
import 'package:htk_companion/src/state/companion_controller.dart';
import 'package:htk_companion/src/storage/companion_store.dart';
import 'package:material_ui/material_ui.dart';

import 'support/fakes.dart';
import 'support/pump.dart';

void main() {
  testWidgets('session list renders states and opens live capture', (
    tester,
  ) async {
    final client = FakeCompanionClient(
      sessions: [
        testSession(id: 's1', name: 'Desktop capture'),
        testSession(
          id: 's2',
          name: 'Older capture',
          phase: SessionPhase.closed,
          requestCount: 12,
        ),
      ],
    );
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    await pumpApp(tester, controller);

    expect(find.text('Desktop capture'), findsOneWidget);
    expect(find.text('Older capture'), findsOneWidget);
    expect(find.text('RECORDING'), findsOneWidget);
    expect(find.text('CLOSED'), findsOneWidget);
    expect(find.text('LIVE'), findsOneWidget);

    await tester.tap(find.text('Desktop capture'));
    await tester.pumpAndSettle();

    expect(controller.selectedSession?.id, 's1');
    expect(find.text('Waiting for traffic'), findsOneWidget);
    expect(find.byTooltip('Pause capture'), findsOneWidget);
  });

  testWidgets('session list filters by name and state, and clears', (
    tester,
  ) async {
    final client = FakeCompanionClient(
      sessions: [
        testSession(id: 's1', name: 'Desktop capture'),
        testSession(
          id: 's2',
          name: 'Older capture',
          phase: SessionPhase.closed,
        ),
        testSession(
          id: 's3',
          name: 'Paused capture',
          phase: SessionPhase.paused,
        ),
      ],
    );
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    await pumpApp(tester, controller);

    final filter = find.byKey(const Key('sessions-filter-field'));
    expect(filter, findsOneWidget);

    await tester.enterText(filter, 'older');
    await tester.pump();
    expect(find.text('Older capture'), findsOneWidget);
    expect(find.text('Desktop capture'), findsNothing);
    expect(find.text('Paused capture'), findsNothing);

    await tester.tap(find.byTooltip('Clear session filter'));
    await tester.pump();
    expect(find.text('Desktop capture'), findsOneWidget);
    expect(find.text('Paused capture'), findsOneWidget);

    await tester.enterText(filter, 'paused');
    await tester.pump();
    expect(find.text('Paused capture'), findsOneWidget);
    expect(find.text('Desktop capture'), findsNothing);
    expect(find.text('Older capture'), findsNothing);

    await tester.enterText(filter, 'nothing-matches');
    await tester.pump();
    expect(find.text('No sessions match'), findsOneWidget);
    expect(find.widgetWithText(HtkButton, 'Clear filter'), findsOneWidget);

    await tester.tap(find.widgetWithText(HtkButton, 'Clear filter'));
    await tester.pump();
    expect(find.text('Desktop capture'), findsOneWidget);
    expect(find.text('Older capture'), findsOneWidget);
    expect(find.text('Paused capture'), findsOneWidget);
  });

  testWidgets('live list renders rows and new events', (tester) async {
    final client = FakeCompanionClient(
      pages: {
        'session-1': ExchangePage(exchanges: [testExchange()], total: 1),
      },
    );
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    final session = controller.sessions.single;
    await controller.selectSession(session);
    await pumpScreen(
      tester,
      controller,
      LiveScreen(controller: controller, session: session),
    );

    expect(find.text('api.example.com'), findsOneWidget);
    expect(find.text('/v1/items?limit=2'), findsOneWidget);
    expect(find.text('GET'), findsOneWidget);
    expect(find.text('200'), findsOneWidget);

    client.emit(
      CaptureEvent(
        started: ExchangeStarted(
          exchangeId: 'live-2',
          startedAtUnixMs: Int64(5000),
          method: 'POST',
          url: 'https://uploads.example.com/blob',
          httpVersion: 'http/1.1',
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('uploads.example.com'), findsOneWidget);
    expect(find.text('POST'), findsOneWidget);
  });

  testWidgets('pausing from live capture calls the RPC', (tester) async {
    final client = FakeCompanionClient();
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    final session = controller.sessions.single;
    await controller.selectSession(session);
    await pumpScreen(
      tester,
      controller,
      LiveScreen(controller: controller, session: session),
    );

    await tester.tap(find.byTooltip('Pause capture'));
    await tester.pump();

    expect(client.pauseCalls, 1);
    expect(controller.selectedSession!.phase, SessionPhase.paused);
    expect(find.byTooltip('Resume capture'), findsOneWidget);
  });

  testWidgets('exchange detail shows overview, headers and JSON body', (
    tester,
  ) async {
    final blob = Uint8List.fromList(utf8.encode('{"ok":true}'));
    final client = FakeCompanionClient(
      blobBytes: blob,
      pages: {
        'session-1': ExchangePage(
          exchanges: [testExchange(responseBytes: blob.length)],
          total: 1,
        ),
      },
    );
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    final session = controller.sessions.single;
    await controller.selectSession(session);

    await pumpScreen(
      tester,
      controller,
      ExchangeDetailScreen(controller: controller, exchangeId: 'exchange-1'),
    );

    expect(find.text('Completed'), findsOneWidget);
    expect(find.text('h2'), findsOneWidget);
    expect(
      find.textContaining('https://api.example.com/v1/items'),
      findsOneWidget,
    );
    expect(find.text('GET'), findsOneWidget);
    expect(find.text('200'), findsOneWidget);

    await tester.tap(find.text('Headers'));
    await tester.pumpAndSettle();
    expect(find.text('content-type'), findsOneWidget);
    expect(find.text('application/json'), findsOneWidget);

    await tester.tap(find.text('Body'));
    await tester.pumpAndSettle();
    expect(find.text('JSON'), findsOneWidget);
    expect(find.textContaining('"ok": true'), findsOneWidget);
    expect(client.blobCalls, 1);
  });

  testWidgets('detail headers can show redacted request headers', (
    tester,
  ) async {
    final client = FakeCompanionClient(
      pages: {
        'session-1': ExchangePage(exchanges: [testExchange()], total: 1),
      },
    );
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    await controller.selectSession(controller.sessions.single);
    await pumpScreen(
      tester,
      controller,
      ExchangeDetailScreen(controller: controller, exchangeId: 'exchange-1'),
    );

    await tester.tap(find.text('Headers'));
    await tester.pumpAndSettle();
    await tester.tap(find.textContaining('Request ('));
    await tester.pumpAndSettle();

    expect(find.text('authorization'), findsOneWidget);
    expect(find.textContaining('••••••'), findsOneWidget);
    expect(find.text('secret'), findsNothing);
  });

  testWidgets('body fetch errors surface with a retry', (tester) async {
    final client = FakeCompanionClient(
      pages: {
        'session-1': ExchangePage(exchanges: [testExchange()], total: 1),
      },
    )..blobError = GrpcError.unavailable('gone');
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
      backoff: BackoffPolicy(
        initial: const Duration(seconds: 30),
        max: const Duration(seconds: 30),
      ),
    );
    addTearDown(controller.dispose);
    await controller.start();
    await controller.selectSession(controller.sessions.single);
    await pumpScreen(
      tester,
      controller,
      ExchangeDetailScreen(controller: controller, exchangeId: 'exchange-1'),
    );

    await tester.tap(find.text('Body'));
    await tester.pumpAndSettle();

    expect(find.text('Could not load body'), findsOneWidget);
    expect(find.widgetWithText(HtkButton, 'Try again'), findsOneWidget);
  });

  testWidgets('offline and reconnecting states are explicit', (tester) async {
    final client = FakeCompanionClient()
      ..listError = GrpcError.unavailable('cannot connect');
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
      backoff: BackoffPolicy(
        initial: const Duration(seconds: 30),
        max: const Duration(seconds: 30),
      ),
    );
    addTearDown(controller.dispose);
    await controller.start();
    await pumpApp(tester, controller);

    expect(controller.status, CompanionStatus.reconnecting);
    expect(find.text('Reconnecting to the desktop'), findsWidgets);
    expect(find.textContaining('Cannot reach the desktop'), findsWidgets);
    expect(find.byTooltip('Retry now'), findsOneWidget);
    expect(find.text('Desktop offline'), findsNothing);
  });

  testWidgets('desktop tab shows the pin and disconnect clears pairing', (
    tester,
  ) async {
    final store = MemoryCompanionStore(testCompanion());
    final controller = CompanionController(
      store: store,
      clientFactory: (_) => FakeCompanionClient(),
    );
    addTearDown(controller.dispose);
    await controller.start();
    await pumpApp(tester, controller);

    await tester.tap(find.text('Desktop'));
    await tester.pumpAndSettle();

    expect(
      find.text(
        'BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:B0:03:61:A3:'
        '96:17:7A:9C:B4:10:FF:61:F2:00:15:AD',
      ),
      findsOneWidget,
    );
    expect(find.text('Pinned TLS'), findsOneWidget);

    await tester.ensureVisible(find.widgetWithText(HtkButton, 'Disconnect'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(HtkButton, 'Disconnect'));
    await tester.pumpAndSettle();
    expect(find.text('Disconnect this device?'), findsOneWidget);

    await tester.tap(
      find.descendant(
        of: find.byType(Dialog),
        matching: find.text('Disconnect'),
      ),
    );
    await tester.pumpAndSettle();

    expect(controller.status, CompanionStatus.unpaired);
    expect(store.value, isNull);
    expect(find.text('Pair with desktop'), findsWidgets);
  });

  testWidgets('connection tab is reachable without a stored pairing', (
    tester,
  ) async {
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => FakeCompanionClient(),
    );
    addTearDown(controller.dispose);
    await controller.start();
    await pumpScreen(
      tester,
      controller,
      ConnectionScreen(controller: controller),
    );
    expect(find.text('Desktop'), findsOneWidget);
    expect(find.text('192.0.2.10:8091'), findsOneWidget);
  });

  testWidgets('live search swaps in results, filters 5xx and shows no match', (
    tester,
  ) async {
    final client =
        FakeCompanionClient(
            pages: {
              'session-1': ExchangePage(
                exchanges: [testExchange(id: 'live')],
                total: 1,
              ),
            },
          )
          ..searchResult = ExchangePage(
            exchanges: [
              testExchange(
                id: 'hit',
                url: 'https://search.example.com/found',
                status: 503,
              ),
            ],
            total: 1,
          );
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    final session = controller.sessions.single;
    await controller.selectSession(session);
    await pumpScreen(
      tester,
      controller,
      LiveScreen(controller: controller, session: session),
    );

    expect(find.text('api.example.com'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('live-search-field')), 'found');
    await tester.tap(find.byTooltip('Search exchanges'));
    await tester.pumpAndSettle();

    expect(client.searchQueries.last, 'found');
    expect(client.searchSessionIds.last, 'session-1');
    expect(find.text('search.example.com'), findsOneWidget);
    expect(find.text('api.example.com'), findsNothing);
    expect(find.text('503'), findsOneWidget);

    client.searchResult = ExchangePage(
      exchanges: [
        testExchange(
          id: 'server',
          url: 'https://down.example.com/error',
          status: 502,
        ),
      ],
      total: 1,
    );
    await tester.tap(find.text('5xx'));
    await tester.pumpAndSettle();

    expect(client.searchStatusClasses.last, 5);
    expect(find.text('down.example.com'), findsOneWidget);

    await tester.tap(find.byTooltip('Clear search'));
    await tester.pumpAndSettle();

    expect(controller.isSearchActive, isFalse);
    expect(find.text('api.example.com'), findsOneWidget);
    expect(find.text('down.example.com'), findsNothing);

    client.searchResult = const ExchangePage(exchanges: [], total: 0);
    await tester.enterText(
      find.byKey(const Key('live-search-field')),
      'nothing-matches',
    );
    await tester.tap(find.byTooltip('Search exchanges'));
    await tester.pumpAndSettle();

    expect(find.text('No matching exchanges'), findsOneWidget);
    expect(find.widgetWithText(HtkButton, 'Clear search'), findsOneWidget);
  });

  testWidgets('search shows loaded of total and loads the next page', (
    tester,
  ) async {
    final client = FakeCompanionClient();
    var calls = 0;
    client.searchHandler = () async {
      calls++;
      if (calls == 1) {
        return ExchangePage(
          exchanges: [
            testExchange(id: 'page-1', url: 'https://one.example.com/first'),
            testExchange(id: 'page-2', url: 'https://two.example.com/second'),
          ],
          total: 3,
        );
      }
      return ExchangePage(
        exchanges: [
          testExchange(id: 'page-2', url: 'https://two.example.com/second'),
          testExchange(id: 'page-3', url: 'https://three.example.com/third'),
        ],
        total: 3,
      );
    };
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
    );
    addTearDown(controller.dispose);
    await controller.start();
    final session = controller.sessions.single;
    await controller.selectSession(session);
    await pumpScreen(
      tester,
      controller,
      LiveScreen(controller: controller, session: session),
    );

    await tester.enterText(find.byKey(const Key('live-search-field')), 'page');
    await tester.tap(find.byTooltip('Search exchanges'));
    await tester.pumpAndSettle();

    expect(find.text('one.example.com'), findsOneWidget);
    expect(find.text('two.example.com'), findsOneWidget);
    expect(find.text('Loaded 2 of 3'), findsOneWidget);

    final loadMore = find.byKey(const Key('load-more-search'));
    await tester.ensureVisible(loadMore);
    await tester.pumpAndSettle();
    await tester.tap(loadMore);
    await tester.pumpAndSettle();

    expect(client.searchOffsets, [0, 2]);
    expect(find.text('three.example.com'), findsOneWidget);
    expect(find.text('two.example.com'), findsOneWidget);
    expect(find.text('Loaded 3 of 3'), findsOneWidget);
    expect(find.byKey(const Key('load-more-search')), findsNothing);
  });

  testWidgets('session action shares a .har file and reports success', (
    tester,
  ) async {
    final directory = Directory.systemTemp.createTempSync('htk-har-widget-');
    addTearDown(() => directory.deleteSync(recursive: true));
    final bytes = Uint8List.fromList(utf8.encode('{"log":{"entries":[]}}'));
    final client = FakeCompanionClient()..harBytes = bytes;
    final shared = <String>[];
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => client,
      harWriter: (name, data) async {
        final file = File('${directory.path}${Platform.pathSeparator}$name');
        file.writeAsBytesSync(data, flush: true);
        return file.path;
      },
      harSharer: (path, subject) async => shared.add(path),
    );
    addTearDown(controller.dispose);
    await controller.start();
    await pumpApp(tester, controller);

    await tester.tap(find.byTooltip('Session actions'));
    await tester.pumpAndSettle();
    expect(find.text('Share HAR'), findsOneWidget);

    await tester.tap(find.text('Share HAR'));
    await tester.pumpAndSettle();

    expect(shared.single, endsWith('.har'));
    expect(File(shared.single).readAsBytesSync(), bytes);
    expect(find.textContaining('HAR ready to share'), findsOneWidget);
    expect(controller.exportingSessionId, isNull);
  });
}
