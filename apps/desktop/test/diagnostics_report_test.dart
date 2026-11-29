import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/diagnostics/diagnostics_report.dart';

void main() {
  group('settings redaction', () {
    test('redacts credential keys and abbreviates HOME paths', () {
      final raw = jsonEncode({
        'max_sessions': 50,
        'daemon_token': 'super-secret-token',
        'password': 'hunter2',
        'nested': {
          'api_key': 'key-123',
          'Authorization': 'Bearer abc.def',
          'label': 'plain',
        },
        'upstream_cas': ['/Users/tester/.htk/ca.pem'],
      });

      final redacted = redactSettingsJson(raw, home: '/Users/tester');

      expect(redacted, contains('"max_sessions": 50'));
      expect(redacted, contains('"label": "plain"'));
      expect(redacted, contains('~/.htk/ca.pem'));
      expect(redacted, isNot(contains('super-secret-token')));
      expect(redacted, isNot(contains('hunter2')));
      expect(redacted, isNot(contains('key-123')));
      expect(redacted, isNot(contains('abc.def')));
      expect(redacted, contains('[redacted]'));
    });

    test('never echoes an invalid settings document', () {
      final redacted = redactSettingsJson(
        '{"daemon_token": "secret",',
        home: '/Users/tester',
      );
      expect(redacted, contains('not valid JSON'));
      expect(redacted, isNot(contains('secret')));
    });

    test('reports missing settings without a document', () {
      expect(redactSettingsJson(null), '(not connected)');
      expect(
        redactSettingsJson(null, error: 'daemon offline'),
        contains('daemon offline'),
      );
    });
  });

  group('log redaction', () {
    test('scrubs bearer tokens, cookie headers and key=value secrets', () {
      final line =
          'request GET /x?token=abc123&page=2 '
          'Authorization: Bearer eyJhbGciOi.abc '
          'Cookie: session=deadbeef '
          'password="hunter2"';
      final redacted = redactLogLine(line, home: '/Users/tester');

      expect(redacted, isNot(contains('abc123')));
      expect(redacted, isNot(contains('eyJhbGciOi.abc')));
      expect(redacted, isNot(contains('deadbeef')));
      expect(redacted, isNot(contains('hunter2')));
      expect(redacted, contains('page=2'));
      expect(redacted, contains('[redacted]'));
    });

    test('abbreviates the home directory', () {
      expect(
        redactLogLine(
          'store opened at /Users/tester/.htk/store',
          home: '/Users/tester',
        ),
        'store opened at ~/.htk/store',
      );
    });
  });

  group('log tails', () {
    test('returns nothing for a missing file', () async {
      final missing = await readLogTail(
        '${Directory.systemTemp.path}/htk-no-such-diagnostics.log',
      );
      expect(missing, isEmpty);
    });

    test('keeps only the last lines and drops a partial first line', () async {
      final root = Directory.systemTemp.createTempSync('htk-diag-tail');
      addTearDown(() => root.deleteSync(recursive: true));
      final log = File('${root.path}/app.log');
      await log.writeAsString(
        [for (var i = 0; i < 100; i++) 'line $i padded padded padded']
            .join('\n'),
      );

      final tail = await readLogTail(log.path, maxLines: 3, maxBytes: 200);

      expect(tail, hasLength(3));
      expect(tail.last, contains('line 99'));
      expect(tail.first, isNot(startsWith('line 0 ')));
    });
  });

  group('report', () {
    test('includes versions, state, paths, counts and redacted logs', () async {
      final root = Directory.systemTemp.createTempSync('htk-diag-report');
      addTearDown(() => root.deleteSync(recursive: true));
      final appLog = File('${root.path}/app.log')
        ..writeAsStringSync(
          '2026-11-29T10:00:00Z started app\n'
          '2026-11-29T10:00:01Z daemon token=abc123\n',
        );
      final daemonLog = File('${root.path}/daemon.managed.log')
        ..writeAsStringSync(
          'proxy listening on 127.0.0.1:8081\n'
          'Authorization: Bearer supersecret\n',
        );

      final report = DiagnosticsReport(
        generatedAt: DateTime.utc(2026, 11, 29, 12, 0, 0),
        appVersion: '0.6.3',
        appBuild: '10',
        daemonVersion: '0.6.3',
        daemonState: 'Managed by HTK (pid 4242)',
        daemonPid: 4242,
        connected: true,
        recording: true,
        sessionId: 'sess_test',
        sessionCount: 3,
        rowCount: 42,
        pausedCount: 1,
        droppedEvents: 0,
        grpcEndpoint: '127.0.0.1:8090',
        proxyEndpoint: '127.0.0.1:8081',
        paths: {'App log': appLog.path, 'Daemon log': daemonLog.path},
        settingsJson: '{"max_sessions":50,"daemon_token":"nope"}',
        appLogPath: appLog.path,
        daemonLogPath: daemonLog.path,
        home: root.path,
      );

      final text = await report.render();

      expect(text, contains('HTK diagnostics'));
      expect(text, contains('2026-11-29T12:00:00.000Z (UTC)'));
      expect(text, contains('App: 0.6.3 (build 10)'));
      expect(text, contains('Daemon state: Managed by HTK (pid 4242)'));
      expect(text, contains('gRPC: 127.0.0.1:8090'));
      expect(text, contains('rows: 42'));
      expect(text, contains('sessions: 3'));
      expect(text, contains('"max_sessions": 50'));
      expect(text, contains('started app'));
      expect(text, contains('proxy listening on 127.0.0.1:8081'));
      expect(text, isNot(contains('abc123')));
      expect(text, isNot(contains('supersecret')));
      expect(text, isNot(contains('"nope"')));
    });

    test('caps each log section at the configured line count', () async {
      final root = Directory.systemTemp.createTempSync('htk-diag-cap');
      addTearDown(() => root.deleteSync(recursive: true));
      final appLog = File('${root.path}/app.log')
        ..writeAsStringSync(
          [for (var i = 0; i < 500; i++) 'app line $i'].join('\n'),
        );
      final daemonLog = File('${root.path}/daemon.log')
        ..writeAsStringSync(
          [for (var i = 0; i < 500; i++) 'daemon line $i'].join('\n'),
        );

      final text = await DiagnosticsReport(
        generatedAt: DateTime.now(),
        appVersion: '0.6.3',
        appBuild: '10',
        daemonState: 'External',
        connected: false,
        paths: const {},
        appLogPath: appLog.path,
        daemonLogPath: daemonLog.path,
        logLines: 5,
      ).render();

      expect(text, contains('app line 499'));
      expect(text, isNot(contains('app line 494')));
      expect(text, contains('daemon line 499'));
      expect(text, isNot(contains('daemon line 494')));
    });
  });

  group('export', () {
    test('stamps the filename in UTC and writes the report', () async {
      final root = Directory.systemTemp.createTempSync('htk-diag-export');
      addTearDown(() => root.deleteSync(recursive: true));
      final stamp = diagnosticsFileStamp(DateTime.utc(2026, 1, 2, 3, 4, 5));
      expect(stamp, '20260102T030405Z');

      final path = await writeDiagnosticsFile(
        directory: '${root.path}/Downloads',
        generatedAt: DateTime.utc(2026, 1, 2, 3, 4, 5),
        text: 'hello',
      );

      expect(
        path,
        '${root.path}/Downloads/htk-diagnostics-20260102T030405Z.txt',
      );
      expect(File(path).readAsStringSync(), 'hello');
    });
  });
}
