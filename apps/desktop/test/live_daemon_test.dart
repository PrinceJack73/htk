import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/live_capture.dart';

/// End-to-end check: real daemon, real gRPC client, real proxied request.
///
/// Requires a daemon on 127.0.0.1:8090 and an origin serving `hello replay`;
/// `tool/live_smoke.sh` sets both up and exports HTK_LIVE=1.
Future<void> _get(HttpClient client, String origin) async {
  final request = await client.getUrl(Uri.parse(origin));
  final response = await request.close();
  await response.drain<void>();
}

void main() {
  final enabled = Platform.environment['HTK_LIVE'] == '1';

  test(
    'streams a real request through the daemon',
    () async {
      final source = await LiveCaptureSource.connect();
      expect(source.connected, isTrue, reason: source.error);
      expect(source.sessionId, isNotNull);

      final proxyPort = int.parse(
        Platform.environment['HTK_PROXY_PORT'] ?? '8081',
      );
      final origin = Platform.environment['HTK_ORIGIN_URL'] ??
          'http://127.0.0.1:19090/hello.txt';

      final client = HttpClient();
      client.findProxy = (uri) => 'PROXY 127.0.0.1:$proxyPort';
      final request = await client.getUrl(Uri.parse(origin));
      final response = await request.close();
      expect(response.statusCode, 200);
      await response.drain<void>();

      for (var attempt = 0; attempt < 100 && source.rows.isEmpty; attempt++) {
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }

      expect(source.rows, isNotEmpty);
      final row = source.rows.first;
      expect(row.method, 'GET');
      expect(row.status, 200);
      expect(row.host, '127.0.0.1');

      await source.select(0);
      expect(source.selectedBody, contains('hello replay'));

      // History survives a switch: reload the session from the store.
      await source.refreshSessions();
      expect(source.sessions, isNotEmpty);
      final sessionId = source.sessionId!;
      await source.selectSession(sessionId);
      expect(source.rows, isNotEmpty);
      await source.select(0);

      // Replay is first-class traffic: it is recorded and streamed back.
      final beforeReplay = source.rows.length;
      final replayed = await source.replay(source.selectedId!);
      expect(replayed.hasCompleted(), isTrue);
      expect(replayed.completed.statusCode, 200);
      for (var attempt = 0;
          attempt < 100 && source.rows.length <= beforeReplay;
          attempt++) {
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }
      expect(source.rows.length, greaterThan(beforeReplay));

      // Pause: the proxy still relays, but nothing is recorded.
      final before = source.rows.length;
      await source.pause();
      await _get(client, origin);
      await Future<void>.delayed(const Duration(milliseconds: 400));
      expect(source.rows.length, before, reason: 'paused capture grew');

      // Resume continues the same session.
      await source.resume();
      await _get(client, origin);
      for (var attempt = 0; attempt < 100 && source.rows.length <= before; attempt++) {
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }
      expect(source.rows.length, greaterThan(before));

      client.close(force: true);
      source.dispose();
    },
    skip: enabled ? false : 'set HTK_LIVE=1 (see tool/live_smoke.sh)',
  );
}
