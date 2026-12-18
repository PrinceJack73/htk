import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/import_detect.dart';

void main() {
  test('detects Postman collections', () {
    expect(
      detectApiImportFormat(
        jsonEncode({
          'info': {
            'name': 'Demo',
            'schema': 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
          },
          'item': [],
        }),
      ),
      ApiImportFormat.postman,
    );
  });

  test('detects OpenAPI JSON and YAML', () {
    expect(
      detectApiImportFormat('{"openapi":"3.1.0","paths":{}}'),
      ApiImportFormat.openapi,
    );
    expect(
      detectApiImportFormat('openapi: 3.0.3\npaths: {}'),
      ApiImportFormat.openapi,
    );
  });

  test('detects Insomnia v4 exports', () {
    expect(
      detectApiImportFormat(
        jsonEncode({
          '_type': 'export',
          'resources': [
            {'_id': 'req_1', '_type': 'request', 'name': 'Ping'},
          ],
        }),
      ),
      ApiImportFormat.insomnia,
    );
  });

  test('detects HAR 1.2 exports', () {
    expect(
      detectApiImportFormat(
        jsonEncode({
          'log': {
            'version': '1.2',
            'creator': {'name': 'DevTools', 'version': '1.0'},
            'entries': [
              {
                'request': {'method': 'GET', 'url': 'https://api.test/ping'},
              },
            ],
          },
        }),
      ),
      ApiImportFormat.har,
    );
  });

  test('detects .http documents', () {
    expect(
      detectApiImportFormat('### Ping\nGET https://api.test/ping\n'),
      ApiImportFormat.httpFile,
    );
  });

  test('detects cURL commands', () {
    expect(
      detectApiImportFormat('curl https://api.test/ping'),
      ApiImportFormat.curl,
    );
    expect(
      detectApiImportFormat(
        "curl -X POST https://api.test/payments \\\n"
        "  -H 'Content-Type: application/json' \\\n"
        "  -d '{\"amount\": 10}'",
      ),
      ApiImportFormat.curl,
    );
    expect(
      detectApiImportFormat('curl.exe -X GET https://api.test/ping'),
      ApiImportFormat.curl,
    );
  });

  test('detects Bruno .bru requests', () {
    expect(
      detectApiImportFormat('''
meta {
  name: Ping
  type: http
  seq: 1
}

get {
  url: https://api.test/ping
  body: none
  auth: none
}
'''),
      ApiImportFormat.bruno,
    );
  });

  test('detects Bruno OpenCollection YAML', () {
    expect(
      detectApiImportFormat('''
opencollection: 1.0.0
info:
  name: List pets
  type: http
http:
  method: GET
  url: https://api.test/pets
'''),
      ApiImportFormat.bruno,
    );
  });

  test('OpenAPI YAML wins over Bruno OpenCollection detection', () {
    expect(
      detectApiImportFormat('''
openapi: 3.0.3
info:
  title: Pets
  version: 1.0.0
paths: {}
'''),
      ApiImportFormat.openapi,
    );
  });

  test('does not confuse .http variables with Bruno blocks', () {
    const source = '''
@base = https://api.test

### Ping
GET {{base}}/ping
Accept: application/json
''';
    expect(detectApiImportFormat(source), ApiImportFormat.httpFile);
  });

  test('returns null for unknown or malformed input', () {
    expect(detectApiImportFormat('hello'), isNull);
    expect(detectApiImportFormat('{"not":"supported"}'), isNull);
    expect(detectApiImportFormat('{'), isNull);
    expect(detectApiImportFormat('name: Demo\nversion: 1'), isNull);
  });

  test('detects current and legacy Requestly exports before other formats', () {
    final current = jsonEncode({
      'meta': {'version': '1.1.0'},
      'records': [
        {
          'id': 'col_1',
          'name': 'Pets',
          'type': 'collection',
          'parentId': null,
          'deleted': false,
          'data': {},
        },
      ],
    });
    final numericVersion = jsonEncode({
      'meta': {'version': 1},
      'records': [
        {
          'id': 'col_1',
          'name': 'Pets',
          'type': 'collection',
          'parentId': null,
          'deleted': false,
          'data': {},
        },
      ],
    });
    final legacy = jsonEncode({
      'schema_version': '1.0.0',
      'records': [
        {'id': 'col_1', 'name': 'Pets', 'type': 'collection', 'data': {}},
      ],
    });
    expect(detectApiImportFormat(current), ApiImportFormat.requestly);
    expect(detectApiImportFormat(numericVersion), ApiImportFormat.requestly);
    expect(detectApiImportFormat(legacy), ApiImportFormat.requestly);
  });

  test('does not misclassify other JSON formats as Requestly', () {
    expect(
      detectApiImportFormat(
        jsonEncode({
          'meta': {'version': '1.1.0'},
          'info': {
            'name': 'Pets',
            'schema': 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
          },
          'item': [],
        }),
      ),
      ApiImportFormat.postman,
    );
    expect(
      detectApiImportFormat(
        jsonEncode({
          'meta': {'version': '2.0.0'},
          'records': [],
          'openapi': '3.1.0',
          'paths': {},
        }),
      ),
      ApiImportFormat.openapi,
    );
  });
}
