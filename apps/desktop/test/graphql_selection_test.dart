import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/selection.dart';

GraphqlSelectionDocument _parse(String source) => parseGraphqlSelection(source);

GraphqlFieldSelection _field(GraphqlSelectionNode node) =>
    node as GraphqlFieldSelection;

void main() {
  test('parses an operation, aliases and nested selections', () {
    final document = _parse('''
      query Viewer(\$id: ID = "7") {
        me: viewer(id: \$id) {
          id
          display: name
        }
      }
    ''');

    expect(document.error, isNull);
    final operation = document.operation!;
    expect(operation.type, GraphqlOperationType.query);
    expect(operation.name, 'Viewer');
    expect(operation.selections, hasLength(1));
    final viewer = _field(operation.selections.single);
    expect(viewer.name, 'viewer');
    expect(viewer.alias, 'me');
    expect(viewer.responseKey, 'me');
    expect(viewer.selections.map((node) => _field(node).responseKey), [
      'id',
      'display',
    ]);
  });

  test('handles query shorthand and comments', () {
    final document = _parse('''
      # leading comment
      {
        viewer { # inline comment
          id
        }
      }
    ''');

    expect(document.canValidate, isTrue);
    expect(document.operation!.name, isNull);
    expect(document.operation!.type, GraphqlOperationType.query);
  });

  test('parses inline and named fragments with type conditions', () {
    final document = _parse('''
      query Viewer {
        viewer {
          id
          ... on User {
            name
          }
          ...UserFields
        }
      }

      fragment UserFields on User {
        role
      }
    ''');

    expect(document.canValidate, isTrue);
    expect(document.fragments.keys, ['UserFields']);
    final viewer = _field(document.operation!.selections.single);
    expect(viewer.selections, hasLength(3));
    final inline = viewer.selections[1] as GraphqlInlineFragment;
    expect(inline.typeCondition, 'User');
    expect(_field(inline.selections.single).name, 'name');
    final spread = viewer.selections[2] as GraphqlFragmentSpread;
    expect(spread.name, 'UserFields');
    expect(
      document.fragments['UserFields']!.selections.map(
        (node) => _field(node).name,
      ),
      ['role'],
    );
  });

  test('ignores directives, arguments, variables and string literals', () {
    final document = _parse('''
      query Viewer(\$id: ID! = "a)b") @live {
        viewer(id: "a)b", filter: { not: "ignored" }) @include(if: \$id) {
          id
          ... on User @defer {
            name
          }
        }
      }
    ''');

    expect(document.canValidate, isTrue, reason: document.error);
    final viewer = _field(document.operation!.selections.single);
    expect(viewer.name, 'viewer');
    expect(_field(viewer.selections.first).name, 'id');
    final inline = viewer.selections.last as GraphqlInlineFragment;
    expect(inline.typeCondition, 'User');
    expect(_field(inline.selections.single).name, 'name');
  });

  test('reports multiple operations as not deterministically validatable', () {
    final document = _parse('''
      query A { viewer { id } }
      mutation B { updateViewer { id } }
    ''');

    expect(document.canValidate, isFalse);
    expect(document.operation, isNull);
    expect(document.error, contains('2 operations'));
    expect(document.error, contains('operationName'));
    expect(document.error, contains('A'));
    expect(document.error, contains('B'));
  });

  test('supports a single anonymous operation among fragments', () {
    final document = _parse('''
      fragment UserFields on User { id }
      mutation { updateViewer { ...UserFields } }
    ''');

    expect(document.canValidate, isTrue);
    expect(document.operation!.type, GraphqlOperationType.mutation);
    expect(document.operation!.name, isNull);
  });

  test('reports a missing operation', () {
    final document = _parse('fragment UserFields on User { id }');

    expect(document.canValidate, isFalse);
    expect(document.error, contains('does not contain an operation'));
  });

  test('reports unknown fragments', () {
    final document = _parse('query Viewer { viewer { ...Missing } }');

    expect(document.canValidate, isFalse);
    expect(document.error, contains("unknown fragment 'Missing'"));
  });

  test('handles cyclic fragment references without recursing forever', () {
    final document = _parse('''
      query Viewer { viewer { ...A } }
      fragment A on User { id ...B }
      fragment B on User { name ...A }
    ''');

    expect(document.canValidate, isTrue);
    expect(document.fragments.keys, containsAll(['A', 'B']));
  });

  test('reports malformed selections', () {
    final document = _parse('query Viewer { viewer { id }');

    expect(document.canValidate, isFalse);
    expect(document.error, isNotNull);
    expect(document.error, contains('closed'));
  });

  test('rejects unsupported document definitions', () {
    final document = _parse('type User { id: ID }');

    expect(document.canValidate, isFalse);
    expect(document.error, contains('Unsupported GraphQL document syntax'));
  });

  test('selects a named operation from a multi-operation document', () {
    final document = parseGraphqlSelection('''
      query A { viewer { id } }
      mutation B { updateViewer { id } }
      ''', operationName: 'B');

    expect(document.error, isNull);
    expect(document.canValidate, isTrue);
    expect(document.operation!.name, 'B');
    expect(document.operation!.type, GraphqlOperationType.mutation);
    final field = _field(document.operation!.selections.single);
    expect(field.name, 'updateViewer');
  });

  test('reports a missing selected operation with available names', () {
    final document = parseGraphqlSelection(
      'query A { a } mutation B { b }',
      operationName: 'Missing',
    );

    expect(document.canValidate, isFalse);
    expect(document.error, contains('Missing'));
    expect(document.error, contains('A'));
    expect(document.error, contains('B'));
    expect(document.error, contains('operationName'));
  });

  test('captures field argument names for validation', () {
    final document = parseGraphqlSelection('''
      query Viewer(\$id: ID!) {
        user(id: \$id, filter: { name: "a)b" }) { id }
      }
    ''');

    expect(document.canValidate, isTrue, reason: document.error);
    final user = _field(document.operation!.selections.single);
    expect(user.argumentNames, ['id', 'filter']);
  });
}
