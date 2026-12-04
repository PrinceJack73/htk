import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/insomnia_import.dart';

const _fixture = '''
{
  "_type": "export",
  "__export_format": 4,
  "__export_source": "insomnia.desktop.app:v2023.5.8",
  "resources": [
    {
      "_id": "wrk_1",
      "_type": "workspace",
      "name": "Insomnia API",
      "scope": "collection"
    },
    {
      "_id": "env_1",
      "_type": "environment",
      "parentId": "wrk_1",
      "name": "Base Environment",
      "data": {
        "base_url": "https://api.test",
        "api_key": "super-secret",
        "region": "eu"
      }
    },
    {
      "_id": "env_2",
      "_type": "environment",
      "parentId": "env_1",
      "name": "Staging",
      "data": {"base_url": "https://staging.test"}
    },
    {
      "_id": "fld_1",
      "_type": "request_group",
      "parentId": "wrk_1",
      "name": "Users",
      "metaSortKey": 1
    },
    {
      "_id": "req_1",
      "_type": "request",
      "parentId": "fld_1",
      "name": "List users",
      "method": "GET",
      "url": "{{ _.base_url }}/v1/users?page=2",
      "parameters": [
        {"name": "limit", "value": "10"},
        {"name": "off", "value": "1", "disabled": true}
      ],
      "headers": [
        {"name": "Accept", "value": "application/json"},
        {"name": "X-Off", "value": "1", "disabled": true}
      ],
      "authentication": {"type": "bearer", "token": "{{ _.api_key }}"},
      "setting": {
        "followRedirects": false,
        "maxRedirects": 2,
        "timeout": 12000,
        "validateCertificate": false,
        "disableCookies": true,
        "httpVersion": "HTTP/2"
      }
    },
    {
      "_id": "req_2",
      "_type": "request",
      "parentId": "wrk_1",
      "name": "Create user",
      "method": "POST",
      "url": "https://api.test/v1/users",
      "headers": [],
      "body": {
        "mimeType": "application/json",
        "text": "{\\"name\\":\\"Ada\\"}"
      },
      "authentication": {
        "type": "basic",
        "username": "user",
        "password": "pass"
      }
    },
    {
      "_id": "req_3",
      "_type": "request",
      "parentId": "wrk_1",
      "name": "Form",
      "method": "POST",
      "url": "https://api.test/form",
      "body": {
        "mimeType": "application/x-www-form-urlencoded",
        "params": [
          {"name": "a", "value": "1"},
          {"name": "b", "value": "two words"}
        ]
      }
    },
    {
      "_id": "req_4",
      "_type": "request",
      "parentId": "wrk_1",
      "name": "Upload",
      "method": "POST",
      "url": "https://api.test/upload",
      "body": {
        "mimeType": "multipart/form-data",
        "params": [
          {"name": "field", "value": "v", "type": "text"},
          {"name": "file", "type": "file", "fileName": "/tmp/a.txt"}
        ]
      }
    },
    {
      "_id": "req_5",
      "_type": "request",
      "parentId": "wrk_1",
      "name": "Graph",
      "method": "POST",
      "url": "https://api.test/graphql",
      "body": {
        "mimeType": "application/graphql",
        "text": "query Viewer { viewer { id } }",
        "graphqlVariables": {"id": 1}
      }
    },
    {
      "_id": "req_6",
      "_type": "request",
      "parentId": "wrk_1",
      "name": "Keyed",
      "method": "GET",
      "url": "https://api.test/keyed",
      "authentication": {
        "type": "apikey",
        "key": "X-Api-Key",
        "value": "abc",
        "in": "query"
      }
    },
    {
      "_id": "cookie_1",
      "_type": "cookie_jar",
      "name": "Jar"
    }
  ]
}
''';

