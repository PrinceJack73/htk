/// Postman Environment JSON import/export.
///
/// Postman environment documents are a named `values` list; `type: "secret"`
/// marks a value the user expects to be hidden. HTK imports the flag and keeps
/// the value out of the JSON file (the controller writes it to the Keychain),
/// and exports every secret with an empty value.
library;

import 'dart:convert';

import 'api_models.dart';

class PostmanEnvironmentImport {
  PostmanEnvironmentImport({required this.environment, List<String>? warnings})
    : warnings = warnings ?? [];

  final ApiEnvironment environment;
  final List<String> warnings;
}

/// Parse `{"name": ..., "values": [...]}` (or `variable` / raw list forms).
PostmanEnvironmentImport importPostmanEnvironment(
  String document, {
  String fallbackName = 'Imported environment',
}) {
  final warnings = <String>[];
  Object? decoded;
  try {
    decoded = jsonDecode(document);
  } catch (error) {
    throw FormatException('Postman environment is not valid JSON: $error');
  }
  Map<String, dynamic> root;
  List<dynamic> rawValues;
  if (decoded is List) {
    root = const {};
    rawValues = decoded;
  } else if (decoded is Map) {
    root = Map<String, dynamic>.from(decoded);
    final values = root['values'] ?? root['variable'];
    if (values is! List) {
      throw const FormatException(
        'Postman environment must contain a "values" array.',
      );
    }
    rawValues = values;
  } else {
    throw const FormatException('Postman environment must be a JSON object.');
  }

  final rawName = root['name'] ?? root['_postman_name'];
  final name = rawName is String ? rawName.trim() : '';
  final variables = <ApiVariable>[];
  for (final raw in rawValues) {
    if (raw is! Map) {
      warnings.add('Skipped a non-object environment value.');
      continue;
    }
    final row = Map<String, dynamic>.from(raw);
    final key = '${row['key'] ?? row['name'] ?? ''}'.trim();
    if (key.isEmpty) {
      warnings.add('Skipped an environment value without a key.');
      continue;
    }
    final type = '${row['type'] ?? ''}'.toLowerCase();
    final secret = type == 'secret' || row['secret'] == true;
    variables.add(
      ApiVariable(
        key: key,
        value: '${row['value'] ?? ''}',
        secret: secret,
        enabled: row['enabled'] is bool ? row['enabled'] as bool : true,
      ),
    );
  }
  final id = root['id'] is String && (root['id'] as String).isNotEmpty
      ? root['id'] as String
      : null;
  return PostmanEnvironmentImport(
    environment: ApiEnvironment(
      id: id,
      name: name.isEmpty ? fallbackName : name,
      variables: variables,
    ),
    warnings: warnings,
  );
}

/// Export an environment. Secret values are always empty, so an exported
/// document is safe to paste into a ticket or commit.
Map<String, dynamic> exportPostmanEnvironment(ApiEnvironment environment) => {
  'id': environment.id,
  'name': environment.name,
  'values': [
    for (final variable in environment.variables)
      {
        'key': variable.key,
        'value': variable.secret ? '' : variable.value,
        'type': variable.secret ? 'secret' : 'default',
        'enabled': variable.enabled,
      },
  ],
  '_postman_variable_scope': 'environment',
  '_postman_exported_using': 'HTK',
};

String encodePostmanEnvironment(ApiEnvironment environment) =>
    const JsonEncoder.withIndent('  ')
        .convert(exportPostmanEnvironment(environment));

Map<String, dynamic> exportPostmanGlobals(ApiGlobals globals) => {
  'name': 'Globals',
  'values': [
    for (final variable in globals.variables)
      {
        'key': variable.key,
        'value': variable.secret ? '' : variable.value,
        'type': variable.secret ? 'secret' : 'default',
        'enabled': variable.enabled,
      },
  ],
  '_postman_variable_scope': 'globals',
  '_postman_exported_using': 'HTK',
};
