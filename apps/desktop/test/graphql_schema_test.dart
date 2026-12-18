import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/graphql/schema.dart';
import 'package:htk_desktop/src/graphql/selection.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

const _introspection = {
  'data': {
    '__schema': {
      'queryType': {'name': 'Query'},
      'mutationType': null,
      'subscriptionType': null,
      'types': [
        {
          'kind': 'OBJECT',
          'name': 'Query',
          'fields': [
            {
              'name': 'user',
              'args': [
                {'name': 'id'},
              ],
              'type': {'kind': 'OBJECT', 'name': 'User', 'ofType': null},
            },
          ],
          'inputFields': [],
          'enumValues': [],
        },
        {
          'kind': 'OBJECT',
          'name': 'User',
          'fields': [
            {
              'name': 'id',
              'args': [],
              'type': {
                'kind': 'NON_NULL',
                'name': null,
                'ofType': {'kind': 'SCALAR', 'name': 'ID'},
              },
            },
            {
              'name': 'role',
              'args': [],
              'type': {'kind': 'ENUM', 'name': 'Role'},
            },
            {
              'name': 'friendIds',
              'args': [],
              'type': {
                'kind': 'LIST',
                'name': null,
                'ofType': {
                  'kind': 'NON_NULL',
                  'name': null,
                  'ofType': {'kind': 'SCALAR', 'name': 'ID'},
                },
              },
            },
          ],
          'inputFields': [],
          'enumValues': [],
        },
        {
          'kind': 'ENUM',
          'name': 'Role',
          'fields': [],
          'inputFields': [],
          'enumValues': [
            {'name': 'ADMIN'},
            {'name': 'USER'},
          ],
        },
        {
          'kind': 'INPUT_OBJECT',
          'name': 'UserInput',
          'fields': [],
          'inputFields': [
            {'name': 'name'},
          ],
          'enumValues': [],
        },
        {
          'kind': 'SCALAR',
          'name': 'ID',
          'fields': [],
          'inputFields': [],
          'enumValues': [],
        },
      ],
    },
  },
};

