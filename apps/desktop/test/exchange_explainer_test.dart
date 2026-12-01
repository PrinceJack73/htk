import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/src/ui/exchange_explainer.dart';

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
  int ttfbMs = 0,
}) => CapturedExchange(
  time: '14:00:00',
  method: 'GET',
  status: status,
  host: host,
  path: path,
  scheme: scheme,
  protocol: 'h2',
  durationMs: durationMs,
  ttfbMs: ttfbMs,
  size: '1 kB',
  requestHeaders: requestHeaders,
  responseHeaders: responseHeaders,
  responseBody: responseBody,
);

void main() {
  test('explains a healthy response without inventing a failure', () {
    final explanation = explainExchange(_exchange());

    expect(explanation.headline, 'No obvious issue detected');
    expect(
      explanation.summary,
      contains('GET https://api.example.com/v1/items returned 200'),
    );
    expect(explanation.likelyCause, contains('Nothing in the captured'));
    expect(explanation.nextSteps, isNotEmpty);
    expect(explanation.localOnly, isTrue);

    final text = explanation.toPlainText();
    expect(text, contains('HTK local explanation'));
    expect(text, contains('Likely cause'));
    expect(text, contains('Next checks'));
    expect(text, contains('No data left this Mac'));
  });

  test('redacts sensitive query values in the URL and Location', () {
    final explanation = explainExchange(
      _exchange(
        path: '/v1/items?access_token=query-secret&page=2',
        status: 302,
        responseHeaders: const {
          'location': 'https://api.example.com/login?token=redirect-secret',
        },
      ),
    );

    final text = explanation.toPlainText();
    expect(text, contains('access_token=[redacted]'));
    expect(text, contains('page=2'));
    expect(text, isNot(contains('query-secret')));
    expect(text, isNot(contains('redirect-secret')));
    expect(text, contains('token=[redacted]'));
  });

  test('explains authentication failures without exposing credentials', () {
    final explanation = explainExchange(
      _exchange(
        status: 401,
        requestHeaders: {
          'Authorization': 'Bearer super-secret-token',
          'Cookie': 'session=cookie-secret',
        },
        responseHeaders: {
          'content-type': 'application/json',
          'WWW-Authenticate': 'Bearer realm="api"',
        },
      ),
    );

    expect(explanation.headline, 'Authentication required');
    expect(explanation.likelyCause, contains('Bearer realm="api"'));
    expect(
      explanation.evidence.any(
        (item) =>
            item.label == 'Authorization' &&
            item.value.contains('value not shown'),
      ),
      isTrue,
    );
    expect(
      explanation.evidence.any(
        (item) =>
            item.label == 'Request cookie' &&
            item.value.contains('value not shown'),
      ),
      isTrue,
    );
    expect(
      explanation.nextSteps.any((step) => step.contains('JWT expiry')),
      isTrue,
    );

    final text = explanation.toPlainText();
    expect(text, isNot(contains('super-secret-token')));
    expect(text, isNot(contains('cookie-secret')));
  });

  test('identifies the slow phase and server-error checks', () {
    final explanation = explainExchange(
      _exchange(
        status: 500,
        durationMs: 1500,
        ttfbMs: 1200,
        responseBody: '{"error":"boom"}',
      ),
    );

    expect(explanation.headline, 'Server error (500)');
    expect(
      explanation.evidence.any(
        (item) =>
            item.label == 'Duration' &&
            item.value.contains('slowest: TTFB (1200 ms)'),
      ),
      isTrue,
    );
    expect(
      explanation.nextSteps.any((step) => step.contains('response body')),
      isTrue,
    );
    expect(
      explanation.nextSteps.any((step) => step.contains('dominant phase')),
      isTrue,
    );
  });

  test('surfaces CORS and redirect evidence without cookie values', () {
    final cors = explainExchange(
      _exchange(
        requestHeaders: const {'Origin': 'https://app.example'},
        responseHeaders: const {'content-type': 'application/json'},
      ),
    );
    expect(cors.headline, 'CORS header missing');
    expect(
      cors.nextSteps.any(
        (step) => step.contains('Access-Control-Allow-Origin'),
      ),
      isTrue,
    );

    final redirect = explainExchange(
      _exchange(status: 302, responseHeaders: const {'location': '/login'}),
    );
    expect(redirect.headline, 'Redirect (302)');
    expect(
      redirect.evidence.any(
        (item) => item.label == 'Location' && item.value == '/login',
      ),
      isTrue,
    );

    final cookie = explainExchange(
      _exchange(
        responseHeaders: const {
          'content-type': 'text/plain',
          'set-cookie': 'session=cookie-secret; Path=/',
        },
      ),
    );
    expect(
      cookie.evidence.any(
        (item) =>
            item.label == 'Set-Cookie' &&
            item.value.contains('value not shown'),
      ),
      isTrue,
    );
    expect(cookie.toPlainText(), isNot(contains('cookie-secret')));
  });

  test('explains incomplete requests and rate limits', () {
    final incomplete = explainExchange(_exchange(status: 0));
    expect(incomplete.headline, 'Request did not complete');
    expect(
      incomplete.nextSteps.any((step) => step.contains('daemon connection')),
      isTrue,
    );

    final limited = explainExchange(
      _exchange(
        status: 429,
        responseHeaders: const {
          'content-type': 'application/json',
          'retry-after': '30',
        },
      ),
    );
    expect(limited.headline, 'Rate limited');
    expect(
      limited.evidence.any(
        (item) => item.label == 'Retry-After' && item.value == '30',
      ),
      isTrue,
    );
    expect(
      limited.nextSteps.any((step) => step.contains('Retry after 30')),
      isTrue,
    );
  });
}
