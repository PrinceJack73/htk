import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/icons.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_client_page.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_variables.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';
import 'package:htk_desktop/src/plugins/plugin_store.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _FakeStreamingClient implements HtkClient {
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);

  @override
  Future<List<proto.ApiCollectionDocument>> listApiCollections() async =>
      const [];

  @override
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => proto.ApiHistoryResponse(entries: const [], total: 0);
}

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
  final List<int> historyOffsets = [];
  List<proto.ApiHistoryEntry> historyEntries = [];
  final List<String> clearedCookies = [];
  String? lastSendDocument;
  proto.ApiSendResponse sendResult = proto.ApiSendResponse(
    status: 200,
    body: utf8.encode('{"ok":true}'),
    headers: [proto.Header(name: 'content-type', value: 'application/json')],
  );
  Object? sendError;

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
  }) async {
    historyOffsets.add(offset);
    return proto.ApiHistoryResponse(
      entries: historyEntries.skip(offset).take(limit).toList(),
      total: historyEntries.length,
    );
  }

  @override
  Future<void> clearApiHistory() async {
    historyEntries = [];
  }

  @override
  Future<void> clearApiCookies(String id) async {
    clearedCookies.add(id);
  }

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    lastSendDocument = document;
    if (sendError != null) throw sendError!;
    return sendResult;
  }

  @override
  Future<proto.PairingOffer> beginPairing({
    String deviceName = '',
    String deviceKind = '',
  }) async => proto.PairingOffer(
    pairingId: 'pair_test',
    code: '123456',
    host: '127.0.0.1',
    port: 8091,
  );

  @override
  Future<List<proto.PairedDevice>> listDevices() async => const [];

  @override
  Future<void> revokeDevice(String deviceId) async {}

  @override
  Future<proto.RemoteStatus> getRemoteStatus() async =>
      proto.RemoteStatus(listen: '0.0.0.0:8091');

  @override
  Future<proto.RemoteStatus> setRemoteAccess({
    required bool enabled,
    String listen = '0.0.0.0:8091',
  }) async => proto.RemoteStatus(enabled: enabled, listen: listen);

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _CountingWorkspaceController extends ApiWorkspaceController {
  int previewCalls = 0;

  @override
  Map<String, ApiVariablePreview> previewVariables() {
    previewCalls++;
    return super.previewVariables();
  }
}

class _MemoryPluginStore extends PluginStore {
  _MemoryPluginStore(this.plugins)
    : super(path: '/tmp/htk-api-page-plugins.json');

  List<Plugin> plugins;

  @override
  Future<List<Plugin>> load() async => List.of(plugins);

  @override
  Future<void> save(List<Plugin> next) async {
    plugins = List.of(next);
  }
}

class _FakePluginRunner extends PluginHookRunner {
  final List<HookRunRequest> calls = [];
  final Map<String, HookRunResult> results = {};

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) {
    calls.add(request);
    return Future.value(
      results[request.source] ??
          const HookRunResult.failure('No fake result configured.'),
    );
  }
}

ApiCollection _seedCollection() => ApiCollection(
  id: 'col_1',
  name: 'Payments',
  items: [
    ApiRequest(
      id: 'req_1',
      name: 'List payments',
      spec: ApiRequestSpec(method: 'GET', url: 'https://api.test/v1/payments'),
    ),
  ],
);

Widget _page(
  ApiWorkspaceController controller, {
  Size size = const Size(1280, 820),
  PluginStore? pluginStore,
  PluginHookRunner? pluginRunner,
  bool monacoEnabled = false,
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
            monacoEnabled: monacoEnabled,
            pluginStore: pluginStore,
            pluginHookRunner: pluginRunner,
          ),
        ),
      ),
    ),
  ),
);

Future<ApiWorkspaceController> _controller(
  WidgetTester tester,
  _FakeApiClient client, {
  String? downloadDirectory,
  SecretStore? secretStore,
  ApiEnvironmentStore? environmentStore,
}) async {
  final controller = ApiWorkspaceController(
    downloadDirectory: downloadDirectory,
    secretStore: secretStore,
    environmentStore: environmentStore,
  );
  addTearDown(controller.dispose);
  controller.setClient(client, connected: true);
  await controller.loadCollections();
  await controller.loadHistory();
  return controller;
}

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

Future<void> _openImportDialog(WidgetTester tester) async {
  await _tap(tester, find.byKey(const ValueKey('api-import-menu')));
  await tester.pump();
  expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
}

