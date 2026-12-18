import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/response_validation.dart';
import 'package:htk_desktop/src/graphql/schema.dart';

GraphqlResponseValidation _validate(
  Object? body, {
  int status = 200,
  GraphqlSchema? schema,
  String? query,
  String? operationName,
}) => validateGraphqlResponse(
  status: status,
  body: body is String
      ? Uint8List.fromList(utf8.encode(body))
      : Uint8List.fromList(utf8.encode(jsonEncode(body))),
  schema: schema,
  query: query,
  operationName: operationName,
);

GraphqlResponseFinding _finding(
  GraphqlResponseValidation validation,
  String code,
) => validation.findings.singleWhere((finding) => finding.code == code);

GraphqlSchema _schema({String rootKind = 'OBJECT'}) => GraphqlSchema(
  queryType: 'Query',
  mutationType: 'Mutation',
  subscriptionType: 'Subscription',
  types: {
    'Query': GraphqlType(
      name: 'Query',
      kind: rootKind,
      fields: const [
        GraphqlField(name: 'viewer', type: 'User', parent: 'Query'),
        GraphqlField(name: 'items', type: '[User!]!', parent: 'Query'),
      ],
    ),
    'Mutation': const GraphqlType(
      name: 'Mutation',
      kind: 'OBJECT',
      fields: [
        GraphqlField(name: 'updateViewer', type: 'User!', parent: 'Mutation'),
      ],
    ),
    'Subscription': const GraphqlType(name: 'Subscription', kind: 'OBJECT'),
    'User': const GraphqlType(
      name: 'User',
      kind: 'OBJECT',
      fields: [
        GraphqlField(name: 'id', type: 'ID!', parent: 'User'),
        GraphqlField(name: 'name', type: 'String', parent: 'User'),
      ],
    ),
    'ID': const GraphqlType(name: 'ID', kind: 'SCALAR'),
    'String': const GraphqlType(name: 'String', kind: 'SCALAR'),
  },
);

