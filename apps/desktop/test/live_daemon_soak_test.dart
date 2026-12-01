import 'dart:io';
import 'dart:math' as math;

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/live_capture.dart';

/// Bounded soak against a real daemon and proxy.
///
/// `tool/soak.sh` starts a daemon, a local origin and exports HTK_LIVE=1. The
/// default run is a short local gate; `HTK_SOAK_REQUESTS=0` plus
/// `HTK_SOAK_DURATION_SECS` enables the long endurance mode.
Future<void> _get(HttpClient client, String url) async {
  final request = await client.getUrl(Uri.parse(url));
  final response = await request.close();
  expect(response.statusCode, 200, reason: 'GET $url');
  await response.drain<void>();
}

Future<void> _runRequests(
  HttpClient client, {
  required String base,
  required int start,
  required int count,
  required int concurrency,
  required int intervalMs,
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

Future<int> _waitForStoreTotal(
  LiveCaptureSource source,
  String sessionId,
  int expected,
) async {
  final deadline = DateTime.now().add(const Duration(seconds: 120));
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

/// Resident set size of [pid] in MiB, or null when `ps` has no answer.
Future<int?> _rssMb(int pid) async {
  final result = await Process.run('ps', ['-o', 'rss=', '-p', '$pid']);
  if (result.exitCode != 0) return null;
  final kb = int.tryParse((result.stdout as String).trim());
  if (kb == null || kb <= 0) return null;
  return (kb / 1024).ceil();
}

void main() {
  final enabled = Platform.environment['HTK_LIVE'] == '1';

  test(
    'bounded soak keeps the daemon responsive and the store monotonic',
    () async {
      final environment = Platform.environment;
      final origin =
          environment['HTK_ORIGIN_URL'] ?? 'http://127.0.0.1:19090/hello.txt';
      final proxyPort = int.parse(environment['HTK_PROXY_PORT'] ?? '8081');
      final requests =
          int.tryParse(environment['HTK_SOAK_REQUESTS'] ?? '') ?? 2000;
      // 0 means "until HTK_SOAK_DURATION_SECS", for the endurance mode.
      final unlimited = requests <= 0;
      final concurrency = math.max(
        1,
        int.tryParse(environment['HTK_SOAK_CONCURRENCY'] ?? '') ?? 8,
      );
      final rssCeilingMb =
          int.tryParse(environment['HTK_SOAK_RSS_MB'] ?? '') ?? 1024;
      final durationSecs =
          int.tryParse(environment['HTK_SOAK_DURATION_SECS'] ?? '') ?? 0;
      final intervalMs =
          int.tryParse(environment['HTK_SOAK_INTERVAL_MS'] ?? '') ?? 0;
      final capturePath = environment['HTK_SOAK_CAPTURE_FILE'];
      final daemonPid = int.tryParse(environment['HTK_SOAK_DAEMON_PID'] ?? '');

      final source = await LiveCaptureSource.connect();
      final client = HttpClient();
      client.findProxy = (uri) => 'PROXY 127.0.0.1:$proxyPort';
      addTearDown(client.close);
      addTearDown(source.dispose);
      expect(source.connected, isTrue, reason: source.error);

      await source.newSession(name: 'smoke soak');
      final sessionId = source.sessionId!;
      expect(source.rows, isEmpty);

      var sent = 0;
      var previousTotal = 0;
      var previousStoreBytes =
          capturePath != null && File(capturePath).existsSync()
          ? File(capturePath).lengthSync()
          : 0;
      var maxRssMb = 0;
      final started = DateTime.now();

      Future<void> sendChunk(int chunk) async {
        await _runRequests(
          client,
          base: origin,
          start: sent,
          count: sent + chunk,
          concurrency: concurrency,
          intervalMs: intervalMs,
        );
        sent += chunk;
        final total = await _waitForStoreTotal(source, sessionId, sent);
        expect(
          total,
          greaterThanOrEqualTo(previousTotal),
          reason: 'store total went backwards',
        );
        previousTotal = total;

        if (capturePath != null) {
          final file = File(capturePath);
          final bytes = file.existsSync() ? file.lengthSync() : 0;
          expect(
            bytes,
            greaterThanOrEqualTo(previousStoreBytes),
            reason: 'capture file shrank',
          );
          previousStoreBytes = bytes;
        }

        if (daemonPid != null) {
          final rss = await _rssMb(daemonPid);
          expect(
            rss,
            isNotNull,
            reason: 'daemon $daemonPid disappeared during the soak',
          );
          maxRssMb = math.max(maxRssMb, rss!);
          expect(
            rss,
            lessThanOrEqualTo(rssCeilingMb),
            reason: 'daemon RSS $rss MiB exceeded $rssCeilingMb MiB',
          );
        }
      }

      while (true) {
        if (!unlimited && sent >= requests) break;
        if (durationSecs > 0 &&
            DateTime.now().difference(started).inSeconds >= durationSecs) {
          break;
        }
        if (unlimited && durationSecs == 0) {
          fail('HTK_SOAK_REQUESTS=0 requires HTK_SOAK_DURATION_SECS');
        }
        final remaining = unlimited ? 100 : requests - sent;
        // Pace one request at a time so the 24 h mode checks its deadline and
        // sends the documented number of requests, not a whole chunk.
        final chunk = intervalMs > 0
            ? 1
            : math.min(remaining <= 0 ? 100 : remaining, 100);
        if (chunk <= 0) break;
        await sendChunk(chunk);
      }

      final finalTotal = await _waitForStoreTotal(source, sessionId, sent);
      expect(finalTotal, greaterThanOrEqualTo(sent));

      // A status and a control RPC still work after the load.
      final status = await source.client.status();
      expect(status.proxyPort, greaterThan(0));
      expect(status.storePath, isNotEmpty);
      await source.pause();
      expect(source.recording, isFalse);
      await source.resume();
      expect(source.recording, isTrue);
      expect(source.connected, isTrue);

      // The live subscription and the store agree: reload the session, then
      // send one more request and see it stream into the already-selected
      // session without a gap or duplicate page.
      await source.selectSession(sessionId);
      expect(source.sessionTotal, finalTotal);
      expect(source.rows, hasLength(math.min(finalTotal, 500)));
      await _get(client, '$origin?i=$sent');
      final nextTotal = await _waitForStoreTotal(
        source,
        sessionId,
        finalTotal + 1,
      );
      expect(nextTotal, finalTotal + 1);
      final deadline = DateTime.now().add(const Duration(seconds: 20));
      while (source.rows.length <= math.min(finalTotal, 500)) {
        if (DateTime.now().isAfter(deadline)) {
          fail('live row for the final request never arrived');
        }
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }
      expect(source.rows.any((row) => row.path.contains('i=$sent')), isTrue);
      expect(source.error, isNull);

      // ignore: avoid_print
      print(
        'soak: sent $sent requests, store total $nextTotal, '
        'max daemon RSS $maxRssMb MiB',
      );
    },
    skip: enabled ? false : 'set HTK_LIVE=1 (see tool/soak.sh)',
    timeout: const Timeout(Duration(minutes: 30)),
  );
}
