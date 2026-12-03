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
}) => validateGraphqlResponse(
  status: status,
  body: body is String
      ? Uint8List.fromList(utf8.encode(body))
      : Uint8List.fromList(utf8.encode(jsonEncode(body))),
  schema: schema,
  query: query,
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
    'Query': GraphqlType(name: 'Query', kind: rootKind),
    'Mutation': GraphqlType(name: 'Mutation', kind: 'OBJECT'),
    'Subscription': GraphqlType(name: 'Subscription', kind: 'OBJECT'),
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

  test('warns when object-root data is not an object', () {
    final validation = _validate(
      {
        'data': [1, 2, 3],
      },
      schema: _schema(),
      query: 'query Viewer { viewer { id } }',
    );

    final finding = _finding(validation, 'root_shape');
    expect(finding.severity, GraphqlResponseSeverity.warning);
    expect(finding.message, contains('object'));
    expect(validation.severity, GraphqlResponseSeverity.warning);
  });

  test('warns when list-root data is not a list', () {
    final validation = _validate(
      {
        'data': {
          'items': [1, 2],
        },
      },
      schema: _schema(rootKind: 'LIST'),
      query: 'query Items { items }',
    );

    final finding = _finding(validation, 'root_shape');
    expect(finding.severity, GraphqlResponseSeverity.warning);
    expect(finding.message, contains('list'));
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

  test('skips root shape checks for ambiguous multi-operation documents', () {
    final validation = _validate(
      {
        'data': [1, 2, 3],
      },
      schema: _schema(),
      query:
          'query A { viewer { id } }\n'
          'mutation B { updateViewer { id } }',
    );

    expect(validation.findings, isEmpty);
  });
}