void main() {
  test('flags a non-2xx HTTP status', () {
    final validation = _validate({'data': <String, Object?>{}}, status: 502);

    final finding = _finding(validation, 'http_status');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(finding.message, contains('502'));
    expect(validation.severity, GraphqlResponseSeverity.error);
  });

  test('flags a non-JSON body', () {
    final validation = _validate('<html>bad gateway</html>');

    final finding = _finding(validation, 'invalid_json');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(validation.label, 'Fail');
  });

  test('flags JSON that is not an object', () {
    final validation = _validate([
      {'data': <String, Object?>{}},
    ]);

    final finding = _finding(validation, 'not_object');
    expect(finding.severity, GraphqlResponseSeverity.error);
  });

  test('flags a response missing both data and errors', () {
    final validation = _validate(<String, Object?>{});

    final finding = _finding(validation, 'missing_data_and_errors');
    expect(finding.severity, GraphqlResponseSeverity.error);
  });

  test('reports messages and paths from a non-empty errors array', () {
    final validation = _validate({
      'errors': [
        {
          'message': 'Viewer not found',
          'path': ['viewer', 'id'],
        },
      ],
    });

    final finding = _finding(validation, 'graphql_errors');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(finding.message, contains('1 error'));
    expect(finding.details, ['Viewer not found (path: viewer.id)']);
  });

  test('flags data null with errors', () {
    final validation = _validate({
      'data': null,
      'errors': [
        {'message': 'Not authorized'},
      ],
    });

    final finding = _finding(validation, 'null_data_with_errors');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(finding.details, ['Not authorized']);
  });

  test('treats data plus errors as a partial-success warning', () {
    final validation = _validate({
      'data': {
        'viewer': {'id': '1'},
      },
      'errors': [
        {
          'message': 'Avatar unavailable',
          'path': ['viewer', 'avatar'],
        },
      ],
    });

    final finding = _finding(validation, 'partial_success');
    expect(finding.severity, GraphqlResponseSeverity.warning);
    expect(validation.severity, GraphqlResponseSeverity.warning);
    expect(validation.label, 'Warning');
    expect(finding.details, ['Avatar unavailable (path: viewer.avatar)']);
  });

  test('accepts a valid data envelope', () {
    final validation = _validate({
      'data': {
        'viewer': {'id': '1'},
      },
    });

    expect(validation.findings, isEmpty);
    expect(validation.severity, GraphqlResponseSeverity.pass);
    expect(validation.label, 'Pass');
    expect(validation.summary, 'Response envelope is valid.');
  });

  test('flags null data without errors', () {
    final validation = _validate({'data': null});

    final finding = _finding(validation, 'null_data');
    expect(finding.severity, GraphqlResponseSeverity.error);
  });

  test('flags an errors field that is not an array', () {
    final validation = _validate({
      'data': {'viewer': null},
      'errors': 'nope',
    });

    final finding = _finding(validation, 'invalid_errors');
    expect(finding.severity, GraphqlResponseSeverity.error);
  });

  test('flags data that is not an object for an object root', () {
    final validation = _validate(
      {
        'data': [1, 2, 3],
      },
      schema: _schema(),
      query: 'query Viewer { viewer { id } }',
    );

    final finding = _finding(validation, 'object_shape');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(finding.message, contains('object'));
    expect(finding.path, 'data');
    expect(validation.severity, GraphqlResponseSeverity.error);
  });

  test('flags nested response shape mismatches recursively', () {
    final validation = _validate(
      {
        'data': {'viewer': 'not an object'},
      },
      schema: _schema(),
      query: 'query Viewer { viewer { id } }',
    );

    final finding = _finding(validation, 'object_shape');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(finding.message, contains('User'));
    expect(finding.path, 'data.viewer');
  });

  test('accepts root data matching the schema kind', () {
    final validation = _validate(
      {
        'data': {
          'viewer': {'id': '1'},
        },
      },
      schema: _schema(),
      query: 'query Viewer { viewer { id } }',
    );

    expect(validation.findings, isEmpty);
  });

  test('adds deep field findings when the schema and query are available', () {
    final validation = _validate(
      {
        'data': {
          'viewer': {'id': null, 'nickname': 'Ada'},
        },
      },
      schema: _schema(),
      query: 'query Viewer { viewer { id nickname } }',
    );

    final nullFinding = _finding(validation, 'null_value');
    expect(nullFinding.path, 'data.viewer.id');
    expect(nullFinding.severity, GraphqlResponseSeverity.error);

    final unknown = _finding(validation, 'unknown_field');
    expect(unknown.path, 'data.viewer.nickname');
  });

  test('notes when deep validation cannot parse the document', () {
    final validation = _validate(
      {
        'data': {
          'viewer': {'id': '1'},
        },
      },
      schema: _schema(),
      query: 'query Viewer { viewer {',
    );

    final finding = _finding(validation, 'deep_validation_skipped');
    expect(finding.severity, GraphqlResponseSeverity.warning);
    expect(finding.message, contains('Deep validation skipped'));
  });

  test('skips deep validation for ambiguous multi-operation documents', () {
    final validation = _validate(
      {
        'data': [1, 2, 3],
      },
      schema: _schema(),
      query:
          'query A { viewer { id } }\n'
          'mutation B { updateViewer { id } }',
    );

    final finding = _finding(validation, 'deep_validation_skipped');
    expect(finding.severity, GraphqlResponseSeverity.warning);
    expect(finding.message, contains('2 operations'));
    expect(
      validation.findings.where((finding) => finding.code == 'root_shape'),
      isEmpty,
    );
  });

  test('deep validates a selected operation in a multi-operation document', () {
    final validation = _validate(
      {
        'data': {
          'updateViewer': {'id': '1', 'nickname': 'Ada'},
        },
      },
      schema: _schema(),
      query:
          'query A { viewer { id } }\n'
          'mutation B { updateViewer { id nickname } }',
      operationName: 'B',
    );

    expect(
      validation.findings.where((f) => f.code == 'deep_validation_skipped'),
      isEmpty,
    );
    final unknown = _finding(validation, 'unknown_field');
    expect(unknown.path, 'data.updateViewer.nickname');
    expect(unknown.message, contains('nickname'));
  });

  test('reports a missing operation when operationName does not match', () {
    final validation = _validate(
      {
        'data': {
          'viewer': {'id': '1'},
        },
      },
      schema: _schema(),
      query: 'query A { viewer { id } }',
      operationName: 'Missing',
    );

    final finding = _finding(validation, 'deep_validation_skipped');
    expect(finding.message, contains('Missing'));
    expect(finding.message, contains('A'));
  });
}
