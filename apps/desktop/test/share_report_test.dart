import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/share/share_report.dart';

CapturedExchange _exchange({
  Map<String, String>? requestHeaders,
  Map<String, String>? responseHeaders,
  String responseBody = '{"ok":true}',
  String path = '/v1/items?token=query-secret&ok=1',
  String method = 'POST',
}) => CapturedExchange(
  time: '14:02:11.084',
  method: method,
  status: 500,
  host: 'api.example.com',
  path: path,
  scheme: 'https',
  protocol: 'h2',
  durationMs: 42,
  size: '1.2 kB',
  requestHeaders:
      requestHeaders ??
      const {
        'authorization': 'Bearer header-secret',
        'cookie': 'sid=cookie-secret',
        'content-type': 'application/json',
        'x-trace': 'keep-me',
      },
  responseHeaders:
      responseHeaders ??
      const {
        'content-type': 'application/json',
        'set-cookie': 'session=response-cookie-secret',
      },
  responseBody: responseBody,
);

void main() {
  group('redaction', () {
    test('redacts sensitive headers and URL query parameters', () {
      final headers = redactHeaders(const {
        'Authorization': 'Bearer abc',
        'x-api-key': 'key',
        'x-trace': 'keep',
      });
      expect(headers.value['Authorization'], redactedValue);
      expect(headers.value['x-api-key'], redactedValue);
      expect(headers.value['x-trace'], 'keep');
      expect(headers.redactions, 2);

      final url = redactUrl(
        'https://user:pass@api.test/v1?token=secret&ok=1&api_key=k',
      );
      expect(url.value, isNot(contains('user:pass')));
      expect(url.value, contains('token=[redacted]'));
      expect(url.value, contains('api_key=[redacted]'));
      expect(url.value, contains('ok=1'));
      expect(url.redactions, 3);
    });

    test('redacts JSON keys recursively and leaves safe fields', () {
      final body = redactBody(
        '{"user":"alice","password":"hunter2","nested":'
            '{"access_token":"tok","note":"hello"}}',
        'application/json',
      );
      expect(body.text, contains('"user": "alice"'));
      expect(body.text, contains('"note": "hello"'));
      expect(body.text, isNot(contains('hunter2')));
      expect(body.text, isNot(contains('"tok"')));
      expect(body.text, contains(redactedValue));
      expect(body.redactions, 2);
    });

    test('redacts form values and scrubs bearer tokens in text', () {
      final form = redactBody(
        'user=alice&password=hunter2&api_key=key',
        'application/x-www-form-urlencoded',
      );
      expect(form.text, contains('user=alice'));
      expect(form.text, isNot(contains('hunter2')));
      expect(form.text, contains('password=[redacted]'));
      expect(form.redactions, 2);

      final text = redactBody(
        'Authorization: Bearer abc.def.ghi',
        'text/plain',
      );
      expect(text.text, isNot(contains('abc.def.ghi')));
      expect(text.text, contains(redactedValue));
    });

    test('omits binary bodies instead of leaking bytes', () {
      final binary = redactBody(
        '<binary 4096 bytes>',
        'application/octet-stream',
      );
      expect(binary.binary, isTrue);
      expect(binary.text, contains('binary body omitted'));
    });
  });

  group('ShareReport', () {
    test('renders a redacted Markdown report with a cURL command', () {
      final report = ShareReport.fromExchange(
        exchange: _exchange(),
        sessionLabel: 'local debugging',
        appVersion: '0.9.3',
        appBuild: '21',
        platform: 'macOS 15',
        requestBody:
            '{"user":"alice","password":"hunter2","nested":{"api_key":"key"}}',
        generatedAt: DateTime.utc(2026, 12, 1, 12, 0, 0),
      );

      expect(report.redactions, greaterThanOrEqualTo(5));
      expect(report.markdown, contains('# HTK request report'));
      expect(report.markdown, contains('local debugging'));
      expect(report.markdown, contains('POST'));
      expect(report.markdown, contains('https://api.example.com/v1/items'));
      expect(report.markdown, contains('token=[redacted]'));
      expect(report.markdown, contains('x-trace: keep-me'));
      expect(report.markdown, contains('"user": "alice"'));
      expect(report.markdown, contains('--data-raw'));
      expect(report.markdown, isNot(contains('header-secret')));
      expect(report.markdown, isNot(contains('cookie-secret')));
      expect(report.markdown, isNot(contains('query-secret')));
      expect(report.markdown, isNot(contains('hunter2')));
      expect(report.markdown, isNot(contains('"key"')));
      expect(report.fileName(ShareReportFormat.markdown), endsWith('.md'));
    });

    test('renders self-contained HTML with escaped content', () {
      final report = ShareReport.fromExchange(
        exchange: _exchange(
          responseBody: '<script>alert("x")</script>',
          responseHeaders: const {'content-type': 'text/html'},
        ),
        sessionLabel: 'html',
        appVersion: '0.9.3',
        appBuild: '21',
        platform: 'macOS 15',
        generatedAt: DateTime.utc(2026, 12, 1, 12, 0, 0),
      );
      expect(report.html, contains('<!doctype html>'));
      expect(report.html, contains('&lt;script&gt;'));
      expect(report.html, isNot(contains('<script>alert')));
      expect(report.fileName(ShareReportFormat.html), endsWith('.html'));
    });

    test('includes portable team comments with author and time', () {
      final report = ShareReport.fromExchange(
        exchange: _exchange(),
        sessionLabel: 'comments',
        appVersion: '0.10.8',
        appBuild: '30',
        platform: 'macOS 15',
        comments: [
          ApiComment(
            id: 'cmt_1',
            author: 'Ada',
            text: 'Retry after token=comment-secret please.',
            createdAt: DateTime(2026, 12, 1, 12),
          ),
          ApiComment(
            id: 'cmt_2',
            author: '',
            text: 'Unknown author note',
            createdAt: DateTime(2026, 12, 1, 13),
          ),
        ],
        generatedAt: DateTime.utc(2026, 12, 1, 12, 0, 0),
      );

      expect(report.markdown, contains('## Team comments'));
      expect(report.markdown, contains('### Ada'));
      expect(report.markdown, contains('2026-12-01 12:00'));
      expect(report.markdown, contains('Retry after token=[redacted]'));
      expect(report.markdown, contains('### Unknown'));
      expect(report.markdown, isNot(contains('comment-secret')));
      expect(report.redactions, greaterThanOrEqualTo(5));

      expect(report.html, contains('<h2>Team comments</h2>'));
      expect(report.html, contains('Ada'));
      expect(report.html, contains('Unknown author note'));
      expect(report.html, isNot(contains('comment-secret')));
    });

    test('omits the team comments section when there are none', () {
      final report = ShareReport.fromExchange(
        exchange: _exchange(),
        sessionLabel: 'no comments',
        appVersion: '0.10.8',
        appBuild: '30',
        platform: 'macOS 15',
        generatedAt: DateTime.utc(2026, 12, 1, 12, 0, 0),
      );
      expect(report.markdown, isNot(contains('Team comments')));
      expect(report.html, isNot(contains('Team comments')));
    });

    test('truncates very large bodies and says so', () {
      final report = ShareReport.fromExchange(
        exchange: _exchange(),
        sessionLabel: 'truncate',
        appVersion: '0.9.3',
        appBuild: '21',
        platform: 'macOS 15',
        responseBody: 'x' * (65 * 1024),
        generatedAt: DateTime.utc(2026, 12, 1, 12, 0, 0),
      );
      expect(report.markdown, contains('truncated at 64 KiB'));
    });
  });
}