void main() {
  testWidgets('body tab falls back to the text editor without a WebView', (
    tester,
  ) async {
    // Windows and Linux register no WebView platform, as in this test host.
    final collection = _seedCollection();
    collection.requests.single.spec.body = ApiBody(
      mode: ApiBodyMode.json,
      text: '{"date":"2026-12-18"}',
    );
    final client = _FakeApiClient(collections: [collection]);
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    await _pump(tester, _page(controller, monacoEnabled: true));

    await _tap(tester, find.byKey(const ValueKey('api-tab-body')));
    expect(tester.takeException(), isNull);
    final editor = find.byKey(const ValueKey('api-body-editor'));
    expect(
      tester.widget<HtkTextField>(editor).controller.text,
      '{"date":"2026-12-18"}',
    );

    await tester.enterText(editor, '{"date":"2026-12-19"}');
    await tester.pump();
    expect(controller.selectedDraft!.spec.body.text, '{"date":"2026-12-19"}');

    await _tap(tester, find.byKey(const ValueKey('api-tab-body')));
    expect(find.byKey(const ValueKey('api-body-mode-graphql')), findsNothing);
    expect(find.byKey(const ValueKey('api-body-mode-json')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a collapsed collection expands again on the next tap', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    final collectionRow = find.byKey(const ValueKey('api-collection-col_1'));
    final requestRow = find.byKey(const ValueKey('api-request-req_1'));
    expect(collectionRow, findsOneWidget);
    expect(requestRow, findsOneWidget);

    await _tap(tester, collectionRow);
    expect(requestRow, findsNothing);

    await _tap(tester, collectionRow);
    expect(requestRow, findsOneWidget);

    // Repeated collapses and expansions stay reliable even when this is the
    // only collection and the expanded set is temporarily empty.
    await _tap(tester, collectionRow);
    expect(requestRow, findsNothing);
    await _tap(tester, collectionRow);
    expect(requestRow, findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('create, save and send produce the exact RequestSpec', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeApiClient(collections: [_seedCollection()]);
    client.sendResult = proto.ApiSendResponse(
      status: 201,
      body: utf8.encode('{"id":7}'),
      headers: [proto.Header(name: 'content-type', value: 'application/json')],
      durationMs: Int64(9),
      protocol: 'h2',
      finalUrl: 'https://api.test/v1/items?q=1',
    );
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);

    await _pump(tester, _page(controller));

    // Method dropdown.
    await _tap(tester, find.byKey(const ValueKey('api-method-picker')));
    expect(
      find.byKey(const ValueKey('api-method-option-POST')),
      findsOneWidget,
    );
    await _tap(tester, find.byKey(const ValueKey('api-method-option-POST')));

    // URL with a query moves into Params on submit.
    await tester.enterText(
      find.byKey(const ValueKey('api-url')),
      'https://api.test/v1/items?q=1',
    );
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pump();
    expect(controller.selectedDraft!.params.single.key, 'q');

    await _tap(tester, find.byKey(const ValueKey('api-tab-body')));
    await _tap(tester, find.byKey(const ValueKey('api-body-mode-json')));
    await tester.enterText(
      find.byKey(const ValueKey('api-body-editor')),
      '{"amount":100}',
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('api-dirty')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('api-save')));
    await tester.pump();
    final savedDocument = jsonDecode(client.saved.last.document) as Map;
    final savedRequest = (savedDocument['items'] as List).single as Map;
    expect(savedRequest['method'], 'POST');
    expect(savedRequest['body']['mode'], 'json');

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await tester.pump();
    await tester.pump();

    final sent = jsonDecode(client.lastSendDocument!) as Map;
    expect(sent, {
      'method': 'POST',
      'url': 'https://api.test/v1/items?q=1',
      'headers': [
        {'name': 'Content-Type', 'value': 'application/json'},
      ],
      'body': {'mode': 'json', 'text': '{"amount":100}', 'base64': ''},
      'settings': {
        'timeout_ms': 30000,
        'follow_redirects': true,
        'max_redirects': 5,
        'http_version': 'auto',
        'verify_tls': true,
        'cookies': true,
        'send_cookies': false,
      },
      'context_id': 'col_1',
    });

    expect(find.text('201'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-response-body')), findsOneWidget);
    expect(find.textContaining('application/json'), findsWidgets);
  });

  testWidgets('selected plugins transform the request and response on send', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeApiClient(collections: [_seedCollection()]);
    final requestPlugin = const Plugin(
      id: 'request-plugin',
      name: 'Request plugin',
      source: 'request-source',
      hooks: ['request'],
    );
    final responsePlugin = const Plugin(
      id: 'response-plugin',
      name: 'Response plugin',
      source: 'response-source',
      hooks: ['response'],
    );
    final store = _MemoryPluginStore([
      requestPlugin,
      responsePlugin,
      const Plugin(
        id: 'disabled-plugin',
        name: 'Disabled plugin',
        enabled: false,
        source: 'disabled-source',
        hooks: ['request', 'response'],
      ),
      const Plugin(
        id: 'unselected-plugin',
        name: 'Unselected plugin',
        source: 'unselected-source',
        hooks: ['request', 'response'],
      ),
    ]);
    final runner = _FakePluginRunner();
    runner.results['request-source'] = HookRunResult.success(
      jsonEncode({
        'request': {
          'method': 'POST',
          'url': 'https://api.test/v1/transformed',
          'headers': [
            {'name': 'X-Transformed', 'value': 'yes'},
          ],
          'body': {'mode': 'raw', 'text': 'after request plugin'},
        },
      }),
    );
    runner.results['response-source'] = HookRunResult.success(
      jsonEncode({
        'response': {
          'status': 201,
          'headers': [
            {'name': 'content-type', 'value': 'text/plain'},
          ],
          'bodyBase64': base64Encode(utf8.encode('after response plugin')),
        },
      }),
    );

    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);

    await _pump(
      tester,
      _page(controller, pluginStore: store, pluginRunner: runner),
    );
    await _tap(tester, find.byKey(const ValueKey('api-tab-settings')));
    for (var i = 0; i < 4; i++) {
      await tester.pump(const Duration(milliseconds: 20));
    }

    expect(
      find.byKey(const ValueKey('api-plugin-request-request-plugin')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-plugin-request-disabled-plugin')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey('api-plugin-request-unselected-plugin')),
      findsOneWidget,
    );

    await _tap(
      tester,
      find.byKey(const ValueKey('api-plugin-request-request-plugin')),
    );
    await _tap(
      tester,
      find.byKey(const ValueKey('api-plugin-response-response-plugin')),
    );
    expect(controller.selectedDraft!.requestPluginIds, ['request-plugin']);
    expect(controller.selectedDraft!.responsePluginIds, ['response-plugin']);

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 20));
    }

    final sent = jsonDecode(client.lastSendDocument!) as Map;
    expect(sent['method'], 'POST');
    expect(sent['url'], 'https://api.test/v1/transformed');
    expect(sent['headers'], [
      {'name': 'X-Transformed', 'value': 'yes'},
    ]);
    expect(sent['body'], {'mode': 'raw', 'text': 'after request plugin'});
    expect(sent['settings'], isNotNull);
    expect(sent['context_id'], 'col_1');
    expect(sent.containsKey('plugins'), isFalse);

    expect(runner.calls.map((call) => call.source), [
      'request-source',
      'response-source',
    ]);
    expect(runner.calls.first.hook, requestHookId);
    expect(runner.calls.last.hook, responseHookId);

    final response = controller.response!;
    expect(response.status, 201);
    expect(response.headerValue('content-type'), 'text/plain');
    expect(utf8.decode(response.body), 'after response plugin');
    expect(find.text('201'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-plugin-transform-status')),
      findsOneWidget,
    );
    expect(find.textContaining('after response plugin'), findsWidgets);
  });

  testWidgets('a request transform failure is shown in the response area', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeApiClient(collections: [_seedCollection()]);
    final store = _MemoryPluginStore([
      const Plugin(
        id: 'broken',
        name: 'Broken plugin',
        source: 'broken-source',
        hooks: ['request'],
      ),
    ]);
    final runner = _FakePluginRunner()
      ..results['broken-source'] = const HookRunResult.success('not json');
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    final draft = controller.selectedDraft!..requestPluginIds = ['broken'];
    controller.updateDraft(draft);

    await _pump(
      tester,
      _page(controller, pluginStore: store, pluginRunner: runner),
    );
    await _tap(tester, find.byKey(const ValueKey('api-send')));
    for (var i = 0; i < 4; i++) {
      await tester.pump(const Duration(milliseconds: 20));
    }

    expect(runner.calls, hasLength(1));
    expect(controller.response, isNull);
    expect(controller.sendError, contains('Broken plugin'));
    expect(controller.sendError, contains('invalid JSON'));
    expect(find.byKey(const ValueKey('api-response-error')), findsOneWidget);
    expect(find.textContaining('invalid JSON'), findsOneWidget);
  });

  testWidgets('assertions persist and run after a send', (tester) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);

    await _pump(tester, _page(controller));
    await _tap(tester, find.byKey(const ValueKey('api-tab-tests')));
    expect(find.byKey(const ValueKey('api-tests-empty')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('api-tests-empty-add')));
    expect(find.byKey(const ValueKey('api-tests-row-0')), findsOneWidget);
    expect(controller.selectedDraft!.tests, hasLength(1));

    await _tap(tester, find.byKey(const ValueKey('api-save')));
    await tester.pump();
    final saved = jsonDecode(client.saved.last.document) as Map;
    final savedRequest = (saved['items'] as List).single as Map;
    expect(savedRequest['tests'], hasLength(1));
    expect(savedRequest['tests'][0]['type'], 'status');

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-tests-pass')), findsOneWidget);
    expect(find.text('1 passed / 0 failed'), findsOneWidget);
  });

  testWidgets('adds and deletes team comments and saves them', (tester) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);

    await _pump(tester, _page(controller));
    await _tap(tester, find.byKey(const ValueKey('api-tab-comments')));

    expect(find.byKey(const ValueKey('api-comments-empty')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-comment-author')), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('api-comment-input')),
      'Please add a retry note.',
    );
    await tester.pump();
    await _tap(tester, find.byKey(const ValueKey('api-comment-add')));
    await tester.pump();

    final draft = controller.selectedDraft!;
    expect(draft.comments, hasLength(1));
    expect(draft.comments.single.text, 'Please add a retry note.');
    expect(draft.comments.single.author, isNotEmpty);
    expect(find.text('Please add a retry note.'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('api-comment-input')),
      'Second comment',
    );
    await tester.pump();
    await _tap(tester, find.byKey(const ValueKey('api-comment-add')));
    await tester.pump();
    expect(draft.comments, hasLength(2));

    await _tap(
      tester,
      find.byKey(ValueKey('api-comment-delete-${draft.comments.first.id}')),
    );
    await tester.pump();
    expect(draft.comments, hasLength(1));
    expect(draft.comments.single.text, 'Second comment');
    expect(find.text('Please add a retry note.'), findsNothing);

    await _tap(tester, find.byKey(const ValueKey('api-save')));
    await tester.pump();

    final saved = jsonDecode(client.saved.last.document) as Map;
    final savedComments =
        ((saved['items'] as List).single as Map)['comments'] as List;
    expect(savedComments, hasLength(1));
    expect(savedComments.single['text'], 'Second comment');
    expect(savedComments.single['author'], isNotEmpty);
    expect(savedComments.single['created_at'], isNotEmpty);
  });

  testWidgets('new-collection prompt starts with the full name selected', (
    tester,
  ) async {
    final client = _FakeApiClient();
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    expect(find.byKey(const ValueKey('api-new-menu-panel')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-new-collection')));
    final field = tester.widget<HtkTextField>(
      find.byKey(const ValueKey('api-prompt-input')),
    );
    expect(field.controller.text, 'Collection');
    expect(
      field.controller.selection,
      const TextSelection(baseOffset: 0, extentOffset: 10),
    );
  });

  testWidgets('plus menu replaces the old request and folder buttons', (
    tester,
  ) async {
    final controller = await _controller(tester, _FakeApiClient());
    controller.selectCollection(await controller.createCollection('Payments'));
    await _pump(tester, _page(controller));

    expect(find.byKey(const ValueKey('api-add-request')), findsNothing);
    expect(find.byKey(const ValueKey('api-add-folder')), findsNothing);
    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    expect(find.byKey(const ValueKey('api-new-menu-panel')), findsOneWidget);
    expect(find.text('New'), findsOneWidget);

    final order = [
      'api-new-http-request',
      'api-new-graphql-request',
      'api-new-grpc-request',
      'api-new-folder',
      'api-new-collection',
    ];
    var previous = -1.0;
    for (final key in order) {
      final item = find.byKey(ValueKey(key));
      expect(item, findsOneWidget);
      final y = tester.getTopLeft(item).dy;
      expect(y, greaterThan(previous));
      previous = y;
    }
    expect(find.text('HTTP request'), findsOneWidget);
    expect(find.text('GraphQL request'), findsOneWidget);
    expect(find.text('gRPC request'), findsOneWidget);
    expect(find.text('Folder'), findsOneWidget);
    expect(find.text('Collection'), findsOneWidget);
    expect(find.textContaining('WebSocket'), findsNothing);
    final icons = {
      'api-new-http-request': HtkIcon.http,
      'api-new-graphql-request': HtkIcon.graphql,
      'api-new-grpc-request': HtkIcon.grpc,
      'api-new-folder': HtkIcon.folder,
      'api-new-collection': HtkIcon.collection,
    };
    for (final entry in icons.entries) {
      final glyph = tester.widget<HtkGlyph>(
        find
            .descendant(
              of: find.byKey(ValueKey(entry.key)),
              matching: find.byType(HtkGlyph),
            )
            .first,
      );
      expect(glyph.icon, entry.value);
    }

    await _tap(tester, find.byKey(const ValueKey('api-new-grpc-request')));
    expect(find.byKey(const ValueKey('api-new-grpc-stream')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-new-grpc-bidi')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-new-grpc-back')));
    expect(find.byKey(const ValueKey('api-new-http-request')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    expect(find.byKey(const ValueKey('api-new-menu-panel')), findsNothing);
  });

  testWidgets('gRPC menu opens its composer and closing returns to the page', (
    tester,
  ) async {
    final client = _FakeStreamingClient();
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    await _tap(tester, find.byKey(const ValueKey('api-new-grpc-request')));
    expect(find.byKey(const ValueKey('api-new-grpc-stream')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-new-grpc-stream')));
    await tester.pump();

    expect(find.byKey(const ValueKey('api-new-menu-panel')), findsNothing);
    expect(find.byKey(const ValueKey('grpc-stream-dialog')), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    expect(find.byKey(const ValueKey('grpc-stream-dialog')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('grpc-stream-close')));
    expect(find.byKey(const ValueKey('grpc-stream-dialog')), findsNothing);
    expect(find.byKey(const ValueKey('api-builder-empty')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('plus menu creates an HTTP request', (tester) async {
    final controller = await _controller(tester, _FakeApiClient());
    final collection = await controller.createCollection('Payments');
    controller.selectCollection(collection);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    await _tap(tester, find.byKey(const ValueKey('api-new-http-request')));
    await tester.pump();

    expect(find.byKey(const ValueKey('api-new-menu-panel')), findsNothing);
    final field = tester.widget<HtkTextField>(
      find.byKey(const ValueKey('api-prompt-input')),
    );
    expect(field.controller.text, 'HTTP request');
    final request = controller.selectedStoredRequest!;
    expect(request.name, 'HTTP request');
    expect(request.spec.method, 'GET');
    expect(request.spec.body.mode, ApiBodyMode.none);
  });

  testWidgets('plus menu creates a GraphQL request preset', (tester) async {
    final controller = await _controller(tester, _FakeApiClient());
    final collection = await controller.createCollection('Payments');
    controller.selectCollection(collection);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    await _tap(tester, find.byKey(const ValueKey('api-new-graphql-request')));
    await tester.pump();

    final field = tester.widget<HtkTextField>(
      find.byKey(const ValueKey('api-prompt-input')),
    );
    expect(field.controller.text, 'GraphQL request');
    final draft = controller.selectedDraft!;
    expect(draft.name, 'GraphQL request');
    expect(draft.spec.method, 'POST');
    expect(draft.spec.body.mode, ApiBodyMode.graphql);
    expect(draft.spec.body.text, contains('query'));
    expect(draft.spec.body.graphqlVariables, '{}');
  });

  testWidgets('plus menu creates a folder', (tester) async {
    final controller = await _controller(tester, _FakeApiClient());
    final collection = await controller.createCollection('Payments');
    controller.selectCollection(collection);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    await _tap(tester, find.byKey(const ValueKey('api-new-folder')));
    await tester.pump();

    final field = tester.widget<HtkTextField>(
      find.byKey(const ValueKey('api-prompt-input')),
    );
    expect(field.controller.text, 'New folder');
    expect(collection.items.whereType<ApiFolder>(), hasLength(1));
  });

  testWidgets('URL field no longer shows the collection name prefix', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    await _pump(tester, _page(controller));

    expect(
      find.descendant(
        of: find.byKey(const ValueKey('api-builder')),
        matching: find.text('PAYMENTS'),
      ),
      findsNothing,
    );
    expect(find.byKey(const ValueKey('api-url')), findsOneWidget);
  });

  testWidgets('a failed send shows an inline error', (tester) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    client.sendError = StateError('connection refused');
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    await _pump(tester, _page(controller, size: const Size(1000, 820)));

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-response-error')), findsOneWidget);
    expect(find.textContaining('connection refused'), findsOneWidget);
  });

  testWidgets('a transport error returned by the daemon stays inline', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    client.sendResult = proto.ApiSendResponse(
      status: 0,
      error: 'dns lookup failed',
    );
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await tester.pump();
    await tester.pump();

    expect(
      find.byKey(const ValueKey('api-response-transport-error')),
      findsOneWidget,
    );
    expect(find.textContaining('dns lookup failed'), findsOneWidget);
  });

  testWidgets('history reopens a request into the builder', (tester) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    client.historyEntries = [
      proto.ApiHistoryEntry(
        id: 'h1',
        method: 'PUT',
        url: 'https://api.test/v1/reopen',
        status: 204,
        durationMs: Int64(5),
        startedAtUnixMs: Int64(1764342000000),
        requestDocument: jsonEncode({
          'method': 'PUT',
          'url': 'https://api.test/v1/reopen?x=2',
          'headers': [
            {'name': 'Accept', 'value': 'application/json'},
          ],
          'body': {'mode': 'raw', 'text': 'hello'},
        }),
      ),
    ];
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-sidebar-history')));
    expect(find.byKey(const ValueKey('api-history-h1')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-history-h1')));
    await tester.pump();

    final draft = controller.selectedDraft!;
    expect(draft.spec.method, 'PUT');
    expect(draft.spec.url, 'https://api.test/v1/reopen');
    expect(draft.params.single.key, 'x');
    expect(find.byKey(const ValueKey('api-builder')), findsOneWidget);
    expect(find.text('PUT'), findsWidgets);
  });

  testWidgets('Postman import and export round-trip through the UI', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-api-export-');
    addTearDown(() => temp.deleteSync(recursive: true));
    final client = _FakeApiClient();
    final controller = await _controller(
      tester,
      client,
      downloadDirectory: temp.path,
    );
    await _pump(tester, _page(controller));

    await _openImportDialog(tester);
    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      jsonEncode({
        'info': {'name': 'Imported'},
        'item': [
          {
            'name': 'Ping',
            'request': {'method': 'GET', 'url': 'https://api.test/ping'},
          },
        ],
      }),
    );
    await _tap(tester, find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(find.text('Imported'), findsWidgets);
    expect(controller.collections.single.name, 'Imported');
    expect(client.saved, isNotEmpty);

    await _tap(tester, find.byKey(const ValueKey('api-export-postman')));
    expect(find.byKey(const ValueKey('api-export-panel')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-export-confirm')));
    await tester.pump();
    await tester.pump();

    final path =
        '${temp.path}${Platform.pathSeparator}htk-imported.postman.json';
    final file = File(path);
    expect(file.existsSync(), isTrue);
    final exported = jsonDecode(file.readAsStringSync()) as Map;
    expect(exported['info']['name'], 'Imported');
    expect(find.byKey(const ValueKey('api-export-status')), findsOneWidget);
  });

  testWidgets('team bundle action opens the encrypted bundle dialog', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-team-bundle')));

    expect(
      find.byKey(const ValueKey('api-team-bundle-dialog')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-team-bundle-tab-export')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-team-bundle-tab-import')),
      findsOneWidget,
    );
  });

  testWidgets('import opens one dialog with a format dropdown', (tester) async {
    final client = _FakeApiClient();
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    await _openImportDialog(tester);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('api-import-format-label')))
          .data,
      'Auto-detect',
    );
    await _tap(tester, find.byKey(const ValueKey('api-import-format')));
    for (final name in ['auto', 'postman', 'openapi', 'httpFile', 'insomnia']) {
      expect(
        find.byKey(ValueKey('api-import-format-option-$name')),
        findsOneWidget,
      );
    }
    await _tap(
      tester,
      find.byKey(const ValueKey('api-import-format-option-openapi')),
    );
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('api-import-format-label')))
          .data,
      'OpenAPI 3 (JSON/YAML)',
    );
    expect(
      find.byKey(const ValueKey('api-import-format-options')),
      findsNothing,
    );

    await _tap(tester, find.byKey(const ValueKey('api-import-close')));
    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
  });

  testWidgets('auto-detect imports a .http document from the unified dialog', (
    tester,
  ) async {
    final client = _FakeApiClient();
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    await _openImportDialog(tester);
    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      '### Ping\nGET https://api.test/ping\n',
    );
    await _tap(tester, find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(controller.collections.single.name, 'Imported .http requests');
    expect(controller.collections.single.requests.single.name, 'Ping');
    expect(
      controller.collections.single.requests.single.spec.url,
      'https://api.test/ping',
    );
    expect(client.saved, isNotEmpty);
  });

  testWidgets('explicit .http format imports requests and saves a collection', (
    tester,
  ) async {
    final client = _FakeApiClient();
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    await _openImportDialog(tester);
    await _tap(tester, find.byKey(const ValueKey('api-import-format')));
    await _tap(
      tester,
      find.byKey(const ValueKey('api-import-format-option-httpFile')),
    );
    await tester.enterText(find.byKey(const ValueKey('api-import-source')), '''
@base = https://api.test

### Ping
GET {{base}}/ping
Accept: application/json

### Create
POST {{base}}/items
Content-Type: application/json

{"name":"Ada"}
> {%
  client.test("ok", function () {});
%}
''');
    await tester.enterText(
      find.byKey(const ValueKey('api-import-name')),
      'HTTP requests',
    );
    await _tap(tester, find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(controller.collections.single.name, 'HTTP requests');
    expect(controller.collections.single.requests.length, 2);
    expect(controller.selectedCollection?.name, 'HTTP requests');
    expect(client.saved, isNotEmpty);

    final document = jsonDecode(client.saved.last.document) as Map;
    final items = document['items'] as List;
    expect(items.length, 2);
    expect((items.first as Map)['name'], 'Ping');
    expect((items.first as Map)['url'], 'https://api.test/ping');
    expect((items.last as Map)['name'], 'Create');
    expect((items.last as Map)['body']['mode'], 'json');
  });

  testWidgets('Insomnia format imports and saves a collection', (tester) async {
    final client = _FakeApiClient();
    final controller = await _controller(tester, client);
    await _pump(tester, _page(controller));

    await _openImportDialog(tester);
    await _tap(tester, find.byKey(const ValueKey('api-import-format')));
    await _tap(
      tester,
      find.byKey(const ValueKey('api-import-format-option-insomnia')),
    );

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      jsonEncode({
        '_type': 'export',
        '__export_format': 4,
        'resources': [
          {'_id': 'wrk_1', '_type': 'workspace', 'name': 'Insomnia API'},
          {
            '_id': 'req_1',
            '_type': 'request',
            'parentId': 'wrk_1',
            'name': 'Ping',
            'method': 'GET',
            'url': 'https://api.test/ping',
          },
        ],
      }),
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-import-name')),
      'From Insomnia',
    );
    await _tap(tester, find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(controller.collections.single.name, 'From Insomnia');
    expect(controller.collections.single.requests.single.name, 'Ping');
    expect(client.saved, isNotEmpty);

    final document = jsonDecode(client.saved.last.document) as Map;
    expect(document['name'], 'From Insomnia');
    final request = (document['items'] as List).single as Map;
    expect(request['name'], 'Ping');
    expect(request['url'], 'https://api.test/ping');
  });

  testWidgets('OpenAPI import creates environment and details', (tester) async {
    final client = _FakeApiClient();
    final temp = Directory.systemTemp.createTempSync('htk-openapi-import');
    addTearDown(() {
      if (temp.existsSync()) temp.deleteSync(recursive: true);
    });
    final environmentStore = ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    );
    final controller = await _controller(
      tester,
      client,
      environmentStore: environmentStore,
    );
    await _pump(tester, _page(controller));

    await _openImportDialog(tester);

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      jsonEncode({
        'openapi': '3.1.0',
        'info': {'title': 'Pets', 'version': '1'},
        'servers': [
          {'url': 'https://api.test'},
        ],
        'paths': {
          '/pets': {
            'get': {
              'summary': 'List pets',
              'description': 'Returns every pet.',
              'responses': {
                '200': {'description': 'ok'},
              },
            },
          },
        },
      }),
    );
    await _tap(tester, find.byKey(const ValueKey('api-import-submit')));
    for (var i = 0; i < 8; i++) {
      await tester.pump(const Duration(milliseconds: 20));
    }

    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(client.saved, isNotEmpty);
    final document = jsonDecode(client.saved.last.document) as Map;
    expect(document['name'], 'Pets');
    expect(document['variables'], isEmpty);
    final request = (document['items'] as List).single as Map;
    expect(request['name'], 'List pets');
    expect(request['url'], '{{baseUrl}}/pets');
    final details = request['documentation'] as Map;
    expect(details['description'], 'Returns every pet.');
    expect(controller.globals.variables, isEmpty);
    expect(controller.environments, hasLength(1));
    final environment = controller.environments.single;
    expect(environment.name, 'Pets');
    expect(environment.variables.single.key, 'baseUrl');
    expect(environment.variables.single.value, 'https://api.test');
    expect(controller.activeEnvironmentId, environment.id);
  });

  testWidgets('OpenAPI info icon opens and closes API details', (tester) async {
    final collection = _seedCollection();
    collection.requests.single.documentation = {
      'summary': 'List payments',
      'description': 'Returns every payment.',
      'operationId': 'listPayments',
      'responses': {
        '200': {'description': 'ok'},
      },
    };
    final client = _FakeApiClient(collections: [collection]);
    final controller = await _controller(tester, client);
    controller.selectCollection(collection);
    controller.selectRequest(collection.requests.single);
    await _pump(tester, _page(controller));

    expect(find.byKey(const ValueKey('api-details-button')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-details-button')));
    await tester.pump();
    expect(find.byKey(const ValueKey('api-details-dialog')), findsOneWidget);
    expect(find.text('API details'), findsOneWidget);
    expect(find.text('listPayments'), findsOneWidget);
    expect(find.text('Returns every payment.'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('api-details-close')));
    await tester.pump();
    expect(find.byKey(const ValueKey('api-details-dialog')), findsNothing);
  });

  testWidgets('requests without OpenAPI details have no info icon', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    await _pump(tester, _page(controller));

    expect(find.byKey(const ValueKey('api-details-button')), findsNothing);
  });

  testWidgets('offline state is visible and network actions are disabled', (
    tester,
  ) async {
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.collections = [_seedCollection()];
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    await _pump(tester, _page(controller));

    expect(find.byKey(const ValueKey('api-offline')), findsOneWidget);
    expect(controller.connected, isFalse);
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('api-send')))
          .onPressed,
      isNull,
    );
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('api-save')))
          .onPressed,
      isNull,
    );
  });

  testWidgets('typing in the request skips variable preview recomputation', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = _CountingWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);
    await controller.loadCollections();
    await controller.loadHistory();
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);

    await _pump(tester, _page(controller));
    final baseline = controller.previewCalls;
    expect(baseline, greaterThan(0));

    final url = find.byKey(const ValueKey('api-url'));
    await tester.enterText(url, 'https://api.test/v1/a');
    await tester.pump();
    await tester.enterText(url, 'https://api.test/v1/ab');
    await tester.pump();

    expect(controller.previewCalls, baseline);
    expect(controller.selectedDraft!.spec.url, 'https://api.test/v1/ab');
    expect(find.byKey(const ValueKey('api-dirty')), findsOneWidget);
  });

  testWidgets('response stacks below the builder under 1100 px', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);

    await _pump(tester, _page(controller, size: const Size(980, 820)));
    final builder = tester.getRect(find.byKey(const ValueKey('api-builder')));
    final response = tester.getRect(find.byKey(const ValueKey('api-response')));
    expect(response.top, greaterThan(builder.top));

    await _pump(tester, _page(controller, size: const Size(1280, 820)));
    final wideBuilder = tester.getRect(
      find.byKey(const ValueKey('api-builder')),
    );
    final wideResponse = tester.getRect(
      find.byKey(const ValueKey('api-response')),
    );
    expect(wideResponse.left, greaterThan(wideBuilder.left));
  });
  _phase2Main();
}