class _GraphqlClient implements CaptureClient {
  String? document;
  int responseStatus = 200;
  Object? body = _introspection;

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    this.document = document;
    return proto.ApiSendResponse(
      status: responseStatus,
      body: utf8.encode(jsonEncode(body)),
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  test('parses introspection into types, fields and enums', () {
    final schema = GraphqlSchema.fromIntrospection(_introspection);
    expect(schema.queryType, 'Query');
    expect(schema.typeCount, 5);
    expect(schema.types['User']!.fields.map((field) => field.name), [
      'id',
      'role',
      'friendIds',
    ]);
    expect(schema.types['User']!.fields.first.type, 'ID!');
    expect(schema.types['User']!.fields.last.type, '[ID!]');
    expect(schema.types['Role']!.enumValues, ['ADMIN', 'USER']);

    final payload = schema.toMonacoPayload();
    expect(payload['types'], isA<List>());
    final fields = payload['fields'] as List;
    expect(
      fields.map((field) => (field as Map)['name']),
      containsAll(['user', 'id', 'role']),
    );
    expect(payload['enums'], isA<List>());
  });

  test('rejects a response without introspection data', () {
    expect(
      () => GraphqlSchema.fromIntrospection({'data': {}}),
      throwsA(isA<GraphqlSchemaException>()),
    );
  });

  test('sends the introspection query through the saved request', () async {
    final client = _GraphqlClient();
    final controller = ApiWorkspaceController();
    controller.setClient(client, connected: true);
    final collection = ApiCollection(id: 'col', name: 'GraphQL', items: []);
    final draft = ApiRequest(
      spec: ApiRequestSpec(url: 'https://api.test/graphql'),
    );

    final schema = await controller.fetchGraphqlSchema(draft, collection);

    expect(schema.queryType, 'Query');
    expect(client.document, contains('HtkSchemaIntrospection'));
    expect(client.document, contains('https://api.test/graphql'));
    controller.dispose();
  });

  test('surfaces a non-2xx introspection response', () async {
    final client = _GraphqlClient()..responseStatus = 500;
    final controller = ApiWorkspaceController();
    controller.setClient(client, connected: true);
    final collection = ApiCollection(id: 'col', name: 'GraphQL', items: []);
    final draft = ApiRequest(
      spec: ApiRequestSpec(url: 'https://api.test/graphql'),
    );

    expect(
      () => controller.fetchGraphqlSchema(draft, collection),
      throwsA(isA<GraphqlSchemaException>()),
    );
    controller.dispose();
  });

  test('parses enriched introspection metadata and Monaco payload', () {
    final schema = GraphqlSchema.fromIntrospection({
      'data': {
        '__schema': {
          'queryType': {'name': 'Query'},
          'mutationType': {'name': 'Mutation'},
          'subscriptionType': null,
          'types': [
            {
              'kind': 'OBJECT',
              'name': 'Query',
              'description': 'Root queries',
              'fields': [
                {
                  'name': 'user',
                  'description': 'Fetch a user',
                  'isDeprecated': true,
                  'deprecationReason': 'Use viewer',
                  'args': [
                    {
                      'name': 'id',
                      'description': 'User id',
                      'type': {
                        'kind': 'NON_NULL',
                        'name': null,
                        'ofType': {'kind': 'SCALAR', 'name': 'ID'},
                      },
                      'defaultValue': null,
                    },
                    {
                      'name': 'locale',
                      'description': 'Locale',
                      'type': {'kind': 'SCALAR', 'name': 'String'},
                      'defaultValue': '"en"',
                    },
                  ],
                  'type': {'kind': 'OBJECT', 'name': 'User'},
                },
              ],
              'inputFields': [],
              'enumValues': [],
              'interfaces': [],
              'possibleTypes': [],
            },
            {
              'kind': 'OBJECT',
              'name': 'User',
              'description': 'A user',
              'fields': [
                {
                  'name': 'id',
                  'description': 'Id',
                  'args': [],
                  'type': {'kind': 'SCALAR', 'name': 'ID'},
                },
              ],
              'inputFields': [],
              'enumValues': [],
              'interfaces': [
                {'kind': 'INTERFACE', 'name': 'Node'},
              ],
              'possibleTypes': [],
            },
            {
              'kind': 'INTERFACE',
              'name': 'Node',
              'description': 'Node interface',
              'fields': [
                {
                  'name': 'id',
                  'args': [],
                  'type': {
                    'kind': 'NON_NULL',
                    'name': null,
                    'ofType': {'kind': 'SCALAR', 'name': 'ID'},
                  },
                },
              ],
              'inputFields': [],
              'enumValues': [],
              'interfaces': [],
              'possibleTypes': [
                {'kind': 'OBJECT', 'name': 'User'},
              ],
            },
            {
              'kind': 'INPUT_OBJECT',
              'name': 'UserInput',
              'description': 'User input',
              'fields': [],
              'inputFields': [
                {
                  'name': 'name',
                  'description': 'Display name',
                  'type': {
                    'kind': 'NON_NULL',
                    'name': null,
                    'ofType': {'kind': 'SCALAR', 'name': 'String'},
                  },
                  'defaultValue': '"Ada"',
                },
              ],
              'enumValues': [],
              'interfaces': [],
              'possibleTypes': [],
            },
            {
              'kind': 'OBJECT',
              'name': 'Mutation',
              'fields': [
                {
                  'name': 'noop',
                  'args': [],
                  'type': {'kind': 'SCALAR', 'name': 'Boolean'},
                },
              ],
              'inputFields': [],
              'enumValues': [],
            },
            {
              'kind': 'ENUM',
              'name': 'Role',
              'fields': [],
              'inputFields': [],
              'enumValues': [
                {'name': 'ADMIN'},
                {'name': 'USER'},
              ],
            },
          ],
        },
      },
    });
    expect(schema.rootType(GraphqlOperationType.query)!.name, 'Query');
    expect(schema.rootType(GraphqlOperationType.mutation)!.name, 'Mutation');
    expect(schema.rootType(GraphqlOperationType.subscription), isNull);
    expect(schema.rootFields(GraphqlOperationType.query).single.name, 'user');

    final query = schema.types['Query']!;
    expect(query.description, 'Root queries');
    final user = query.fields.single;
    expect(user.description, 'Fetch a user');
    expect(user.isDeprecated, isTrue);
    expect(user.deprecationReason, 'Use viewer');
    expect(user.args, ['id', 'locale']);
    expect(user.argValues.first.type, 'ID!');
    expect(user.argValues.first.description, 'User id');
    expect(user.argValues.last.defaultValue, '"en"');

    final userType = schema.types['User']!;
    expect(userType.description, 'A user');
    expect(userType.interfaces, ['Node']);
    expect(schema.types['Node']!.possibleTypes, ['User']);
    expect(schema.types['UserInput']!.description, 'User input');
    expect(schema.types['UserInput']!.inputFieldValues.single.type, 'String!');
    expect(
      schema.types['UserInput']!.inputFieldValues.single.defaultValue,
      '"Ada"',
    );

    final payload = schema.toMonacoPayload();
    final roots = payload['roots'] as Map<String, Object?>;
    expect(roots, {
      'query': 'Query',
      'mutation': 'Mutation',
      'subscription': '',
    });
    final types = payload['types'] as List;
    final queryPayload =
        types.firstWhere((type) => (type as Map)['name'] == 'Query') as Map;
    expect(queryPayload['description'], 'Root queries');
    final fieldPayload = (queryPayload['fields'] as List).single as Map;
    expect(fieldPayload['description'], 'Fetch a user');
    expect(fieldPayload['isDeprecated'], isTrue);
    expect((fieldPayload['args'] as List).first, {
      'name': 'id',
      'type': 'ID!',
      'defaultValue': '',
      'description': 'User id',
    });
    final inputPayload =
        types.firstWhere((type) => (type as Map)['name'] == 'UserInput') as Map;
    expect((inputPayload['inputFields'] as List).single, {
      'name': 'name',
      'type': 'String!',
      'defaultValue': '"Ada"',
      'description': 'Display name',
    });
    final fields = payload['fields'] as List;
    final flattened =
        fields.firstWhere((field) => (field as Map)['name'] == 'user') as Map;
    expect(flattened['detail'], 'User');
    expect(flattened['parent'], 'Query');
    expect(flattened['description'], 'Fetch a user');
    expect(graphqlIntrospectionQuery, contains('description'));
    expect(graphqlIntrospectionQuery, contains('defaultValue'));
    expect(graphqlIntrospectionQuery, contains('possibleTypes'));
    expect(graphqlIntrospectionQuery, contains('interfaces'));
    expect(graphqlIntrospectionQuery, contains('isDeprecated'));
  });

  test('fetches introspection from a schema URL override', () async {
    final client = _GraphqlClient();
    final controller = ApiWorkspaceController();
    controller.setClient(client, connected: true);
    final collection = ApiCollection(id: 'col', name: 'GraphQL', items: []);
    final draft = ApiRequest(
      spec: ApiRequestSpec(
        method: 'POST',
        url: 'https://api.test/graphql',
        headers: [ApiKeyValue(key: 'X-Test', value: '1')],
        body: ApiBody(
          mode: ApiBodyMode.graphql,
          text: 'query Original { a }',
          operationName: 'Original',
        ),
      ),
      params: [ApiKeyValue(key: 'draftParam', value: 'x')],
    );

    final schema = await controller.fetchGraphqlSchema(
      draft,
      collection,
      urlOverride: ' https://schema.test/graphql ',
    );
    expect(schema.queryType, 'Query');
    final sent = jsonDecode(client.document!) as Map<String, dynamic>;
    expect(sent['url'], 'https://schema.test/graphql');
    expect(sent['url'], isNot(contains('draftParam')));
    expect(sent['url'], isNot(contains('api.test')));
    expect(client.document, contains('HtkSchemaIntrospection'));
    expect(client.document, contains('X-Test'));
    expect(client.document, isNot(contains('Original')));
    controller.dispose();
  });

  test('surfaces GraphQL errors from an introspection response', () async {
    final client = _GraphqlClient()
      ..body = {
        'data': null,
        'errors': [
          {'message': 'Introspection is disabled'},
        ],
      };
    final controller = ApiWorkspaceController();
    controller.setClient(client, connected: true);
    final collection = ApiCollection(id: 'col', name: 'GraphQL', items: []);
    final draft = ApiRequest(
      spec: ApiRequestSpec(url: 'https://api.test/graphql'),
    );
    await expectLater(
      controller.fetchGraphqlSchema(draft, collection),
      throwsA(
        isA<GraphqlSchemaException>().having(
          (error) => error.message,
          'message',
          contains('Introspection is disabled'),
        ),
      ),
    );
    controller.dispose();
  });

  test('validates GraphQL requests before sending', () {
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    ApiRequest graphql({
      required String text,
      String variables = '{}',
      String persisted = '',
      String operationName = '',
    }) => ApiRequest(
      spec: ApiRequestSpec(
        method: 'POST',
        url: 'https://api.test/graphql',
        body: ApiBody(
          mode: ApiBodyMode.graphql,
          text: text,
          graphqlVariables: variables,
          persistedQueryId: persisted,
          operationName: operationName,
        ),
      ),
    );

    expect(
      controller.validateForSend(graphql(text: 'query A { viewer { id } }')),
      isNull,
    );
    expect(
      controller.validateForSend(
        graphql(text: 'query A { a } mutation B { b }'),
      ),
      isNull,
    );
    expect(
      controller.validateForSend(
        graphql(
          text: 'query A { a } mutation B { b }',
          operationName: 'Missing',
        ),
      ),
      contains('Missing'),
    );
    expect(controller.validateForSend(graphql(text: '   ')), contains('empty'));
    expect(
      controller.validateForSend(graphql(text: '', persisted: 'abc123')),
      isNull,
    );
    expect(
      controller.validateForSend(
        graphql(text: 'query A { a }', variables: '{broken'),
      ),
      allOf(contains('variables'), contains('JSON')),
    );
    expect(
      controller.validateForSend(graphql(text: 'query A { viewer { id }')),
      isNotNull,
    );
  });
}
