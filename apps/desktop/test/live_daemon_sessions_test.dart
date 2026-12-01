import 'dart:io';
import 'dart:math' as math;

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/live_capture.dart';

/// Real-daemon coverage for session stop/new and jump-to-request paging.
///
/// `tool/live_smoke.sh` starts a daemon, a local origin and exports HTK_LIVE=1
/// plus the proxy/origin ports. The tests are skipped otherwise.
const _liveTimeout = Timeout(Duration(minutes: 5));

String get _origin =>
    Platform.environment['HTK_ORIGIN_URL'] ??
    'http://127.0.0.1:19090/hello.txt';

HttpClient _proxiedClient() {
  final proxyPort = int.parse(Platform.environment['HTK_PROXY_PORT'] ?? '8081');
  final client = HttpClient();
  client.findProxy = (uri) => 'PROXY 127.0.0.1:$proxyPort';
  return client;
}

Future<void> _get(HttpClient client, String url) async {
  final request = await client.getUrl(Uri.parse(url));
  final response = await request.close();
  expect(response.statusCode, 200, reason: 'GET $url');
  await response.drain<void>();
}

/// Fire [count] requests in [start, count), keeping [concurrency] in flight.
Future<void> _runRequests(
  HttpClient client, {
  required String base,
  int start = 0,
  required int count,
  int concurrency = 12,
  int intervalMs = 0,
}) async {
  var next = start;
  Future<void> worker() async {
    while (true) {
      final index = next;
      if (index >= count) return;
      next++;
      if (intervalMs > 0) {
        await Future<void>.delayed(Duration(milliseconds: intervalMs));
      }
      await _get(client, '$base?i=$index');
    }
  }

  await Future.wait([
    for (var workerIndex = 0; workerIndex < concurrency; workerIndex++)
      worker(),
  ]);
}

Future<void> _waitForRows(LiveCaptureSource source, int count) async {
  final deadline = DateTime.now().add(const Duration(seconds: 20));
  while (source.rows.length < count) {
    if (DateTime.now().isAfter(deadline)) {
      fail('expected $count rows, saw ${source.rows.length} (${source.error})');
    }
    await Future<void>.delayed(const Duration(milliseconds: 50));
  }
}

Future<int> _waitForStoreTotal(
  LiveCaptureSource source,
  String sessionId,
  int expected,
) async {
  final deadline = DateTime.now().add(const Duration(seconds: 90));
  var total = -1;
  while (DateTime.now().isBefore(deadline)) {
    total = (await source.client.sessionExchanges(
      sessionId,
      offset: 0,
      limit: 1,
    )).total;
    if (total >= expected) return total;
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }
  fail('store total $total never reached $expected');
}

