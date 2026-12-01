/// Sample capture used by the Phase 0 design spike. Replaced by the daemon
/// stream in Phase 1.
library;

import 'dart:math';

class CapturedExchange {
  const CapturedExchange({
    this.id = '',
    required this.time,
    required this.method,
    required this.status,
    required this.host,
    required this.path,
    this.scheme = '',
    this.protocol = 'http/1.1',
    this.requestTrailers = const {},
    this.trailers = const {},
    this.parentExchangeId = '',
    required this.size,
    required this.durationMs,
    this.dnsMs = 0,
    this.connectMs = 0,
    this.tlsMs = 0,
    this.ttfbMs = 0,
    this.downloadMs = 0,
    required this.requestHeaders,
    required this.responseHeaders,
    required this.responseBody,
  });

  /// Daemon exchange id; empty for sample/design rows.
  final String id;
  final String time;
  final String method;
  final int status;
  final String host;
  final String path;

  /// `http` or `https` when the daemon knows it; empty for sample rows.
  final String scheme;

  /// Upstream protocol: `h2` or `http/1.1`.
  final String protocol;

  /// Request trailers, when the client sent any.
  final Map<String, String> requestTrailers;

  /// Response trailers (gRPC status, checksums); usually empty.
  final Map<String, String> trailers;

  /// For an h3 server-pushed child, the exchange that triggered the push.
  final String parentExchangeId;
  final String size;
  final int durationMs;

  /// Upstream timing breakdown when the live daemon reports it. Stored
  /// sessions from older builds may only have [durationMs].
  final int dnsMs;
  final int connectMs;
  final int tlsMs;
  final int ttfbMs;
  final int downloadMs;
  final Map<String, String> requestHeaders;
  final Map<String, String> responseHeaders;
  final String responseBody;
}