void _phase2Main() {
  late Directory temp;
  late ApiEnvironmentStore environmentStore;
  late MemorySecretStore secrets;

  Future<ApiWorkspaceController> phase2Controller(
    WidgetTester tester,
    _FakeApiClient client,
  ) async {
    temp = Directory.systemTemp.createTempSync('htk-api-page2');
    addTearDown(() {
      if (temp.existsSync()) temp.deleteSync(recursive: true);
    });
    environmentStore = ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    );
    secrets = MemorySecretStore();
    return _controller(
      tester,
      client,
      environmentStore: environmentStore,
      secretStore: secrets,
    );
  }

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 20));
    }
  }

  Future<ApiRequest> openSeededRequest(
    WidgetTester tester,
    _FakeApiClient client,
    ApiWorkspaceController controller,
  ) async {
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.single);
    await _pump(tester, _page(controller));
    return controller.selectedDraft!;
  }

  Future<void> openGraphqlFromMenu(WidgetTester tester) async {
    await _tap(tester, find.byKey(const ValueKey('api-new-menu')));
    await _tap(tester, find.byKey(const ValueKey('api-new-graphql-request')));
    await tester.pump();
    await _tap(tester, find.byKey(const ValueKey('api-prompt-cancel')));
    await tester.pump();
    expect(find.byKey(const ValueKey('api-graphql-query')), findsOneWidget);
  }

  testWidgets('collection actions are icons and delete asks for confirmation', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(tester, client);
    controller.selectCollection(controller.collections.single);
    await _pump(tester, _page(controller));

    expect(find.byKey(const ValueKey('api-rename')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-delete')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('api-delete')));
    expect(find.byKey(const ValueKey('api-delete-dialog')), findsOneWidget);
    expect(client.documents, hasLength(1));

    await _tap(tester, find.byKey(const ValueKey('api-delete-cancel')));
    expect(find.byKey(const ValueKey('api-delete-dialog')), findsNothing);
    expect(client.documents, hasLength(1));

    await _tap(tester, find.byKey(const ValueKey('api-delete')));
    await _tap(tester, find.byKey(const ValueKey('api-delete-confirm')));
    await settle(tester);
    expect(client.documents, isEmpty);
  });

  testWidgets('selector shows globals and environments can be deleted', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await phase2Controller(tester, client);
    final environment = await controller.createEnvironment('Local');
    controller.selectEnvironment(null);
    await controller.saveGlobals(
      ApiGlobals(
        variables: [ApiVariable(key: 'region', value: 'eu')],
      ),
    );
    await openSeededRequest(tester, client, controller);

    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('api-environment-name')))
          .data,
      'Globals · 1',
    );

    await _tap(tester, find.byKey(const ValueKey('api-environment-selector')));
    await _tap(
      tester,
      find.byKey(ValueKey('api-env-delete-${environment.id}')),
    );
    expect(find.byKey(const ValueKey('api-env-delete-dialog')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-env-delete-confirm')));
    await settle(tester);
    expect(controller.environments, isEmpty);

    await _tap(tester, find.byKey(const ValueKey('api-env-globals-clear')));
    await _tap(tester, find.byKey(const ValueKey('api-env-delete-confirm')));
    await settle(tester);
    expect(controller.globals.variables, isEmpty);

    await _tap(tester, find.byKey(const ValueKey('api-env-close')));
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('api-environment-name')))
          .data,
      'No environment',
    );
  });

  group('Phase 2 environments', () {
    testWidgets('selector opens the editor, saves and masks a secret', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);

      expect(
        find.byKey(const ValueKey('api-environment-selector')),
        findsOneWidget,
      );
      await _tap(
        tester,
        find.byKey(const ValueKey('api-environment-selector')),
      );
      expect(
        find.byKey(const ValueKey('api-environment-panel')),
        findsOneWidget,
      );

      await _tap(tester, find.byKey(const ValueKey('api-env-new')));
      await settle(tester);
      expect(controller.environments.length, 1);
      final environment = controller.environments.single;

      await tester.enterText(
        find.byKey(const ValueKey('api-env-name')),
        'Local',
      );
      await _tap(tester, find.byKey(const ValueKey('api-env-add-variable')));
      await settle(tester);
      await tester.enterText(
        find.byKey(const ValueKey('api-env-key-0')),
        'token',
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-env-value-0')),
        's3cret',
      );
      await _tap(tester, find.byKey(const ValueKey('api-env-secret-0')));
      await _tap(tester, find.byKey(const ValueKey('api-env-save')));
      await settle(tester);

      expect(environment.name, 'Local');
      expect(environment.variables.single.key, 'token');
      expect(environment.variables.single.secret, isTrue);
      expect(environment.variables.single.value, '');
      final account = apiEnvironmentSecretAccount(environment.id, 'token');
      expect(await secrets.read(account), 's3cret');
      expect(
        File(environmentStore.pathFor(environment.id)).readAsStringSync(),
        isNot(contains('s3cret')),
      );
      expect(controller.activeEnvironmentId, environment.id);
      expect(find.text('••••'), findsWidgets);

      await _tap(tester, find.byKey(const ValueKey('api-env-close')));
      expect(find.byKey(const ValueKey('api-environment-panel')), findsNothing);
      expect(
        tester
            .widget<Text>(find.byKey(const ValueKey('api-environment-name')))
            .data,
        'Local',
      );
    });

    testWidgets('switches the active environment and shows globals', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      final first = await controller.createEnvironment('Local');
      final second = await controller.createEnvironment('Staging');
      controller.selectEnvironment(first.id);
      await openSeededRequest(tester, client, controller);

      await _tap(
        tester,
        find.byKey(const ValueKey('api-environment-selector')),
      );
      await _tap(tester, find.byKey(ValueKey('api-env-row-${second.id}')));
      await settle(tester);
      await _tap(tester, find.byKey(const ValueKey('api-env-activate')));
      await settle(tester);
      expect(controller.activeEnvironmentId, second.id);

      await _tap(tester, find.byKey(const ValueKey('api-env-globals')));
      expect(find.text('Workspace globals'), findsOneWidget);
      await _tap(tester, find.byKey(const ValueKey('api-env-add-variable')));
      await settle(tester);
      await tester.enterText(
        find.byKey(const ValueKey('api-env-key-0')),
        'globalKey',
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-env-value-0')),
        'globalValue',
      );
      await _tap(tester, find.byKey(const ValueKey('api-env-save')));
      await settle(tester);
      expect(controller.globals.variables.single.key, 'globalKey');
      expect(controller.globals.variables.single.value, 'globalValue');
    });
  });

  group('Phase 2 auth and bodies', () {
    testWidgets('auth tabs expose every type and API key headers', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);
      await _tap(tester, find.byKey(const ValueKey('api-tab-auth')));

      for (final type in [
        'inherit',
        'session',
        'none',
        'basic',
        'bearer',
        'apiKey',
        'oauth2',
        'digest',
      ]) {
        expect(find.byKey(ValueKey('api-auth-$type')), findsOneWidget);
      }
      await _tap(tester, find.byKey(const ValueKey('api-auth-session')));
      expect(
        find.byKey(const ValueKey('api-auth-session-note')),
        findsOneWidget,
      );
      await _tap(tester, find.byKey(const ValueKey('api-auth-apiKey')));
      await tester.enterText(
        find.byKey(const ValueKey('api-auth-apikey-name')),
        'X-Api-Key',
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-auth-apikey-value')),
        'secret-value',
      );
      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await settle(tester);

      final sent = jsonDecode(client.lastSendDocument!) as Map;
      expect(
        (sent['headers'] as List).cast<Map>().any(
          (header) =>
              header['name'] == 'X-Api-Key' &&
              header['value'] == 'secret-value',
        ),
        isTrue,
      );
    });

    testWidgets('OAuth refresh grant edits and stores the refresh token', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);
      await _tap(tester, find.byKey(const ValueKey('api-tab-auth')));
      await _tap(tester, find.byKey(const ValueKey('api-auth-oauth2')));
      await _tap(
        tester,
        find.byKey(const ValueKey('api-auth-oauth-refresh-token')),
      );
      expect(
        find.byKey(const ValueKey('api-auth-oauth-refresh-token-value')),
        findsOneWidget,
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-auth-oauth-refresh-token-value')),
        'refresh-1',
      );
      await settle(tester);

      final auth = controller.selectedDraft!.auth;
      expect(auth.oauthGrant, ApiOAuth2Grant.refreshToken);
      expect(auth.oauthRefreshToken, 'refresh-1');
      expect(
        find.byKey(const ValueKey('api-auth-oauth-refresh-note')),
        findsOneWidget,
      );
    });

    testWidgets('digest auth is sent in the auth object, not a header', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);
      await _tap(tester, find.byKey(const ValueKey('api-tab-auth')));
      await _tap(tester, find.byKey(const ValueKey('api-auth-digest')));
      await tester.enterText(
        find.byKey(const ValueKey('api-auth-username')),
        'digest-user',
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-auth-password')),
        'digest-pass',
      );
      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await settle(tester);

      final sent = jsonDecode(client.lastSendDocument!) as Map;
      expect(sent['auth'], {
        'type': 'digest',
        'username': 'digest-user',
        'password': 'digest-pass',
      });
      expect(
        (sent['headers'] as List).cast<Map>().any(
          (header) => header['name'] == 'Authorization',
        ),
        isFalse,
      );
      expect(sent['context_id'], 'col_1');
      expect((sent['settings'] as Map)['cookies'], isTrue);
    });

    testWidgets('multipart rows validate a missing file and send fields', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      final draft = await openSeededRequest(tester, client, controller);

      await _tap(tester, find.byKey(const ValueKey('api-tab-body')));
      await _tap(tester, find.byKey(const ValueKey('api-body-mode-multipart')));
      await _tap(tester, find.byKey(const ValueKey('api-multipart-add-text')));
      await _tap(tester, find.byKey(const ValueKey('api-multipart-add-file')));
      await settle(tester);
      final text = draft.spec.body.multipart[0];
      final file = draft.spec.body.multipart[1];
      await tester.enterText(
        find.byKey(ValueKey('api-multipart-name-${text.id}')),
        'title',
      );
      await tester.enterText(
        find.byKey(ValueKey('api-multipart-value-${text.id}')),
        'hello',
      );
      await tester.enterText(
        find.byKey(ValueKey('api-multipart-name-${file.id}')),
        'file',
      );
      final missing = '${temp.path}/missing.txt';
      await tester.enterText(
        find.byKey(ValueKey('api-multipart-value-${file.id}')),
        missing,
      );
      await settle(tester);
      expect(
        find.byKey(ValueKey('api-multipart-missing-${file.id}')),
        findsOneWidget,
      );

      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await settle(tester);
      expect(client.lastSendDocument, isNull);
      expect(controller.sendError, contains('does not exist'));

      final upload = File('${temp.path}/a.txt')..writeAsStringSync('bytes');
      await tester.enterText(
        find.byKey(ValueKey('api-multipart-value-${file.id}')),
        upload.path,
      );
      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await settle(tester);
      final sent = jsonDecode(client.lastSendDocument!) as Map;
      expect((sent['body'] as Map)['mode'], 'multipart');
      final fields =
          ((sent['body'] as Map)['multipart'] as Map)['fields'] as List;
      expect(fields[0], {'name': 'title', 'value': 'hello'});
      expect((fields[1] as Map)['path'], upload.path);
      expect((fields[1] as Map)['name'], 'file');
    });

    testWidgets('GraphQL serializes query and variables into text', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);

      await openGraphqlFromMenu(tester);
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-query')),
        'query { viewer { id } }',
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-variables')),
        '{"id": 7}',
      );
      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await settle(tester);

      final sent = jsonDecode(client.lastSendDocument!) as Map;
      final body = sent['body'] as Map;
      expect(body['mode'], 'graphql');
      final envelope = jsonDecode(body['text'] as String) as Map;
      expect(envelope['query'], 'query { viewer { id } }');
      expect(envelope['variables'], {'id': 7});
      expect(
        (sent['headers'] as List).cast<Map>().any(
          (header) =>
              header['name'] == 'Content-Type' &&
              header['value'] == 'application/json',
        ),
        isTrue,
      );
    });

    testWidgets('GraphQL persisted query replaces the full query text', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);

      await openGraphqlFromMenu(tester);
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-query')),
        'query Viewer { viewer { id } }',
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-variables')),
        '{"id": 7}',
      );
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-persisted-query')),
        'has spaces',
      );
      await tester.pump();
      expect(
        find.byKey(const ValueKey('api-graphql-persisted-query-invalid')),
        findsOneWidget,
      );

      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-persisted-query')),
        'abc123',
      );
      await tester.pump();
      expect(
        find.byKey(const ValueKey('api-graphql-persisted-query-invalid')),
        findsNothing,
      );

      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await settle(tester);

      final sent = jsonDecode(client.lastSendDocument!) as Map;
      final envelope =
          jsonDecode((sent['body'] as Map)['text'] as String) as Map;
      expect(envelope['query'], isNull);
      expect(envelope['operationName'], 'Viewer');
      expect(envelope['variables'], {'id': 7});
      expect(envelope['extensions'], {
        'persistedQuery': {'version': 1, 'sha256Hash': 'abc123'},
      });
    });

    testWidgets('invalid GraphQL variables are flagged', (tester) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);
      await openGraphqlFromMenu(tester);
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-variables')),
        '{bad',
      );
      await settle(tester);
      expect(
        find.byKey(const ValueKey('api-graphql-variables-invalid')),
        findsOneWidget,
      );
    });

    testWidgets('GraphQL response summary shows warnings and findings', (
      tester,
    ) async {
      final client = _FakeApiClient(collections: [_seedCollection()]);
      client.sendResult = proto.ApiSendResponse(
        status: 200,
        body: utf8.encode(
          jsonEncode({
            'data': {
              'viewer': {'id': '1'},
            },
            'errors': [
              {
                'message': 'Avatar unavailable',
                'path': ['viewer', 'avatar'],
              },
            ],
          }),
        ),
        headers: [
          proto.Header(name: 'content-type', value: 'application/json'),
        ],
      );
      final controller = await phase2Controller(tester, client);
      await openSeededRequest(tester, client, controller);

      await openGraphqlFromMenu(tester);
      await tester.enterText(
        find.byKey(const ValueKey('api-graphql-query')),
        'query Viewer { viewer { id } }',
      );
      await _tap(tester, find.byKey(const ValueKey('api-send')));
      await settle(tester);

      expect(find.text('GraphQL response'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('api-graphql-response-summary')),
        findsOneWidget,
      );
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('api-graphql-response-label')),
            )
            .data,
        'Warning',
      );
      // The normal body renderer stays visible below the summary.
      expect(find.byKey(const ValueKey('api-response-body')), findsOneWidget);
      expect(
        find.byKey(const ValueKey('api-graphql-finding-partial_success')),
        findsNothing,
      );

      await _tap(
        tester,
        find.byKey(const ValueKey('api-graphql-response-toggle')),
      );
      await settle(tester);
      expect(
        find.byKey(const ValueKey('api-graphql-finding-partial_success')),
        findsOneWidget,
      );
      expect(
        find.text('Avatar unavailable (path: viewer.avatar)'),
        findsOneWidget,
      );
    });
  });
}
