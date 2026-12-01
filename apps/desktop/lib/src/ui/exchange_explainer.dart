/// Deterministic, local-only explanation of a captured exchange.
///
/// This is the privacy-first half of the AI-assist track: it summarises the
/// existing diagnosis, timing and safe header facts without sending anything
/// off the machine. No response bodies, Authorization values or cookie values
/// are copied into the explanation.
library;

import '../../data/capture_sample.dart';
import '../share/share_report.dart';
import 'capture_actions.dart';
import 'exchange_diagnosis.dart';
import 'exchange_timeline.dart';

class ExchangeEvidence {
  const ExchangeEvidence(this.label, this.value);

  final String label;
  final String value;
}

class ExchangeExplanation {
  const ExchangeExplanation({
    required this.headline,
    required this.summary,
    required this.likelyCause,
    required this.evidence,
    required this.nextSteps,
    required this.findings,
  });

  final String headline;
  final String summary;
  final String likelyCause;
  final List<ExchangeEvidence> evidence;
  final List<String> nextSteps;
  final List<ExchangeFinding> findings;

  bool get localOnly => true;

  String toPlainText() => _render(includePrivacyFooter: true);

  /// Prompt body for the optional model provider; already redacted and without
  /// the "no data left this Mac" footer, which stops being true after sending.
  String toPromptText() => _render(includePrivacyFooter: false);

  String _render({required bool includePrivacyFooter}) {
    final out = StringBuffer()
      ..writeln('HTK local explanation')
      ..writeln(headline)
      ..writeln()
      ..writeln(summary)
      ..writeln()
      ..writeln('Likely cause')
      ..writeln(likelyCause)
      ..writeln()
      ..writeln('Evidence');
    for (final item in evidence) {
      out.writeln('- ${item.label}: ${item.value}');
    }
    out
      ..writeln()
      ..writeln('Next checks');
    for (var i = 0; i < nextSteps.length; i++) {
      out.writeln('${i + 1}. ${nextSteps[i]}');
    }
    if (includePrivacyFooter) {
      out
        ..writeln()
        ..writeln(
          'Generated locally by HTK from the captured request/response. '
          'No data left this Mac.',
        );
    }
    return out.toString().trimRight();
  }
}

ExchangeExplanation explainExchange(CapturedExchange exchange) {
  final findings = diagnoseExchange(exchange);
  final primary = _primaryFinding(findings);
  final request = _lowerHeaders(exchange.requestHeaders);
  final response = _lowerHeaders(exchange.responseHeaders);
  final url = redactUrl(
    capturedUrl(
      host: exchange.host,
      path: exchange.path,
      scheme: exchange.scheme.isEmpty ? null : exchange.scheme,
    ),
  ).value;
  final status = exchange.status;
  final outcome = status == 0 ? 'did not complete' : 'returned $status';
  final contentType = response['content-type'];
  final timeline = timelineSegments(exchange);
  final slowest = timeline.isEmpty
      ? null
      : timeline.reduce((a, b) => a.ms >= b.ms ? a : b);

  final evidence = <ExchangeEvidence>[
    ExchangeEvidence('Request', '${exchange.method} $url'),
    ExchangeEvidence(
      'Outcome',
      status == 0 ? 'No response status' : 'HTTP $status',
    ),
    ExchangeEvidence(
      'Duration',
      '${exchange.durationMs} ms'
          '${slowest == null ? '' : ' · slowest: ${slowest.label} (${slowest.ms} ms)'}',
    ),
    ExchangeEvidence(
      'Protocol',
      exchange.protocol.isEmpty ? 'not reported' : exchange.protocol,
    ),
    ExchangeEvidence(
      'Response type',
      contentType == null || contentType.isEmpty ? 'not declared' : contentType,
    ),
    if (request.containsKey('authorization'))
      const ExchangeEvidence('Authorization', 'present (value not shown)'),
    if (request.containsKey('cookie'))
      const ExchangeEvidence('Request cookie', 'present (value not shown)'),
    if (response.containsKey('set-cookie'))
      const ExchangeEvidence('Set-Cookie', 'present (value not shown)'),
    if (response['retry-after'] != null)
      ExchangeEvidence('Retry-After', response['retry-after']!),
    if (response['location'] != null)
      ExchangeEvidence('Location', redactUrl(response['location']!).value),
    if (response['access-control-allow-origin'] != null)
      ExchangeEvidence(
        'CORS allow origin',
        response['access-control-allow-origin']!,
      ),
    ExchangeEvidence(
      'Response body',
      exchange.responseBody.trim().isEmpty
          ? 'empty'
          : '${exchange.responseBody.length} characters captured',
    ),
  ];

  return ExchangeExplanation(
    headline:
        primary?.title ??
        (status >= 200 && status < 300
            ? 'No obvious issue detected'
            : 'Exchange captured'),
    summary:
        '${exchange.method} $url $outcome in ${exchange.durationMs} ms.'
        '${contentType == null || contentType.isEmpty ? '' : ' Response type: $contentType.'}',
    likelyCause: primary == null
        ? _healthyCause(status)
        : _safeFindingDetail(primary, response),
    evidence: evidence,
    nextSteps: _nextSteps(exchange, primary, findings),
    findings: findings,
  );
}