const sampleCapture = <CapturedExchange>[
  CapturedExchange(
    time: '14:02:11.084',
    method: 'POST',
    status: 200,
    host: 'api.linear.app',
    path: '/graphql',
    size: '4.2 kB',
    durationMs: 118,
    requestHeaders: {
      'authority': 'api.linear.app',
      'method': 'POST',
      'path': '/graphql',
      'content-type': 'application/json',
      'authorization': 'Bearer eyJhbGciOiJIUzI1NiIs…',
      'user-agent': 'Linear/2.14.0 darwin arm64',
    },
    responseHeaders: {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      'cache-control': 'no-store',
      'x-request-id': 'req_8f31c2a4',
      'server-timing': 'db;dur=12, app;dur=41',
    },
    responseBody:
        '{"data":{"viewer":{"id":"u_91f2","name":"Zari",'
        '"teams":[{"id":"t_01","key":"ENG","issueCount":142}]}}}',
  ),
  CapturedExchange(
    time: '14:02:10.941',
    method: 'GET',
    status: 304,
    host: 'cdn.linear.app',
    path: '/assets/app.7f3c9a.js',
    size: '—',
    durationMs: 12,
    requestHeaders: {
      'if-none-match': '"a91f0c3e8b"',
      'accept-encoding': 'gzip, br',
    },
    responseHeaders: {'etag': '"a91f0c3e8b"'},
    responseBody: '',
  ),
  CapturedExchange(
    time: '14:02:10.812',
    method: 'GET',
    status: 200,
    host: 'api.github.com',
    path: '/repos/httptoolkit/httptoolkit/releases/latest',
    size: '2.8 kB',
    durationMs: 204,
    requestHeaders: {
      'accept': 'application/vnd.github+json',
      'authorization': 'Bearer ghp_••••••••••••',
    },
    responseHeaders: {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '4987',
    },
    responseBody:
        '{"tag_name":"v1.27.4","name":"HTTP Toolkit 1.27.4",'
        '"published_at":"2026-10-29T00:20:00Z","prerelease":false}',
  ),
  CapturedExchange(
    time: '14:02:10.745',
    method: 'PATCH',
    status: 200,
    host: 'api.notion.so',
    path: '/v3/saveTransactions',
    size: '1.1 kB',
    durationMs: 96,
    requestHeaders: {
      'content-type': 'application/json',
      'x-notion-space-id': '8f2a…',
    },
    responseHeaders: {'content-type': 'application/json'},
    responseBody: '{"ok":true,"savedAt":1764342130745}',
  ),
  CapturedExchange(
    time: '14:02:10.630',
    method: 'GET',
    status: 404,
    host: 'registry.npmjs.org',
    path: '/@types%2fnode',
    size: '512 B',
    durationMs: 31,
    requestHeaders: {'accept': 'application/json'},
    responseHeaders: {'content-type': 'application/json'},
    responseBody: '{"error":"Not found"}',
  ),
  CapturedExchange(
    time: '14:02:10.522',
    method: 'GET',
    status: 200,
    host: 'fonts.gstatic.com',
    path: '/s/inter/v18/UcC73FwrK3iLTeHuS_nVMrMxCp50SjIa1ZL7.woff2',
    size: '38.4 kB',
    durationMs: 22,
    requestHeaders: {'accept': 'font/woff2'},
    responseHeaders: {
      'content-type': 'font/woff2',
      'cache-control': 'public, max-age=31536000',
    },
    responseBody: '<binary 39,321 bytes>',
  ),
  CapturedExchange(
    time: '14:02:10.401',
    method: 'POST',
    status: 201,
    host: 'api.stripe.com',
    path: '/v1/payment_intents',
    size: '3.0 kB',
    durationMs: 342,
    requestHeaders: {
      'content-type': 'application/x-www-form-urlencoded',
      'idempotency-key': 'idem_91f2',
    },
    responseHeaders: {
      'content-type': 'application/json',
      'request-id': 'req_7c2a91',
    },
    responseBody: '{"id":"pi_3Qf2","status":"requires_confirmation","amount":4900,"currency":"usd"}',
  ),
  CapturedExchange(
    time: '14:02:10.288',
    method: 'GET',
    status: 200,
    host: 'api.linear.app',
    path: '/graphql?op=IssueList',
    size: '18.7 kB',
    durationMs: 87,
    requestHeaders: {'content-type': 'application/json'},
    responseHeaders: {'content-type': 'application/json'},
    responseBody: '{"data":{"issues":{"nodes":[{"id":"ENG-142","title":"Capture list virtualization"}]}}}',
  ),
  CapturedExchange(
    time: '14:02:10.144',
    method: 'OPTIONS',
    status: 204,
    host: 'app.httptoolkit.tech',
    path: '/api/sessions',
    size: '0 B',
    durationMs: 8,
    requestHeaders: {
      'origin': 'https://app.httptoolkit.tech',
      'access-control-request-method': 'POST',
    },
    responseHeaders: {
      'access-control-allow-origin': 'https://app.httptoolkit.tech',
    },
    responseBody: '',
  ),
  CapturedExchange(
    time: '14:02:09.977',
    method: 'DELETE',
    status: 204,
    host: 'api.vercel.com',
    path: '/v9/projects/prj_htk2/domains/dev.htk.tools',
    size: '0 B',
    durationMs: 141,
    requestHeaders: {'authorization': 'Bearer ••••'},
    responseHeaders: {'x-vercel-id': 'fra1::fra1::8f2a'},
    responseBody: '',
  ),
  CapturedExchange(
    time: '14:02:09.812',
    method: 'GET',
    status: 500,
    host: 'localhost:3100',
    path: '/internal/health',
    size: '96 B',
    durationMs: 4,
    requestHeaders: {'accept': 'application/json'},
    responseHeaders: {'content-type': 'application/json'},
    responseBody: '{"status":"degraded","reason":"upstream unavailable"}',
  ),
  CapturedExchange(
    time: '14:02:09.688',
    method: 'POST',
    status: 200,
    host: 'api.openai.com',
    path: '/v1/chat/completions',
    size: '6.4 kB',
    durationMs: 892,
    requestHeaders: {
      'content-type': 'application/json',
      'openai-beta': 'assistants=v2',
    },
    responseHeaders: {
      'content-type': 'text/event-stream',
      'x-request-id': 'req_a91f',
    },
    responseBody:
        '{"choices":[{"delta":{"content":"Streaming response bodies…"}}]}',
  ),
  CapturedExchange(
    time: '14:02:09.501',
    method: 'GET',
    status: 200,
    host: 'images.unsplash.com',
    path: '/photo-1518770660439-4636190af475?w=1200',
    size: '412 kB',
    durationMs: 233,
    requestHeaders: {'accept': 'image/avif,image/webp,*/*'},
    responseHeaders: {'content-type': 'image/jpeg', 'content-length': '421880'},
    responseBody: '<binary 421,880 bytes>',
  ),
  CapturedExchange(
    time: '14:02:09.322',
    method: 'GET',
    status: 200,
    host: 'api.linear.app',
    path: '/graphql?op=Viewer',
    size: '1.9 kB',
    durationMs: 64,
    requestHeaders: {'content-type': 'application/json'},
    responseHeaders: {'content-type': 'application/json'},
    responseBody: '{"data":{"viewer":{"id":"u_91f2","name":"Zari","timezone":"Europe/London"}}}',
  ),
];

