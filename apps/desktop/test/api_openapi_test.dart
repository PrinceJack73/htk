import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/openapi.dart';

OpenApiImportResult _import(
  Map<String, dynamic> document, {
  String? name,
  int maxOperations = openApiMaxOperations,
  int maxInputBytes = openApiMaxInputBytes,
}) => importOpenApi(
  jsonEncode(document),
  name: name,
  maxOperations: maxOperations,
  maxInputBytes: maxInputBytes,
);

Map<String, dynamic> _doc({
  String version = '3.0.3',
  String title = 'Fixture API',
  List<dynamic>? servers,
  List<dynamic>? tags,
  required Map<String, dynamic> paths,
  Map<String, dynamic>? components,
  List<dynamic>? security,
}) => {
  'openapi': version,
  'info': {'title': title, 'version': '1.0.0'},
  'servers': ?servers,
  'tags': ?tags,
  'paths': paths,
  'components': ?components,
  'security': ?security,
};

Map<String, dynamic> _get([Map<String, dynamic>? operation]) => {
  'get': operation ?? {'responses': <String, dynamic>{}},
};

ApiRequest _request(ApiCollection collection, String name) =>
    collection.requests.firstWhere((request) => request.name == name);

void main() {
  test('minimal 3.0 document becomes one version-2 collection', () {
    final result = _import(
      _doc(
        paths: {
          '/pets': _get({
            'summary': 'List pets',
            'responses': {
              '200': {'description': 'ok'},
            },
          }),
        },
      ),
    );

    expect(result.collection.version, apiCollectionVersion);
    expect(result.collection.name, 'Fixture API');
    expect(result.collection.auth.type, ApiAuthType.session);
    expect(result.collection.variables.single.key, 'baseUrl');
    expect(result.collection.variables.single.value, 'http://localhost');
    expect(result.variables.single.key, 'baseUrl');
    expect(result.variables.single.value, 'http://localhost');
    final request = result.collection.requests.single;
    expect(request.name, 'List pets');
    expect(request.spec.method, 'GET');
    expect(request.spec.url, '{{baseUrl}}/pets');
    expect(request.auth.type, ApiAuthType.inherit);
    expect(result.warnings, isEmpty);
    expect(result.requestCount, 1);
  });

  test('3.1 servers, tags, fallback names and baseUrl variables', () {
    final result = _import(
      _doc(
        version: '3.1.0',
        servers: [
          {
            'url': 'https://{tenant}.example.test/v1/',
            'variables': {
              'tenant': {'default': 'acme'},
            },
          },
        ],
        tags: [
          {'name': 'Pets'},
          {'name': 'Store'},
          {'name': 'Unused'},
        ],
        paths: {
          '/pets': {
            'get': {
              'tags': ['Pets'],
              'operationId': 'listPets',
              'responses': <String, dynamic>{},
            },
          },
          '/store/order': {
            'post': {
              'tags': ['Store'],
              'summary': 'Place order',
              'responses': <String, dynamic>{},
            },
          },
          '/health': _get(),
        },
      ),
    );

    expect(
      result.collection.variables.single.value,
      'https://acme.example.test/v1',
    );
    expect(
      [
        for (final variable in result.variables)
          '${variable.key}=${variable.value}',
      ],
      ['baseUrl=https://acme.example.test/v1', 'tenant=acme'],
    );
    expect(result.collection.items.map((item) => item.name), [
      'Pets',
      'Store',
      'GET /health',
    ]);
    final pets = result.collection.items.first as ApiFolder;
    expect(pets.items.single.name, 'listPets');
    final store = result.collection.items[1] as ApiFolder;
    expect(store.items.single.name, 'Place order');
    expect(result.collection.requests.last.spec.url, '{{baseUrl}}/health');
    expect(result.folderCount, 2);
    expect(result.requestCount, 3);
  });

  test('path, query and header parameters become rows', () {
    final result = _import(
      _doc(
        paths: {
          '/pets/{petId}': {
            'parameters': [
              {
                'name': 'petId',
                'in': 'path',
                'required': true,
                'schema': {'type': 'string'},
              },
              {
                'name': 'limit',
                'in': 'query',
                'required': true,
                'schema': {'type': 'integer', 'default': 10},
              },
              {
                'name': 'verbose',
                'in': 'query',
                'schema': {'type': 'boolean'},
              },
              {
                'name': 'X-Trace',
                'in': 'header',
                'schema': {'type': 'string', 'example': 'abc'},
              },
              {
                'name': 'X-Key',
                'in': 'header',
                'required': true,
                'schema': {'type': 'string', 'default': 'k'},
              },
            ],
            'get': {
              'parameters': [
                {
                  'name': 'limit',
                  'in': 'query',
                  'required': true,
                  'schema': {'type': 'integer', 'example': 25},
                },
                {
                  'name': 'q',
                  'in': 'query',
                  'schema': {'type': 'string', 'example': 'ada'},
                },
              ],
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final request = result.collection.requests.single;
    expect(request.spec.url, '{{baseUrl}}/pets/{{petId}}');
    expect(request.variables.single.key, 'petId');
    expect(request.variables.single.value, '<petId>');
    expect(request.params.map((param) => param.key), ['limit', 'verbose', 'q']);
    expect(request.params[0].value, '25');
    expect(request.params[0].enabled, isTrue);
    expect(request.params[1].value, 'false');
    expect(request.params[1].enabled, isFalse);
    expect(request.params[2].value, 'ada');
    expect(request.params[2].enabled, isFalse);
    expect(request.spec.headers.map((header) => header.key), [
      'X-Trace',
      'X-Key',
    ]);
    expect(request.spec.headers[0].value, 'abc');
    expect(request.spec.headers[0].enabled, isFalse);
    expect(request.spec.headers[1].value, 'k');
    expect(request.spec.headers[1].enabled, isTrue);
  });

  test('undeclared path templates get a variable and a warning', () {
    final result = _import(_doc(paths: {'/pets/{petId}': _get()}));

    final request = result.collection.requests.single;
    expect(request.spec.url, '{{baseUrl}}/pets/{{petId}}');
    expect(request.variables.single.value, '<petId>');
    expect(result.warnings.join('\n'), contains('no parameter definition'));
  });

  test('local \$ref parameters, request bodies and schemas resolve', () {
    final result = _import(
      _doc(
        components: {
          'parameters': {
            'PetId': {
              'name': 'petId',
              'in': 'path',
              'required': true,
              'schema': {'type': 'string', 'example': 'p1'},
            },
          },
          'requestBodies': {
            'PetBody': {
              'content': {
                'application/json': {
                  'schema': {r'$ref': '#/components/schemas/Pet'},
                },
              },
            },
          },
          'schemas': {
            'Pet': {
              'type': 'object',
              'example': {'id': 'p1', 'name': 'Ada'},
            },
          },
        },
        paths: {
          '/pets/{petId}': {
            'parameters': [
              {r'$ref': '#/components/parameters/PetId'},
            ],
            'post': {
              'requestBody': {r'$ref': '#/components/requestBodies/PetBody'},
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final request = result.collection.requests.single;
    expect(request.spec.url, '{{baseUrl}}/pets/{{petId}}');
    expect(request.variables.single.value, 'p1');
    expect(request.spec.body.mode, ApiBodyMode.json);
    expect(request.spec.body.text, contains('"id": "p1"'));
    expect(request.spec.body.text, contains('"name": "Ada"'));
    expect(
      request.spec.headers
          .where((header) => header.key == 'Content-Type')
          .single
          .value,
      'application/json',
    );
    expect(result.warnings, isEmpty);
  });

  test('JSON request body without an example is an empty object', () {
    final result = _import(
      _doc(
        paths: {
          '/pets': {
            'post': {
              'requestBody': {
                'content': {
                  'application/json': {
                    'schema': {'type': 'object'},
                  },
                },
              },
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final request = result.collection.requests.single;
    expect(request.spec.body.mode, ApiBodyMode.json);
    expect(request.spec.body.text, '{}');
  });

  test('urlencoded bodies become encoded raw text', () {
    final result = _import(
      _doc(
        paths: {
          '/pets': {
            'post': {
              'requestBody': {
                'content': {
                  'application/x-www-form-urlencoded': {
                    'schema': {
                      'type': 'object',
                      'properties': {
                        'name': {'type': 'string', 'example': 'Ada'},
                        'age': {'type': 'integer', 'default': 30},
                      },
                    },
                  },
                },
              },
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final request = result.collection.requests.single;
    expect(request.spec.body.mode, ApiBodyMode.raw);
    expect(request.spec.body.text, 'name=Ada&age=30');
    expect(
      request.spec.headers
          .where((header) => header.key == 'Content-Type')
          .single
          .value,
      'application/x-www-form-urlencoded',
    );
  });

  test('multipart bodies become text fields with placeholders', () {
    final result = _import(
      _doc(
        paths: {
          '/upload': {
            'post': {
              'requestBody': {
                'content': {
                  'multipart/form-data': {
                    'schema': {
                      'type': 'object',
                      'properties': {
                        'title': {'type': 'string'},
                        'count': {'type': 'integer'},
                        'avatar': {'type': 'string', 'format': 'binary'},
                      },
                    },
                  },
                },
              },
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final request = result.collection.requests.single;
    expect(request.spec.body.mode, ApiBodyMode.multipart);
    expect(
      request.spec.body.multipart.map((field) => (field.name, field.value)),
      [('title', '<title>'), ('count', '0'), ('avatar', '<avatar>')],
    );
    expect(request.spec.body.multipart.every((field) => !field.isFile), isTrue);
    expect(
      request.spec.headers
          .where((header) => header.key == 'Content-Type')
          .single
          .value,
      'multipart/form-data',
    );
  });

  test('binary and other bodies fall back to base64/raw with a note', () {
    final result = _import(
      _doc(
        paths: {
          '/upload': {
            'post': {
              'requestBody': {
                'content': {
                  'application/octet-stream': {
                    'schema': {'type': 'string', 'format': 'binary'},
                  },
                },
              },
              'responses': <String, dynamic>{},
            },
          },
          '/notes': {
            'post': {
              'requestBody': {
                'content': {
                  'text/plain': {
                    'schema': {'type': 'string'},
                    'example': 'hello',
                  },
                },
              },
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final upload = _request(result.collection, 'POST /upload');
    expect(upload.spec.body.mode, ApiBodyMode.base64);
    expect(upload.spec.body.base64, isEmpty);
    final notes = _request(result.collection, 'POST /notes');
    expect(notes.spec.body.mode, ApiBodyMode.raw);
    expect(notes.spec.body.text, 'hello');
    expect(result.warnings.join('\n'), contains('binary media type'));
    expect(result.warnings.join('\n'), contains('raw text body'));
  });

  test('basic collection auth with operation-level bearer and no-auth', () {
    final result = _import(
      _doc(
        security: [
          {'basicAuth': <dynamic>[]},
        ],
        components: {
          'securitySchemes': {
            'basicAuth': {'type': 'http', 'scheme': 'basic'},
            'bearerAuth': {'type': 'http', 'scheme': 'bearer'},
          },
        },
        paths: {
          '/a': _get({
            'security': [
              {'bearerAuth': <dynamic>[]},
            ],
            'responses': <String, dynamic>{},
          }),
          '/b': _get({
            'security': <dynamic>[],
            'responses': <String, dynamic>{},
          }),
          '/c': _get(),
        },
      ),
    );

    expect(result.collection.auth.type, ApiAuthType.basic);
    expect(_request(result.collection, 'GET /a').auth.type, ApiAuthType.bearer);
    expect(_request(result.collection, 'GET /b').auth.type, ApiAuthType.none);
    expect(
      _request(result.collection, 'GET /c').auth.type,
      ApiAuthType.inherit,
    );
  });

  test('apiKey auth supports header and query locations', () {
    final result = _import(
      _doc(
        security: [
          {'headerKey': <dynamic>[]},
        ],
        components: {
          'securitySchemes': {
            'headerKey': {
              'type': 'apiKey',
              'in': 'header',
              'name': 'X-API-Key',
            },
            'queryKey': {'type': 'apiKey', 'in': 'query', 'name': 'api_key'},
          },
        },
        paths: {
          '/a': _get(),
          '/b': _get({
            'security': [
              {'queryKey': <dynamic>[]},
            ],
            'responses': <String, dynamic>{},
          }),
        },
      ),
    );

    expect(result.collection.auth.type, ApiAuthType.apiKey);
    expect(result.collection.auth.apiKeyName, 'X-API-Key');
    expect(result.collection.auth.apiKeyInHeader, isTrue);
    final override = _request(result.collection, 'GET /b').auth;
    expect(override.type, ApiAuthType.apiKey);
    expect(override.apiKeyName, 'api_key');
    expect(override.apiKeyInHeader, isFalse);
  });

  test('OAuth2 becomes a Bearer placeholder with a warning', () {
    final result = _import(
      _doc(
        security: [
          {'oauth': <dynamic>[]},
        ],
        components: {
          'securitySchemes': {
            'oauth': {
              'type': 'oauth2',
              'flows': {
                'clientCredentials': {
                  'tokenUrl': 'https://auth.example.test/token',
                  'scopes': <String, dynamic>{},
                },
              },
            },
          },
        },
        paths: {'/a': _get()},
      ),
    );

    expect(result.collection.auth.type, ApiAuthType.bearer);
    expect(result.collection.auth.token, isEmpty);
    expect(result.warnings.join('\n'), contains('OAuth 2.0'));
  });

  test('cyclic local refs stop with a warning and fall back', () {
    final result = _import(
      _doc(
        components: {
          'schemas': {
            'A': {r'$ref': '#/components/schemas/B'},
            'B': {r'$ref': '#/components/schemas/A'},
          },
        },
        paths: {
          '/cycle': {
            'post': {
              'requestBody': {
                'content': {
                  'application/json': {
                    'schema': {r'$ref': '#/components/schemas/A'},
                  },
                },
              },
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final request = result.collection.requests.single;
    expect(request.spec.body.mode, ApiBodyMode.json);
    expect(request.spec.body.text, '{}');
    expect(result.warnings.join('\n'), contains('cyclic'));
  });

  test('cyclic multipart schemas stop without recursing', () {
    final result = _import(
      _doc(
        components: {
          'schemas': {
            'Node': {
              'type': 'object',
              'properties': {
                'id': {'type': 'string'},
              },
              'allOf': [
                {r'$ref': '#/components/schemas/Node'},
              ],
            },
          },
        },
        paths: {
          '/node': {
            'post': {
              'requestBody': {
                'content': {
                  'multipart/form-data': {
                    'schema': {r'$ref': '#/components/schemas/Node'},
                  },
                },
              },
              'responses': <String, dynamic>{},
            },
          },
        },
      ),
    );

    final request = result.collection.requests.single;
    expect(request.spec.body.mode, ApiBodyMode.multipart);
    expect(request.spec.body.multipart.single.name, 'id');
    expect(result.warnings.join('\n'), contains('cyclic schema'));
  });

  test('the optional name overrides the info title', () {
    final result = _import(_doc(paths: {'/pets': _get()}), name: 'My import');
    expect(result.collection.name, 'My import');
  });

  test('unresolved parameter refs warn but keep the operation', () {
    final result = _import(
      _doc(
        paths: {
          '/pets': {
            'parameters': [
              {r'$ref': '#/components/parameters/Missing'},
            ],
            'get': {'responses': <String, dynamic>{}},
          },
        },
      ),
    );

    expect(result.collection.requests.single.spec.url, '{{baseUrl}}/pets');
    expect(result.warnings.join('\n'), contains('unresolved'));
  });

  test('one malformed operation is skipped, the rest import', () {
    final result = _import(
      _doc(
        paths: {
          '/bad': {'get': 'not-an-object'},
          '/good': _get(),
        },
      ),
    );

    expect(result.collection.requests.single.spec.url, '{{baseUrl}}/good');
    expect(result.warnings.join('\n'), contains('Skipped GET /bad'));
  });

  test('YAML produces the same collection as the equivalent JSON', () {
    final jsonResult = _import(
      _doc(
        servers: [
          {'url': 'https://api.test/v1'},
        ],
        tags: [
          {'name': 'Pets'},
        ],
        paths: {
          '/pets': _get({
            'tags': ['Pets'],
            'summary': 'List pets',
            'responses': {
              '200': {'description': 'ok'},
            },
          }),
        },
      ),
    );
    final yamlResult = importOpenApi('''
openapi: 3.0.3
info:
  title: Fixture API
  version: 1.0.0
servers:
  - url: https://api.test/v1
tags:
  - name: Pets
paths:
  /pets:
    get:
      tags: [Pets]
      summary: List pets
      responses:
        200:
          description: ok
''');

    expect(yamlResult.warnings, isEmpty);
    expect(yamlResult.collection.name, jsonResult.collection.name);
    expect(
      [
        for (final variable in yamlResult.collection.variables)
          '${variable.key}=${variable.value}',
      ],
      [
        for (final variable in jsonResult.collection.variables)
          '${variable.key}=${variable.value}',
      ],
    );
    String shape(OpenApiImportResult result) => [
      for (final request in result.collection.requests)
        '${request.name}|${request.spec.method}|${request.spec.url}|'
            '${request.spec.body.mode}|${request.params.length}',
    ].join('\n');
    expect(shape(yamlResult), shape(jsonResult));
    expect(yamlResult.warnings, isEmpty);
  });

  test('YAML anchors and aliases are resolved', () {
    final result = importOpenApi('''
openapi: 3.1.0
info: {title: Anchored, version: 1.0.0}
paths:
  /a:
    get: &operation
      summary: A
      responses: &ok
        200: {description: ok}
  /b:
    get:
      summary: B
      responses: *ok
''');

    expect(result.requestCount, 2);
    expect(result.collection.requests.map((request) => request.name), [
      'A',
      'B',
    ]);
    expect(result.warnings, isEmpty);
  });

  test('malformed YAML is rejected with a clear message', () {
    expect(
      () => importOpenApi('openapi: 3.0.3\npaths: [unclosed\n'),
      throwsA(
        isA<FormatException>().having(
          (error) => error.message,
          'message',
          contains('YAML'),
        ),
      ),
    );
    expect(
      () => importOpenApi('- just\n- a list\n'),
      throwsA(
        isA<FormatException>().having(
          (error) => error.message,
          'message',
          contains('mapping'),
        ),
      ),
    );
  });

  test('empty, malformed and non-3.x documents throw', () {
    void expectMessage(String document, String fragment) {
      expect(
        () => importOpenApi(document),
        throwsA(
          isA<FormatException>().having(
            (error) => error.message,
            'message',
            contains(fragment),
          ),
        ),
      );
    }

    expectMessage('   ', 'empty');
    expectMessage('{', 'valid JSON');
    expectMessage('[]', 'JSON object');
    expectMessage('{"swagger":"2.0","info":{},"paths":{}}', 'Swagger');
    expectMessage('{"info":{"title":"X"}}', 'openapi');
    expectMessage('{"openapi":"2.0.0"}', 'Unsupported OpenAPI version');
  });

  test('a 3.x document with no paths produces an empty collection', () {
    final result = _import(_doc(paths: {}));
    expect(result.collection.requests, isEmpty);
    expect(result.warnings.join('\n'), contains('no paths'));
  });

  test('server variables are returned for globals and environments', () {
    final result = importOpenApi('''
openapi: 3.0.3
info: {title: SadaHisab POS, version: 0.1.0}
servers:
  - url: "{baseUrl}"
    description: Local, or any other host
    variables:
      baseUrl:
        default: http://localhost:5000/api
        description: POS API address, including /api
      region:
        default: eu
paths:
  /health:
    get:
      responses:
        200: {description: ok}
''');

    expect(
      result.collection.variables.single.value,
      'http://localhost:5000/api',
    );
    expect(
      [
        for (final variable in result.variables)
          '${variable.key}=${variable.value}',
      ],
      ['baseUrl=http://localhost:5000/api', 'region=eu'],
    );
  });

  test('operation documentation keeps resolved standard fields', () {
    final result = _import(
      _doc(
        servers: [
          {'url': 'https://api.test'},
        ],
        security: [
          {'bearerAuth': <dynamic>[]},
        ],
        components: {
          'securitySchemes': {
            'bearerAuth': {'type': 'http', 'scheme': 'bearer'},
          },
          'parameters': {
            'PetId': {
              'name': 'petId',
              'in': 'path',
              'required': true,
              'description': 'Pet identifier.',
              'schema': {'type': 'string'},
            },
            'Limit': {
              'name': 'limit',
              'in': 'query',
              'schema': {'type': 'integer', 'default': 10},
            },
          },
          'responses': {
            'BadRequest': {
              'description': 'Invalid input.',
              'content': {
                'application/json': {
                  'schema': {r'$ref': '#/components/schemas/Error'},
                },
              },
            },
          },
          'schemas': {
            'Pet': {
              'type': 'object',
              'required': ['name'],
              'properties': {
                'name': {'type': 'string', 'description': 'Pet name.'},
                'tags': {
                  'type': 'array',
                  'items': {'type': 'string'},
                },
              },
            },
            'Success': {
              'type': 'object',
              'properties': {
                'success': {'type': 'boolean', 'example': true},
              },
            },
            'Error': {
              'type': 'object',
              'properties': {
                'success': {'type': 'boolean', 'example': false},
                'message': {'type': 'string'},
              },
            },
          },
        },
        paths: {
          '/pets/{petId}': {
            'parameters': [
              {r'$ref': '#/components/parameters/PetId'},
            ],
            'post': {
              'tags': ['Pets'],
              'operationId': 'updatePet',
              'x-ai-tool': 'update_pet',
              'summary': 'Update a pet',
              'description': 'Updates **one** pet.',
              'parameters': [
                {r'$ref': '#/components/parameters/Limit'},
              ],
              'requestBody': {
                'required': true,
                'description': 'The new pet.',
                'content': {
                  'application/json': {
                    'schema': {r'$ref': '#/components/schemas/Pet'},
                    'example': {'name': 'Ada'},
                  },
                },
              },
              'responses': {
                '200': {
                  'description': 'Updated.',
                  'content': {
                    'application/json': {
                      'schema': {r'$ref': '#/components/schemas/Success'},
                    },
                  },
                },
                '400': {r'$ref': '#/components/responses/BadRequest'},
              },
            },
          },
        },
      ),
    );

    final docs = result.collection.requests.single.documentation!;
    expect(docs['summary'], 'Update a pet');
    expect(docs['description'], 'Updates **one** pet.');
    expect(docs['operationId'], 'updatePet');
    expect(docs['x-ai-tool'], 'update_pet');
    expect(docs['tags'], ['Pets']);
    expect(docs['security'], [
      {'bearerAuth': <dynamic>[]},
    ]);
    final parameters = (docs['parameters'] as List).cast<Map>();
    expect(parameters.map((p) => p['name']), ['petId', 'limit']);
    expect(parameters.first['description'], 'Pet identifier.');
    expect(parameters.first['required'], isTrue);

    final requestBody = docs['requestBody'] as Map;
    expect(requestBody['required'], isTrue);
    expect(requestBody['description'], 'The new pet.');
    final requestMedia =
        (requestBody['content'] as Map)['application/json'] as Map;
    expect(requestMedia['example'], {'name': 'Ada'});
    final petSchema = requestMedia['schema'] as Map;
    expect(petSchema['required'], ['name']);
    final petProperties = petSchema['properties'] as Map;
    expect(petProperties['name']['description'], 'Pet name.');
    expect((petProperties['tags']['items'] as Map)['type'], 'string');

    final responses = docs['responses'] as Map;
    expect(responses['200']['description'], 'Updated.');
    final successSchema =
        (((responses['200']['content'] as Map)['application/json']
                as Map)['schema']
            as Map);
    expect(
      ((successSchema['properties'] as Map)['success'] as Map)['type'],
      'boolean',
    );
    expect(responses['400']['description'], 'Invalid input.');
    final errorSchema =
        (((responses['400']['content'] as Map)['application/json']
                as Map)['schema']
            as Map);
    expect(
      ((errorSchema['properties'] as Map)['message'] as Map)['type'],
      'string',
    );

    final server = (docs['servers'] as List).single as Map;
    expect(server['url'], 'https://api.test');
  });

  test('operation and input caps are enforced', () {
    final paths = <String, dynamic>{
      for (var index = 0; index < 4; index++) '/p$index': _get(),
    };
    final capped = _import(_doc(paths: paths), maxOperations: 2);
    expect(capped.requestCount, 2);
    expect(capped.warnings.join('\n'), contains('first 2 operations'));

    expect(
      () => _import(_doc(paths: {}), maxInputBytes: 10),
      throwsA(
        isA<FormatException>().having(
          (error) => error.message,
          'message',
          contains('limit'),
        ),
      ),
    );
  });

  test('relative and missing servers fall back to localhost', () {
    final relative = _import(
      _doc(
        servers: [
          {'url': '/api'},
        ],
        paths: {'/pets': _get()},
      ),
    );
    expect(relative.collection.variables.single.value, 'http://localhost/api');
    expect(relative.warnings.join('\n'), contains('relative'));

    final missing = _import(
      _doc(
        servers: [
          {'description': 'no url'},
        ],
        paths: {'/pets': _get()},
      ),
    );
    expect(missing.collection.variables.single.value, 'http://localhost');
    expect(missing.warnings.join('\n'), contains('no URL'));
  });

  test(
    'importOpenApiSource reads a .yaml path and detects pasted YAML',
    () async {
      final directory = await Directory.systemTemp.createTemp(
        'htk-openapi-yaml',
      );
      try {
        final file = File('${directory.path}/openapi.yaml');
        await file.writeAsString('''
openapi: 3.0.3
info: {title: From file, version: 1.0.0}
paths:
  /health:
    get:
      summary: Health
      responses:
        200: {description: ok}
''');
        final result = await importOpenApiSource(file.path);
        expect(result.requestCount, 1);
        expect(result.collection.name, 'From file');
        expect(result.collection.requests.single.name, 'Health');

        expect(looksLikeOpenApiDocument('openapi: 3.0.3\npaths: {}'), isTrue);
        expect(looksLikeOpenApiDocument('  {"openapi":"3.0.3"}'), isTrue);
        expect(looksLikeOpenApiDocument('/tmp/openapi.yaml'), isFalse);
        expect(looksLikeOpenApiDocument('relative/openapi.yml'), isFalse);
      } finally {
        await directory.delete(recursive: true);
      }
    },
  );
}
