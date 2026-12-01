import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/ui/capture_actions.dart';

void main() {
  group('capturedUrl', () {
    test('assumes https for remote hosts and http for loopback', () {
      expect(
        capturedUrl(host: 'api.example.com', path: '/v1/items?x=1'),
        'https://api.example.com/v1/items?x=1',
      );
      expect(
        capturedUrl(host: 'localhost:3100', path: '/internal/health'),
        'http://localhost:3100/internal/health',
      );
      expect(
        capturedUrl(host: '127.0.0.1:8080', path: '/'),
        'http://127.0.0.1:8080/',
      );
      expect(
        capturedUrl(host: '[::1]:9000', path: '/a'),
        'http://[::1]:9000/a',
      );
    });

    test('leaves already-absolute inputs alone', () {
      expect(
        capturedUrl(host: 'https://fallback.test/x', path: '/y'),
        'https://fallback.test/x',
      );
      expect(capturedUrl(host: '', path: 'not a url'), 'not a url');
    });
  });

  group('buildCurlCommand', () {
    test('builds a single-line command with headers in capture order', () {
      expect(
        buildCurlCommand(
          method: 'GET',
          url: 'https://api.example.com/v1/items?x=1',
          headers: {
            'accept': 'application/json',
            'authorization': 'Bearer abc',
            'x-trace': 'abc',
          },
        ),
        "curl -X GET 'https://api.example.com/v1/items?x=1' "
        "-H 'accept: application/json' "
        "-H 'authorization: Bearer abc' "
        "-H 'x-trace: abc'",
      );
    });

    test('uppercases the method and omits a body by default', () {
      final command = buildCurlCommand(
        method: 'post',
        url: 'https://api.example.com/items',
      );
      expect(command, "curl -X POST 'https://api.example.com/items'");
    });

    test('includes a supplied body as --data-raw', () {
      final command = buildCurlCommand(
        method: 'POST',
        url: 'https://api.example.com/items',
        headers: {'content-type': 'application/json'},
        body: '{"name":"it\'s"}',
      );
      expect(
        command,
        "curl -X POST 'https://api.example.com/items' "
        "-H 'content-type: application/json' "
        "--data-raw '{\"name\":\"it'\\''s\"}'",
      );
    });

    test('skips hop-by-hop, pseudo and unsafe headers', () {
      final command = buildCurlCommand(
        method: 'PUT',
        url: 'https://api.example.com/items',
        headers: {
          'host': 'api.example.com',
          'content-length': '12',
          'connection': 'keep-alive',
          'transfer-encoding': 'chunked',
          'upgrade': 'websocket',
          'proxy-connection': 'keep-alive',
          ':authority': 'api.example.com',
          'accept': '*/*',
          'x-quoted': "it's quoted",
          'x-newline': 'a\nb',
          'content-type': 'application/json',
        },
      );
      expect(
        command,
        "curl -X PUT 'https://api.example.com/items' "
        "-H 'accept: */*' "
        "-H 'content-type: application/json'",
      );
    });

    test('escapes single quotes in the URL safely', () {
      final command = buildCurlCommand(
        method: 'GET',
        url: "https://x.test/a'b",
      );
      expect(command, r"curl -X GET 'https://x.test/a'\''b'");
      expect(shellQuote("a'b"), r"'a'\''b'");
    });
  });

  group('relativeTimeLabel', () {
    final now = DateTime(2026, 11, 28, 12, 0, 0);

    test('shows now under a minute', () {
      expect(
        relativeTimeLabel(now.subtract(const Duration(seconds: 5)), now: now),
        'now',
      );
      expect(
        relativeTimeLabel(now.add(const Duration(minutes: 2)), now: now),
        'now',
      );
    });

    test('shows minutes, hours and days', () {
      expect(
        relativeTimeLabel(now.subtract(const Duration(minutes: 2)), now: now),
        '2m ago',
      );
      expect(
        relativeTimeLabel(now.subtract(const Duration(minutes: 59)), now: now),
        '59m ago',
      );
      expect(
        relativeTimeLabel(now.subtract(const Duration(hours: 3)), now: now),
        '3h ago',
      );
      expect(
        relativeTimeLabel(now.subtract(const Duration(days: 2)), now: now),
        '2d ago',
      );
      expect(
        relativeTimeLabel(now.subtract(const Duration(days: 6)), now: now),
        '6d ago',
      );
    });

    test('falls back to a date after a week', () {
      expect(
        relativeTimeLabel(DateTime(2026, 10, 29, 8, 5), now: now),
        '2026-10-29',
      );
    });
  });

  group('steppedSelection', () {
    test('clamps at both ends', () {
      expect(steppedSelection(current: 0, delta: -1, count: 3), 0);
      expect(steppedSelection(current: 2, delta: 1, count: 3), 2);
      expect(steppedSelection(current: 1, delta: 1, count: 3), 2);
      expect(steppedSelection(current: 1, delta: -1, count: 3), 0);
    });

    test('starts from the first or last row when nothing is selected', () {
      expect(steppedSelection(current: -1, delta: 1, count: 3), 0);
      expect(steppedSelection(current: -1, delta: -1, count: 3), 2);
      expect(steppedSelection(current: -1, delta: 1, count: 0), -1);
    });
  });
}
