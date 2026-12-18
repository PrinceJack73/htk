import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_client_page.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/graphql/graphql_schema_store.dart';
import 'package:htk_desktop/src/graphql/schema.dart';
import 'package:htk_desktop/src/graphql/schema_loader.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_store.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

const String _sdl = '''
type Query {
  viewer: User
  health: String
}
type User {
  id: ID!
  name: String
}
''';

const String _sdlAlpha = '''
type Query {
  alpha: String
}
''';

const String _sdlBeta = '''
type Query {
  beta: String
}
''';

String _introspectionJson({String field = 'health'}) => jsonEncode({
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
              'name': field,
              'args': [],
              'type': {'kind': 'SCALAR', 'name': 'String'},
            },
          ],
        },
        {'kind': 'SCALAR', 'name': 'String'},
      ],
    },
  },
});

class _FakeApiClient implements CaptureClient {
  _FakeApiClient({List<ApiCollection>? collections}) {
    if (collections != null) {
      documents = [
        for (final collection in collections)
          proto.ApiCollectionDocument(
            id: collection.id,
            name: collection.name,
            document: collection.toJsonString(),
          ),
      ];
    }
  }

  List<proto.ApiCollectionDocument> documents = [];
  final List<proto.ApiCollectionDocument> saved = [];
  final List<Map<String, dynamic>> sentDocuments = [];
  final List<String> querySends = [];
  final Map<String, int> introspectionRequestsByUrl = {};
  String introspectionBody = _introspectionJson();
  Object? sendError;
  proto.ApiSendResponse sendResult = proto.ApiSendResponse(
    status: 200,
    body: utf8.encode('{"data":{"viewer":{"id":"1"}}}'),
    headers: [proto.Header(name: 'content-type', value: 'application/json')],
  );

  @override
  Future<List<proto.ApiCollectionDocument>> listApiCollections() async =>
      documents;

  @override
  Future<proto.ApiCollectionDocument> saveApiCollection(
    proto.ApiCollectionDocument document,
  ) async {
    saved.add(document);
    final index = documents.indexWhere((item) => item.id == document.id);
    final next = proto.ApiCollectionDocument(
      id: document.id,
      name: document.name,
      document: document.document,
      updatedAtUnixMs: Int64(1),
    );
    if (index < 0) {
      documents.add(next);
    } else {
      documents[index] = next;
    }
    return next;
  }

  @override
  Future<void> deleteApiCollection(String id) async {
    documents = documents.where((item) => item.id != id).toList();
  }

  @override
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => proto.ApiHistoryResponse(entries: const [], total: 0);

  @override
  Future<void> clearApiHistory() async {}

  @override
  Future<void> clearApiCookies(String id) async {}

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    final decoded = jsonDecode(document) as Map<String, dynamic>;
    sentDocuments.add(decoded);
    final body = decoded['body'];
    var query = '';
    if (body is Map && body['mode'] == 'graphql') {
      final text = body['text'];
      if (text is String) {
        try {
          final envelope = jsonDecode(text);
          if (envelope is Map && envelope['query'] is String) {
            query = envelope['query'] as String;
          }
        } on Object {
          // Not a JSON envelope; normal sends still record it below.
        }
      }
    }
    if (query.contains('__schema')) {
      final url = decoded['url'] as String? ?? '';
      introspectionRequestsByUrl[url] =
          (introspectionRequestsByUrl[url] ?? 0) + 1;
      if (sendError != null) throw sendError!;
      return proto.ApiSendResponse(
        status: 200,
        body: utf8.encode(introspectionBody),
        headers: [
          proto.Header(name: 'content-type', value: 'application/json'),
        ],
      );
    }
    querySends.add(query);
    if (sendError != null) throw sendError!;
    return sendResult;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _MemoryPluginStore extends PluginStore {
  _MemoryPluginStore() : super(path: '/tmp/htk-graphql-ui-plugins.json');

  @override
  Future<List<Plugin>> load() async => const [];

  @override
  Future<void> save(List<Plugin> next) async {}
}

Widget _page(
  ApiWorkspaceController controller, {
  required GraphqlSchemaStore store,
  GraphqlSchemaLoader? loader,
  Size size = const Size(1280, 820),
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: MediaQueryData(size: size),
      child: Align(
        alignment: Alignment.topLeft,
        child: SizedBox(
          width: size.width,
          height: size.height,
          child: ApiClientPage(
            controller: controller,
            monacoEnabled: false,
            pluginStore: _MemoryPluginStore(),
            graphqlSchemaStore: store,
            graphqlSchemaLoader: loader,
          ),
        ),
      ),
    ),
  ),
);

