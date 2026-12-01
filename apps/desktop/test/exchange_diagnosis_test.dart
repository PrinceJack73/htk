import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/src/ui/exchange_diagnosis.dart';
import 'package:htk_desktop/src/ui/exchange_timeline.dart';

CapturedExchange _exchange({
  int status = 200,
  String scheme = 'https',
  String host = 'api.example.com',
  String path = '/v1/items',
  int durationMs = 12,
  Map<String, String> requestHeaders = const {},
  Map<String, String> responseHeaders = const {
    'content-type': 'application/json',
  },
  String responseBody = '{"ok":true}',
  int dnsMs = 0,
  int connectMs = 0,
  int tlsMs = 0,
  int ttfbMs = 0,
  int downloadMs = 0,
}) => CapturedExchange(
  time: '14:00:00',
  method: 'GET',
  status: status,
  host: host,
  path: path,
  scheme: scheme,
  protocol: 'h2',
  durationMs: durationMs,
  dnsMs: dnsMs,
  connectMs: connectMs,
  tlsMs: tlsMs,
  ttfbMs: ttfbMs,
  downloadMs: downloadMs,
  size: '1 kB',
  requestHeaders: requestHeaders,
  responseHeaders: responseHeaders,
  responseBody: responseBody,
);

void main() {
  group('diagnoseExchange', () {
    test('flags server errors and incomplete requests', () {
      expect(
        diagnoseExchange(_exchange(status: 500)).single.title,
        contains('Server error'),
      );
      expect(
        diagnoseExchange(_exchange(status: 0)).single.title,
        contains('did not complete'),
      );
    });

    test('explains authentication and rate limiting', () {
      final auth = diagnoseExchange(
        _exchange(
          status: 401,
          responseHeaders: {
            'WWW-Authenticate': 'Bearer realm="api"',
            'content-type': 'application/json',
          },
        ),
      );
      expect(auth.single.title, 'Authentication required');
      expect(auth.single.detail, contains('Bearer realm'));

      final rate = diagnoseExchange(
        _exchange(
          status: 429,
          responseHeaders: {
            'Retry-After': '30',
            'content-type': 'application/json',
          },
        ),
      );
      expect(rate.single.title, 'Rate limited');
      expect(rate.single.detail, contains('30'));
    });

    test('flags missing CORS and insecure cookies', () {
      final findings = diagnoseExchange(
        _exchange(
          requestHeaders: {'Origin': 'https://app.test'},
          responseHeaders: {'Set-Cookie': 'sid=abc; SameSite=None'},
        ),
      );
      expect(findings.any((f) => f.title == 'CORS header missing'), isTrue);
      expect(findings.any((f) => f.title == 'Cookie missing Secure'), isTrue);
      expect(
        findings.any((f) => f.title == 'SameSite=None without Secure'),
        isTrue,
      );
    });

    test('flags JSON with the wrong content type and error-shaped 200s', () {
      final findings = diagnoseExchange(
        _exchange(
          responseHeaders: {'content-type': 'text/plain'},
          responseBody: '{"error":"nope"}',
        ),
      );
      expect(
        findings.any(
          (f) => f.title == 'JSON body with a non-JSON content type',
        ),
        isTrue,
      );
      expect(
        findings.any(
          (f) => f.title == 'Error-shaped body with a success status',
        ),
        isTrue,
      );
    });

    test('flags plain HTTP and slow requests', () {
      final findings = diagnoseExchange(
        _exchange(scheme: 'http', host: 'remote.test', durationMs: 1500),
      );
      expect(
        findings.any((f) => f.title == 'Plain HTTP to a remote host'),
        isTrue,
      );
      expect(findings.any((f) => f.title.contains('Slow request')), isTrue);
    });

    test('returns no findings for a clean local response', () {
      expect(
        diagnoseExchange(_exchange(host: '127.0.0.1:3000', scheme: 'http')),
        isEmpty,
      );
    });
  });

  group('timelineSegments', () {
    test('uses the phase breakdown when present', () {
      final segments = timelineSegments(
        _exchange(dnsMs: 2, connectMs: 3, tlsMs: 5, ttfbMs: 30, downloadMs: 10),
      );
      expect(segments.map((s) => s.label), [
        'DNS',
        'Connect',
        'TLS',
        'TTFB',
        'Download',
      ]);
      expect(segments.fold<int>(0, (sum, s) => sum + s.ms), 50);
    });

    test('falls back to total duration for stored sessions', () {
      final segments = timelineSegments(_exchange(durationMs: 42));
      expect(segments.single.label, 'Total');
      expect(segments.single.ms, 42);
    });

    test('returns nothing when no timing exists', () {
      expect(timelineSegments(_exchange(durationMs: 0)), isEmpty);
    });
  });
}
