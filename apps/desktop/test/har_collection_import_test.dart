import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/har_collection_import.dart';

Map<String, dynamic> _entry(
  Map<String, dynamic> request, {
  Map<String, dynamic>? response,
  String? comment,
}) {
  final entry = <String, dynamic>{
    'startedDateTime': '2024-01-01T00:00:00.000Z',
    'time': 4,
    'request': request,
    'response':
        response ??
        {
          'status': 200,
          'content': {'text': 'ignored'},
        },
    'cache': <String, dynamic>{},
    'timings': {'send': 1, 'wait': 2, 'receive': 1},
  };
  if (comment != null) entry['comment'] = comment;
  return entry;
}

Map<String, dynamic> _request({
  String method = 'GET',
  String url = 'https://api.test/items',
  List<Map<String, dynamic>>? headers,
  List<Map<String, dynamic>>? queryString,
  List<Map<String, dynamic>>? cookies,
  Map<String, dynamic>? postData,
}) {
  final request = <String, dynamic>{
    'method': method,
    'url': url,
    'httpVersion': 'HTTP/1.1',
    'headersSize': -1,
    'bodySize': -1,
  };
  if (headers != null) request['headers'] = headers;
  if (queryString != null) request['queryString'] = queryString;
  if (cookies != null) request['cookies'] = cookies;
  if (postData != null) request['postData'] = postData;
  return request;
}

String _document(List<Object?> entries) => jsonEncode({
  'log': {
    'version': '1.2',
    'creator': {'name': 'test', 'version': '1.0'},
    'entries': entries,
  },
});

String? _header(ApiRequest request, String name) {
  for (final header in request.spec.headers) {
    if (header.key.toLowerCase() == name.toLowerCase()) return header.value;
  }
  return null;
}

