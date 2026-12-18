import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/query_validation.dart';
import 'package:htk_desktop/src/graphql/schema.dart';

GraphqlSchema _schema() => GraphqlSchema(
  queryType: 'Query',
  mutationType: 'Mutation',
  subscriptionType: '',
  types: {
    'Query': const GraphqlType(
      name: 'Query',
      kind: 'OBJECT',
      fields: [
        GraphqlField(name: 'viewer', type: 'User', parent: 'Query'),
        GraphqlField(
          name: 'user',
          type: 'User',
          parent: 'Query',
          args: ['id', 'includeDeleted'],
          argValues: [
            GraphqlInputValue(name: 'id', type: 'ID!'),
            GraphqlInputValue(
              name: 'includeDeleted',
              type: 'Boolean',
              defaultValue: 'false',
            ),
          ],
        ),
        GraphqlField(
          name: 'search',
          type: '[SearchResult!]!',
          parent: 'Query',
          args: ['filter'],
          argValues: [GraphqlInputValue(name: 'filter', type: 'SearchInput')],
        ),
      ],
    ),
    'Mutation': const GraphqlType(
      name: 'Mutation',
      kind: 'OBJECT',
      fields: [
        GraphqlField(
          name: 'updateUser',
          type: 'User',
          parent: 'Mutation',
          args: ['input'],
          argValues: [GraphqlInputValue(name: 'input', type: 'UserInput!')],
        ),
      ],
    ),
    'User': const GraphqlType(
      name: 'User',
      kind: 'OBJECT',
      interfaces: ['Node'],
      fields: [
        GraphqlField(name: 'id', type: 'ID!', parent: 'User'),
        GraphqlField(name: 'name', type: 'String', parent: 'User'),
        GraphqlField(name: 'role', type: 'Role', parent: 'User'),
        GraphqlField(name: 'createdAt', type: 'DateTime', parent: 'User'),
        GraphqlField(name: 'friends', type: '[User!]!', parent: 'User'),
        GraphqlField(
          name: 'nickname',
          type: 'String',
          parent: 'User',
          args: ['short'],
          argValues: [GraphqlInputValue(name: 'short', type: 'Boolean')],
        ),
      ],
    ),
    'Node': const GraphqlType(
      name: 'Node',
      kind: 'INTERFACE',
      fields: [GraphqlField(name: 'id', type: 'ID!', parent: 'Node')],
      possibleTypes: ['User', 'Post'],
    ),
    'Post': const GraphqlType(
      name: 'Post',
      kind: 'OBJECT',
      interfaces: ['Node'],
      fields: [
        GraphqlField(name: 'id', type: 'ID!', parent: 'Post'),
        GraphqlField(name: 'title', type: 'String', parent: 'Post'),
      ],
    ),
    'SearchResult': const GraphqlType(
      name: 'SearchResult',
      kind: 'UNION',
      possibleTypes: ['User', 'Post'],
    ),
    'Role': const GraphqlType(
      name: 'Role',
      kind: 'ENUM',
      enumValues: ['ADMIN', 'USER'],
    ),
    'DateTime': const GraphqlType(name: 'DateTime', kind: 'SCALAR'),
    'SearchInput': const GraphqlType(
      name: 'SearchInput',
      kind: 'INPUT_OBJECT',
      inputFields: ['term'],
    ),
    'UserInput': const GraphqlType(
      name: 'UserInput',
      kind: 'INPUT_OBJECT',
      inputFields: ['name'],
    ),
  },
);

GraphqlQueryValidation _validate(String query, {String? operationName}) =>
    validateGraphqlQuery(
      query: query,
      operationName: operationName,
      schema: _schema(),
    );

