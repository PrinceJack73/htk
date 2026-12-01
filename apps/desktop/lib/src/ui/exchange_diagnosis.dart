/// Plain-language diagnosis for a captured exchange.
///
/// These are heuristics for common API failures, not a security scanner. Every
/// finding is derived from the captured status, headers, scheme and body.
library;

import '../../data/capture_sample.dart';

enum FindingSeverity { info, warning, error }

class ExchangeFinding {
  const ExchangeFinding({
    required this.title,
    required this.detail,
    required this.severity,
  });

  final String title;
  final String detail;
  final FindingSeverity severity;
}

List<ExchangeFinding> diagnoseExchange(CapturedExchange exchange) {
  final findings = <ExchangeFinding>[];
  final status = exchange.status;
  final request = _lowerHeaders(exchange.requestHeaders);
  final response = _lowerHeaders(exchange.responseHeaders);
  final body = exchange.responseBody;

  if (status == 0) {
    findings.add(
      const ExchangeFinding(
        title: 'Request did not complete',
        detail:
            'No status was captured. Check the desktop connection and the '
            'upstream error shown in the row.',
        severity: FindingSeverity.warning,
      ),
    );
  } else if (status >= 500) {
    findings.add(
      ExchangeFinding(
        title: 'Server error ($status)',
        detail:
            'The origin returned a server error. Check the response body and '
            'the origin logs; this is usually not a client-side bug.',
        severity: FindingSeverity.error,
      ),
    );
  } else if (status == 401 || status == 403) {
    final challenge = response['www-authenticate'];
    findings.add(
      ExchangeFinding(
        title: status == 401 ? 'Authentication required' : 'Forbidden',
        detail: challenge == null
            ? 'The request was rejected. Check the Authorization header, '
                  'token expiry and the account permissions.'
            : 'Authentication challenge: $challenge',
        severity: FindingSeverity.error,
      ),
    );
  } else if (status == 404) {
    findings.add(
      const ExchangeFinding(
        title: 'Endpoint not found',
        detail:
            'Check the path, base URL and API version. A proxy or gateway may '
            'also be rewriting the route.',
        severity: FindingSeverity.warning,
      ),
    );
  } else if (status == 429) {
    final retry = response['retry-after'];
    findings.add(
      ExchangeFinding(
        title: 'Rate limited',
        detail: retry == null
            ? 'The origin is throttling requests. Add backoff or check the '
                  'rate-limit headers.'
            : 'Retry after $retry.',
        severity: FindingSeverity.warning,
      ),
    );
  } else if (status >= 400) {
    findings.add(
      ExchangeFinding(
        title: 'Client error ($status)',
        detail:
            'The origin rejected the request. Check the body, query and '
            'headers against the API contract.',
        severity: FindingSeverity.warning,
      ),
    );
  }

  final location = response['location'];
  if (status >= 300 && status < 400 && location != null) {
    final target = Uri.tryParse(location);
    final current = Uri.tryParse(
      _absoluteUrl(exchange.host, exchange.path, exchange.scheme),
    );
    final loops =
        target != null &&
        current != null &&
        target.path == current.path &&
        target.host == current.host;
    findings.add(
      ExchangeFinding(
        title: loops ? 'Redirect loop' : 'Redirect ($status)',
        detail: loops
            ? 'The response redirects to the same path. Check the server or '
                  'your rules for a redirect loop.'
            : 'Location: $location. The client will follow this automatically.',
        severity: loops ? FindingSeverity.error : FindingSeverity.info,
      ),
    );
  }

  final origin = request['origin'];
  if (origin != null && origin.isNotEmpty) {
    final allowOrigin = response['access-control-allow-origin'];
    final allowCredentials = response['access-control-allow-credentials'];
    if (allowOrigin == null) {
      findings.add(
        const ExchangeFinding(
          title: 'CORS header missing',
          detail:
              'The request has an Origin header but the response has no '
              'Access-Control-Allow-Origin. A browser will block the response.',
          severity: FindingSeverity.warning,
        ),
      );
    } else if (allowOrigin == '*' &&
        allowCredentials?.toLowerCase() == 'true') {
      findings.add(
        const ExchangeFinding(
          title: 'CORS wildcard with credentials',
          detail:
              'Access-Control-Allow-Origin: * cannot be used with credentials. '
              'Echo the specific Origin instead.',
          severity: FindingSeverity.warning,
        ),
      );
    }
  }

  final setCookie = response['set-cookie'];
  if (setCookie != null) {
    final lower = setCookie.toLowerCase();
    final https =
        exchange.scheme.toLowerCase() == 'https' ||
        exchange.host.contains('://https');
    if (https && !lower.contains('secure')) {
      findings.add(
        const ExchangeFinding(
          title: 'Cookie missing Secure',
          detail:
              'A Set-Cookie on HTTPS does not include Secure. The cookie can '
              'be sent over plain HTTP.',
          severity: FindingSeverity.warning,
        ),
      );
    }
    if (!lower.contains('httponly')) {
      findings.add(
        const ExchangeFinding(
          title: 'Cookie missing HttpOnly',
          detail:
              'The cookie is readable from JavaScript. Use HttpOnly for '
              'session cookies unless the client needs access.',
          severity: FindingSeverity.info,
        ),
      );
    }
    if (lower.contains('samesite=none') && !lower.contains('secure')) {
      findings.add(
        const ExchangeFinding(
          title: 'SameSite=None without Secure',
          detail: 'Browsers reject SameSite=None cookies that are not Secure.',
          severity: FindingSeverity.error,
        ),
      );
    }
  }

  final contentType = response['content-type'] ?? '';
  final trimmed = body.trimLeft();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (!contentType.toLowerCase().contains('json')) {
      findings.add(
        ExchangeFinding(
          title: 'JSON body with a non-JSON content type',
          detail: contentType.isEmpty
              ? 'The response body looks like JSON but Content-Type is missing.'
              : 'Content-Type is "$contentType" but the body looks like JSON.',
          severity: FindingSeverity.info,
        ),
      );
    }
  }

  if (status >= 200 && status < 300 && _looksLikeError(body)) {
    findings.add(
      const ExchangeFinding(
        title: 'Error-shaped body with a success status',
        detail:
            'The body mentions an error or exception. Some APIs return errors '
            'inside 200 responses; check the application-level result.',
        severity: FindingSeverity.info,
      ),
    );
  }

  if (exchange.durationMs >= 1000) {
    findings.add(
      ExchangeFinding(
        title: 'Slow request (${exchange.durationMs} ms)',
        detail:
            'The request took over a second. Check the timeline for the phase '
            'that dominates.',
        severity: FindingSeverity.info,
      ),
    );
  }

  final scheme = exchange.scheme.toLowerCase();
  if (scheme == 'http' && !_isLoopback(exchange.host)) {
    findings.add(
      const ExchangeFinding(
        title: 'Plain HTTP to a remote host',
        detail:
            'Traffic is not encrypted. Use HTTPS unless this is a local '
            'development endpoint.',
        severity: FindingSeverity.warning,
      ),
    );
  }

  return findings;
}

String _absoluteUrl(String host, String path, String scheme) {
  if (host.contains('://')) return host;
  final resolved = scheme.isEmpty ? 'https' : scheme;
  return '$resolved://$host$path';
}

Map<String, String> _lowerHeaders(Map<String, String> headers) => {
  for (final entry in headers.entries) entry.key.toLowerCase(): entry.value,
};

bool _looksLikeError(String body) {
  if (body.isEmpty) return false;
  final lower = body.toLowerCase();
  return lower.contains('"error"') ||
      lower.contains('"exception"') ||
      lower.contains('"failed"') ||
      lower.contains('stack trace');
}

bool _isLoopback(String host) {
  final lower = host.toLowerCase();
  return lower == 'localhost' ||
      lower.startsWith('localhost:') ||
      lower == '127.0.0.1' ||
      lower.startsWith('127.0.0.1:') ||
      lower == '::1' ||
      lower == '[::1]' ||
      lower.startsWith('[::1]');
}