void main() {
  test('imports a GET request with query fallback, headers and defaults', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            url: 'https://api.test/v1/users?page=2&tag=a&tag=b&=skip',
            headers: [
              {'name': 'Accept', 'value': 'application/json'},
              {'name': 'Authorization', 'value': 'Bearer secret'},
              {'name': 'Content-Type', 'value': 'application/json'},
            ],
          ),
        ),
      ]),
    );

    expect(result.collection.name, defaultHarCollectionName);
    expect(result.requestCount, 1);
    expect(result.warnings, isEmpty);

    final request = result.collection.requests.single;
    expect(request.name, 'users');
    expect(request.spec.method, 'GET');
    expect(request.spec.url, 'https://api.test/v1/users');
    expect(request.params.map((p) => '${p.key}=${p.value}'), [
      'page=2',
      'tag=a',
      'tag=b',
    ]);
    expect(_header(request, 'Accept'), 'application/json');
    expect(_header(request, 'Authorization'), 'Bearer secret');
    expect(_header(request, 'Content-Type'), 'application/json');
    expect(request.spec.body.mode, ApiBodyMode.none);
    expect(request.auth.type, ApiAuthType.inherit);
    expect(request.spec.settings.timeoutMs, 30000);
  });

  test('uses trimmed fallback collection name', () {
    final result = importHarCollection(
      _document([_entry(_request())]),
      fallbackName: '  My HAR import  ',
    );
    expect(result.collection.name, 'My HAR import');

    final blank = importHarCollection(
      _document([_entry(_request())]),
      fallbackName: '   ',
    );
    expect(blank.collection.name, defaultHarCollectionName);
  });

  test('prefers HAR queryString rows and preserves repeated params', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            url: 'https://api.test/search?ignored=1&ignored=2',
            queryString: [
              {'name': 'q', 'value': 'a b'},
              {'name': 'tag', 'value': '1'},
              {'name': 'tag', 'value': '2'},
              {'name': 'page', 'value': 3},
              {'name': '', 'value': 'skip'},
              {'name': '   ', 'value': 'skip'},
            ],
          ),
        ),
      ]),
    );

    final request = result.collection.requests.single;
    expect(request.spec.url, 'https://api.test/search');
    expect(request.params.map((p) => '${p.key}=${p.value}'), [
      'q=a b',
      'tag=1',
      'tag=2',
      'page=3',
    ]);
    expect(request.params.any((p) => p.key == 'ignored'), isFalse);
    expect(result.warnings, isEmpty);
  });

  test('imports a JSON POST body as-is', () {
    const body = '{"name":"Ada","active":true}';
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'post',
            url: 'https://api.test/v1/users',
            headers: [
              {
                'name': 'content-type',
                'value': 'application/json; charset=utf-8',
              },
              {'name': 'X-Trace', 'value': 'abc'},
            ],
            postData: {
              'mimeType': 'application/json; charset=utf-8',
              'text': body,
            },
          ),
        ),
      ]),
    );

    expect(result.warnings, isEmpty);
    final request = result.collection.requests.single;
    expect(request.spec.method, 'POST');
    expect(request.spec.body.mode, ApiBodyMode.json);
    expect(request.spec.body.text, body);
    expect(_header(request, 'Content-Type'), 'application/json; charset=utf-8');
    expect(_header(request, 'X-Trace'), 'abc');
  });

  test('detects JSON object or array text without a JSON mime type', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/array',
            postData: {'mimeType': 'text/plain', 'text': '[1, 2, 3]'},
          ),
        ),
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/scalar',
            postData: {'mimeType': 'text/plain', 'text': '42'},
          ),
        ),
      ]),
    );

    final array = result.collection.requests.first;
    expect(array.spec.body.mode, ApiBodyMode.json);
    expect(array.spec.body.text, '[1, 2, 3]');
    expect(_header(array, 'Content-Type'), 'application/json');

    final scalar = result.collection.requests.last;
    expect(scalar.spec.body.mode, ApiBodyMode.raw);
    expect(scalar.spec.body.text, '42');
    expect(result.warnings, isEmpty);
  });

  test('maps a GraphQL JSON envelope to a GraphQL body', () {
    const query = r'query GetUser($id: ID!) { user(id: $id) { name } }';
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/graphql',
            postData: {
              'mimeType': 'application/json',
              'text': jsonEncode({
                'query': query,
                'variables': {'id': 'u-1', 'includeEmail': false},
                'operationName': 'GetUser',
                'extensions': {
                  'persistedQuery': {'version': 1, 'sha256Hash': 'abc123'},
                },
              }),
            },
          ),
        ),
      ]),
    );

    expect(result.warnings, isEmpty);
    final request = result.collection.requests.single;
    expect(request.spec.body.mode, ApiBodyMode.graphql);
    expect(request.spec.body.text, query);
    expect(
      request.spec.body.graphqlVariables,
      '{\n  "id": "u-1",\n  "includeEmail": false\n}',
    );
    expect(request.spec.body.operationName, 'GetUser');
    expect(request.spec.body.persistedQueryId, 'abc123');
    expect(_header(request, 'Content-Type'), 'application/json');
  });

  test('keeps a JSON body with a non-string query field as JSON', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/search',
            postData: {
              'mimeType': 'application/json',
              'text': '{"query":123,"page":1}',
            },
          ),
        ),
      ]),
    );
    final body = result.collection.requests.single.spec.body;
    expect(body.mode, ApiBodyMode.json);
    expect(body.text, '{"query":123,"page":1}');
    expect(result.warnings, isEmpty);
  });

  test('maps form-urlencoded bodies from text or params', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/form/text',
            postData: {
              'mimeType': 'application/x-www-form-urlencoded',
              'text': 'a=1&b=two+words',
            },
          ),
        ),
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/form/params',
            postData: {
              'mimeType': 'application/x-www-form-urlencoded; charset=UTF-8',
              'params': [
                {'name': 'name', 'value': 'Ada Lovelace'},
                {'name': 'email', 'value': 'ada+test@example.com'},
                {'name': '', 'value': 'skip'},
              ],
            },
          ),
        ),
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/form/preserve',
            headers: [
              {
                'name': 'content-type',
                'value': 'application/x-www-form-urlencoded',
              },
            ],
            postData: {
              'mimeType': 'application/x-www-form-urlencoded',
              'text': 'x=1',
            },
          ),
        ),
      ]),
    );

    expect(result.warnings, isEmpty);
    final fromText = result.collection.requests.elementAt(0);
    expect(fromText.spec.body.mode, ApiBodyMode.raw);
    expect(fromText.spec.body.text, 'a=1&b=two+words');
    expect(
      _header(fromText, 'Content-Type'),
      'application/x-www-form-urlencoded',
    );

    final fromParams = result.collection.requests.elementAt(1);
    expect(fromParams.spec.body.mode, ApiBodyMode.raw);
    expect(
      fromParams.spec.body.text,
      'name=Ada+Lovelace&email=ada%2Btest%40example.com',
    );
    expect(
      _header(fromParams, 'Content-Type'),
      'application/x-www-form-urlencoded',
    );

    final preserved = result.collection.requests.elementAt(2);
    expect(
      preserved.spec.headers
          .where((h) => h.key.toLowerCase() == 'content-type')
          .length,
      1,
    );
    expect(preserved.spec.body.text, 'x=1');
  });

  test('maps multipart params to fields and warns about missing files', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/upload',
            postData: {
              'mimeType': 'multipart/form-data; boundary=abc',
              'params': [
                {
                  'name': 'title',
                  'value': 'Hello',
                  'contentType': 'text/plain',
                },
                {
                  'name': 'avatar',
                  'value': '',
                  'fileName': 'me.png',
                  'contentType': 'image/png',
                },
                {
                  'name': 'attachment',
                  'value': '',
                  'fileName': 'notes.txt',
                  'contentType': 'text/plain',
                  'path': '/tmp/notes.txt',
                },
                {'name': '', 'value': 'skip'},
              ],
            },
          ),
        ),
      ]),
    );

    final request = result.collection.requests.single;
    final body = request.spec.body;
    expect(body.mode, ApiBodyMode.multipart);
    expect(body.multipart, hasLength(3));

    final title = body.multipart[0];
    expect(title.name, 'title');
    expect(title.value, 'Hello');
    expect(title.contentType, 'text/plain');
    expect(title.isFile, isFalse);

    final avatar = body.multipart[1];
    expect(avatar.name, 'avatar');
    expect(avatar.filename, 'me.png');
    expect(avatar.contentType, 'image/png');
    expect(avatar.isFile, isFalse);
    expect(avatar.path, '');

    final attachment = body.multipart[2];
    expect(attachment.name, 'attachment');
    expect(attachment.path, '/tmp/notes.txt');
    expect(attachment.filename, 'notes.txt');
    expect(attachment.isFile, isTrue);

    expect(result.warnings, hasLength(1));
    expect(result.warnings.single, contains('avatar'));
    expect(result.warnings.single.toLowerCase(), contains('attachment'));
  });

  test('multipart without warnings and raw fallback', () {
    final normal = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/upload',
            postData: {
              'mimeType': 'multipart/form-data',
              'params': [
                {'name': 'field', 'value': 'value'},
              ],
            },
          ),
        ),
      ]),
    );
    expect(normal.warnings, isEmpty);
    final field = normal.collection.requests.single.spec.body.multipart.single;
    expect(field.name, 'field');
    expect(field.value, 'value');
    expect(field.isFile, isFalse);

    final raw = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/upload',
            postData: {
              'mimeType': 'multipart/form-data; boundary=xyz',
              'text': '--xyz\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--xyz--',
            },
          ),
        ),
      ]),
    );
    final rawBody = raw.collection.requests.single.spec.body;
    expect(rawBody.mode, ApiBodyMode.raw);
    expect(rawBody.text, contains('Content-Disposition'));
    expect(raw.warnings, hasLength(1));
    expect(raw.warnings.single.toLowerCase(), contains('multipart'));
  });

  test('falls back to HAR cookies when no Cookie header exists', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            url: 'https://api.test/cookies',
            cookies: [
              {'name': 'session', 'value': 'abc'},
              {'name': 'theme', 'value': 'dark'},
              {'name': '', 'value': 'skip'},
            ],
          ),
        ),
        _entry(
          _request(
            url: 'https://api.test/explicit',
            headers: [
              {'name': 'Cookie', 'value': 'explicit=1'},
            ],
            cookies: [
              {'name': 'ignored', 'value': 'yes'},
            ],
          ),
        ),
      ]),
    );

    expect(result.warnings, isEmpty);
    expect(
      _header(result.collection.requests.elementAt(0), 'Cookie'),
      'session=abc; theme=dark',
    );
    final explicit = result.collection.requests.elementAt(1);
    expect(
      explicit.spec.headers
          .where((h) => h.key.toLowerCase() == 'cookie')
          .length,
      1,
    );
    expect(_header(explicit, 'Cookie'), 'explicit=1');
  });

  test('skips pseudo and hop-by-hop headers but keeps normal duplicates', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            url: 'https://api.test/headers',
            headers: [
              {'name': ':authority', 'value': 'api.test'},
              {'name': ':method', 'value': 'GET'},
              {'name': 'Host', 'value': 'api.test'},
              {'name': 'Content-Length', 'value': '12'},
              {'name': 'Connection', 'value': 'keep-alive'},
              {'name': 'Transfer-Encoding', 'value': 'chunked'},
              {'name': 'Keep-Alive', 'value': 'timeout=5'},
              {'name': 'Upgrade', 'value': 'h2c'},
              {'name': 'TE', 'value': 'trailers'},
              {'name': 'Trailer', 'value': 'Expires'},
              {'name': 'Proxy-Connection', 'value': 'keep-alive'},
              {'name': '', 'value': 'empty-name'},
              {'name': '   ', 'value': 'blank-name'},
              {'name': '  X-Custom  ', 'value': ' value '},
              {'name': 'X-Multi', 'value': '1'},
              {'name': 'X-Multi', 'value': '2'},
              {'name': 'Content-Type', 'value': 'application/json'},
              {'name': 'Authorization', 'value': 'Bearer token'},
              {'name': 'Cookie', 'value': 'a=1'},
            ],
          ),
        ),
      ]),
    );

    expect(result.warnings, isEmpty);
    final headers = result.collection.requests.single.spec.headers;
    expect(headers.map((h) => h.key), [
      'X-Custom',
      'X-Multi',
      'X-Multi',
      'Content-Type',
      'Authorization',
      'Cookie',
    ]);
    expect(headers.first.value, ' value ');
    expect(headers.where((h) => h.key == 'X-Multi').map((h) => h.value), [
      '1',
      '2',
    ]);
  });

  test('skips malformed entries with warnings and keeps valid order', () {
    final document = jsonEncode({
      'log': {
        'version': '1.2',
        'entries': [
          'not an object',
          <String, dynamic>{},
          _entry({'method': 'GET'}),
          _entry({'method': '', 'url': 'https://api.test/no-method'}),
          _entry({'method': 'GET', 'url': 'http://[::1'}),
          _entry(_request(method: 'get', url: 'https://api.test/first')),
          _entry(_request(method: 'delete', url: 'https://api.test/second')),
        ],
      },
    });

    final result = importHarCollection(document);
    expect(result.requestCount, 2);
    expect(result.collection.requests.map((r) => r.name), ['first', 'second']);
    expect(result.collection.requests.map((r) => r.spec.method), [
      'GET',
      'DELETE',
    ]);
    expect(result.warnings, hasLength(5));
    expect(
      result.warnings.every((warning) => warning.contains('Skipped HAR entry')),
      isTrue,
    );
  });

  test('throws FormatException for invalid, non-HAR and empty documents', () {
    final badDocuments = <String>[
      '',
      '   ',
      '{',
      'not json',
      '[]',
      'null',
      '42',
      '{}',
      '{"log":[]}',
      '{"log":{}}',
      '{"log":{"entries":{}}}',
      '{"log":{"entries":null}}',
      '{"log":{"entries":[]}}',
      '{"log":{"entries":[{"request":{}}]}}',
      '{"log":{"entries":["nope"]}}',
    ];
    for (final document in badDocuments) {
      expect(
        () => importHarCollection(document),
        throwsFormatException,
        reason: 'Expected FormatException for: $document',
      );
    }
  });

  test('looksLikeHarDocument recognizes valid HAR JSON and never throws', () {
    expect(looksLikeHarDocument(_document([_entry(_request())])), isTrue);
    expect(looksLikeHarDocument('{"log":{"entries":[]}}'), isTrue);
    expect(
      looksLikeHarDocument('{"log":{"entries":[{"request":{}}]}}'),
      isTrue,
    );

    for (final source in [
      '',
      'not json',
      '{',
      '[]',
      '{}',
      '{"log":[]}',
      '{"log":{}}',
      '{"log":{"entries":{}}}',
      '{"log":{"entries":null}}',
      '{"log":{"entries":"none"}}',
    ]) {
      expect(looksLikeHarDocument(source), isFalse, reason: source);
    }
  });

  test('caps processed entries with a warning', () {
    final entries = [
      for (var index = 0; index < maxHarImportEntries + 3; index++)
        _entry(_request(url: 'https://api.test/items/$index')),
    ];
    final result = importHarCollection(_document(entries));

    expect(result.requestCount, maxHarImportEntries);
    expect(result.collection.requests.first.name, '0');
    expect(result.collection.requests.last.name, '${maxHarImportEntries - 1}');
    expect(result.warnings, hasLength(1));
    expect(result.warnings.single, contains('${maxHarImportEntries + 3}'));
    expect(result.warnings.single, contains('$maxHarImportEntries'));
  });

  test('caps oversized body text with a warning and keeps valid UTF-8', () {
    final big = 'a${'😀' * (maxHarImportBodyBytes ~/ 4 + 10)}';
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/big',
            postData: {'mimeType': 'text/plain', 'text': big},
          ),
        ),
      ]),
    );

    final body = result.collection.requests.single.spec.body;
    expect(body.mode, ApiBodyMode.raw);
    expect(
      utf8.encode(body.text).length,
      lessThanOrEqualTo(maxHarImportBodyBytes),
    );
    expect(body.text.length, lessThan(big.length));
    expect(body.text.startsWith('a'), isTrue);
    expect(body.text.contains('\uFFFD'), isFalse);
    expect(result.warnings, hasLength(1));
    expect(result.warnings.single.toLowerCase(), contains('truncated'));
  });

  test('derives readable names from comments, paths and host fallbacks', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(url: 'https://api.test/v1/widgets'),
          comment: '  List widgets  ',
        ),
        _entry(_request(url: 'https://api.test/v1/widgets/')),
        _entry(_request(method: 'HEAD', url: 'https://api.test/')),
        _entry(_request(method: 'OPTIONS', url: 'https://api.test')),
        _entry(
          _request(
            method: 'PATCH',
            url: 'https://api.test/v2/things',
            headers: [
              {'name': 'X-Only', 'value': '1'},
            ],
          ),
          response: {
            'status': 500,
            'content': {'text': 'error body'},
          },
        ),
      ]),
    );

    expect(result.warnings, isEmpty);
    expect(result.collection.requests.map((r) => r.name), [
      'List widgets',
      'widgets',
      'HEAD api.test/',
      'OPTIONS api.test',
      'things',
    ]);
    expect(
      result.collection.requests.last.spec.headers.any(
        (h) => h.key == 'X-Only',
      ),
      isTrue,
    );
  });

  test('handles unknown, binary and absent postData bodies', () {
    final result = importHarCollection(
      _document([
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/custom',
            postData: {'mimeType': 'application/x-custom', 'text': 'hello'},
          ),
        ),
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/binary',
            postData: {'mimeType': 'application/octet-stream'},
          ),
        ),
        _entry(_request(method: 'POST', url: 'https://api.test/no-body')),
        _entry(
          _request(
            method: 'POST',
            url: 'https://api.test/empty-json',
            postData: {'mimeType': 'application/json', 'text': ''},
          ),
        ),
      ]),
    );

    final custom = result.collection.requests.elementAt(0);
    expect(custom.spec.body.mode, ApiBodyMode.raw);
    expect(custom.spec.body.text, 'hello');
    expect(_header(custom, 'Content-Type'), 'application/x-custom');

    final binary = result.collection.requests.elementAt(1);
    expect(binary.spec.body.mode, ApiBodyMode.none);
    expect(
      result.collection.requests.elementAt(2).spec.body.mode,
      ApiBodyMode.none,
    );
    expect(
      result.collection.requests.elementAt(3).spec.body.mode,
      ApiBodyMode.none,
    );
    expect(result.warnings, hasLength(1));
    expect(result.warnings.single.toLowerCase(), contains('binary'));
  });
}
