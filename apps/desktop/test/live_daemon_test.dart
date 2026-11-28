import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/live_capture.dart';

/// End-to-end check: real daemon, real gRPC client, real proxied request.
///
/// Requires a daemon on 127.0.0.1:8090 and an origin serving `hello replay`;
/// `tool/live_smoke.sh` sets both up and exports HTK_LIVE=1.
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
      client.close(force: true);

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

      source.dispose();
    },
    skip: enabled ? false : 'set HTK_LIVE=1 (see tool/live_smoke.sh)',
  );
}