void main() {
  test('imports workspace, folders, requests, bodies, auth and variables', () {
    final result = importInsomniaExport(_fixture);
    final collection = result.collection;
    expect(collection.name, 'Insomnia API');
    expect(collection.variables.map((v) => v.key), [
      'base_url',
      'api_key',
      'region',
    ]);
    // Sub-environments are alternatives, so only the base environment is used.
    expect(collection.variables.first.value, 'https://api.test');
    expect(collection.variables[1].value, isEmpty);
    expect(
      result.warnings.join('\n'),
      contains('Omitted the value of secret-like environment variable'),
    );
    expect(result.warnings.join('\n'), contains('cookie_jar'));

    expect(collection.items.first, isA<ApiFolder>());
    expect(collection.items.first.name, 'Users');
    expect(collection.requests.length, 6);

    final list = collection.requests.first;
    expect(list.name, 'List users');
    expect(list.spec.url, '{{base_url}}/v1/users');
    expect(list.params.map((p) => p.key), ['page', 'limit', 'off']);
    expect(list.params.last.enabled, isFalse);
    expect(list.spec.headers.length, 2);
    expect(list.spec.headers.last.enabled, isFalse);
    expect(list.auth.type, ApiAuthType.bearer);
    expect(list.auth.token, '{{api_key}}');
    expect(list.spec.settings.followRedirects, isFalse);
    expect(list.spec.settings.maxRedirects, 2);
    expect(list.spec.settings.timeoutMs, 12000);
    expect(list.spec.settings.verifyTls, isFalse);
    expect(list.spec.settings.cookies, isFalse);
    expect(list.spec.settings.httpVersion, 'h2');

    final create = collection.requests.elementAt(1);
    expect(create.spec.body.mode, ApiBodyMode.json);
    expect(create.spec.body.text, '{"name":"Ada"}');
    expect(create.auth.type, ApiAuthType.basic);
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

    final graph = collection.requests.elementAt(4);
    expect(graph.spec.body.mode, ApiBodyMode.graphql);
    expect(graph.spec.body.text, 'query Viewer { viewer { id } }');
    expect(graph.spec.body.graphqlVariables, contains('"id": 1'));

    final keyed = collection.requests.elementAt(5);
    expect(keyed.auth.type, ApiAuthType.apiKey);
    expect(keyed.auth.apiKeyName, 'X-Api-Key');
    expect(keyed.auth.apiKeyValue, 'abc');
    expect(keyed.auth.apiKeyInHeader, isFalse);

    final roundTripped = ApiCollection.fromJsonString(
      collection.toJsonString(),
    );
    expect(roundTripped.requests.length, 6);
    expect(roundTripped.requests.first.params.last.enabled, isFalse);
  });

  test('tolerates missing fields, unknown resources and orphan requests', () {
    final result = importInsomniaExport(
      jsonEncode({
        'resources': [
          {'_id': 'wrk_1', '_type': 'workspace', 'name': 'Loose'},
          {
            '_id': 'req_1',
            '_type': 'request',
            'parentId': 'missing',
            'name': 'No URL',
            'method': 'POST',
            'authentication': {'type': 'ntlm'},
            'body': {'mimeType': 'application/pdf', 'text': ''},
          },
          {'_id': 'unknown_1', '_type': 'websocket_request', 'name': 'Socket'},
        ],
      }),
    );
    expect(result.collection.name, 'Loose');
    expect(result.collection.requests.single.name, 'No URL');
    expect(result.collection.requests.single.spec.url, isEmpty);
    expect(result.collection.requests.single.auth.type, ApiAuthType.none);
    final warnings = result.warnings.join('\n');
    expect(warnings, contains('no URL'));
    expect(warnings, contains('Unsupported Insomnia auth type "ntlm"'));
    expect(warnings, contains('websocket_request'));
    expect(warnings, contains('binary file body'));
  });

  test('rejects malformed documents without throwing on a bad item', () {
    expect(
      () => importInsomniaExport('{"resources":"not a list"}'),
      throwsFormatException,
    );
    expect(
      () => importInsomniaExport('{"_type":"export","resources":[]}'),
      throwsFormatException,
    );
    expect(
      () => importInsomniaExport('{"_type":"other","resources":[{}]}'),
      throwsFormatException,
    );
    expect(() => importInsomniaExport('not json'), throwsFormatException);
  });
}