Future<void> _pump(
  WidgetTester tester,
  Widget widget, {
  Size size = const Size(1280, 820),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(widget);
  await tester.pump();
  await tester.pump();
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pump();
}

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}

Future<GraphqlSchemaStore> _schemaStore(WidgetTester tester) async {
  final temp = Directory.systemTemp.createTempSync('htk-graphql-ui');
  addTearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });
  final store = GraphqlSchemaStore(
    path: '${temp.path}/graphql_schema_refs.json',
  );
  addTearDown(store.dispose);
  await tester.runAsync(store.ensureLoaded);
  return store;
}

Future<ApiWorkspaceController> _controller(
  WidgetTester tester,
  _FakeApiClient client,
) async {
  final temp = Directory.systemTemp.createTempSync('htk-graphql-ui-ctl');
  addTearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });
  final controller = ApiWorkspaceController(
    secretStore: MemorySecretStore(),
    environmentStore: ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    ),
  );
  addTearDown(controller.dispose);
  controller.setClient(client, connected: true);
  await controller.loadCollections();
  await controller.loadHistory();
  return controller;
}

ApiCollection _collection(List<ApiRequest> requests) =>
    ApiCollection(id: 'col_gql', name: 'GraphQL', items: requests);

ApiRequest _graphqlRequest({
  String id = 'req_gql',
  String name = 'GraphQL request',
  String url = 'https://api.test/graphql',
  String query = 'query GetThing { viewer { id } }',
  String variables = '{}',
  String operationName = '',
  String schemaUrl = '',
}) => ApiRequest(
  id: id,
  name: name,
  graphqlSchemaUrl: schemaUrl,
  spec: ApiRequestSpec(
    method: 'POST',
    url: url,
    body: ApiBody(
      mode: ApiBodyMode.graphql,
      text: query,
      graphqlVariables: variables,
      operationName: operationName,
    ),
  ),
);

Future<
  ({
    _FakeApiClient client,
    ApiWorkspaceController controller,
    GraphqlSchemaStore store,
  })
>
_setUp(
  WidgetTester tester, {
  required List<ApiRequest> requests,
  GraphqlSchemaLoader? loader,
  bool openFirst = true,
}) async {
  final store = await _schemaStore(tester);
  final client = _FakeApiClient(collections: [_collection(requests)]);
  final controller = await _controller(tester, client);
  if (openFirst) {
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.first);
  }
  return (client: client, controller: controller, store: store);
}

