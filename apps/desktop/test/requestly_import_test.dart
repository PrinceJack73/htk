import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/requestly_import.dart';

Map<String, dynamic> _collectionRecord(
  String id,
  String name, {
  String? parentId,
  bool deleted = false,
  Map<String, dynamic>? data,
}) => {
  'id': id,
  'name': name,
  'parentId': parentId,
  'deleted': deleted,
  'type': 'collection',
  'data': data ?? const <String, dynamic>{},
};

Map<String, dynamic> _apiRecord(
  String id,
  String name,
  Map<String, dynamic> data, {
  String? parentId,
  bool deleted = false,
}) => {
  'id': id,
  'name': name,
  'parentId': parentId,
  'deleted': deleted,
  'type': 'api',
  'data': data,
};

Map<String, dynamic> _httpData({
  required String url,
  Object? method = 'GET',
  List<Map<String, dynamic>>? headers,
  List<Map<String, dynamic>>? queryParams,
  List<Map<String, dynamic>>? pathVariables,
  Object? body,
  Object? contentType,
  Map<String, dynamic>? auth,
  Object? scripts,
}) => {
  'type': 'http',
  'request': {
    'url': url,
    'method': ?method,
    'headers': headers ?? const [],
    'queryParams': queryParams ?? const [],
    'pathVariables': ?pathVariables,
    'body': ?body,
    'contentType': ?contentType,
  },
  'auth': ?auth,
  'scripts': ?scripts,
};

String _currentDoc(
  List<Object?> records, {
  Object? version = '1.1.0',
  List<Object?>? environments,
  List<Object?>? packages,
}) => jsonEncode({
  'meta': {'version': version},
  'records': records,
  'environments': ?environments,
  'packages': ?packages,
});

String _legacyDoc(List<Object?> records, {List<Object?>? environments}) =>
    jsonEncode({
      'schema_version': '1.0.0',
      'records': records,
      'environments': ?environments,
    });