final selectedExchange = sampleCapture.first;

/// Deterministic synthetic capture used by the S4 list-performance fixture.
///
/// Produces [count] exchanges with descending timestamps, the same scalar
/// shape the row layout reads, and no bodies/header maps. The capture list
/// never touches those fields, so including 50k payload maps would measure
/// heap retention rather than row layout. Use [sampleCapture] when realistic
/// detail is needed.
///
/// The result is non-growable and seeded, so repeated runs are identical.
List<CapturedExchange> generateCaptures(int count, {int seed = 0x48544B32}) {
  if (count < 0) {
    throw ArgumentError.value(count, 'count', 'must not be negative');
  }

  const hosts = <String>[
    'api.linear.app',
    'cdn.linear.app',
    'api.github.com',
    'api.notion.so',
    'registry.npmjs.org',
    'fonts.gstatic.com',
    'api.stripe.com',
    'app.httptoolkit.tech',
    'api.vercel.com',
    'localhost:3100',
    'api.openai.com',
    'images.unsplash.com',
  ];
  const paths = <String>[
    '/graphql',
    '/graphql?op=IssueList',
    '/graphql?op=Viewer',
    '/assets/app.7f3c9a.js',
    '/repos/httptoolkit/httptoolkit/releases/latest',
    '/v3/saveTransactions',
    '/@types%2fnode',
    '/v1/payment_intents',
    '/api/sessions',
    '/v9/projects/prj_htk2/domains/dev.htk.tools',
    '/internal/health',
    '/v1/chat/completions',
    '/photo-1518770660439-4636190af475?w=1200',
  ];
  const methods = <String>[
    'GET',
    'GET',
    'GET',
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'OPTIONS',
  ];
  const statuses = <int>[
    200,
    200,
    200,
    201,
    204,
    301,
    304,
    400,
    404,
    429,
    500,
    502,
  ];
  const sizes = <String>[
    '0 B',
    '96 B',
    '512 B',
    '1.1 kB',
    '1.9 kB',
    '2.8 kB',
    '3.0 kB',
    '4.2 kB',
    '6.4 kB',
    '18.7 kB',
    '38.4 kB',
    '412 kB',
    '—',
  ];

  final random = Random(seed);
  final baseMicros = DateTime(
    2026,
    11,
    28,
    14,
    2,
    11,
    84,
  ).microsecondsSinceEpoch;
  var cursorMicros = baseMicros;

  return List<CapturedExchange>.generate(count, (index) {
    // 1–91 ms earlier per row: unique, monotonically descending timestamps.
    cursorMicros -= 1000 + random.nextInt(90000);
    final method = methods[random.nextInt(methods.length)];
    final status = statuses[random.nextInt(statuses.length)];
    final duration = status >= 500
        ? 400 + random.nextInt(600)
        : 2 + random.nextInt(420);

    return CapturedExchange(
      time: _captureClock(cursorMicros),
      method: method,
      status: status,
      host: hosts[random.nextInt(hosts.length)],
      path: paths[random.nextInt(paths.length)],
      size: status == 304 ? '—' : sizes[random.nextInt(sizes.length)],
      durationMs: duration,
      requestHeaders: const <String, String>{},
      responseHeaders: const <String, String>{},
      responseBody: '',
    );
  }, growable: false);
}

const _twoDigits = <String>[
  '00',
  '01',
  '02',
  '03',
  '04',
  '05',
  '06',
  '07',
  '08',
  '09',
  '10',
  '11',
  '12',
  '13',
  '14',
  '15',
  '16',
  '17',
  '18',
  '19',
  '20',
  '21',
  '22',
  '23',
  '24',
  '25',
  '26',
  '27',
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '36',
  '37',
  '38',
  '39',
  '40',
  '41',
  '42',
  '43',
  '44',
  '45',
  '46',
  '47',
  '48',
  '49',
  '50',
  '51',
  '52',
  '53',
  '54',
  '55',
  '56',
  '57',
  '58',
  '59',
];

/// `HH:mm:ss.mmm` without allocating a padded string per component twice.
String _captureClock(int micros) {
  final t = DateTime.fromMicrosecondsSinceEpoch(micros);
  final ms = t.millisecond.toString().padLeft(3, '0');
  return '${_twoDigits[t.hour]}:${_twoDigits[t.minute]}:'
      '${_twoDigits[t.second]}.$ms';
}
