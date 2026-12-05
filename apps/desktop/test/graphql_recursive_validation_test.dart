import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/findings.dart';
import 'package:htk_desktop/src/graphql/recursive_validation.dart';
import 'package:htk_desktop/src/graphql/schema.dart';
import 'package:htk_desktop/src/graphql/selection.dart';

GraphqlField _f(String name, String type) =>
    GraphqlField(name: name, type: type, parent: '');

GraphqlType _object(String name, List<GraphqlField> fields) =>
    GraphqlType(name: name, kind: 'OBJECT', fields: fields);

GraphqlSchema _schema() => GraphqlSchema(
  queryType: 'Query',
  mutationType: 'Mutation',
  subscriptionType: 'Subscription',
  types: {
    'Query': _object('Query', [
      _f('viewer', 'User'),
      _f('user', 'User!'),
      _f('items', '[Item!]!'),
      _f('matrix', '[[Int!]!]'),
      _f('tags', '[String!]'),
    ]),
    'Mutation': _object('Mutation', [_f('updateViewer', 'User!')]),
    'Subscription': _object('Subscription', []),
    'User': _object('User', [
      _f('id', 'ID!'),
      _f('name', 'String!'),
      _f('age', 'Int'),
      _f('active', 'Boolean'),
      _f('role', 'Role'),
      _f('friends', '[User!]!'),
      _f('company', 'Company'),
      _f('createdAt', 'DateTime'),
    ]),
    'Item': _object('Item', [_f('id', 'ID!'), _f('label', 'String')]),
    'Company': _object('Company', [
      _f('name', 'String!'),
      _f('employees', '[User!]!'),
    ]),
    'Role': const GraphqlType(
      name: 'Role',
      kind: 'ENUM',
      enumValues: ['ADMIN', 'USER'],
    ),
    'DateTime': const GraphqlType(name: 'DateTime', kind: 'SCALAR'),
    'String': const GraphqlType(name: 'String', kind: 'SCALAR'),
    'ID': const GraphqlType(name: 'ID', kind: 'SCALAR'),
    'Int': const GraphqlType(name: 'Int', kind: 'SCALAR'),
    'Float': const GraphqlType(name: 'Float', kind: 'SCALAR'),
    'Boolean': const GraphqlType(name: 'Boolean', kind: 'SCALAR'),
  },
);

GraphqlDeepValidation _validate(
  String query,
  Object? data, {
  int maxDepth = 32,
  int maxFieldVisits = 2000,
  int maxFindings = 100,
}) {
  final document = parseGraphqlSelection(query);
  expect(document.canValidate, isTrue, reason: document.error);
  return validateGraphqlResponseData(
    schema: _schema(),
    operation: document.operation!,
    fragments: document.fragments,
    data: data,
    maxDepth: maxDepth,
    maxFieldVisits: maxFieldVisits,
    maxFindings: maxFindings,
  );
}

GraphqlResponseFinding _finding(GraphqlDeepValidation result, String code) =>
    result.findings.singleWhere((finding) => finding.code == code);