void main() {
  group('looksLikeRequestlyDocument', () {
    test('recognizes current and legacy exports', () {
      expect(
        looksLikeRequestlyDocument(
          _currentDoc([_collectionRecord('c1', 'Root')]),
        ),
        isTrue,
      );
      expect(
        looksLikeRequestlyDocument(
          _currentDoc([_collectionRecord('c1', 'Root')], version: 1),
        ),
        isTrue,
      );
      expect(
        looksLikeRequestlyDocument(
          _currentDoc([_collectionRecord('c1', 'Root')], version: '1'),
        ),
        isTrue,
      );
      expect(
        looksLikeRequestlyDocument(
          _legacyDoc([_collectionRecord('c1', 'Root')]),
        ),
        isTrue,
      );
    });

    test('rejects other formats, malformed input and unsupported versions', () {
      for (final source in [
        '',
        'not json',
        '[]',
        '{"info":{"name":"Pets","schema":"https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},"item":[]}',
        '{"_type":"export","resources":[{"_type":"request","_id":"r1"}]}',
        '{"openapi":"3.1.0","paths":{}}',
        '{"log":{"version":"1.2","entries":[]}}',
        '{"meta":{"version":"2.0.0"},"records":[]}',
        '{"schema_version":"2.0.0","records":[]}',
        '{"records":[]}',
        '{"meta":{"version":"1.1.0"},"records":{}}',
        '{"meta":{"version":"1.1.0"}',
      ]) {
        expect(looksLikeRequestlyDocument(source), isFalse, reason: source);
      }
    });
  });

  group('current v1.1.0 export', () {
    test(
      'imports collection variables, HTTP request headers params and path vars',
      () {
        final result = importRequestly(
          _currentDoc([
            _collectionRecord(
              'col_1',
              'Users API',
              data: {
                'variables': {
                  'host': {'syncValue': 'https://api.test', 'isEnabled': true},
                  'disabled': {'localValue': 'off', 'isEnabled': false},
                  'empty': <String, dynamic>{},
                  '': {'syncValue': 'ignored'},
                },
              },
            ),
            _apiRecord(
              'req_1',
              'Get user',
              _httpData(
                url: 'https://api.test/users/:id/{slug}?keep=1',
                method: 'post',
                headers: [
                  {'key': 'Host', 'value': 'api.test'},
                  {'key': 'Content-Length', 'value': '12'},
                  {'key': 'X-Trace', 'value': 42, 'isEnabled': true},
                  {'key': 'X-Off', 'value': 'no', 'isEnabled': false},
                  {'key': 'X-Disabled', 'value': 'no', 'disabled': true},
                  {'key': '', 'value': 'skipped'},
                ],
                queryParams: [
                  {'key': 'page', 'value': 2},
                  {'key': 'off', 'value': 'x', 'disabled': true},
                  {'key': '', 'value': 'skipped'},
                ],
                pathVariables: [
                  {'key': 'id', 'value': 'abc'},
                  {'key': 'slug', 'value': 'alice'},
                  {'key': 'missing', 'value': ''},
                ],
                contentType: 'json',
                body: {'contentType': 'json', 'raw': '{"ok":true}'},
              ),
              parentId: 'col_1',
            ),
          ]),
        );

        expect(result.requestCount, 1);
        expect(result.collections, hasLength(1));
        final collection = result.collections.single;
        expect(collection.name, 'Users API');
        expect(collection.id, 'col_1');
        expect(collection.auth.type, ApiAuthType.inherit);
        expect(
          collection.variables.map((v) => '${v.key}=${v.value}:${v.enabled}'),
          ['host=https://api.test:true', 'disabled=off:false', 'empty=:true'],
        );
        final request = collection.requests.single;
        expect(request.id, 'req_1');
        expect(request.name, 'Get user');
        expect(request.spec.method, 'POST');
        expect(request.spec.url, 'https://api.test/users/abc/alice?keep=1');
        expect(request.spec.headers.map((h) => h.key), [
          'X-Trace',
          'X-Off',
          'X-Disabled',
        ]);
        expect(request.spec.headers[0].value, '42');
        expect(request.spec.headers[1].enabled, isFalse);
        expect(request.spec.headers[2].enabled, isFalse);
        expect(request.params.map((p) => '${p.key}=${p.value}:${p.enabled}'), [
          'page=2:true',
          'off=x:false',
        ]);
        expect(request.spec.body.mode, ApiBodyMode.json);
        expect(request.spec.body.text, '{"ok":true}');
      },
    );

    test('maps current body modes and headers', () {
      final result = importRequestly(
        _currentDoc([
          _collectionRecord('col', 'Bodies'),
          _apiRecord(
            'raw',
            'Raw body',
            _httpData(
              url: 'https://api.test/raw',
              contentType: 'raw',
              body: {
                'contentType': 'raw',
                'raw': '<xml/>',
                'rawContentType': 'application/xml',
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'raw_existing',
            'Raw existing header',
            _httpData(
              url: 'https://api.test/raw2',
              headers: [
                {'key': 'content-type', 'value': 'text/custom'},
              ],
              contentType: 'raw',
              body: {
                'contentType': 'raw',
                'raw': 'custom',
                'rawContentType': 'text/plain',
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'form',
            'Form encoded',
            _httpData(
              url: 'https://api.test/form',
              contentType: 'form',
              body: {
                'contentType': 'form',
                'formUrlEncoded': [
                  {'key': 'name', 'value': 'Alice A'},
                  {'key': 'skip', 'value': 'x', 'isEnabled': false},
                ],
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'form_raw',
            'Form raw fallback',
            _httpData(
              url: 'https://api.test/form2',
              contentType: 'application/x-www-form-urlencoded',
              body: {'raw': 'a=1&b=2'},
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'multipart',
            'Multipart',
            _httpData(
              url: 'https://api.test/upload',
              contentType: 'multipart/form-data',
              body: {
                'contentType': 'multipart/form-data',
                'formData': [
                  {
                    'key': 'title',
                    'value': 'Avatar',
                    'contentType': 'text/plain',
                  },
                  {
                    'key': 'image',
                    'contentType': 'image/png',
                    'value': [
                      {
                        'id': 'file_1',
                        'name': 'avatar.png',
                        'path': '/tmp/avatar.png',
                        'type': 'file',
                      },
                      {'id': 'file_2', 'name': 'fallback.png', 'path': ''},
                    ],
                  },
                  {
                    'key': 'tag',
                    'value': ['one', 'two'],
                  },
                  {'key': 'off', 'value': 'x', 'isEnabled': false},
                ],
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'multipart_fallback',
            'Multipart fallback',
            _httpData(
              url: 'https://api.test/upload2',
              contentType: 'multipart/form-data',
              body: {'raw': '--boundary'},
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'binary',
            'Binary',
            _httpData(
              url: 'https://api.test/bin',
              contentType: 'binary',
              body: {'contentType': 'binary', 'binary': 'AQID'},
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'implicit_raw',
            'Implicit raw',
            _httpData(url: 'https://api.test/raw3', body: {'raw': 'plain'}),
            parentId: 'col',
          ),
          _apiRecord(
            'none',
            'No body',
            _httpData(url: 'https://api.test/none', contentType: 'none'),
            parentId: 'col',
          ),
        ]),
      );

      final requests = result.collections.single.requests;
      ApiRequest find(String id) => requests.firstWhere((r) => r.id == id);

      final raw = find('raw');
      expect(raw.spec.body.mode, ApiBodyMode.raw);
      expect(raw.spec.body.text, '<xml/>');
      expect(raw.spec.headers.single.key, 'Content-Type');
      expect(raw.spec.headers.single.value, 'application/xml');

      final rawExisting = find('raw_existing');
      expect(rawExisting.spec.headers, hasLength(1));
      expect(rawExisting.spec.headers.single.key, 'content-type');
      expect(rawExisting.spec.headers.single.value, 'text/custom');

      final form = find('form');
      expect(form.spec.body.mode, ApiBodyMode.raw);
      expect(form.spec.body.text, 'name=Alice+A');
      expect(
        form.spec.headers.single.value,
        'application/x-www-form-urlencoded',
      );

      final formRaw = find('form_raw');
      expect(formRaw.spec.body.mode, ApiBodyMode.raw);
      expect(formRaw.spec.body.text, 'a=1&b=2');
      expect(
        formRaw.spec.headers.single.value,
        'application/x-www-form-urlencoded',
      );

      final multipart = find('multipart');
      expect(multipart.spec.body.mode, ApiBodyMode.multipart);
      final fields = multipart.spec.body.multipart;
      expect(fields, hasLength(6));
      expect(fields[0].name, 'title');
      expect(fields[0].value, 'Avatar');
      expect(fields[0].isFile, isFalse);
      expect(fields[0].contentType, 'text/plain');
      expect(fields[1].name, 'image');
      expect(fields[1].isFile, isTrue);
      expect(fields[1].path, '/tmp/avatar.png');
      expect(fields[1].filename, 'avatar.png');
      expect(fields[1].contentType, 'image/png');
      expect(fields[2].name, 'image');
      expect(fields[2].isFile, isTrue);
      expect(fields[2].path, 'fallback.png');
      expect(fields[2].filename, 'fallback.png');
      expect(fields[3].name, 'tag');
      expect(fields[3].value, 'one');
      expect(fields[3].isFile, isFalse);
      expect(fields[4].name, 'tag');
      expect(fields[4].value, 'two');
      expect(fields[5].name, 'off');
      expect(fields[5].enabled, isFalse);
      expect(
        result.warnings.any(
          (w) => w.contains('multipart file "image" had no path'),
        ),
        isTrue,
      );

      final multipartFallback = find('multipart_fallback');
      expect(multipartFallback.spec.body.mode, ApiBodyMode.raw);
      expect(multipartFallback.spec.body.text, '--boundary');
      expect(
        result.warnings.any(
          (w) => w.contains('multipart body without form fields'),
        ),
        isTrue,
      );

      final binary = find('binary');
      expect(binary.spec.body.mode, ApiBodyMode.raw);
      expect(binary.spec.body.text, 'AQID');
      expect(
        result.warnings.any(
          (w) => w.contains('binary body was imported as raw'),
        ),
        isTrue,
      );

      final implicitRaw = find('implicit_raw');
      expect(implicitRaw.spec.body.mode, ApiBodyMode.raw);
      expect(implicitRaw.spec.body.text, 'plain');

      expect(find('none').spec.body.mode, ApiBodyMode.none);
    });

    test('maps current auth union and warns on lossy configs', () {
      final result = importRequestly(
        _currentDoc([
          _collectionRecord(
            'col',
            'Auths',
            data: {
              'auth': {
                'type': 'basic_auth',
                'username': 'alice',
                'password': 'secret',
              },
            },
          ),
          _apiRecord(
            'inherit',
            'Inherit',
            _httpData(url: 'https://api.test/1', auth: {'type': 'inherit'}),
            parentId: 'col',
          ),
          _apiRecord(
            'none',
            'None',
            _httpData(url: 'https://api.test/2', auth: {'type': 'none'}),
            parentId: 'col',
          ),
          _apiRecord(
            'bearer',
            'Bearer',
            _httpData(
              url: 'https://api.test/3',
              auth: {
                'type': 'bearer_token',
                'token': 'tok',
                'headerPrefix': 'Bearer',
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'bearer_custom',
            'Bearer custom',
            _httpData(
              url: 'https://api.test/4',
              auth: {
                'type': 'bearer_token',
                'token': 'tok2',
                'headerPrefix': 'Token',
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'bearer_null',
            'Bearer null prefix',
            _httpData(
              url: 'https://api.test/5',
              auth: {'type': 'bearer_token', 'token': 'tok3'},
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'api_header',
            'Api key header',
            _httpData(
              url: 'https://api.test/6',
              auth: {
                'type': 'api_key',
                'key': 'X-Key',
                'value': 'abc',
                'placement': 'header',
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'api_query',
            'Api key query',
            _httpData(
              url: 'https://api.test/7',
              auth: {
                'type': 'api_key',
                'key': 'api_key',
                'value': 'abc',
                'placement': 'query_param',
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'digest',
            'Digest',
            _httpData(
              url: 'https://api.test/8',
              auth: {
                'type': 'digest_auth',
                'username': 'bob',
                'password': 'pw',
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'oauth_cc',
            'OAuth CC',
            _httpData(
              url: 'https://api.test/9',
              auth: {
                'type': 'oauth_2',
                'config': {
                  'grantType': 'client_credentials',
                  'tokenUrl': 'https://auth.test/token',
                  'clientId': 'id',
                  'clientSecret': 'secret',
                  'scope': 'read',
                  'refreshToken': 'refresh',
                },
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'oauth_pw',
            'OAuth password',
            _httpData(
              url: 'https://api.test/10',
              auth: {
                'type': 'oauth_2',
                'config': {
                  'grantType': 'password',
                  'tokenUrl': 'https://auth.test/token',
                  'clientId': 'id',
                  'clientSecret': 'secret',
                  'scope': 'write',
                  'username': 'user',
                  'password': 'pass',
                },
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'oauth_bad',
            'OAuth unsupported',
            _httpData(
              url: 'https://api.test/11',
              auth: {
                'type': 'oauth_2',
                'config': {'grantType': 'authorization_code'},
              },
            ),
            parentId: 'col',
          ),
          _apiRecord(
            'unknown',
            'Unknown auth',
            _httpData(url: 'https://api.test/12', auth: {'type': 'aws_sigv4'}),
            parentId: 'col',
          ),
          _apiRecord(
            'absent',
            'Absent auth',
            _httpData(url: 'https://api.test/13'),
            parentId: 'col',
          ),
        ]),
      );

      final collection = result.collections.single;
      expect(collection.auth.type, ApiAuthType.basic);
      expect(collection.auth.username, 'alice');
      expect(collection.auth.password, 'secret');
      final requests = collection.requests;
      ApiRequest find(String id) => requests.firstWhere((r) => r.id == id);

      expect(find('inherit').auth.type, ApiAuthType.inherit);
      expect(find('none').auth.type, ApiAuthType.none);
      expect(find('bearer').auth.type, ApiAuthType.bearer);
      expect(find('bearer').auth.token, 'tok');
      expect(find('bearer_custom').auth.token, 'tok2');
      expect(find('bearer_null').auth.token, 'tok3');
      expect(
        result.warnings.any((w) => w.contains('headerPrefix "Token"')),
        isTrue,
      );
      expect(
        result.warnings.any((w) => w.contains('headerPrefix was missing')),
        isTrue,
      );
      final apiHeader = find('api_header').auth;
      expect(apiHeader.type, ApiAuthType.apiKey);
      expect(apiHeader.apiKeyName, 'X-Key');
      expect(apiHeader.apiKeyValue, 'abc');
      expect(apiHeader.apiKeyInHeader, isTrue);
      final apiQuery = find('api_query').auth;
      expect(apiQuery.type, ApiAuthType.apiKey);
      expect(apiQuery.apiKeyInHeader, isFalse);
      final digest = find('digest').auth;
      expect(digest.type, ApiAuthType.digest);
      expect(digest.username, 'bob');
      expect(digest.password, 'pw');
      final cc = find('oauth_cc').auth;
      expect(cc.type, ApiAuthType.oauth2);
      expect(cc.oauthGrant, ApiOAuth2Grant.clientCredentials);
      expect(cc.oauthTokenUrl, 'https://auth.test/token');
      expect(cc.oauthClientId, 'id');
      expect(cc.oauthClientSecret, 'secret');
      expect(cc.oauthScope, 'read');
      expect(cc.oauthRefreshToken, 'refresh');
      final pw = find('oauth_pw').auth;
      expect(pw.type, ApiAuthType.oauth2);
      expect(pw.oauthGrant, ApiOAuth2Grant.password);
      expect(pw.username, 'user');
      expect(pw.password, 'pass');
      expect(find('oauth_bad').auth.type, ApiAuthType.inherit);
      expect(
        result.warnings.any(
          (w) => w.contains('OAuth 2.0 grant "authorization_code"'),
        ),
        isTrue,
      );
      expect(find('unknown').auth.type, ApiAuthType.inherit);
      expect(result.warnings.any((w) => w.contains('"aws_sigv4"')), isTrue);
      expect(find('absent').auth.type, ApiAuthType.inherit);
    });

    test('imports GraphQL requests and schema source', () {
      final result = importRequestly(
        _currentDoc([
          _collectionRecord('col', 'GraphQL'),
          _apiRecord('gql1', 'Pets', {
            'type': 'graphql',
            'request': {
              'url': 'https://api.test/graphql',
              'headers': [
                {'key': 'X-Test', 'value': '1'},
              ],
              'queryParams': [
                {'key': 'version', 'value': '2'},
              ],
              'query': 'query Pets { pets { id } }',
              'variables': {'limit': 10},
              'operationName': 'Pets',
              'schemaSource': {
                'kind': 'url',
                'documentUrl': 'https://api.test/schema.graphql',
              },
            },
            'auth': {
              'type': 'bearer_token',
              'token': 't',
              'headerPrefix': 'Bearer',
            },
          }, parentId: 'col'),
          _apiRecord('gql2', 'Inline vars', {
            'type': 'graphql',
            'request': {
              'url': 'https://api.test/graphql',
              'method': 'post',
              'query': 'query Q { q }',
              'variables': '{"a":1}',
              'schemaSource': {'kind': 'file', 'path': '/tmp/schema.json'},
            },
          }, parentId: 'col'),
          _apiRecord('gql3', 'Introspection', {
            'type': 'graphql',
            'request': {
              'url': 'https://api.test/graphql',
              'query': '{ __typename }',
              'schemaSource': {'kind': 'introspection'},
            },
          }, parentId: 'col'),
        ]),
      );
      final requests = result.collections.single.requests.toList();
      final first = requests[0];
      expect(first.spec.method, 'POST');
      expect(first.spec.url, 'https://api.test/graphql');
      expect(first.params.single.key, 'version');
      expect(first.spec.body.mode, ApiBodyMode.graphql);
      expect(first.spec.body.text, 'query Pets { pets { id } }');
      expect(first.spec.body.graphqlVariables, '{\n  "limit": 10\n}');
      expect(first.spec.body.operationName, 'Pets');
      expect(first.graphqlSchemaUrl, 'https://api.test/schema.graphql');
      expect(first.auth.type, ApiAuthType.bearer);

      final second = requests[1];
      expect(second.spec.body.graphqlVariables, '{"a":1}');
      expect(second.spec.body.operationName, '');
      expect(second.graphqlSchemaUrl, '');
      expect(
        result.warnings.any((w) => w.contains('schema file was not attached')),
        isTrue,
      );

      final third = requests[2];
      expect(third.graphqlSchemaUrl, '');
      expect(third.spec.method, 'POST');
    });

    test('preserves root collections, nested folders, order, orphans and skips deleted', () {
      final result = importRequestly(
        _currentDoc([
          _collectionRecord('root_a', 'Root A'),
          _collectionRecord('folder_b', 'Folder B', parentId: 'root_a'),
          _collectionRecord('folder_c', 'Folder C', parentId: 'folder_b'),
          _apiRecord(
            'req_root_a',
            'Root A request',
            _httpData(url: 'https://api.test/a'),
            parentId: 'root_a',
          ),
          _apiRecord(
            'req_c',
            'Deep request',
            _httpData(url: 'https://api.test/c', method: 'DELETE'),
            parentId: 'folder_c',
          ),
          _apiRecord(
            'req_b',
            'Folder request',
            _httpData(url: 'https://api.test/b'),
            parentId: 'folder_b',
          ),
          _collectionRecord('root_d', 'Root D'),
          _apiRecord(
            'req_d',
            'D request',
            _httpData(url: 'https://api.test/d'),
            parentId: 'root_d',
          ),
          _apiRecord(
            'orphan',
            'Orphan',
            _httpData(url: 'https://api.test/orphan'),
            parentId: 'missing_collection',
          ),
          _apiRecord(
            'orphan_null',
            'Orphan null',
            _httpData(url: 'https://api.test/orphan2'),
            parentId: null,
          ),
          _collectionRecord('deleted_col', 'Deleted', deleted: true),
          _apiRecord(
            'deleted_child',
            'Deleted child',
            _httpData(url: 'https://api.test/deleted'),
            parentId: 'deleted_col',
          ),
          _apiRecord(
            'deleted_req',
            'Deleted request',
            _httpData(url: 'https://api.test/deleted2'),
            parentId: 'root_a',
            deleted: true,
          ),
        ]),
      );

      expect(result.collections.map((c) => c.name), [
        'Root A',
        'Root D',
        defaultRequestlyCollectionName,
      ]);
      final rootA = result.collections[0];
      expect(rootA.items, hasLength(2));
      final folderB = rootA.items[0] as ApiFolder;
      expect(folderB.name, 'Folder B');
      expect(folderB.items, hasLength(2));
      final folderC = folderB.items[0] as ApiFolder;
      expect(folderC.name, 'Folder C');
      expect(folderC.items.single.name, 'Deep request');
      expect((folderB.items[1] as ApiRequest).name, 'Folder request');
      expect((rootA.items[1] as ApiRequest).name, 'Root A request');

      final orphanCollection = result.collections[2];
      expect(orphanCollection.requests.map((r) => r.name), [
        'Orphan',
        'Orphan null',
      ]);
      expect(
        result.warnings.any(
          (w) => w.contains('2 Requestly requests had no collection parent'),
        ),
        isTrue,
      );
      expect(
        result.collections
            .expand((c) => c.requests)
            .any((r) => r.id == 'deleted_child' || r.id == 'deleted_req'),
        isFalse,
      );
    });

    test('breaks collection parent cycles with a warning', () {
      final result = importRequestly(
        _currentDoc([
          _collectionRecord('a', 'Cycle A', parentId: 'b'),
          _collectionRecord('b', 'Cycle B', parentId: 'a'),
          _apiRecord(
            'req_a',
            'A request',
            _httpData(url: 'https://api.test/a'),
            parentId: 'a',
          ),
          _apiRecord(
            'req_b',
            'B request',
            _httpData(url: 'https://api.test/b'),
            parentId: 'b',
          ),
        ]),
      );

      expect(result.collections, hasLength(1));
      expect(result.collections.single.name, 'Cycle A');
      expect(result.collections.single.requests, hasLength(2));
      expect(
        result.warnings.where(
          (w) => w.contains('Moved cyclic Requestly collection'),
        ),
        hasLength(1),
      );
      final folder = result.collections.single.items
          .whereType<ApiFolder>()
          .single;
      expect(folder.name, 'Cycle B');
      expect((folder.items.single as ApiRequest).name, 'B request');
    });

    test('uses fallback names for empty collection and folder names', () {
      final result = importRequestly(
        _currentDoc([
          _collectionRecord('root', ''),
          _collectionRecord('folder', '  ', parentId: 'root'),
          _apiRecord(
            'req',
            '',
            _httpData(url: 'https://api.test/users/42'),
            parentId: 'folder',
          ),
        ]),
        fallbackName: 'Custom fallback',
      );
      expect(result.collections.single.name, 'Untitled collection');
      final folder = result.collections.single.items.single as ApiFolder;
      expect(folder.name, 'Untitled folder');
      expect((folder.items.single as ApiRequest).name, '42');
    });

    test('aggregates skip warnings for examples, unsupported types, scripts, envs, packages and malformed records', () {
      final result = importRequestly(
        _currentDoc(
          [
            _collectionRecord(
              'col',
              'Mixed',
              data: {
                'scripts': {'preRequest': 'console.log(1)'},
              },
            ),
            _apiRecord(
              'ok',
              'OK',
              _httpData(
                url: 'https://api.test/ok',
                scripts: ['console.log("x")'],
              ),
              parentId: 'col',
            ),
            'not a map',
            {'id': 'bad_type', 'type': 'unknown', 'data': {}},
            _apiRecord('bad_data', 'Bad data', {}),
            {
              ..._apiRecord('missing_request', 'Missing request', {}),
              'data': {'type': 'http'},
            },
            {
              'id': 'ex1',
              'name': 'Saved example',
              'type': 'example',
              'parentId': 'col',
              'deleted': false,
              'data': {'type': 'http', 'request': {}},
            },
            {
              'id': 'ex2',
              'name': 'Legacy example',
              'type': 'example_api',
              'parentId': 'col',
              'deleted': false,
              'data': {},
            },
            _apiRecord('ws', 'Socket', {
              'type': 'websocket',
              'request': {},
            }, parentId: 'col'),
            _apiRecord('ws2', 'Socket 2', {
              'type': 'websocket',
              'request': {},
            }, parentId: 'col'),
            _apiRecord('grpc', 'gRPC', {
              'type': 'grpc',
              'request': {},
            }, parentId: 'col'),
            _apiRecord('mqtt', 'MQTT', {
              'type': 'mqtt',
              'request': {},
            }, parentId: 'col'),
            _apiRecord('unknown_data', 'Unknown data', {
              'type': 'ftp',
              'request': {},
            }, parentId: 'col'),
          ],
          environments: [
            {'id': 'env1', 'name': 'Dev'},
            {'id': 'env2', 'name': 'Prod'},
          ],
          packages: [
            {'id': 'pkg1', 'name': 'Shared'},
          ],
        ),
      );

      expect(result.requestCount, 1);
      expect(
        result.warnings,
        contains('2 saved Requestly examples were skipped.'),
      );
      expect(
        result.warnings,
        contains('2 Requestly request/collection scripts were not imported.'),
      );
      expect(
        result.warnings,
        contains(
          '2 Requestly WebSocket requests were skipped: only HTTP and '
          'GraphQL requests are supported.',
        ),
      );
      expect(
        result.warnings.any(
          (w) => w.contains('1 Requestly gRPC request was skipped'),
        ),
        isTrue,
      );
      expect(
        result.warnings.any(
          (w) => w.contains('1 Requestly MQTT request was skipped'),
        ),
        isTrue,
      );
      expect(
        result.warnings.any(
          (w) => w.contains('1 Requestly ftp request was skipped'),
        ),
        isTrue,
      );
      expect(
        result.warnings,
        contains(
          '2 Requestly environments were not imported; re-create them in Environments.',
        ),
      );
      expect(
        result.warnings,
        contains('1 Requestly packages were not imported.'),
      );
      expect(
        result.warnings.any(
          (w) => w.contains('Skipped 4 malformed Requestly records'),
        ),
        isTrue,
      );
    });
  });

  group('legacy v1.0.0 export', () {
    Map<String, dynamic> legacyRecord(
      String id,
      String type,
      String name,
      Map<String, dynamic> data, {
      String? collectionId,
      String? parentId,
      bool deleted = false,
    }) => {
      'id': id,
      'name': name,
      'type': type,
      'collectionId': collectionId,
      'parentId': parentId,
      'deleted': deleted,
      'data': data,
    };

    test('imports legacy HTTP, GraphQL, auth, bodies and nesting', () {
      final result = importRequestly(
        _legacyDoc([
          legacyRecord('col_root', 'collection', 'Legacy Root', {
            'variables': {
              'base': {'localValue': 'https://legacy.test'},
            },
            'auth': {
              'currentAuthType': 'BEARER_TOKEN',
              'authConfigStore': {
                'BEARER_TOKEN': {'bearer': 'root-token'},
              },
            },
          }),
          legacyRecord(
            'col_nested',
            'collection',
            'Legacy Folder',
            {},
            collectionId: 'col_root',
          ),
          legacyRecord(
            'col_parent',
            'collection',
            'Parent Folder',
            {},
            parentId: 'col_root',
          ),
          legacyRecord('req_json', 'api', 'JSON body', {
            'request': {
              'url': 'https://legacy.test/json',
              'method': 'post',
              'headers': [
                {'key': 'X-A', 'value': '1', 'isEnabled': true},
              ],
              'queryParams': [
                {'key': 'q', 'value': 'v'},
              ],
              'pathVariables': [
                {'key': 'id', 'value': '7'},
              ],
              'contentType': 'application/json',
              'body': '{"legacy":true}',
            },
            'auth': {
              'currentAuthType': 'BASIC_AUTH',
              'authConfigStore': {
                'BASIC_AUTH': {'username': 'u', 'password': 'p'},
              },
            },
          }, collectionId: 'col_root'),
          legacyRecord('req_urlencoded', 'api', 'Form body', {
            'request': {
              'url': 'https://legacy.test/form',
              'method': 'POST',
              'contentType': 'application/x-www-form-urlencoded',
              'body': [
                {'key': 'a', 'value': '1 2'},
                {'key': 'b', 'value': '3'},
              ],
            },
          }, collectionId: 'col_nested'),
          legacyRecord('req_multipart', 'api', 'Multipart body', {
            'request': {
              'url': 'https://legacy.test/multi',
              'method': 'POST',
              'contentType': 'multipart/form-data',
              'body': [
                {'key': 'text', 'value': 'hello'},
                {
                  'key': 'file',
                  'value': [
                    {'name': 'a.txt', 'path': '/tmp/a.txt'},
                  ],
                },
              ],
            },
          }, collectionId: 'col_root'),
          legacyRecord('req_container', 'api', 'Container bodies', {
            'request': {
              'url': 'https://legacy.test/container',
              'method': 'POST',
              'contentType': null,
              'body': null,
              'bodyContainer': {'text': 'raw container'},
            },
          }, collectionId: 'col_root'),
          legacyRecord('req_form_container', 'api', 'Form container', {
            'request': {
              'url': 'https://legacy.test/form-container',
              'method': 'POST',
              'contentType': null,
              'body': null,
              'bodyContainer': {
                'form': [
                  {'key': 'x', 'value': 'y'},
                ],
              },
            },
          }, collectionId: 'col_parent'),
          legacyRecord(
            'req_multipart_container',
            'api',
            'Multipart container',
            {
              'request': {
                'url': 'https://legacy.test/multi-container',
                'method': 'POST',
                'contentType': 'multipart/form-data',
                'body': null,
                'bodyContainer': {
                  'multipartForm': [
                    {'key': 'f', 'value': 'v'},
                  ],
                },
              },
            },
            collectionId: 'col_parent',
          ),
          legacyRecord('req_gql', 'api', 'Legacy GQL', {
            'type': 'graphql',
            'request': {
              'url': 'https://legacy.test/graphql',
              'method': 'POST',
              'headers': [],
              'queryParams': [
                {'key': 'op', 'value': 'x'},
              ],
              'operation': 'query Q { q }',
              'variables': {'n': 1},
              'operationName': 'Q',
            },
            'auth': {
              'currentAuthType': 'API_KEY',
              'authConfigStore': {
                'API_KEY': {'key': 'X-Key', 'value': 'k', 'addTo': 'QUERY'},
              },
            },
          }, collectionId: 'col_root'),
          legacyRecord('req_no_auth', 'api', 'No auth', {
            'request': {'url': 'https://legacy.test/noauth'},
            'auth': {'currentAuthType': 'NO_AUTH'},
          }, collectionId: 'col_root'),
          legacyRecord('req_inherit', 'api', 'Inherit auth', {
            'request': {'url': 'https://legacy.test/inherit'},
            'auth': {'currentAuthType': 'INHERIT'},
          }, collectionId: 'col_root'),
          legacyRecord('req_header_key', 'api', 'Header key', {
            'request': {'url': 'https://legacy.test/key'},
            'auth': {
              'currentAuthType': 'API_KEY',
              'authConfigStore': {
                'API_KEY': {'key': 'X-Key', 'value': 'k', 'addTo': 'HEADER'},
              },
            },
          }, collectionId: 'col_root'),
          legacyRecord(
            'legacy_example',
            'example_api',
            'Legacy example',
            {},
            collectionId: 'col_root',
          ),
          legacyRecord(
            'legacy_deleted',
            'api',
            'Deleted',
            {
              'request': {'url': 'https://legacy.test/deleted'},
            },
            collectionId: 'col_root',
            deleted: true,
          ),
          legacyRecord('orphan', 'api', 'Legacy orphan', {
            'request': {'url': 'https://legacy.test/orphan'},
          }, collectionId: 'missing'),
        ]),
      );

      expect(result.collections.map((c) => c.name), [
        'Legacy Root',
        defaultRequestlyCollectionName,
      ]);
      final root = result.collections.first;
      expect(root.variables.single.key, 'base');
      expect(root.variables.single.value, 'https://legacy.test');
      expect(root.auth.type, ApiAuthType.bearer);
      expect(root.auth.token, 'root-token');

      final folders = root.items.whereType<ApiFolder>().toList();
      expect(folders.map((f) => f.name), ['Legacy Folder', 'Parent Folder']);
      expect((folders[0].items.single as ApiRequest).name, 'Form body');
      expect(
        (folders[0].items.single as ApiRequest).spec.body.text,
        'a=1+2&b=3',
      );
      expect(folders[1].items.map((i) => i.name), [
        'Form container',
        'Multipart container',
      ]);
      expect(folders[1].items[0].asRequest!.spec.body.text, 'x=y');
      expect(
        (folders[1].items[1] as ApiRequest).spec.body.mode,
        ApiBodyMode.multipart,
      );

      final requests = root.requests;
      ApiRequest find(String id) => requests.firstWhere((r) => r.id == id);
      final json = find('req_json');
      expect(json.spec.method, 'POST');
      expect(json.spec.url, 'https://legacy.test/json');
      expect(json.spec.body.mode, ApiBodyMode.json);
      expect(json.spec.body.text, '{"legacy":true}');
      expect(json.auth.type, ApiAuthType.basic);
      expect(json.auth.username, 'u');
      expect(json.params.single.key, 'q');

      final form = find('req_urlencoded');
      expect(form.spec.body.mode, ApiBodyMode.raw);
      expect(form.spec.body.text, 'a=1+2&b=3');
      expect(
        form.spec.headers.single.value,
        'application/x-www-form-urlencoded',
      );

      final multipart = find('req_multipart');
      expect(multipart.spec.body.mode, ApiBodyMode.multipart);
      expect(
        multipart.spec.body.multipart.map(
          (f) => '${f.name}:${f.isFile}:${f.value}:${f.path}',
        ),
        ['text:false:hello:', 'file:true::/tmp/a.txt'],
      );

      final container = find('req_container');
      expect(container.spec.body.mode, ApiBodyMode.raw);
      expect(container.spec.body.text, 'raw container');

      final gql = find('req_gql');
      expect(gql.spec.body.mode, ApiBodyMode.graphql);
      expect(gql.spec.body.text, 'query Q { q }');
      expect(gql.spec.body.graphqlVariables, '{\n  "n": 1\n}');
      expect(gql.spec.body.operationName, 'Q');
      expect(gql.auth.type, ApiAuthType.apiKey);
      expect(gql.auth.apiKeyInHeader, isFalse);
      expect(gql.auth.apiKeyName, 'X-Key');

      expect(find('req_no_auth').auth.type, ApiAuthType.none);
      expect(find('req_inherit').auth.type, ApiAuthType.inherit);
      final headerKey = find('req_header_key').auth;
      expect(headerKey.type, ApiAuthType.apiKey);
      expect(headerKey.apiKeyInHeader, isTrue);
      expect(
        result.warnings,
        contains('1 saved Requestly examples were skipped.'),
      );
      expect(
        result.warnings.any(
          (w) => w.contains('1 Requestly request had no collection parent'),
        ),
        isTrue,
      );
      expect(
        result.collections
            .expand((c) => c.requests)
            .any((r) => r.id == 'legacy_deleted'),
        isFalse,
      );
    });

    test('maps legacy collectionId nesting and legacy binary warning', () {
      final result = importRequestly(
        _legacyDoc([
          {...legacyRecord('a', 'collection', 'A', {}), 'id': 'a'},
          {...legacyRecord('b', 'collection', 'B', {}), 'collectionId': 'a'},
          {
            ...legacyRecord('r', 'api', 'Thing', {
              'request': {
                'url': 'https://legacy.test/bin',
                'method': 'POST',
                'contentType': 'application/octet-stream',
                'body': 'raw-binary',
              },
            }),
            'collectionId': 'b',
          },
        ]),
      );
      final root = result.collections.single;
      final folder = root.items.single as ApiFolder;
      expect(folder.name, 'B');
      final request = folder.items.single as ApiRequest;
      expect(request.spec.body.mode, ApiBodyMode.raw);
      expect(request.spec.body.text, 'raw-binary');
      expect(
        result.warnings.any(
          (w) => w.contains('binary body was imported as raw'),
        ),
        isTrue,
      );
    });
  });

  group('validation and fallbacks', () {
    test('accepts numeric meta version 1 and BOM', () {
      final doc =
          '\uFEFF${_currentDoc([_collectionRecord('col', 'Root'), _apiRecord(
            'req',
            'Ping',
            _httpData(url: 'https://api.test/ping', method: 'get'),
            parentId: 'col',
          )], version: 1)}';
      final result = importRequestly(doc);
      expect(result.requestCount, 1);
    });

    test('uses fallback name for orphan-only exports and blank fallback', () {
      final doc = _currentDoc([
        _apiRecord('req', 'Orphan', _httpData(url: 'https://api.test/orphan')),
      ]);
      final custom = importRequestly(doc, fallbackName: '  My Import  ');
      expect(custom.collections.single.name, 'My Import');
      final blank = importRequestly(doc, fallbackName: '   ');
      expect(blank.collections.single.name, defaultRequestlyCollectionName);
    });

    test('throws FormatException for empty, invalid, unsupported and unimportable documents', () {
      for (final source in [
        '',
        '   ',
        'not json',
        '[]',
        '{}',
        '{"meta":{"version":"2.0.0"},"records":[]}',
        '{"meta":{"version":1},"records":{}}',
        '{"meta":{"version":1},"records":[]}',
        _currentDoc([]),
        _legacyDoc([]),
        _currentDoc([_collectionRecord('col', 'Empty collection')]),
        _currentDoc([
          _collectionRecord('col', 'Only unsupported'),
          _apiRecord('ws', 'Socket', {
            'type': 'websocket',
            'request': {},
          }, parentId: 'col'),
        ]),
        _currentDoc([
          _collectionRecord('col', 'Only malformed'),
          _apiRecord('bad', 'Bad', {}, parentId: 'col'),
        ]),
        '{"schema_version":"2.0.0","records":[]}',
        '{"records":[]}',
      ]) {
        expect(
          () => importRequestly(source),
          throwsA(isA<FormatException>()),
          reason: source,
        );
      }
    });

    test('truncates oversized exports with a warning', () {
      final records = <Map<String, dynamic>>[_collectionRecord('col', 'Big')];
      for (var i = 0; i < 5001; i++) {
        records.add(
          _apiRecord(
            'req_$i',
            'Request $i',
            _httpData(url: 'https://api.test/$i'),
            parentId: 'col',
          ),
        );
      }
      final result = importRequestly(_currentDoc(records));
      expect(result.requestCount, 4999);
      expect(
        result.warnings.any(
          (w) => w.contains('truncated to the first 5000 records'),
        ),
        isTrue,
      );
    });
  });
}
