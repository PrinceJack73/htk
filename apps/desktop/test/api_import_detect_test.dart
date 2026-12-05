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

  test('detects .http documents', () {
    expect(
      detectApiImportFormat('### Ping\nGET https://api.test/ping\n'),
      ApiImportFormat.httpFile,
    );
  });

  test('returns null for unknown or malformed input', () {
    expect(detectApiImportFormat('hello'), isNull);
    expect(detectApiImportFormat('{"not":"supported"}'), isNull);
    expect(detectApiImportFormat('{'), isNull);
  });
}
