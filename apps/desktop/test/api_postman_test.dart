import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/assertions.dart';
import 'package:htk_desktop/src/api/postman.dart';

const _fixture = '''
{
  "info": {
    "name": "Fixture API",
    "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
  },
  "variable": [
    {"key": "baseUrl", "value": "https://api.test"},
    {"key": "token", "value": "{{token}}"}
  ],
  "auth": {
    "type": "bearer",
    "bearer": [{"key": "token", "value": "{{token}}"}]
  },
  "item": [
    {
      "name": "Users",
      "item": [
        {
          "name": "List users",
          "request": {
            "method": "GET",
            "header": [
              {"key": "Accept", "value": "application/json"},
              {"key": "X-Off", "value": "1", "disabled": true}
            ],
            "url": {
              "raw": "https://api.test/v1/users?page=2",
              "protocol": "https",
              "host": ["api", "test"],
              "path": ["v1", "users"],
              "query": [{"key": "page", "value": "2"}]
            }
          }
        },
        {
          "name": "Create user",
          "request": {
            "method": "POST",
            "header": [{"key": "Accept", "value": "application/json"}],
            "body": {
              "mode": "raw",
              "raw": "{\\"name\\":\\"Ada\\"}",
              "options": {"raw": {"language": "json"}}
            },
            "url": "https://api.test/v1/users",
            "auth": {
              "type": "basic",
              "basic": [
                {"key": "username", "value": "user"},
                {"key": "password", "value": "pass"}
              ]
            }
          }
        },
        {
          "name": "Form",
          "request": {
            "method": "POST",
            "body": {
              "mode": "urlencoded",
              "urlencoded": [
                {"key": "a", "value": "1"},
                {"key": "b", "value": "two words"}
              ]
            },
            "url": "https://api.test/form"
          }
        },
        {
          "name": "Upload",
          "request": {
            "method": "POST",
            "body": {
              "mode": "formdata",
              "formdata": [
                {"key": "field", "value": "v", "type": "text"},
                {"key": "file", "src": "/tmp/a.txt", "type": "file"}
              ]
            },
            "url": "https://api.test/upload"
          }
        }
      ]
    }
  ]
}
''';