void main() {
  final enabled = Platform.environment['HTK_LIVE'] == '1';

  test(
    'stops and starts sessions against a real daemon',
    () async {
      final source = await LiveCaptureSource.connect();
      final client = _proxiedClient();
      addTearDown(client.close);
      addTearDown(source.dispose);
      expect(source.connected, isTrue, reason: source.error);

      // Start from a known-empty session even if an earlier test left one.
      await source.newSession(name: 'smoke lifecycle');
      expect(source.connected, isTrue);
      expect(source.activeSessionId, isNotNull);
      expect(source.recording, isTrue);
      expect(source.sessionLabel, 'smoke lifecycle');
      expect(source.rows, isEmpty);
      final initialSession = source.sessionId!;
      expect(source.activeSessionId, initialSession);

      final origin = _origin;
      await _get(client, '$origin?phase=initial');
      await _waitForRows(source, 1);
      expect(source.rows.single.path, contains('phase=initial'));
      expect(source.rows.single.method, 'GET');
      expect(source.rows.single.status, 200);
      await source.select(0);
      expect(source.selectedBody, contains('hello replay'));
      final selectedId = source.selectedId;
      final retainedRows = source.rows.length;

      // Stop: still connected, rows and selection retained, header reads
      // closed, nothing recording.
      await source.stopSession();
      expect(source.connected, isTrue);
      expect(source.activeSessionId, isNull);
      expect(source.recording, isFalse);
      expect(source.sessionId, initialSession);
      expect(source.rows, hasLength(retainedRows));
      expect(source.selectedId, selectedId);
      expect(source.stateLabel, 'closed');
      expect(source.canControl, isFalse);
      expect(source.error, isNull);
      expect(
        source.sessions.any(
          (session) =>
              session.id == initialSession && session.endedAtUnixMs > 0,
        ),
        isTrue,
        reason: 'stopped session should be closed in the store',
      );

      // The subscription is detached: another proxied request is not recorded.
      await _get(client, '$origin?phase=stopped');
      await Future<void>.delayed(const Duration(milliseconds: 500));
      expect(source.rows, hasLength(retainedRows));
      expect(source.sessionId, initialSession);

      // New session: fresh id/name, active subscription, old rows cleared.
      await source.newSession(name: 'smoke fresh');
      final freshSession = source.sessionId!;
      expect(freshSession, isNot(initialSession));
      expect(source.activeSessionId, freshSession);
      expect(source.recording, isTrue);
      expect(source.canControl, isTrue);
      expect(source.sessionLabel, 'smoke fresh');
      expect(source.stateLabel, 'recording');
      expect(source.rows, isEmpty);
      expect(source.selected, -1);
      expect(
        source.sessions.any((session) => session.id == freshSession),
        isTrue,
      );

      await _get(client, '$origin?phase=fresh');
      await _waitForRows(source, 1);
      expect(source.rows.single.path, contains('phase=fresh'));
      expect(source.rows.single.status, 200);
      expect(source.sessionId, freshSession);
      expect(source.error, isNull);
    },
    skip: enabled ? false : 'set HTK_LIVE=1 (see tool/live_smoke.sh)',
    timeout: _liveTimeout,
  );

  test(
    'jumps through real paged session history',
    () async {
      final requestCount = math.max(
        501,
        int.tryParse(Platform.environment['HTK_SMOKE_ROWS'] ?? '') ?? 700,
      );
      final source = await LiveCaptureSource.connect();
      final client = _proxiedClient();
      addTearDown(client.close);
      addTearDown(source.dispose);
      expect(source.connected, isTrue, reason: source.error);

      await source.newSession(name: 'smoke jump');
      final sessionId = source.sessionId!;
      expect(source.rows, isEmpty);

      // Keep request 0 as the unambiguous oldest row, then fill the session.
      final origin = _origin;
      await _get(client, '$origin?i=0');
      await _runRequests(client, base: origin, start: 1, count: requestCount);
      final total = await _waitForStoreTotal(source, sessionId, requestCount);
      expect(total, requestCount);

      // Reload from the store so paging starts from the newest 500 rows.
      await source.selectSession(sessionId);
      expect(source.sessionTotal, requestCount);
      expect(source.sessionLoaded, 500);
      expect(source.rows, hasLength(500));
      expect(source.hasOlderSession, isTrue);
      expect(source.rows.first.path, contains('i=${requestCount - 500}'));
      expect(source.rows.last.path, contains('i=${requestCount - 1}'));

      // Jump to the oldest row: this loads every older page first.
      final oldest = await source.jumpToSession(1);
      expect(oldest, isTrue);
      expect(source.sessionLoaded, requestCount);
      expect(source.hasOlderSession, isFalse);
      expect(source.selected, 0);
      expect(source.selectedExchange?.path, contains('i=0'));

      final middle = requestCount ~/ 2;
      final jumpedMiddle = await source.jumpToSession(middle);
      expect(jumpedMiddle, isTrue);
      expect(source.selected, middle - 1);
      expect(source.selectedExchange?.path, contains('i=${middle - 1}'));

      final late = requestCount - 100;
      final jumpedLate = await source.jumpToSession(late);
      expect(jumpedLate, isTrue);
      expect(source.selected, late - 1);
      expect(source.selectedExchange?.path, contains('i=${late - 1}'));
      expect(source.sessionLoaded, requestCount);
      expect(source.error, isNull);

      // Out-of-range jumps are no-ops and keep the current selection.
      final selectedBefore = source.selected;
      expect(await source.jumpToSession(0), isFalse);
      expect(await source.jumpToSession(requestCount + 1), isFalse);
      expect(await source.jumpToSession(-1), isFalse);
      expect(source.selected, selectedBefore);
      expect(source.rows, hasLength(requestCount));
    },
    skip: enabled ? false : 'set HTK_LIVE=1 (see tool/live_smoke.sh)',
    timeout: _liveTimeout,
  );
}
