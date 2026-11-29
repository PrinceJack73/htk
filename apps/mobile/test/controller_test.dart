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
}