void main() {
  test('imports collection, variables, auth, folders and all body modes', () {
    final result = importPostmanCollection(_fixture);
    final collection = result.collection;
    expect(collection.name, 'Fixture API');
    expect(collection.variables.map((v) => v.key), ['baseUrl', 'token']);
    expect(collection.auth.type, ApiAuthType.bearer);
    expect(collection.auth.token, '{{token}}');
    expect(collection.items.single, isA<ApiFolder>());
    expect(collection.items.single.name, 'Users');
    expect(collection.requests.length, 4);

    final list = collection.requests.first;
    expect(list.name, 'List users');
    expect(list.spec.url, 'https://api.test/v1/users');
    expect(list.params.single.key, 'page');
    expect(list.params.single.value, '2');
    expect(list.spec.headers.length, 2);
    expect(list.spec.headers.last.enabled, isFalse);
    // Requests without auth inherit the collection-level bearer auth.
    expect(list.auth.type, ApiAuthType.bearer);

    final create = collection.requests.elementAt(1);
    expect(create.spec.method, 'POST');
    expect(create.spec.body.mode, ApiBodyMode.json);
    expect(create.spec.body.text, '{"name":"Ada"}');
    expect(create.auth.type, ApiAuthType.basic);
    expect(create.auth.username, 'user');
    expect(
      create.spec.headers.any((h) => h.key.toLowerCase() == 'content-type'),
      isTrue,
    );

    final form = collection.requests.elementAt(2);
    expect(form.spec.body.mode, ApiBodyMode.raw);
    expect(form.spec.body.text, 'a=1&b=two+words');
    expect(form.spec.headers.single.value, 'application/x-www-form-urlencoded');

    final upload = collection.requests.elementAt(3);
    expect(upload.spec.body.mode, ApiBodyMode.multipart);
    expect(upload.spec.body.multipart.length, 2);
    expect(upload.spec.body.multipart.first.name, 'field');
    expect(upload.spec.body.multipart.first.value, 'v');
    expect(upload.spec.body.multipart.last.isFile, isTrue);
    expect(upload.spec.body.multipart.last.path, '/tmp/a.txt');
  });

  test('exports v2.1 and round-trips folders, bodies, auth and variables', () {
    final imported = importPostmanCollection(_fixture).collection;
    final encoded = encodePostmanCollection(imported);
    final document = jsonDecode(encoded) as Map<String, dynamic>;

    expect(document['info']['schema'], postmanCollectionSchema);
    expect((document['variable'] as List).length, 2);
    expect(document['auth']['type'], 'bearer');
    final folder = (document['item'] as List).single as Map;
    expect(folder['name'], 'Users');
    final requests = (folder['item'] as List).cast<Map>();
    expect(requests.length, 4);

    final list = requests.first['request'] as Map;
    expect((list['url'] as Map)['query'], [
      {'key': 'page', 'value': '2'},
    ]);
    final listHeaders = (list['header'] as List).cast<Map>();
    expect(listHeaders.last['disabled'], isTrue);

    final create = requests[1]['request'] as Map;
    expect((create['body'] as Map)['mode'], 'raw');
    expect((create['body'] as Map)['options']['raw']['language'], 'json');
    expect(create['auth']['type'], 'basic');

    final form = requests[2]['request'] as Map;
    expect((form['body'] as Map)['mode'], 'urlencoded');
    expect((form['body'] as Map)['urlencoded'], [
      {'key': 'a', 'value': '1'},
      {'key': 'b', 'value': 'two words'},
    ]);

    final upload = requests[3]['request'] as Map;
    expect((upload['body'] as Map)['mode'], 'formdata');
    final parts = (upload['body'] as Map)['formdata'] as List;
    expect(parts.first['key'], 'field');
    expect(parts.last['type'], 'file');

    final reimported = importPostmanCollection(encoded).collection;
    expect(reimported.requests.map((r) => r.name), [
      'List users',
      'Create user',
      'Form',
      'Upload',
    ]);
    expect(reimported.requests.first.spec.body.mode, ApiBodyMode.none);
    expect(reimported.requests.elementAt(1).spec.body.mode, ApiBodyMode.json);
  });

  test('round-trips a refresh-token OAuth grant', () {
    final collection = ApiCollection(
      name: 'OAuth',
      items: [
        ApiRequest(
          name: 'Refresh',
          spec: ApiRequestSpec(url: 'https://api.test/v1'),
          auth: ApiAuth(
            type: ApiAuthType.oauth2,
            oauthTokenUrl: 'https://auth.test/token',
            oauthClientId: 'client',
            oauthGrant: ApiOAuth2Grant.refreshToken,
            oauthRefreshToken: 'refresh-1',
          ),
        ),
      ],
    );
    final encoded = encodePostmanCollection(collection);
    final document = jsonDecode(encoded) as Map<String, dynamic>;
    final request =
        ((document['item'] as List).single as Map)['request'] as Map;
    final auth = request['auth'] as Map;
    final fields = (auth['oauth2'] as List).cast<Map>();
    expect(
      fields.firstWhere((field) => field['key'] == 'grant_type')['value'],
      'refresh_token',
    );
    expect(
      fields.firstWhere((field) => field['key'] == 'refreshToken')['value'],
      'refresh-1',
    );

    final reimported = importPostmanCollection(encoded).collection;
    final parsed = reimported.requests.single.auth;
    expect(parsed.oauthGrant, ApiOAuth2Grant.refreshToken);
    expect(parsed.oauthRefreshToken, 'refresh-1');
  });

  test('a request without a URL imports best-effort with a warning', () {
    final result = importPostmanCollection('''
      {"info":{"name":"Bad"},"item":[
        {"name":"ok","request":{"method":"GET","url":"https://api.test"}},
        {"name":"broken","request":{"method":"POST","url":12345}},
        {"name":"also ok","request":{"method":"POST","url":"https://api.test/x"}}
      ]}
    ''');
    expect(result.collection.requests.length, 3);
    expect(result.collection.requests.elementAt(1).spec.url, isEmpty);
    expect(result.warnings.join('\n'), contains('no URL'));
  });

  test('rejects a document that is not a collection', () {
    expect(
      () => importPostmanCollection('{"hello":"world"}'),
      throwsFormatException,
    );
    expect(() => importPostmanCollection('{'), throwsFormatException);
  });

  test('export file name is filesystem safe', () {
    expect(
      apiPostmanFileName('Payments / v2!'),
      'htk-payments-v2.postman.json',
    );
    expect(apiPostmanFileName('***'), 'htk-collection.postman.json');
  });

  group('Postman test scripts', () {
    ApiRequest importOne(List<String> script) {
      final result = importPostmanCollection(
        jsonEncode({
          'info': {'name': 'Tests'},
          'item': [
            {
              'name': 'Login',
              'request': {'method': 'GET', 'url': 'https://api.test/login'},
              'event': [
                {
                  'listen': 'test',
                  'script': {'exec': script},
                },
              ],
            },
          ],
        }),
      );
      expect(result.warnings, isEmpty);
      return result.collection.requests.single;
    }

    test('maps common pm.* assertions to declarative tests', () {
      final request = importOne([
        'pm.test("status", function () {',
        '  pm.response.to.have.status(200);',
        '});',
        'pm.expect(pm.response.code).to.eql(201);',
        'pm.expect(pm.response.responseTime).to.be.below(500);',
        'pm.expect(pm.response.headers.get("X-Trace")).to.eql("abc-123");',
        'pm.expect(pm.response.headers.get("Content-Type")).to.include("json");',
        'pm.expect(pm.response.json().data.items[0].id).to.eql(42);',
        'pm.expect(pm.response.json()["user name"]).to.equal("Ada");',
        'pm.expect(pm.response.text()).to.include("welcome");',
        'pm.response.to.be.success;',
      ]);
      final tests = request.tests;
      expect(tests, hasLength(9));
      expect(tests[0].type, ApiAssertionType.status);
      expect(tests[0].operator, ApiAssertionOperator.equals);
      expect(tests[0].expected, '200');
      expect(tests[1].expected, '201');
      expect(tests[2].type, ApiAssertionType.duration);
      expect(tests[2].operator, ApiAssertionOperator.lessThan);
      expect(tests[2].expected, '500');
      expect(tests[3].type, ApiAssertionType.header);
      expect(tests[3].target, 'X-Trace');
      expect(tests[3].operator, ApiAssertionOperator.equals);
      expect(tests[3].expected, 'abc-123');
      expect(tests[4].operator, ApiAssertionOperator.contains);
      expect(tests[5].type, ApiAssertionType.body);
      expect(tests[5].target, 'data.items[0].id');
      expect(tests[5].operator, ApiAssertionOperator.jsonPathEquals);
      expect(tests[5].expected, '42');
      expect(tests[6].target, '["user name"]');
      expect(tests[6].expected, '"Ada"');
      expect(tests[7].operator, ApiAssertionOperator.contains);
      expect(tests[7].expected, 'welcome');
      expect(tests[8].operator, ApiAssertionOperator.inRange);
      expect(tests[8].target, '2xx');
    });

    test('unmapped and negated scripts warn without echoing code', () {
      final result = importPostmanCollection(
        jsonEncode({
          'info': {'name': 'Tests'},
          'item': [
            {
              'name': 'Login',
              'request': {'method': 'GET', 'url': 'https://api.test/login'},
              'event': [
                {
                  'listen': 'test',
                  'script': {
                    'exec': [
                      'pm.expect(pm.response.json().token).to.be.a("string");',
                      'pm.expect(pm.response.code).to.not.eql(500);',
                      'const secret = "hunter2";',
                    ],
                  },
                },
              ],
            },
          ],
        }),
      );
      final request = result.collection.requests.single;
      expect(request.tests, isEmpty);
      final warning = result.warnings.join('\n');
      expect(warning, contains('not supported'));
      expect(warning, isNot(contains('hunter2')));
    });

    test('escaped JS string literals are decoded safely', () {
      final request = importOne([
        r'pm.expect(pm.response.headers.get("X-Quote")).to.eql("a\"b\nc");',
        r"pm.expect(pm.response.text()).to.include('it\'s ok');",
        r'pm.expect(pm.response.json().name).to.eql("line\n\u00e9");',
        r'pm.expect(pm.response.headers.get("X-Hex")).to.eql("\x41");',
      ]);
      expect(request.tests, hasLength(4));
      expect(request.tests[0].expected, 'a"b\nc');
      expect(request.tests[1].expected, "it's ok");
      expect(request.tests[2].expected, '"line\\né"');
      expect(request.tests[3].expected, 'A');
    });

    test('export warns that declarative tests are omitted', () {
      final warnings = <String>[];
      encodePostmanCollection(
        ApiCollection(
          name: 'Tests',
          items: [
            ApiRequest(name: 'Login', tests: [buildStatusAssertion(200)]),
          ],
        ),
        warnings: warnings,
      );
      expect(warnings.join('\n'), contains('declarative tests'));
    });
  });

  test('round-trips team comments through a Postman export', () {
    final createdAt = DateTime.utc(2026, 12, 4, 9, 15);
    final collection = ApiCollection(
      name: 'Shared',
      items: [
        ApiRequest(
          name: 'Retry',
          spec: ApiRequestSpec(url: 'https://api.test/v1/retry'),
          comments: [
            ApiComment(
              id: 'cmt_export',
              author: 'Ada',
              text: 'Keep the retry budget note.',
              createdAt: createdAt,
            ),
          ],
        ),
      ],
    );

    final encoded = encodePostmanCollection(collection);
    final document = jsonDecode(encoded) as Map<String, dynamic>;
    final item = (document['item'] as List).single as Map;
    expect(item['description'], contains('Team comments'));
    expect(item['description'], contains('Keep the retry budget note.'));
    final exportedComments = item['_htk_comments'] as List;
    expect(exportedComments.single['author'], 'Ada');
    expect(exportedComments.single['created_at'], createdAt.toIso8601String());

    final reimported = importPostmanCollection(encoded).collection;
    final comments = reimported.requests.single.comments;
    expect(comments.single.id, 'cmt_export');
    expect(comments.single.author, 'Ada');
    expect(comments.single.text, 'Keep the retry budget note.');
    expect(comments.single.createdAt.toUtc(), createdAt);
  });

  test('a Postman document without comment extensions still imports', () {
    final result = importPostmanCollection(
      jsonEncode({
        'info': {'name': 'No comments'},
        'item': [
          {
            'name': 'Ping',
            'request': {'method': 'GET', 'url': 'https://api.test/ping'},
          },
        ],
      }),
    );
    expect(result.collection.requests.single.comments, isEmpty);
  });
}
