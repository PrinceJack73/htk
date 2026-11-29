import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_client_page.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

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
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    lastSendDocument = document;
    if (sendError != null) throw sendError!;
    return sendResult;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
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
          child: ApiClientPage(controller: controller, monacoEnabled: false),
        ),
      ),
    ),
  ),
);

Future<ApiWorkspaceController> _controller(
  WidgetTester tester,
  _FakeApiClient client, {
  String? downloadDirectory,
}) async {
  final controller = ApiWorkspaceController(
    downloadDirectory: downloadDirectory,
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

void main() {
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
      },
    });

    expect(find.text('201'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-response-body')), findsOneWidget);
    expect(find.textContaining('application/json'), findsWidgets);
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

    await _tap(tester, find.byKey(const ValueKey('api-import-postman')));
    await tester.enterText(
      find.byKey(const ValueKey('api-postman-source')),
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
    await _tap(tester, find.byKey(const ValueKey('api-postman-import')));
    await tester.pump();
    await tester.pump();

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
}