void main() {
  test('accepts nested objects, lists and aliases', () {
    final result = _validate(
      '''
      query Viewer {
        me: viewer {
          id
          name
          role
          friends { id name }
          company { name employees { id } }
        }
        items { id label }
      }
      ''',
      {
        'me': {
          'id': '1',
          'name': 'Ada',
          'role': 'ADMIN',
          'friends': [
            {'id': '2', 'name': 'Grace'},
          ],
          'company': {
            'name': 'HTK',
            'employees': [
              {'id': '3'},
            ],
          },
        },
        'items': [
          {'id': 'a', 'label': 'first'},
        ],
      },
    );

    expect(result.findings, isEmpty);
    expect(result.truncated, isFalse);
  });

  test('flags unknown fields on object types', () {
    final result = _validate('query { viewer { id nickname } }', {
      'viewer': {'id': '1', 'nickname': 'Ada'},
    });

    final finding = _finding(result, 'unknown_field');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(finding.message, contains("'nickname'"));
    expect(finding.message, contains("'User'"));
    expect(finding.path, 'data.viewer.nickname');
  });

  test('flags null values for non-null fields and missing fields', () {
    final result = _validate('query { viewer { id name age } }', {
      'viewer': {'id': null},
    });

    final nullFinding = _finding(result, 'null_value');
    expect(nullFinding.severity, GraphqlResponseSeverity.error);
    expect(nullFinding.message, contains('ID!'));
    expect(nullFinding.path, 'data.viewer.id');

    final missing = result.findings
        .where((finding) => finding.code == 'missing_field')
        .toList();
    expect(missing.map((finding) => finding.path), [
      'data.viewer.name',
      'data.viewer.age',
    ]);
    expect(missing.first.severity, GraphqlResponseSeverity.error);
    expect(missing.last.severity, GraphqlResponseSeverity.warning);
  });

  test('flags object and list shape mismatches', () {
    final object = _validate('query { viewer { id } }', {
      'viewer': 'not an object',
    });
    final objectFinding = _finding(object, 'object_shape');
    expect(objectFinding.message, contains('User'));
    expect(objectFinding.path, 'data.viewer');

    final list = _validate('query { items { id } }', {
      'items': {'id': '1'},
    });
    final listFinding = _finding(list, 'list_shape');
    expect(listFinding.message, contains('[Item!]!'));
    expect(listFinding.path, 'data.items');
  });

  test('flags null list items when the item type is non-null', () {
    final result = _validate('query { items { id } }', {
      'items': [
        null,
        {'id': '1'},
      ],
    });

    final finding = _finding(result, 'null_list_item');
    expect(finding.severity, GraphqlResponseSeverity.error);
    expect(finding.message, contains('Item!'));
    expect(finding.path, 'data.items[0]');
  });

  test('checks nested lists, scalar shapes and enums', () {
    final nested = _validate('query { matrix }', {
      'matrix': [
        [1, 2],
        [3],
      ],
    });
    expect(nested.findings, isEmpty);

    final badNested = _validate('query { matrix }', {
      'matrix': [
        [1, null],
      ],
    });
    expect(_finding(badNested, 'null_list_item').path, 'data.matrix[0][1]');

    final scalars = _validate('query { viewer { id age active role } }', {
      'viewer': {'id': 7, 'age': 'old', 'active': 'yes', 'role': 'ROOT'},
    });
    final scalarFindings = scalars.findings
        .where((finding) => finding.code == 'scalar_shape')
        .toList();
    expect(scalarFindings.map((finding) => finding.path), [
      'data.viewer.id',
      'data.viewer.age',
      'data.viewer.active',
    ]);
    final enumFinding = _finding(scalars, 'enum_value');
    expect(enumFinding.message, contains('Role'));
    expect(enumFinding.message, contains('ADMIN, USER'));
    expect(enumFinding.path, 'data.viewer.role');
  });

  test('treats custom scalars as any', () {
    final result = _validate('query { viewer { createdAt } }', {
      'viewer': {
        'createdAt': {'unexpected': true},
      },
    });

    expect(result.findings, isEmpty);
  });

  test('maps aliases to schema fields and response paths', () {
    final document = parseGraphqlSelection(
      'query { me: viewer { key: id missing: nickname } }',
    );
    final result = validateGraphqlResponseData(
      schema: _schema(),
      operation: document.operation!,
      data: {
        'me': {'key': null},
      },
    );

    expect(_finding(result, 'null_value').path, 'data.me.key');
    final unknown = _finding(result, 'unknown_field');
    expect(unknown.message, contains("'nickname'"));
    expect(unknown.path, 'data.me.missing');
  });

  test('applies matching fragments and skips other type conditions', () {
    final result = _validate(
      '''
      query Viewer {
        viewer {
          id
          ...UserFields
          ... on Company { employees { id } }
        }
      }
      fragment UserFields on User { name role friends { id } }
      ''',
      {
        'viewer': {
          'id': '1',
          'name': 'Ada',
          'role': 'USER',
          'friends': [
            {'id': '2'},
          ],
        },
      },
    );

    expect(result.findings, isEmpty);
  });

  test('reports unknown fields selected through fragments', () {
    final result = _validate(
      '''
      query Viewer {
        viewer { id ...UserFields }
      }
      fragment UserFields on User { nickname }
      ''',
      {
        'viewer': {'id': '1', 'nickname': 'Ada'},
      },
    );

    final finding = _finding(result, 'unknown_field');
    expect(finding.path, 'data.viewer.nickname');
  });

  test('stops at the configured depth and field limits', () {
    final depth = _validate('query { viewer { friends { friends { id } } } }', {
      'viewer': {
        'friends': [
          {
            'friends': [
              {'id': '1'},
            ],
          },
        ],
      },
    }, maxDepth: 1);
    expect(depth.truncated, isTrue);
    expect(
      _finding(depth, 'deep_validation_truncated').severity,
      GraphqlResponseSeverity.warning,
    );

    final fields = _validate('query { items { id } }', {
      'items': [
        for (var index = 0; index < 6; index++) {'id': '$index'},
      ],
    }, maxFieldVisits: 2);
    expect(fields.truncated, isTrue);
    expect(
      _finding(fields, 'deep_validation_truncated').message,
      contains('field limit'),
    );
  });

  test('stops at the configured finding limit', () {
    final result = _validate('query { viewer { a b c d } }', {
      'viewer': {'a': 1, 'b': 2, 'c': 3, 'd': 4},
    }, maxFindings: 2);

    expect(result.truncated, isTrue);
    expect(
      result.findings.where((finding) => finding.code == 'unknown_field'),
      hasLength(2),
    );
    expect(
      _finding(result, 'deep_validation_truncated').message,
      contains('finding limit'),
    );
  });

  test('warns when the schema has no matching root type', () {
    final schema = GraphqlSchema(
      queryType: 'Query',
      mutationType: '',
      subscriptionType: '',
      types: {'Query': const GraphqlType(name: 'Query', kind: 'OBJECT')},
    );
    final document = parseGraphqlSelection('mutation { updateViewer { id } }');
    final result = validateGraphqlResponseData(
      schema: schema,
      operation: document.operation!,
      data: {
        'updateViewer': {'id': '1'},
      },
    );

    final finding = _finding(result, 'deep_validation_skipped');
    expect(finding.message, contains('mutation root type'));
    expect(finding.severity, GraphqlResponseSeverity.warning);
  });
}
