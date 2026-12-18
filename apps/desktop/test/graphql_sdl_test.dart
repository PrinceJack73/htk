import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/schema.dart';
import 'package:htk_desktop/src/graphql/sdl.dart';
import 'package:htk_desktop/src/graphql/selection.dart';

void main() {
  test('parses SDL definitions, descriptions, args and wrappers', () {
    final schema = parseGraphqlSdl(r'''
      """Root API schema"""
      schema {
        query: RootQuery
        mutation: RootMutation
        subscription: RootSubscription
      }

      "A user account"
      type User implements Node & Timestamped @key(fields: "id") {
        "Unique identifier"
        id: ID!
        "Display name"
        name(locale: String = "en", include: [String!] = ["a", "b"]): String
          @deprecated(reason: "Use displayName")
        friends(first: Int = 10): [User!]!
        createdAt: DateTime
      }

      interface Node {
        id: ID!
      }

      interface Timestamped {
        createdAt: String
      }

      "Filter input"
      input UserFilter {
        "Search text"
        name: String = "ada"
        age: Int @deprecated
        tags: [String!] = ["x"]
      }

      enum Role {
        ADMIN
        "Regular user"
        USER @deprecated(reason: "Legacy")
      }

      scalar DateTime @specifiedBy(url: "https://example.test/date")

      union SearchResult @foo = | User | Post

      type Post implements Node {
        id: ID!
        title: String!
      }

      type RootQuery {
        user(id: ID!, filter: UserFilter = { name: "x" }): User
        search(filter: UserFilter): [SearchResult!]!
      }

      type RootMutation {
        updateUser(input: UserFilter!): User
      }

      type RootSubscription {
        userChanged: User
      }
    ''');

    expect(schema.queryType, 'RootQuery');
    expect(schema.mutationType, 'RootMutation');
    expect(schema.subscriptionType, 'RootSubscription');
    expect(schema.rootType(GraphqlOperationType.query)?.name, 'RootQuery');
    expect(
      schema.rootFields(GraphqlOperationType.mutation).single.name,
      'updateUser',
    );
    expect(schema.rootType(GraphqlOperationType.query)?.description, '');

    final user = schema.types['User']!;
    expect(user.kind, 'OBJECT');
    expect(user.description, 'A user account');
    expect(user.interfaces, ['Node', 'Timestamped']);
    expect(user.fields.map((field) => field.name), [
      'id',
      'name',
      'friends',
      'createdAt',
    ]);
    final id = user.fields.first;
    expect(id.type, 'ID!');
    expect(id.description, 'Unique identifier');
    expect(id.argValues, isEmpty);
    final name = user.fields[1];
    expect(name.type, 'String');
    expect(name.description, 'Display name');
    expect(name.isDeprecated, isTrue);
    expect(name.deprecationReason, 'Use displayName');
    expect(name.args, ['locale', 'include']);
    expect(name.argValues.map((arg) => arg.name), ['locale', 'include']);
    expect(name.argValues[0].type, 'String');
    expect(name.argValues[0].defaultValue, '"en"');
    expect(name.argValues[1].type, '[String!]');
    expect(name.argValues[1].defaultValue, '["a", "b"]');
    expect(user.fields[2].type, '[User!]!');
    expect(user.fields[3].type, 'DateTime');

    final node = schema.types['Node']!;
    expect(node.kind, 'INTERFACE');
    expect(node.fields.single.type, 'ID!');
    expect(node.possibleTypes, containsAll(['User', 'Post']));

    final filter = schema.types['UserFilter']!;
    expect(filter.kind, 'INPUT_OBJECT');
    expect(filter.description, 'Filter input');
    expect(filter.inputFields, ['name', 'age', 'tags']);
    expect(filter.inputFieldValues[0].description, 'Search text');
    expect(filter.inputFieldValues[0].type, 'String');
    expect(filter.inputFieldValues[0].defaultValue, '"ada"');
    expect(filter.inputFieldValues[2].type, '[String!]');
    expect(filter.inputFieldValues[2].defaultValue, '["x"]');

    final role = schema.types['Role']!;
    expect(role.kind, 'ENUM');
    expect(role.enumValues, ['ADMIN', 'USER']);

    final date = schema.types['DateTime']!;
    expect(date.kind, 'SCALAR');

    final union = schema.types['SearchResult']!;
    expect(union.kind, 'UNION');
    expect(union.possibleTypes, ['User', 'Post']);

    final query = schema.types['RootQuery']!;
    final userField = query.fields.first;
    expect(userField.args, ['id', 'filter']);
    expect(userField.argValues[0].type, 'ID!');
    expect(userField.argValues[1].type, 'UserFilter');
    expect(userField.argValues[1].defaultValue, '{ name: "x" }');
    expect(query.fields[1].type, '[SearchResult!]!');
  });

  test('supports extend forms and schema root overrides', () {
    final schema = parseGraphqlSdl(r'''
      schema { query: Query }
      type Query { user: User }
      type User implements Node { id: ID! }
      interface Node { id: ID! }
      enum Role { USER }
      input Filter { name: String }
      union Search = User
      scalar DateTime

      extend schema { mutation: Mutation }
      type Mutation { noop: Boolean }
      extend type User implements Labeled @dir {
        email: String
      }
      interface Labeled { label: String }
      extend interface Node {
        updatedAt: String
      }
      extend enum Role @dir
      extend enum Role { ADMIN }
      extend input Filter { age: Int = 18 }
      extend union Search = Post
      type Post { id: ID! }
      extend scalar DateTime @dir
    ''');

    expect(schema.queryType, 'Query');
    expect(schema.mutationType, 'Mutation');
    expect(schema.subscriptionType, '');
    final user = schema.types['User']!;
    expect(user.fields.map((field) => field.name), ['id', 'email']);
    expect(user.interfaces, ['Node', 'Labeled']);
    expect(schema.types['Node']!.fields.map((field) => field.name), [
      'id',
      'updatedAt',
    ]);
    expect(schema.types['Role']!.enumValues, ['USER', 'ADMIN']);
    expect(schema.types['Filter']!.inputFields, ['name', 'age']);
    expect(schema.types['Filter']!.inputFieldValues.last.defaultValue, '18');
    expect(schema.types['Search']!.possibleTypes, ['User', 'Post']);
    expect(schema.types['DateTime']!.kind, 'SCALAR');
  });

  test('uses conventional root names when schema is omitted', () {
    final schema = parseGraphqlSdl('''
      type Query { ok: Boolean }
      type Mutation { go: Boolean }
    ''');
    expect(schema.queryType, 'Query');
    expect(schema.mutationType, 'Mutation');
    expect(schema.subscriptionType, '');
  });

  test('parses directive definitions and block string descriptions', () {
    final schema = parseGraphqlSdl('''
      directive @auth(role: String = "user") repeatable on FIELD_DEFINITION | OBJECT

      """
      First line
        Indented line
      """
      type Query {
        """
        Multi
          line
        """
        ok: Boolean @auth
      }
    ''');
    expect(schema.types['Query']!.fields.single.name, 'ok');
    expect(schema.types['Query']!.fields.single.description, 'Multi\n  line');
  });

  test('rejects malformed SDL with a clear exception', () {
    final invalid = <String>[
      '',
      '   # only a comment',
      'type Query { ok }',
      'type Query { ok: Boolean',
      'type { ok: Boolean }',
      'banana Query { ok: Boolean }',
      'type Query { ok: "unterminated }',
      'type Query { ok: Boolean } type Query { other: Int }',
      'extend type Missing { id: ID }',
      'schema { root: Query }',
      'type Query { ok: Boolean!! }',
      'type Query { ok: Boolean = 1 }',
      'enum Role {}',
      'union Search =',
    ];
    for (final source in invalid) {
      expect(
        () => parseGraphqlSdl(source),
        throwsA(
          isA<GraphqlSchemaException>().having(
            (error) => error.message.trim(),
            'message',
            isNotEmpty,
          ),
        ),
        reason: source,
      );
    }
  });
}
