import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/postman_environment.dart';

void main() {
  test('imports values, defaults, disabled rows and secret flags', () {
    final result = importPostmanEnvironment('''
{
  "id": "env_postman",
  "name": "Staging",
  "values": [
    {"key": "baseUrl", "value": "https://staging.test", "type": "default"},
    {"key": "token", "value": "plaintext-should-not-remain", "type": "secret"},
    {"key": "off", "value": "x", "enabled": false}
  ]
}
''');
    final environment = result.environment;
    expect(environment.id, 'env_postman');
    expect(environment.name, 'Staging');
    expect(environment.variables.length, 3);
    expect(environment.variables[0].value, 'https://staging.test');
    expect(environment.variables[1].secret, isTrue);
    // The parser keeps the value transiently so the controller can write it
    // to the Keychain; JSON export/import never persists it.
    expect(environment.variables[1].value, 'plaintext-should-not-remain');
    expect(environment.variables[2].enabled, isFalse);
    expect(result.warnings, isEmpty);
  });

  test('accepts raw list and variable key forms', () {
    final fromList = importPostmanEnvironment(
      '[{"key": "a", "value": "1"}]',
      fallbackName: 'Fallback',
    );
    expect(fromList.environment.name, 'Fallback');
    expect(fromList.environment.variables.single.key, 'a');

    final fromVariable = importPostmanEnvironment(
      '{"name": "V", "variable": [{"key": "b", "value": "2"}]}',
    );
    expect(fromVariable.environment.variables.single.value, '2');
  });

  test('rejects documents without values', () {
    expect(
      () => importPostmanEnvironment('{"name": "No values"}'),
      throwsFormatException,
    );
    expect(() => importPostmanEnvironment('not json'), throwsFormatException);
  });

  test('export always omits secret values but keeps the flag', () {
    final environment = ApiEnvironment(
      id: 'env_1',
      name: 'Local',
      variables: [
        ApiVariable(key: 'baseUrl', value: 'https://api.test'),
        ApiVariable(key: 'token', value: 's3cret', secret: true),
      ],
    );
    final document = exportPostmanEnvironment(environment);
    final values = (document['values'] as List).cast<Map>();
    expect(values.first['value'], 'https://api.test');
    expect(values.last['value'], '');
    expect(values.last['type'], 'secret');
    final encoded = encodePostmanEnvironment(environment);
    expect(encoded, isNot(contains('s3cret')));
    expect(
      (jsonDecode(encoded) as Map)['_postman_variable_scope'],
      'environment',
    );
  });

  test('export/import round-trips names, keys and secret flags', () {
    final original = ApiEnvironment(
      name: 'Round trip',
      variables: [
        ApiVariable(key: 'a', value: '1'),
        ApiVariable(key: 'b', secret: true),
      ],
    );
    final imported = importPostmanEnvironment(
      encodePostmanEnvironment(original),
    ).environment;
    expect(imported.name, 'Round trip');
    expect(imported.variables.map((v) => v.key), ['a', 'b']);
    expect(imported.variables.last.secret, isTrue);
    expect(imported.variables.first.value, '1');
  });

  test('globals export uses the globals scope and redacts secrets', () {
    final document = exportPostmanGlobals(
      ApiGlobals(
        variables: [
          ApiVariable(key: 'g', value: 'v'),
          ApiVariable(key: 's', value: 'hidden', secret: true),
        ],
      ),
    );
    expect(document['_postman_variable_scope'], 'globals');
    final values = (document['values'] as List).cast<Map>();
    expect(values.last['value'], '');
  });
}
