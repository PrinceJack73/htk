import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/operations.dart';
import 'package:htk_desktop/src/graphql/selection.dart';

void main() {
  test('returns no operations for empty or malformed documents', () {
    expect(parseGraphqlOperations(''), isEmpty);
    expect(parseGraphqlOperations('   # comment only'), isEmpty);
    expect(parseGraphqlOperations('query {'), isEmpty);
    expect(parseGraphqlOperations('query Name('), isEmpty);
    expect(parseGraphqlOperations('type Query { a: String }'), isEmpty);
    expect(parseGraphqlOperations('query { a: "unterminated }'), isEmpty);
  });

  test('lists operations in document order with labels', () {
    final operations = parseGraphqlOperations('''
      # leading comment
      fragment UserFields on User { id }

      mutation Update(\$id: ID! = "}") @live {
        update(id: \$id) {
          ...UserFields
          ... on User { name }
        }
      }

      query GetUser {
        user(arg: { text: "query Fake { x }" }) { id }
      }

      { ping }
      subscription OnEvent { event { id } }
    ''');

    expect(operations, hasLength(4));
    expect(operations[0].type, GraphqlOperationType.mutation);
    expect(operations[0].name, 'Update');
    expect(operations[0].index, 0);
    expect(operations[0].label, 'mutation Update');
    expect(operations[1].type, GraphqlOperationType.query);
    expect(operations[1].name, 'GetUser');
    expect(operations[1].index, 1);
    expect(operations[2].type, GraphqlOperationType.query);
    expect(operations[2].name, isNull);
    expect(operations[2].index, 2);
    expect(operations[2].label, 'query (anonymous)');
    expect(operations[3].type, GraphqlOperationType.subscription);
    expect(operations[3].name, 'OnEvent');
    expect(operations[3].index, 3);
  });

  test('handles shorthand after fragments and ignores nested braces', () {
    final operations = parseGraphqlOperations('''
      fragment F on Query { item { nested { id } } }
      {
        viewer { ...F }
      }
    ''');
    expect(operations, hasLength(1));
    expect(operations.single.type, GraphqlOperationType.query);
    expect(operations.single.name, isNull);
  });
}
