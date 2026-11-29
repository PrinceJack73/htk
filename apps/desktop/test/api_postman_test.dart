import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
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
}