String _safeFindingDetail(
  ExchangeFinding finding,
  Map<String, String> response,
) {
  if (!finding.title.startsWith('Redirect')) return finding.detail;
  final location = response['location'];
  if (location == null) return finding.detail;
  final safe = redactUrl(location).value;
  if (finding.title == 'Redirect loop') {
    return 'The response redirects to the same path ($safe). Check the server '
        'or your rules for a redirect loop.';
  }
  return 'Location: $safe. The client will follow this automatically.';
}

ExchangeFinding? _primaryFinding(List<ExchangeFinding> findings) {
  for (final severity in const [
    FindingSeverity.error,
    FindingSeverity.warning,
    FindingSeverity.info,
  ]) {
    for (final finding in findings) {
      if (finding.severity == severity) return finding;
    }
  }
  return null;
}

String _healthyCause(int status) {
  if (status >= 200 && status < 300) {
    return 'Nothing in the captured status, headers or body points to a '
        'server or protocol problem. If the client still fails, the issue is '
        'likely in response parsing, schema validation or application state.';
  }
  return 'The capture contains too little information to name a cause. '
      'Check the status, timing and body panes for the first failing detail.';
}

List<String> _nextSteps(
  CapturedExchange exchange,
  ExchangeFinding? primary,
  List<ExchangeFinding> findings,
) {
  final steps = <String>[];
  final response = _lowerHeaders(exchange.responseHeaders);
  final title = primary?.title ?? '';
  final status = exchange.status;

  void add(String step) {
    if (!steps.contains(step) && steps.length < 6) steps.add(step);
  }

  if (status == 0) {
    add('Check the daemon connection and the upstream error shown on the row.');
    add('Retry the request once and compare the new row.');
  } else if (status >= 500) {
    add('Open the response body and look for an error code or request id.');
    add('Compare with a successful request to the same endpoint.');
    add('Check origin or gateway logs for the matching request id.');
  } else if (status == 401 || status == 403) {
    add(
      'Inspect the Authorization header and JWT expiry in the Session section.',
    );
    add('Confirm the account has permission for this route and tenant.');
    add('Replay with a known-good token or cookie to isolate the credential.');
  } else if (status == 404) {
    add('Verify the path, base URL and API version against the API contract.');
    add('Check whether a gateway or mock rule is rewriting the route.');
  } else if (status == 429) {
    final retry = response['retry-after'];
    add(
      retry == null
          ? 'Read the rate-limit headers and add backoff.'
          : 'Retry after $retry; add backoff to the client.',
    );
  } else if (status >= 300 && status < 400) {
    add('Check the Location target and whether the client follows redirects.');
    add('Look for a redirect loop or an auth redirect that drops the body.');
  } else if (status >= 400) {
    add('Compare the request body, query and headers with the API contract.');
    add('Check validation errors in the response body.');
  }

  if (title.contains('CORS') || findings.any((f) => f.title.contains('CORS'))) {
    add('Compare the request Origin with Access-Control-Allow-Origin.');
    add('If credentials are used, echo the exact Origin instead of *.');
  }
  if (exchange.durationMs >= 1000) {
    add('Use the timeline to find the dominant phase before changing code.');
  }
  if (exchange.scheme.toLowerCase() == 'http') {
    add('Repeat over HTTPS if this is not a local development endpoint.');
  }
  if (steps.isEmpty) {
    add('Send the request to the API client and replay it with one change.');
    add('Validate the response against the OpenAPI contract.');
    add('Add a regression test or mock from this captured exchange.');
  }
  return steps;
}

Map<String, String> _lowerHeaders(Map<String, String> headers) => {
  for (final entry in headers.entries) entry.key.toLowerCase(): entry.value,
};
