/// Sample capture used by the Phase 0 design spike. Replaced by the daemon
/// stream in Phase 1.
library;

class CapturedExchange {
  const CapturedExchange({
    required this.time,
    required this.method,
    required this.status,
    required this.host,
    required this.path,
    required this.size,
    required this.durationMs,
    required this.requestHeaders,
    required this.responseHeaders,
    required this.responseBody,
  });

  final String time;
  final String method;
  final int status;
  final String host;
  final String path;
  final String size;
  final int durationMs;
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
    responseBody: '{"data":{"viewer":{"id":"u_91f2","name":"Zari",'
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
    responseHeaders: {'content-type': 'application/json', 'x-ratelimit-remaining': '4987'},
    responseBody: '{"tag_name":"v1.27.4","name":"HTTP Toolkit 1.27.4",'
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
    requestHeaders: {'content-type': 'application/json', 'x-notion-space-id': '8f2a…'},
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
    responseHeaders: {'content-type': 'font/woff2', 'cache-control': 'public, max-age=31536000'},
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
    requestHeaders: {'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': 'idem_91f2'},
    responseHeaders: {'content-type': 'application/json', 'request-id': 'req_7c2a91'},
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
    requestHeaders: {'origin': 'https://app.httptoolkit.tech', 'access-control-request-method': 'POST'},
    responseHeaders: {'access-control-allow-origin': 'https://app.httptoolkit.tech'},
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
    requestHeaders: {'content-type': 'application/json', 'openai-beta': 'assistants=v2'},
    responseHeaders: {'content-type': 'text/event-stream', 'x-request-id': 'req_a91f'},
    responseBody: '{"choices":[{"delta":{"content":"Streaming response bodies…"}}]}',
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
