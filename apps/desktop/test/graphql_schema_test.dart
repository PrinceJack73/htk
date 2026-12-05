import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/graphql/schema.dart';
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
}