void main() {
  test('reports empty queries', () {
    final validation = validateGraphqlQuery(query: '   ', schema: _schema());
    expect(validation.hasErrors, isTrue);
    expect(validation.isValid, isFalse);
    expect(validation.firstError!.code, 'empty_query');
  });

  test('reports syntax errors and missing operations', () {
    final broken = _validate('query A { viewer { id }');
    expect(broken.hasErrors, isTrue);
    expect(broken.firstError!.code, 'syntax_error');

    final fragmentOnly = _validate('fragment F on User { id }');
    expect(fragmentOnly.hasErrors, isTrue);
    expect(fragmentOnly.firstError!.code, 'missing_operation');
  });

  test('handles multiple operations with and without operationName', () {
    const document = '''
      query A { viewer { id } }
      mutation B { updateUser(input: {name: "Ada"}) { id } }
    ''';
    final ambiguous = _validate(document);
    expect(ambiguous.hasErrors, isTrue);
    expect(ambiguous.firstError!.code, 'multiple_operations');
    expect(ambiguous.firstError!.message, contains('operationName'));

    final selected = _validate(document, operationName: 'B');
    expect(selected.hasErrors, isFalse, reason: selected.findings.join('\n'));

    final missing = _validate(document, operationName: 'Missing');
    expect(missing.hasErrors, isTrue);
    expect(missing.firstError!.code, 'unknown_operation');
    expect(missing.firstError!.message, contains('Missing'));
    expect(missing.firstError!.message, contains('A'));
    expect(missing.firstError!.message, contains('B'));
  });

  test(
    'accepts valid operations, aliases, fragments, variables and scalars',
    () {
      const query = '''
      query Viewer(\$id: ID!, \$withFriends: Boolean = true) @live {
        me: viewer {
          id
          name
          role
          createdAt
          ...UserFields
          ... on Node { id }
          nickname(short: \$withFriends)
          friends { id ... on User { name } }
        }
        user(id: \$id, includeDeleted: false) { id }
        search(filter: {term: "a"}) {
          ... on User { id }
          ... on Post { title }
        }
      }
      fragment UserFields on User { friends { ...UserFields } }
    ''';
      final validation = _validate(query);
      expect(
        validation.findings,
        isEmpty,
        reason: validation.findings.map((f) => f.message).join('\n'),
      );
      expect(validation.isValid, isTrue);
      expect(validation.firstError, isNull);
    },
  );

  test('reports unknown fields and arguments', () {
    final unknownField = _validate('query { viewer { id nickname typo } }');
    expect(unknownField.hasErrors, isTrue);
    expect(
      unknownField.findings.map((finding) => finding.code),
      contains('unknown_field'),
    );
    expect(
      unknownField.firstError!.message,
      allOf(contains('typo'), contains('User')),
    );

    final unknownArgument = _validate(
      'query { user(id: "1", typo: true) { id } }',
    );
    expect(unknownArgument.hasErrors, isTrue);
    expect(unknownArgument.firstError!.code, 'unknown_argument');
    expect(unknownArgument.firstError!.message, contains('typo'));
    expect(unknownArgument.firstError!.message, contains('Query.user'));
  });

  test(
    'requires selections on object fields and rejects scalar selections',
    () {
      final missing = _validate('query { viewer }');
      expect(missing.hasErrors, isTrue);
      expect(missing.firstError!.code, 'missing_selection');

      final scalar = _validate('query { viewer { name { text } } }');
      expect(scalar.hasErrors, isTrue);
      expect(scalar.firstError!.code, 'unexpected_selection');
    },
  );

  test('validates fields inside named and inline fragments', () {
    final named = _validate('''
      query { viewer { id ...F } }
      fragment F on User { missing }
    ''');
    expect(named.hasErrors, isTrue);
    expect(named.firstError!.code, 'unknown_field');
    expect(named.firstError!.message, contains('missing'));

    final inline = _validate('query { viewer { ... on User { nope } } }');
    expect(inline.hasErrors, isTrue);
    expect(inline.firstError!.code, 'unknown_field');
    expect(inline.firstError!.message, contains('nope'));

    final unknownType = _validate('query { viewer { ... on Missing { id } } }');
    expect(unknownType.hasErrors, isTrue);
    expect(unknownType.firstError!.code, 'unknown_type');

    final mismatch = _validate('query { viewer { ... on Post { title } } }');
    expect(mismatch.hasErrors, isTrue);
    expect(
      mismatch.findings.map((finding) => finding.code),
      contains('fragment_type_mismatch'),
    );

    final interfaceFragment = _validate(
      'query { viewer { ... on Node { id } } }',
    );
    expect(interfaceFragment.hasErrors, isFalse);

    final unionField = _validate('query { search { id } }');
    expect(unionField.hasErrors, isTrue);
    expect(unionField.firstError!.code, 'unknown_field');
  });

  test('handles cyclic fragments without infinite recursion', () {
    final validation = _validate('''
      query { viewer { ...A } }
      fragment A on User { id ...B }
      fragment B on User { name ...A }
    ''');
    expect(
      validation.hasErrors,
      isFalse,
      reason: validation.findings.join('\n'),
    );
  });

  test('bounds deep and heavily invalid queries', () {
    final buffer = StringBuffer('query { viewer { ');
    for (var index = 0; index < 45; index++) {
      buffer.write('friends { ');
    }
    buffer.write('id ');
    for (var index = 0; index < 45; index++) {
      buffer.write('} ');
    }
    buffer.write('} }');
    final deep = _validate(buffer.toString());
    expect(
      deep.findings.any((finding) => finding.code == 'validation_truncated'),
      isTrue,
    );
    expect(deep.firstError, isNull);

    final manyFields = List.generate(150, (index) => 'f$index').join(' ');
    final wide = _validate('query { $manyFields }');
    expect(wide.findings.length, lessThanOrEqualTo(101));
    expect(
      wide.findings.any((finding) => finding.code == 'validation_truncated'),
      isTrue,
    );
  });
}
