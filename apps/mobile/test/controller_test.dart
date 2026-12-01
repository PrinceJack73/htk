import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:grpc/grpc.dart';
import 'package:htk_companion/src/connection/backoff.dart';
import 'package:htk_companion/src/connection/errors.dart';
import 'package:htk_companion/src/model/models.dart';
import 'package:htk_companion/src/proto/htk.pb.dart';
import 'package:htk_companion/src/state/companion_controller.dart';
import 'package:htk_companion/src/storage/companion_store.dart';

import 'support/fakes.dart';

Future<void> settle([int rounds = 6]) async {
  for (var i = 0; i < rounds; i++) {
    await Future<void>.delayed(Duration.zero);
  }
}

void main() {
  group('CompanionController connection lifecycle', () {
    test('loads stored credentials and sessions on start', () async {
      final client = FakeCompanionClient();
      final store = MemoryCompanionStore(testCompanion());
      final controller = CompanionController(
        store: store,
        clientFactory: (_) => client,
      );

      await controller.start();

      expect(controller.status, CompanionStatus.connected);
      expect(controller.sessions.single.name, 'Desktop capture');
      expect(controller.desktopAuthority, '192.0.2.10:8091');
    });

    test('starts unpaired without stored credentials', () async {
      final controller = CompanionController(
        store: MemoryCompanionStore(),
        clientFactory: (_) => FakeCompanionClient(),
      );
      await controller.start();
      expect(controller.status, CompanionStatus.unpaired);
      expect(controller.sessions, isEmpty);
    });

    test('clears the token on disconnect', () async {
      final client = FakeCompanionClient();
      final store = MemoryCompanionStore(testCompanion());
      final controller = CompanionController(
        store: store,
        clientFactory: (_) => client,
      );
      await controller.start();
      await controller.disconnect();

      expect(controller.status, CompanionStatus.unpaired);
      expect(store.value, isNull);
      expect(controller.companion, isNull);
      expect(client.closed, isTrue);
    });

    test('revokes and clears credentials on UNAUTHENTICATED', () async {
      final client = FakeCompanionClient()
        ..listError = GrpcError.unauthenticated('revoked');
      final store = MemoryCompanionStore(testCompanion());
      final controller = CompanionController(
        store: store,
        clientFactory: (_) => client,
      );

      await controller.start();

      expect(controller.status, CompanionStatus.revoked);
      expect(controller.companion, isNull);
      expect(store.value, isNull);
      expect(controller.pairError, contains('disconnected'));
    });

    test('a pin mismatch forgets credentials instead of retrying', () async {
      final store = MemoryCompanionStore(testCompanion());
      final controller = CompanionController(
        store: store,
        clientFactory: (_) => throw const CompanionException(
          CompanionFailure.pinMismatch,
          'Certificate does not match',
        ),
      );

      await controller.start();

      expect(controller.status, CompanionStatus.revoked);
      expect(store.value, isNull);
      expect(controller.pairError, contains('fingerprint'));
    });
  });

  group('CompanionController pairing', () {
    test('claims a pairing, stores it and opens the capture channel', () async {
      final store = MemoryCompanionStore();
      final gateway = FakePairingGateway(result: testCompanion());
      final client = FakeCompanionClient();
      final controller = CompanionController(
        store: store,
        clientFactory: (_) => client,
        pairingFactory: (_) => gateway,
        deviceName: () => 'Test iPhone',
        deviceKey: () => 'device-public-key',
      );

      await controller.start();
      expect(controller.status, CompanionStatus.unpaired);

      await controller.pair(testTarget());

      expect(controller.status, CompanionStatus.connected);
      expect(store.value, isNotNull);
      expect(store.value!.token, testCompanion().token);
      expect(gateway.claimedTarget!.host, '192.0.2.10');
      expect(gateway.claimedDeviceName, 'Test iPhone');
      expect(gateway.claimedDeviceKey, 'device-public-key');
      expect(gateway.closed, isTrue);
    });

    test('surfaces a wrong or expired code and stores nothing', () async {
      final store = MemoryCompanionStore();
      final gateway = FakePairingGateway(
        error: GrpcError.failedPrecondition('Pairing code expired'),
      );
      final controller = CompanionController(
        store: store,
        clientFactory: (_) => FakeCompanionClient(),
        pairingFactory: (_) => gateway,
      );
      await controller.start();
      await controller.pair(testTarget());

      expect(controller.status, CompanionStatus.unpaired);
      expect(controller.pairError, 'Pairing code expired');
      expect(store.value, isNull);
    });

    test('refuses a pin mismatch during pairing', () async {
      final store = MemoryCompanionStore();
      final gateway = FakePairingGateway(
        error: const CompanionException(
          CompanionFailure.pinMismatch,
          'Certificate does not match the pinned fingerprint.',
        ),
      );
      final controller = CompanionController(
        store: store,
        clientFactory: (_) => FakeCompanionClient(),
        pairingFactory: (_) => gateway,
      );
      await controller.start();
      await controller.pair(testTarget());

      expect(controller.status, CompanionStatus.unpaired);
      expect(controller.pairError, contains('pinned'));
      expect(store.value, isNull);
    });
  });

  group('CompanionController live events', () {
    test(
      'builds rows from started, headers, body and completed events',
      () async {
        final client = FakeCompanionClient();
        final controller = CompanionController(
          store: MemoryCompanionStore(testCompanion()),
          clientFactory: (_) => client,
        );
        await controller.start();
        await controller.selectSession(testSession());
        expect(client.eventsCalls, 1);

        client.emit(
          CaptureEvent(
            started: ExchangeStarted(
              exchangeId: 'e-1',
              startedAtUnixMs: Int64(1000),
              method: 'GET',
              url: 'https://api.example.com/items?q=1',
              httpVersion: 'h2',
              tls: true,
            ),
          ),
        );
        await settle();

        var row = controller.exchanges.single;
        expect(row.method, 'GET');
        expect(row.host, 'api.example.com');
        expect(row.path, '/items?q=1');
        expect(row.status, 0);

        client.emit(
          CaptureEvent(
            headers: ExchangeHeaders(
              exchangeId: 'e-1',
              statusCode: 201,
              requestHeaders: [
                Header(name: 'accept', value: 'application/json'),
              ],
              responseHeaders: [
                Header(name: 'content-type', value: 'application/json'),
              ],
            ),
          ),
        );
        client.emit(
          CaptureEvent(
            body: BodyAvailable(
              exchangeId: 'e-1',
              kind: BodyKind.BODY_KIND_RESPONSE,
              blob: BlobRef(blobId: 'blob-9', size: Int64(34)),
              encodedBytes: Int64(34),
            ),
          ),
        );
        client.emit(
          CaptureEvent(
            completed: ExchangeCompleted(
              exchangeId: 'e-1',
              endedAtUnixMs: Int64(1250),
              statusCode: 201,
              responseBodyBytes: Int64(34),
              responseBody: BlobRef(blobId: 'blob-9', size: Int64(34)),
            ),
          ),
        );
        client.emit(
          CaptureEvent(
            stats: CaptureStats(
              totalRequests: Int64(9),
              totalBytes: Int64(4096),
              activeConnections: 2,
              droppedEvents: 1,
            ),
          ),
        );
        await settle();

        row = controller.exchanges.single;
        expect(row.status, 201);
        expect(row.requestHeaders.single.name, 'accept');
        expect(row.responseHeaders.single.value, 'application/json');
        expect(row.responseBody!.blobId, 'blob-9');
        expect(row.responseBodyBytes, 34);
        expect(row.durationMs, 250);
        expect(row.completed, isTrue);
        expect(controller.stats.totalRequests, 9);
        expect(controller.stats.droppedEvents, 1);
      },
    );

    test('reconnects with backoff after the stream drops', () async {
      final first = FakeCompanionClient();
      final second = FakeCompanionClient();
      var calls = 0;
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => calls++ == 0 ? first : second,
        backoff: BackoffPolicy(
          initial: const Duration(milliseconds: 1),
          max: const Duration(milliseconds: 1),
        ),
      );
      await controller.start();
      await controller.selectSession(testSession());

      first.emitError(GrpcError.unavailable('gone'));
      await Future<void>.delayed(const Duration(milliseconds: 30));

      expect(calls, 2);
      expect(controller.status, CompanionStatus.connected);
      expect(second.eventsCalls, 1);
      expect(controller.lastError, isNull);
    });

    test('does not subscribe to a closed session', () async {
      final client = FakeCompanionClient(
        sessions: [testSession(phase: SessionPhase.closed)],
      );
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
      );
      await controller.start();
      await controller.selectSession(controller.sessions.single);
      expect(client.eventsCalls, 0);
    });
  });

  group('CompanionController pause', () {
    test('pauses and resumes the selected session optimistically', () async {
      final client = FakeCompanionClient();
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
      );
      await controller.start();
      await controller.selectSession(testSession());

      await controller.togglePause();
      expect(client.pauseCalls, 1);
      expect(controller.selectedSession!.phase, SessionPhase.paused);

      await controller.togglePause();
      expect(client.resumeCalls, 1);
      expect(controller.selectedSession!.phase, SessionPhase.recording);
    });
  });

  group('exchange detail lookup', () {
    test('returns null when the exchange is gone', () async {
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => FakeCompanionClient(),
      );
      await controller.start();
      expect(controller.exchangeById('missing'), isNull);
    });
  });

  group('CompanionController search', () {
    test(
      'searches the selected session and exposes results and total',
      () async {
        final client = FakeCompanionClient()
          ..searchResult = ExchangePage(
            exchanges: [
              testExchange(id: 'search-1'),
              testExchange(id: 'search-2', status: 503),
            ],
            total: 2,
          );
        final controller = CompanionController(
          store: MemoryCompanionStore(testCompanion()),
          clientFactory: (_) => client,
        );
        await controller.start();
        await controller.selectSession(controller.sessions.single);

        await controller.searchExchanges(
          '  example  ',
          method: 'get',
          statusClass: 4,
          hostContains: ' api ',
        );

        expect(controller.isSearchActive, isTrue);
        expect(controller.searchLoading, isFalse);
        expect(controller.searchQuery, 'example');
        expect(controller.searchMethod, 'GET');
        expect(controller.searchStatusClass, 4);
        expect(controller.searchHostContains, 'api');
        expect(controller.searchTotal, 2);
        expect(controller.searchResults.map((view) => view.id), [
          'search-1',
          'search-2',
        ]);
        expect(client.searchQueries, ['example']);
        expect(client.searchSessionIds, ['session-1']);
        expect(client.searchMethods, ['GET']);
        expect(client.searchStatusClasses, [4]);
        expect(client.searchHostContains, ['api']);
        expect(controller.exchangeById('search-2')!.status, 503);
      },
    );

    test(
      'keeps the newest results when an older search resolves late',
      () async {
        final client = FakeCompanionClient();
        final first = Completer<ExchangePage>();
        final second = Completer<ExchangePage>();
        var calls = 0;
        client.searchHandler = () {
          calls++;
          return calls == 1 ? first.future : second.future;
        };
        final controller = CompanionController(
          store: MemoryCompanionStore(testCompanion()),
          clientFactory: (_) => client,
        );
        await controller.start();
        await controller.selectSession(controller.sessions.single);

        final older = controller.searchExchanges('older');
        final newer = controller.searchExchanges('newer');
        second.complete(
          ExchangePage(exchanges: [testExchange(id: 'new')], total: 1),
        );
        await newer;
        first.complete(
          ExchangePage(exchanges: [testExchange(id: 'old')], total: 1),
        );
        await older;

        expect(controller.searchQuery, 'newer');
        expect(controller.searchResults.single.id, 'new');
        expect(controller.searchLoading, isFalse);
      },
    );

    test('clearing search ignores an in-flight response', () async {
      final client = FakeCompanionClient();
      final pending = Completer<ExchangePage>();
      client.searchHandler = () => pending.future;
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
      );
      await controller.start();
      await controller.selectSession(controller.sessions.single);

      final request = controller.searchExchanges('stale');
      controller.clearSearch();
      expect(controller.isSearchActive, isFalse);
      pending.complete(
        ExchangePage(exchanges: [testExchange(id: 'stale')], total: 1),
      );
      await request;

      expect(controller.isSearchActive, isFalse);
      expect(controller.searchResults, isEmpty);
      expect(controller.searchQuery, isEmpty);
    });

    test('filters server results to errors when asked', () async {
      final client = FakeCompanionClient()
        ..searchResult = ExchangePage(
          exchanges: [
            testExchange(id: 'ok', status: 200),
            testExchange(id: 'bad', status: 500),
            testExchange(id: 'missing', status: 0),
          ],
          total: 3,
        );
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
      );
      await controller.start();
      await controller.selectSession(controller.sessions.single);

      await controller.searchExchanges('', errorsOnly: true);

      expect(controller.searchErrorsOnly, isTrue);
      expect(controller.searchResults.map((view) => view.id), ['bad']);
      // The server total covers all matches; Errors are filtered locally.
      expect(controller.searchTotal, 3);
      expect(controller.searchLoadedCount, 3);
      expect(controller.searchHasMore, isFalse);
      expect(client.searchStatusClasses.single, 0);
    });

    test('pages through results, appends and de-duplicates by id', () async {
      final client = FakeCompanionClient()
        ..searchResult = ExchangePage(
          exchanges: [
            testExchange(id: 'page-1'),
            testExchange(id: 'page-2'),
          ],
          total: 4,
        );
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
      );
      await controller.start();
      await controller.selectSession(controller.sessions.single);

      await controller.searchExchanges('paged');

      expect(controller.searchResults.map((view) => view.id), [
        'page-1',
        'page-2',
      ]);
      expect(controller.searchLoadedCount, 2);
      expect(controller.searchTotal, 4);
      expect(controller.searchHasMore, isTrue);
      expect(client.searchOffsets, [0]);
      expect(client.searchLimits, [200]);

      client.searchResult = ExchangePage(
        exchanges: [
          testExchange(id: 'page-2'),
          testExchange(id: 'page-3'),
        ],
        total: 4,
      );
      await controller.loadMoreSearch();

      expect(client.searchOffsets, [0, 2]);
      expect(controller.searchResults.map((view) => view.id), [
        'page-1',
        'page-2',
        'page-3',
      ]);
      expect(controller.searchLoadedCount, 4);
      expect(controller.searchTotal, 4);
      expect(controller.searchHasMore, isFalse);
      expect(controller.searchLoadingMore, isFalse);

      final calls = client.searchCalls;
      await controller.loadMoreSearch();
      expect(client.searchCalls, calls);
    });

    test(
      'keeps newer results when a load-more response resolves late',
      () async {
        final client = FakeCompanionClient()
          ..searchResult = ExchangePage(
            exchanges: [testExchange(id: 'first')],
            total: 2,
          );
        final controller = CompanionController(
          store: MemoryCompanionStore(testCompanion()),
          clientFactory: (_) => client,
        );
        await controller.start();
        await controller.selectSession(controller.sessions.single);
        await controller.searchExchanges('paged');

        final pending = Completer<ExchangePage>();
        client.searchHandler = () => pending.future;
        final more = controller.loadMoreSearch();
        expect(controller.searchLoadingMore, isTrue);

        controller.clearSearch();
        pending.complete(
          ExchangePage(exchanges: [testExchange(id: 'stale')], total: 2),
        );
        await more;

        expect(controller.isSearchActive, isFalse);
        expect(controller.searchResults, isEmpty);
        expect(controller.searchLoadingMore, isFalse);
      },
    );

    test('pages Errors results and keeps only failures', () async {
      final client = FakeCompanionClient()
        ..searchResult = ExchangePage(
          exchanges: [
            testExchange(id: 'ok-1', status: 200),
            testExchange(id: 'bad-1', status: 500),
            testExchange(id: 'miss-1', status: 0),
          ],
          total: 6,
        );
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
      );
      await controller.start();
      await controller.selectSession(controller.sessions.single);

      await controller.searchExchanges('', errorsOnly: true);
      expect(controller.searchResults.map((view) => view.id), ['bad-1']);
      expect(controller.searchLoadedCount, 3);
      expect(controller.searchHasMore, isTrue);

      client.searchResult = ExchangePage(
        exchanges: [
          testExchange(id: 'ok-2', status: 200),
          testExchange(id: 'bad-2', status: 404),
        ],
        total: 6,
      );
      await controller.loadMoreSearch();
      expect(controller.searchResults.map((view) => view.id), [
        'bad-1',
        'bad-2',
      ]);
      expect(controller.searchLoadedCount, 5);
      expect(controller.searchHasMore, isTrue);

      client.searchResult = ExchangePage(
        exchanges: [testExchange(id: 'ok-3', status: 200)],
        total: 6,
      );
      await controller.loadMoreSearch();
      expect(controller.searchResults.map((view) => view.id), [
        'bad-1',
        'bad-2',
      ]);
      expect(controller.searchLoadedCount, 6);
      expect(controller.searchHasMore, isFalse);
      expect(client.searchOffsets, [0, 3, 5]);
      // No filtered page claims the server total as its own count.
      expect(controller.searchTotal, 6);
    });

    test(
      'search failures surface an error without dropping the query',
      () async {
        final client = FakeCompanionClient()
          ..searchError = GrpcError.invalidArgument('bad query');
        final controller = CompanionController(
          store: MemoryCompanionStore(testCompanion()),
          clientFactory: (_) => client,
          backoff: BackoffPolicy(
            initial: const Duration(seconds: 30),
            max: const Duration(seconds: 30),
          ),
        );
        await controller.start();
        await controller.selectSession(controller.sessions.single);

        await controller.searchExchanges('boom');

        expect(controller.searchError, contains('bad query'));
        expect(controller.searchLoading, isFalse);
        expect(controller.searchQuery, 'boom');
        expect(controller.isSearchActive, isTrue);
      },
    );
  });

  group('CompanionController HAR export', () {
    test(
      'writes the exact HAR bytes and hands a .har file to the sharer',
      () async {
        final directory = await Directory.systemTemp.createTemp('htk-har-');
        addTearDown(() => directory.delete(recursive: true));
        final bytes = Uint8List.fromList(utf8.encode('{"log":{"entries":[]}}'));
        final client = FakeCompanionClient()..harBytes = bytes;
        final shared = <String>[];
        final subjects = <String>[];
        final controller = CompanionController(
          store: MemoryCompanionStore(testCompanion()),
          clientFactory: (_) => client,
          harWriter: (name, data) async {
            final file = File(
              '${directory.path}${Platform.pathSeparator}$name',
            );
            await file.writeAsBytes(data, flush: true);
            return file.path;
          },
          harSharer: (path, subject) async {
            shared.add(path);
            subjects.add(subject);
          },
        );
        await controller.start();
        final session = controller.sessions.single;

        final ok = await controller.shareSessionHar(session);

        expect(ok, isTrue);
        expect(client.exportCalls, 1);
        expect(client.exportedSessionIds, ['session-1']);
        expect(shared.single, endsWith('.har'));
        expect(await File(shared.single).readAsBytes(), bytes);
        expect(subjects.single, endsWith('.har'));
        expect(controller.harError, isNull);
        expect(controller.harNotice, contains('.har'));
        expect(controller.isExportingHar, isFalse);
      },
    );

    test('surfaces export failures and does not share a file', () async {
      final client = FakeCompanionClient()
        ..exportError = GrpcError.notFound('unknown session');
      var shared = 0;
      final controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
        harWriter: (name, data) async => '/tmp/$name',
        harSharer: (path, subject) async => shared++,
      );
      await controller.start();

      final ok = await controller.shareSessionHar(controller.sessions.single);

      expect(ok, isFalse);
      expect(shared, 0);
      expect(controller.harError, contains('unknown session'));
      expect(controller.isExportingHar, isFalse);
    });

    test('reports building, saving and sharing stages', () async {
      HarExportStage? stageAtWrite;
      HarExportStage? stageAtShare;
      final client = FakeCompanionClient();
      late final CompanionController controller;
      controller = CompanionController(
        store: MemoryCompanionStore(testCompanion()),
        clientFactory: (_) => client,
        harWriter: (name, data) async {
          stageAtWrite = controller.harStage;
          return '/tmp/$name';
        },
        harSharer: (path, subject) async {
          stageAtShare = controller.harStage;
        },
      );
      await controller.start();

      final pending = controller.shareSessionHar(controller.sessions.single);
      expect(controller.harStage, HarExportStage.building);
      expect(controller.harProgressLabel, contains('Building'));
      await pending;

      expect(stageAtWrite, HarExportStage.saving);
      expect(stageAtShare, HarExportStage.sharing);
      expect(controller.harStage, isNull);
      expect(controller.harProgressLabel, isNull);
    });
  });
}
