import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';

void main() {
  group('ApiCollection JSON', () {
    test('round-trips version, variables, auth, folders and requests', () {
      final collection = ApiCollection(
        id: 'col_1',
        name: 'Payments',
        variables: [ApiKeyValue(key: 'baseUrl', value: 'https://api.test')],
        auth: ApiAuth(type: ApiAuthType.bearer, token: '{{token}}'),
        items: [
          ApiFolder(
            id: 'fld_1',
            name: 'Charges',
            items: [
              ApiRequest(
                id: 'req_1',
                name: 'Create charge',
                spec: ApiRequestSpec(
                  method: 'POST',
                  url: 'https://api.test/v1/charges',
                  headers: [
                    ApiKeyValue(key: 'Accept', value: 'application/json'),
                    ApiKeyValue(
                      key: 'X-Disabled',
                      value: 'yes',
                      enabled: false,
                    ),
                  ],
                  body: ApiBody(mode: ApiBodyMode.json, text: '{"amount":100}'),
                ),
                params: [ApiKeyValue(key: 'expand', value: 'customer')],
                auth: ApiAuth(
                  type: ApiAuthType.basic,
                  username: 'user',
                  password: 'pass',
                ),
              ),
            ],
          ),
        ],
      );

      final document = collection.toJsonString();
      final decoded = jsonDecode(document) as Map<String, dynamic>;
      expect(decoded['version'], apiCollectionVersion);

      final parsed = ApiCollection.fromJsonString(document);
      expect(parsed.toJsonString(), document);
      expect(parsed.items.single, isA<ApiFolder>());
      final request = parsed.requests.single;
      expect(request.name, 'Create charge');
      expect(request.spec.method, 'POST');
      expect(request.params.single.key, 'expand');
      expect(request.auth.type, ApiAuthType.basic);
      expect(request.spec.headers.last.enabled, isFalse);
    });

    test('v1 documents migrate auth none to inherit', () {
      final collection = ApiCollection.fromJson({
        'version': 1,
        'auth': {'type': 'bearer', 'token': 'tok'},
        'items': [
          {
            'type': 'request',
            'name': 'Old',
            'method': 'GET',
            'url': 'https://api.test',
            'auth': {'type': 'none'},
          },
        ],
      });
      expect(collection.requests.single.auth.type, ApiAuthType.inherit);
      expect(
        collection.requests.single.toSendJson(collection: collection),
        isA<Map>(),
      );
    });

    test('tolerates a bad item and unknown enum values with warnings', () {
      final warnings = <String>[];
      final collection = ApiCollection.fromJson({
        'version': 99,
        'name': 'Mixed',
        'auth': {'type': 'hawk'},
        'items': [
          'not an object',
          {'type': 'request', 'name': 'Good', 'method': 'GET'},
          {
            'type': 'request',
            'name': 'Bad body',
            'method': 'POST',
            'body': {'mode': 'csv', 'text': 'a,b'},
          },
        ],
      }, warnings: warnings);

      expect(collection.name, 'Mixed');
      expect(collection.requests.length, 2);
      expect(collection.requests.last.spec.body.mode, ApiBodyMode.raw);
      expect(warnings.join('\n'), contains('newer than this app'));
      expect(warnings.join('\n'), contains('Unsupported auth type'));
      expect(warnings.join('\n'), contains('Unsupported body mode'));
    });
  });

  group('RequestSpec', () {
    test('serializes the daemon contract exactly', () {
      final collection = ApiCollection(
        id: 'col_1',
        auth: ApiAuth(type: ApiAuthType.bearer, token: 'tok'),
      );
      final request = ApiRequest(
        name: 'Search',
        spec: ApiRequestSpec(
          method: 'post',
          url: 'https://api.test/v1/items',
          headers: [
            ApiKeyValue(key: 'Accept', value: '*/*'),
            ApiKeyValue(key: 'X-Off', value: '1', enabled: false),
          ],
          body: ApiBody(mode: ApiBodyMode.json, text: '{"x":1}'),
        ),
        params: [
          ApiKeyValue(key: 'q', value: 'a b'),
          ApiKeyValue(key: 'off', value: '1', enabled: false),
        ],
      );

      final json = request.toSendJson(collection: collection);
      expect(json, {
        'method': 'POST',
        'url': 'https://api.test/v1/items?q=a+b',
        'headers': [
          {'name': 'Accept', 'value': '*/*'},
          {'name': 'Authorization', 'value': 'Bearer tok'},
          {'name': 'Content-Type', 'value': 'application/json'},
        ],
        'body': {'mode': 'json', 'text': '{"x":1}', 'base64': ''},
        'settings': {
          'timeout_ms': 30000,
          'follow_redirects': true,
          'max_redirects': 5,
          'http_version': 'auto',
          'verify_tls': true,
          'cookies': true,
        },
        'context_id': 'col_1',
      });
    });

    test('basic auth becomes an Authorization header', () {
      final request = ApiRequest(
        auth: ApiAuth(
          type: ApiAuthType.basic,
          username: 'user',
          password: 'pass',
        ),
      );
      final json = request.toSendJson();
      final headers = (json['headers'] as List).cast<Map>();
      expect(
        headers.singleWhere(
          (header) => header['name'] == 'Authorization',
        )['value'],
        'Basic ${base64Encode(utf8.encode('user:pass'))}',
      );
    });

    test('moves an inline query into params and back', () {
      final request = ApiRequest.fromJson({
        'name': 'Inline',
        'method': 'GET',
        'url': 'https://api.test/v1?one=1&two=hello%20world',
      });
      expect(request.spec.url, 'https://api.test/v1');
      expect(request.params.map((p) => p.value), ['1', 'hello world']);
      expect(
        mergeUrlParams(request.spec.url, request.params),
        'https://api.test/v1?one=1&two=hello+world',
      );
    });

    test('keeps disabled rows in the collection document', () {
      final request = ApiRequest(
        spec: ApiRequestSpec(
          headers: [ApiKeyValue(key: 'A', value: '1', enabled: false)],
        ),
      );
      final json = request.toJson();
      expect((json['headers'] as List).single['enabled'], isFalse);
      expect((request.toSendJson()['headers'] as List), isEmpty);
    });

    test('builds a captured draft without hop-by-hop headers', () {
      final request = ApiRequest.fromCaptured(
        method: 'POST',
        url: 'https://api.test/v1?x=1',
        headers: {
          ':authority': 'api.test',
          'host': 'api.test',
          'content-length': '2',
          'content-type': 'application/json',
          'authorization': 'Bearer abc',
        },
        bodyBytes: utf8.encode('{"a":1}'),
      );
      expect(request.spec.body.mode, ApiBodyMode.json);
      expect(request.spec.headers.map((h) => h.key), [
        'content-type',
        'authorization',
      ]);
      expect(request.params.single.key, 'x');
      expect(request.spec.url, 'https://api.test/v1');
    });
  });

  group('URL helpers', () {
    test('preserves fragments and skips disabled rows', () {
      final (base, params) = splitUrlQuery('https://api.test/p?a=1&b=2#frag');
      expect(base, 'https://api.test/p#frag');
      expect(params.length, 2);
      params[1].enabled = false;
      expect(mergeUrlParams(base, params), 'https://api.test/p?a=1#frag');
    });

    test('paths keep query rows and tolerate repeated names', () {
      final (base, params) = splitUrlQuery('https://api.test/p?a=1&a=2');
      expect(base, 'https://api.test/p');
      expect(params.map((p) => p.value), ['1', '2']);
    });

    test('request documentation round-trips and stays out of sends', () {
      final request = ApiRequest(
        id: 'req_docs',
        name: 'List pets',
        documentation: {
          'summary': 'List pets',
          'operationId': 'listPets',
          'responses': {
            '200': {
              'description': 'ok',
              'content': {
                'application/json': {
                  'schema': {
                    'type': 'object',
                    'properties': {
                      'success': {'type': 'boolean'},
                    },
                  },
                },
              },
            },
          },
          'x-ai-tool': 'list_pets',
        },
      );
      final json = request.toJson();
      expect(json['documentation'], isA<Map>());
      expect((json['documentation'] as Map)['x-ai-tool'], 'list_pets');
      final restored = ApiRequest.fromJson(json);
      expect(restored.documentation, json['documentation']);
      expect(restored.copy().documentation, json['documentation']);
      expect(request.toSendJson().containsKey('documentation'), isFalse);
    });

    test('keeps {{variables}} readable', () {
      expect(
        mergeUrlParams('{{baseUrl}}/v1', [
          ApiKeyValue(key: 'token', value: '{{token}}'),
        ]),
        '{{baseUrl}}/v1?token={{token}}',
      );
    });
  });

  group('per-request plugin selection', () {
    test('round-trips request and response plugin ids', () {
      final request = ApiRequest(
        id: 'req_plugins',
        name: 'Transformed',
        spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
        requestPluginIds: ['sign', 'rewrite'],
        responsePluginIds: ['unwrap'],
      );

      final document = request.toJson();
      expect(document['plugins'], {
        'request': ['sign', 'rewrite'],
        'response': ['unwrap'],
      });

      final restored = ApiRequest.fromJson(document);
      expect(restored.requestPluginIds, ['sign', 'rewrite']);
      expect(restored.responsePluginIds, ['unwrap']);
      expect(restored.copy().requestPluginIds, ['sign', 'rewrite']);
      expect(restored.copy().responsePluginIds, ['unwrap']);
    });

    test('old documents default to no automatic transforms', () {
      final request = ApiRequest.fromJson({
        'name': 'Legacy',
        'method': 'GET',
        'url': 'https://api.test/legacy',
      });
      expect(request.requestPluginIds, isEmpty);
      expect(request.responsePluginIds, isEmpty);
    });

    test('tolerates malformed selection lists and duplicates', () {
      final request = ApiRequest.fromJson({
        'name': 'Messy',
        'method': 'GET',
        'url': 'https://api.test/messy',
        'plugins': {
          'request': ['a', 'a', '', 7, 'b'],
          'response': 'not-a-list',
        },
      });
      expect(request.requestPluginIds, ['a', 'b']);
      expect(request.responsePluginIds, isEmpty);
    });

    test('does not leak plugin selection into the wire document', () {
      final request = ApiRequest(
        spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
        requestPluginIds: const ['sign'],
        responsePluginIds: const ['unwrap'],
      );
      final wire = request.toSendJson();
      expect(wire.containsKey('plugins'), isFalse);
      expect(wire.keys, isNot(contains('request_plugins')));
    });
  });

  test('collection tree helpers find, replace and remove nodes', () {
    final collection = ApiCollection(
      items: [
        ApiFolder(
          id: 'f',
          name: 'Folder',
          items: [ApiRequest(id: 'r', name: 'Old')],
        ),
      ],
    );
    expect(collection.findRequest('r')?.name, 'Old');
    expect(collection.parentFolder('r')?.id, 'f');

    collection.upsertRequest(ApiRequest(id: 'r', name: 'New'));
    expect(collection.findRequest('r')?.name, 'New');
    expect(collection.requests.length, 1);

    expect(collection.removeItem('r'), isTrue);
    expect(collection.findRequest('r'), isNull);
  });

  group('team comments', () {
    test('round-trips comments through the request and collection JSON', () {
      final createdAt = DateTime.utc(2026, 12, 4, 10, 30);
      final collection = ApiCollection(
        id: 'col_notes',
        name: 'Notes',
        items: [
          ApiRequest(
            id: 'req_notes',
            name: 'Retry me',
            spec: ApiRequestSpec(
              method: 'POST',
              url: 'https://api.test/v1/retry',
            ),
            comments: [
              ApiComment(
                id: 'cmt_1',
                author: 'Ada',
                text: 'Please check the retry budget.',
                createdAt: createdAt,
              ),
              ApiComment(
                id: 'cmt_2',
                author: 'Grace',
                text: 'Second note',
                createdAt: DateTime.utc(2026, 12, 4, 11),
              ),
            ],
          ),
        ],
      );

      final decoded =
          jsonDecode(collection.toJsonString()) as Map<String, dynamic>;
      final request = (decoded['items'] as List).single as Map;
      expect((request['comments'] as List).length, 2);
      expect(request['comments'][0]['author'], 'Ada');
      expect(request['comments'][0]['created_at'], '2026-12-04T10:30:00.000Z');

      final parsed = ApiCollection.fromJsonString(collection.toJsonString());
      final comments = parsed.requests.single.comments;
      expect(comments.map((comment) => comment.id), ['cmt_1', 'cmt_2']);
      expect(comments.first.author, 'Ada');
      expect(comments.first.text, 'Please check the retry budget.');
      expect(comments.first.createdAt.toUtc(), createdAt);
    });

    test('old documents without comments stay valid', () {
      final request = ApiRequest.fromJson({
        'name': 'Legacy',
        'method': 'GET',
        'url': 'https://api.test/legacy',
      });
      expect(request.comments, isEmpty);
      expect(request.toJson()['comments'], isEmpty);
    });

    test('accepts ISO and epoch timestamps and skips empty rows', () {
      final warnings = <String>[];
      final request = ApiRequest.fromJson({
        'name': 'Mixed',
        'method': 'GET',
        'url': 'https://api.test/mixed',
        'comments': [
          {
            'author': 'Ada',
            'text': 'ISO',
            'created_at': '2026-12-04T10:30:00Z',
          },
          {
            'author': 'Grace',
            'text': 'Epoch seconds',
            'created_at': 1764844200,
          },
          {'author': 'Nobody', 'text': ''},
          'not a comment',
        ],
      }, warnings: warnings);

      expect(request.comments.length, 2);
      expect(
        request.comments.first.createdAt.toUtc(),
        DateTime.utc(2026, 12, 4, 10, 30),
      );
      expect(request.comments.last.createdAt.isUtc, isTrue);
      expect(warnings.join('\n'), contains('empty request comment'));
    });

    test('comments are metadata and never sent with the request', () {
      final request = ApiRequest(
        comments: [ApiComment(author: 'Ada', text: 'Do not send me')],
      );
      final sent = request.toSendJson();
      expect(sent.containsKey('comments'), isFalse);
      expect(jsonEncode(sent), isNot(contains('Do not send me')));
    });
  });

  group('GraphQL persisted queries', () {
    test('serializes the id without changing older GraphQL documents', () {
      final legacy = ApiBody(mode: ApiBodyMode.graphql, text: 'query { a }');
      expect(legacy.toJson().containsKey('persisted_query_id'), isFalse);
      expect(ApiBody.fromJson(legacy.toJson()).persistedQueryId, isEmpty);

      final body = ApiBody(
        mode: ApiBodyMode.graphql,
        text: 'query Viewer { viewer { id } }',
        persistedQueryId: '  abc123  ',
      );
      final json = body.toJson();
      expect(json['persisted_query_id'], '  abc123  ');
      expect(ApiBody.fromJson(json, warnings: []).persistedQueryId, 'abc123');
    });

    test('GraphQL requests always send POST regardless of stored method', () {
      final request = ApiRequest(
        spec: ApiRequestSpec(
          method: 'GET',
          url: 'https://api.test/graphql',
          body: ApiBody(mode: ApiBodyMode.graphql, text: 'query { a }'),
        ),
      );
      final sent = request.toSendJson();
      expect(sent['method'], 'POST');
      expect((sent['body'] as Map)['mode'], 'graphql');
    });

    test(
      'sends the Apollo persisted-query extension instead of query text',
      () {
        final body = ApiBody(
          mode: ApiBodyMode.graphql,
          text: 'query Viewer { viewer { id } }',
          graphqlVariables: '{"id": 7}',
          persistedQueryId: 'abc123',
        );
        final payload = jsonDecode(body.toWireJson()['text'] as String) as Map;
        expect(payload, {
          'extensions': {
            'persistedQuery': {'version': 1, 'sha256Hash': 'abc123'},
          },
          'variables': {'id': 7},
          'operationName': 'Viewer',
        });
        expect(payload.containsKey('query'), isFalse);
        expect(jsonDecode(utf8.decode(body.toBytes()!)) as Map, payload);
      },
    );

    test('trims the id and flags empty or invalid values', () {
      final body = ApiBody(
        mode: ApiBodyMode.graphql,
        text: 'query { a }',
        persistedQueryId: '   ',
      );
      expect(body.persistedQueryIdError, contains('empty'));
      expect(body.usesPersistedQuery, isFalse);
      expect(
        jsonDecode(body.toWireJson()['text'] as String) as Map,
        containsPair('query', 'query { a }'),
      );

      body.persistedQueryId = 'has spaces';
      expect(body.persistedQueryIdError, contains('spaces'));

      body.persistedQueryId = 'bad/value';
      expect(body.persistedQueryIdError, contains('letters'));

      body.persistedQueryId = '  valid-id_1  ';
      expect(body.persistedQueryIdError, isNull);
      expect(body.usesPersistedQuery, isTrue);
      expect(body.trimmedPersistedQueryId, 'valid-id_1');
    });

    test('accepts a persisted-query envelope on import', () {
      final body = ApiBody.fromJson({
        'mode': 'graphql',
        'text': jsonEncode({
          'extensions': {
            'persistedQuery': {'version': 1, 'sha256Hash': 'abc123'},
          },
          'variables': {'id': 1},
        }),
      });
      expect(body.persistedQueryId, 'abc123');
      expect(body.graphqlVariables, contains('"id": 1'));
      expect(body.usesPersistedQuery, isTrue);
    });

    test('resolves explicit, envelope and inferred operation names', () {
      final anonymous = ApiBody(
        mode: ApiBodyMode.graphql,
        text: '{ viewer { id } }',
      );
      expect(anonymous.effectiveOperationName, '');
      expect(anonymous.effectiveGraphqlOperationName, isNull);
      expect(anonymous.toJson().containsKey('operation_name'), isFalse);

      final explicit = ApiBody(
        mode: ApiBodyMode.graphql,
        text: 'query A { a } mutation B { b }',
        operationName: '  B  ',
      );
      expect(explicit.effectiveOperationName, 'B');
      final stored = explicit.toJson();
      expect(stored['operation_name'], '  B  ');
      expect(ApiBody.fromJson(stored, warnings: []).operationName, 'B');
      expect(
        ApiBody.fromJson({
          'mode': 'graphql',
          'text': 'query A { a }',
          'operationName': ' A ',
        }).operationName,
        'A',
      );

      final envelopeText = jsonEncode({
        'operationName': 'EnvelopeOp',
        'query': 'query X { x }',
      });
      expect(
        ApiBody(
          mode: ApiBodyMode.graphql,
          text: envelopeText,
        ).effectiveOperationName,
        'EnvelopeOp',
      );
      final imported = ApiBody.fromJson({
        'mode': 'graphql',
        'text': envelopeText,
      });
      expect(imported.operationName, 'EnvelopeOp');
      expect(imported.text, 'query X { x }');

      final inferred = ApiBody(
        mode: ApiBodyMode.graphql,
        text: 'query First { a } mutation Second { b }',
      );
      expect(inferred.effectiveOperationName, 'First');
      final copied = inferred.copy()..operationName = 'Second';
      expect(copied.resolveStrings((value) => value).operationName, 'Second');
      expect(inferred.copy().operationName, '');
    });

    test(
      'sends the resolved operationName for normal and persisted queries',
      () {
        final body = ApiBody(
          mode: ApiBodyMode.graphql,
          text: 'query A { a } mutation B { b }',
          operationName: 'B',
          graphqlVariables: '{"id": 1}',
        );
        final payload = jsonDecode(
          body.toWireJson()['text'] as String,
        ) as Map<String, dynamic>;
        expect(payload['query'], body.text);
        expect(payload['operationName'], 'B');
        expect(payload['variables'], {'id': 1});

        final persisted = ApiBody(
          mode: ApiBodyMode.graphql,
          text: 'query A { a } mutation B { b }',
          operationName: 'B',
          persistedQueryId: 'hash1',
        );
        final persistedPayload = jsonDecode(
          persisted.toWireJson()['text'] as String,
        ) as Map<String, dynamic>;
        expect(persistedPayload['operationName'], 'B');
        expect(persistedPayload.containsKey('query'), isFalse);
        expect((persistedPayload['extensions'] as Map)['persistedQuery'], {
          'version': 1,
          'sha256Hash': 'hash1',
        });

        final anonymous = ApiBody(
          mode: ApiBodyMode.graphql,
          text: '{ a }',
          graphqlVariables: '{}',
        );
        final anonymousPayload = jsonDecode(
          anonymous.toWireJson()['text'] as String,
        ) as Map<String, dynamic>;
        expect(anonymousPayload.containsKey('operationName'), isFalse);
      },
    );

    test('serializes the shared GraphQL schema URL on requests only', () {
      final request = ApiRequest(
        spec: ApiRequestSpec(
          body: ApiBody(mode: ApiBodyMode.graphql, text: 'query A { a }'),
        ),
        graphqlSchemaUrl: 'https://api.test/schema.graphql',
      );
      expect(request.isGraphqlRequest, isTrue);
      expect(
        request.copy().graphqlSchemaUrl,
        'https://api.test/schema.graphql',
      );
      expect(
        request.toJson()['graphql_schema_url'],
        'https://api.test/schema.graphql',
      );
      expect(request.toSendJson().containsKey('graphql_schema_url'), isFalse);
      expect(
        ApiRequest.fromJson({
          'method': 'POST',
          'url': 'https://api.test/graphql',
          'graphqlSchemaUrl': ' https://api.test/schema.graphql ',
        }).graphqlSchemaUrl,
        'https://api.test/schema.graphql',
      );

      final plain = ApiRequest();
      expect(plain.isGraphqlRequest, isFalse);
      expect(plain.toJson().containsKey('graphql_schema_url'), isFalse);
    });
  });
}