void main() {
  testWidgets(
    'GraphQL request shows badge, Query and Schema tabs, and no Params or method picker',
    (tester) async {
      final setup = await _setUp(
        tester,
        requests: [_graphqlRequest(url: 'https://api.test/graphql')],
        loader: GraphqlSchemaLoader(fetchText: (_) async => _sdl),
      );
      await _pump(
        tester,
        _page(
          setup.controller,
          store: setup.store,
          loader: GraphqlSchemaLoader(fetchText: (_) async => _sdl),
        ),
      );

      expect(find.byKey(const ValueKey('api-graphql-badge')), findsOneWidget);
      expect(find.byKey(const ValueKey('api-method-picker')), findsNothing);
      expect(
        find.byKey(const ValueKey('api-method-option-POST')),
        findsNothing,
      );
      expect(find.byKey(const ValueKey('api-url')), findsOneWidget);
      final row = find.byKey(const ValueKey('api-request-req_gql'));
      expect(row, findsOneWidget);
      expect(
        find.descendant(of: row, matching: find.text('POST')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('api-request-graphql-req_gql')),
        findsOneWidget,
      );
      expect(
        tester.widget<HtkTab>(find.byKey(const ValueKey('api-tab-body'))).label,
        'Query',
      );
      expect(
        tester
            .widget<HtkTab>(
              find.byKey(const ValueKey('api-tab-graphql-schema')),
            )
            .label,
        'Schema',
      );
      expect(
        tester.widget<HtkTab>(find.byKey(const ValueKey('api-tab-auth'))).label,
        'Authorization',
      );
      expect(find.byKey(const ValueKey('api-tab-params')), findsNothing);
      expect(find.byKey(const ValueKey('api-body-mode-graphql')), findsNothing);
      expect(find.byKey(const ValueKey('api-body-mode-json')), findsNothing);
      expect(find.byKey(const ValueKey('api-grpc-stream')), findsOneWidget);
      expect(find.byKey(const ValueKey('api-grpc-bidi')), findsOneWidget);

      expect(find.text('OPERATIONS'), findsOneWidget);
      expect(find.text('VARIABLES'), findsOneWidget);
      expect(find.byKey(const ValueKey('api-graphql-query')), findsOneWidget);
      expect(
        find.byKey(const ValueKey('api-graphql-variables')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('api-graphql-persisted-query')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('api-graphql-schema-explorer')),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'HTTP body tab omits GraphQL and GraphQL requests still force POST',
    (tester) async {
      final store = await _schemaStore(tester);
      final httpRequest = ApiRequest(
        id: 'req_http',
        name: 'HTTP request',
        spec: ApiRequestSpec(method: 'GET', url: 'https://api.test/http'),
      );
      final graphqlRequest = ApiRequest(
        id: 'req_gql_get',
        name: 'GraphQL GET draft',
        spec: ApiRequestSpec(
          method: 'GET',
          url: 'https://api.test/graphql',
          body: ApiBody(
            mode: ApiBodyMode.graphql,
            text: 'query GetThing { viewer { id } }',
            graphqlVariables: '{}',
          ),
        ),
      );
      final client = _FakeApiClient(
        collections: [
          _collection([httpRequest, graphqlRequest]),
        ],
      );
      final controller = await _controller(tester, client);
      controller.selectCollection(controller.collections.single);
      controller.selectRequest(controller.collections.single.requests.first);
      await _pump(
        tester,
        _page(
          controller,
          store: store,
          loader: GraphqlSchemaLoader(fetchText: (_) async => _sdl),
        ),
      );

      expect(find.byKey(const ValueKey('api-method-picker')), findsOneWidget);
      await _tap(tester, find.byKey(const ValueKey('api-tab-body')));
      expect(find.byKey(const ValueKey('api-body-mode-json')), findsOneWidget);
      expect(
        find.byKey(const ValueKey('api-body-mode-multipart')),
        findsOneWidget,
      );
      expect(find.byKey(const ValueKey('api-body-mode-graphql')), findsNothing);
      expect(tester.takeException(), isNull);

      controller.selectRequest(controller.collections.single.requests.last);
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const ValueKey('api-graphql-badge')), findsOneWidget);
      expect(find.byKey(const ValueKey('api-method-picker')), findsNothing);
      expect(find.byKey(const ValueKey('api-graphql-query')), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('api-request-req_gql_get')),
          matching: find.text('POST'),
        ),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('api-request-graphql-req_gql_get')),
        findsOneWidget,
      );

      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await _settle(tester);
      expect(client.sentDocuments.last['method'], 'POST');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'operation picker sets operationName and the send envelope includes it',
    (tester) async {
      final multi =
          'query GetUser { viewer { id } }\n'
          'mutation Rename { viewer { id } }';
      final setup = await _setUp(
        tester,
        requests: [_graphqlRequest(query: multi)],
        loader: GraphqlSchemaLoader(fetchText: (_) async => _sdl),
      );
      final loader = GraphqlSchemaLoader(fetchText: (_) async => _sdl);
      await _pump(
        tester,
        _page(setup.controller, store: setup.store, loader: loader),
      );

      expect(
        find.byKey(const ValueKey('api-graphql-operation-ambiguous')),
        findsOneWidget,
      );
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-operation-picker')),
      );
      expect(
        find.byKey(const ValueKey('api-graphql-operation-option-GetUser')),
        findsOneWidget,
      );
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-operation-option-Rename')),
      );

      expect(setup.controller.selectedDraft!.spec.body.operationName, 'Rename');
      expect(find.text('mutation Rename'), findsOneWidget);

      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await _settle(tester);
      final sent = setup.client.sentDocuments.last;
      final envelope =
          jsonDecode((sent['body'] as Map)['text'] as String) as Map;
      expect(envelope['operationName'], 'Rename');
      expect(envelope['query'], multi);
      expect(envelope['variables'], isEmpty);
    },
  );

  testWidgets('plus menu creates a named GraphQL operation', (tester) async {
    final store = await _schemaStore(tester);
    final client = _FakeApiClient();
    final controller = await _controller(tester, client);
    final collection = await controller.createCollection('Payments');
    controller.selectCollection(collection);
    await _pump(tester, _page(controller, store: store));

    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    await _tap(tester, find.byKey(const ValueKey('api-new-graphql-request')));
    await tester.pump();

    final draft = controller.selectedDraft!;
    expect(draft.spec.method, 'POST');
    expect(draft.spec.body.mode, ApiBodyMode.graphql);
    expect(draft.spec.body.text, contains('query MyQuery'));
    expect(draft.spec.body.operationName, 'MyQuery');
    expect(draft.spec.body.graphqlVariables, '{}');
  });

  testWidgets(
    'schema tab attaches URL and file, refreshes, uses introspection, and updates recents',
    (tester) async {
      final fetchedUrls = <String>[];
      final readFiles = <String>[];
      var sdl = _sdl;
      final loader = GraphqlSchemaLoader(
        fetchText: (uri) async {
          fetchedUrls.add(uri.toString());
          return sdl;
        },
        readFile: (path) async {
          readFiles.add(path);
          return sdl;
        },
      );
      final setup = await _setUp(
        tester,
        requests: [_graphqlRequest()],
        loader: loader,
      );
      setup.client.introspectionBody = _introspectionJson(field: 'health');
      await _pump(
        tester,
        _page(setup.controller, store: setup.store, loader: loader),
      );

      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      expect(
        find.byKey(const ValueKey('api-graphql-schema-tab')),
        findsOneWidget,
      );
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source')),
            )
            .data,
        'No schema document attached. This request uses GraphQL introspection.',
      );
      expect(
        find.byKey(const ValueKey('api-graphql-schema-count')),
        findsNothing,
      );

      // Attach a schema document URL.
      const schemaUrl = 'https://schemas.test/shop.graphql';
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-schema-url-input')),
        schemaUrl,
      );
      await tester.pump();
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-url-attach')),
      );
      await _settle(tester);

      expect(fetchedUrls, [schemaUrl]);
      expect(setup.controller.selectedDraft!.graphqlSchemaUrl, schemaUrl);
      expect(find.text('2 types'), findsOneWidget);
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source')),
            )
            .data,
        'Schema document attached from a URL',
      );
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source-location')),
            )
            .data,
        schemaUrl,
      );
      expect(setup.store.recent, [
        const GraphqlSchemaLocation(
          kind: GraphqlSchemaLocationKind.url,
          location: schemaUrl,
        ),
      ]);

      // Query tab explorer has the loaded schema.
      await _tap(tester, find.byKey(const ValueKey('api-tab-body')));
      expect(
        find.byKey(const ValueKey('api-graphql-field-viewer')),
        findsOneWidget,
      );

      // Refresh reloads the active URL source, picking up new SDL.
      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      sdl = '''
type Query {
  viewer: User
  health: String
  extra: String
}
type User {
  id: ID!
  name: String
}
type Extra {
  value: String
}
''';
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-refresh')),
      );
      await _settle(tester);
      expect(fetchedUrls, [schemaUrl, schemaUrl]);
      expect(find.text('3 types'), findsOneWidget);

      // Attach a local file through the manual path field.
      const filePath = '/schemas/local-shop.graphql';
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-schema-file-path')),
        filePath,
      );
      await tester.pump();
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-file-attach')),
      );
      await _settle(tester);
      expect(readFiles, [filePath]);
      expect(setup.controller.selectedDraft!.graphqlSchemaUrl, '');
      expect(setup.store.localFileFor('req_gql'), filePath);
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source')),
            )
            .data,
        'Schema document attached from a local file',
      );
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source-location')),
            )
            .data,
        filePath,
      );
      expect(
        setup.store.recent.first,
        const GraphqlSchemaLocation(
          kind: GraphqlSchemaLocationKind.file,
          location: filePath,
        ),
      );
      expect(setup.store.recent.length, 2);

      // Switch back to introspection, clearing the local file reference.
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-use-introspection')),
      );
      await _settle(tester);
      expect(setup.store.localFileFor('req_gql'), isNull);
      expect(setup.controller.selectedDraft!.graphqlSchemaUrl, '');
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source')),
            )
            .data,
        'No schema document attached. This request uses GraphQL introspection.',
      );
      expect(
        setup.client.introspectionRequestsByUrl['https://api.test/graphql'],
        1,
      );
      expect(find.text('2 types'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'URL schema fallback introspects the attached URL when the document fetch fails',
    (tester) async {
      final fetchedUrls = <String>[];
      final loader = GraphqlSchemaLoader(
        fetchText: (uri) async {
          fetchedUrls.add(uri.toString());
          return '<html>not graphql</html>';
        },
      );
      final setup = await _setUp(
        tester,
        requests: [_graphqlRequest()],
        loader: loader,
      );
      setup.client.introspectionBody = _introspectionJson(
        field: 'fromFallback',
      );
      await _pump(
        tester,
        _page(setup.controller, store: setup.store, loader: loader),
      );

      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      const schemaUrl = 'https://schemas.test/graphql';
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-schema-url-input')),
        schemaUrl,
      );
      await tester.pump();
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-url-attach')),
      );
      await _settle(tester);

      expect(fetchedUrls, [schemaUrl]);
      expect(setup.client.introspectionRequestsByUrl[schemaUrl], 1);
      expect(find.text('2 types'), findsOneWidget);
      expect(setup.store.recent, [
        const GraphqlSchemaLocation(
          kind: GraphqlSchemaLocationKind.url,
          location: schemaUrl,
        ),
      ]);
    },
  );

  testWidgets(
    'auto-introspection debounces URL edits and fetches once per URL',
    (tester) async {
      final loader = GraphqlSchemaLoader(fetchText: (_) async => _sdl);
      final setup = await _setUp(
        tester,
        requests: [_graphqlRequest(url: '')],
        loader: loader,
      );
      setup.client.introspectionBody = _introspectionJson(field: 'health');
      await _pump(
        tester,
        _page(setup.controller, store: setup.store, loader: loader),
      );

      await tester.enterText(
        find.byKey(const ValueKey('api-url')),
        'https://api.test/graphql',
      );
      await tester.pump(const Duration(milliseconds: 300));
      expect(setup.client.introspectionRequestsByUrl, isEmpty);

      await tester.pump(const Duration(milliseconds: 400));
      await _settle(tester);
      expect(setup.client.introspectionRequestsByUrl, {
        'https://api.test/graphql': 1,
      });
      expect(
        find.byKey(const ValueKey('api-graphql-field-health')),
        findsOneWidget,
      );

      // No repeat fetch for the unchanged URL.
      await tester.pump(const Duration(milliseconds: 800));
      await _settle(tester);
      expect(setup.client.introspectionRequestsByUrl, {
        'https://api.test/graphql': 1,
      });

      // Invalid URL clears the cached schema and does not fetch.
      await tester.enterText(
        find.byKey(const ValueKey('api-url')),
        'not a url',
      );
      await tester.pump(const Duration(milliseconds: 800));
      await _settle(tester);
      expect(setup.client.introspectionRequestsByUrl, {
        'https://api.test/graphql': 1,
      });
      expect(
        find.byKey(const ValueKey('api-graphql-field-health')),
        findsNothing,
      );

      // A new valid URL fetches once after the debounce.
      await tester.enterText(
        find.byKey(const ValueKey('api-url')),
        'https://api.test/graphql2',
      );
      await tester.pump(const Duration(milliseconds: 300));
      expect(setup.client.introspectionRequestsByUrl.length, 1);
      await tester.pump(const Duration(milliseconds: 400));
      await _settle(tester);
      expect(setup.client.introspectionRequestsByUrl, {
        'https://api.test/graphql': 1,
        'https://api.test/graphql2': 1,
      });
    },
  );

  testWidgets(
    'selecting a GraphQL draft with a valid URL auto-introspects after the debounce',
    (tester) async {
      final loader = GraphqlSchemaLoader(fetchText: (_) async => _sdl);
      final setup = await _setUp(
        tester,
        requests: [_graphqlRequest(url: 'https://api.test/graphql')],
        loader: loader,
        openFirst: false,
      );
      await _pump(
        tester,
        _page(setup.controller, store: setup.store, loader: loader),
      );

      setup.controller.selectCollection(setup.controller.collections.single);
      setup.controller.selectRequest(
        setup.controller.collections.single.requests.single,
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(setup.client.introspectionRequestsByUrl, isEmpty);
      await tester.pump(const Duration(milliseconds: 400));
      await _settle(tester);
      expect(setup.client.introspectionRequestsByUrl, {
        'https://api.test/graphql': 1,
      });
      expect(
        find.byKey(const ValueKey('api-graphql-field-health')),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'failed URL attachment keeps the attachment, shows an error, and does not remember it',
    (tester) async {
      final loader = GraphqlSchemaLoader(
        fetchText: (_) async =>
            throw const GraphqlSchemaException('schema endpoint offline'),
        introspect: (_) async =>
            throw const GraphqlSchemaException('introspection disabled'),
      );
      final setup = await _setUp(
        tester,
        requests: [_graphqlRequest()],
        loader: loader,
      );
      await _pump(
        tester,
        _page(setup.controller, store: setup.store, loader: loader),
      );

      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      const schemaUrl = 'https://schemas.test/broken.graphql';
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-schema-url-input')),
        schemaUrl,
      );
      await tester.pump();
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-url-attach')),
      );
      await _settle(tester);

      expect(setup.controller.selectedDraft!.graphqlSchemaUrl, schemaUrl);
      expect(
        find.byKey(const ValueKey('api-graphql-schema-error')),
        findsOneWidget,
      );
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source')),
            )
            .data,
        'Schema document attached from a URL',
      );
      expect(setup.store.recent, isEmpty);
      expect(
        find.byKey(const ValueKey('api-graphql-schema-count')),
        findsNothing,
      );
    },
  );

  testWidgets(
    'schema state and source are cached per request across draft switches',
    (tester) async {
      final fetchedUrls = <String>[];
      final readFiles = <String>[];
      final loader = GraphqlSchemaLoader(
        fetchText: (uri) async {
          fetchedUrls.add(uri.toString());
          return _sdlAlpha;
        },
        readFile: (path) async {
          readFiles.add(path);
          return _sdlBeta;
        },
      );
      final requestA = _graphqlRequest(
        id: 'req_a',
        name: 'Request A',
        url: 'https://a.test/graphql',
      );
      final requestB = _graphqlRequest(
        id: 'req_b',
        name: 'Request B',
        url: 'https://b.test/graphql',
      );
      final setup = await _setUp(
        tester,
        requests: [requestA, requestB],
        loader: loader,
      );
      await _pump(
        tester,
        _page(setup.controller, store: setup.store, loader: loader),
      );

      // Attach a URL schema document to request A.
      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      const schemaUrlA = 'https://schemas.test/a.graphql';
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-schema-url-input')),
        schemaUrlA,
      );
      await tester.pump();
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-url-attach')),
      );
      await _settle(tester);
      expect(fetchedUrls, [schemaUrlA]);
      expect(find.text('1 types'), findsOneWidget);

      final storedRequests = setup.controller.collections.single.requests
          .toList();
      // Switch to request B: starts on Query and has no cached schema yet.
      setup.controller.selectRequest(storedRequests[1]);
      await tester.pump();
      await tester.pump();
      expect(
        tester.widget<HtkTab>(find.byKey(const ValueKey('api-tab-body'))).label,
        'Query',
      );
      expect(
        find.byKey(const ValueKey('api-graphql-field-beta')),
        findsNothing,
      );

      // Attach a local file schema to request B.
      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      const filePathB = '/schemas/b.graphql';
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-schema-file-path')),
        filePathB,
      );
      await tester.pump();
      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-schema-file-attach')),
      );
      await _settle(tester);
      expect(readFiles, [filePathB]);
      expect(setup.store.localFileFor('req_b'), filePathB);
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source')),
            )
            .data,
        'Schema document attached from a local file',
      );

      // Switch back to A: cached URL schema is restored without refetching.
      setup.controller.selectRequest(storedRequests[0]);
      await tester.pump();
      await tester.pump();
      expect(
        tester.widget<HtkTab>(find.byKey(const ValueKey('api-tab-body'))).label,
        'Query',
      );
      expect(
        find.byKey(const ValueKey('api-graphql-field-alpha')),
        findsOneWidget,
      );
      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source')),
            )
            .data,
        'Schema document attached from a URL',
      );
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source-location')),
            )
            .data,
        schemaUrlA,
      );
      expect(fetchedUrls, [schemaUrlA]);

      // Switch to B: cached local file schema is restored.
      setup.controller.selectRequest(storedRequests[1]);
      await tester.pump();
      await tester.pump();
      expect(
        find.byKey(const ValueKey('api-graphql-field-beta')),
        findsOneWidget,
      );
      await _tap(tester, find.byKey(const ValueKey('api-tab-graphql-schema')));
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-schema-source-location')),
            )
            .data,
        filePathB,
      );
      expect(readFiles, [filePathB]);
      expect(fetchedUrls, [schemaUrlA]);
      expect(tester.takeException(), isNull);
    },
  );
}
