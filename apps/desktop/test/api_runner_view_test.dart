import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_client_page.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/api/assertions.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _FakeApiClient implements CaptureClient {
  _FakeApiClient({List<ApiCollection> collections = const []}) {
    documents = [
      for (final collection in collections)
        proto.ApiCollectionDocument(
          id: collection.id,
          name: collection.name,
          document: collection.toJsonString(),
        ),
    ];
  }

  List<proto.ApiCollectionDocument> documents = [];
  final List<proto.ApiCollectionDocument> saved = [];
  final List<String> sent = [];
  proto.ApiSendResponse Function(String url)? respond;
  Completer<void>? gate;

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
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => proto.ApiHistoryResponse(entries: [], total: 0);

  @override
  Future<void> clearApiHistory() async {}

  @override
  Future<void> deleteApiCollection(String id) async {
    documents = documents.where((item) => item.id != id).toList();
  }

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    sent.add(document);
    final decoded = jsonDecode(document) as Map;
    final url = decoded['url'] as String? ?? '';
    final response =
        respond?.call(url) ??
        proto.ApiSendResponse(status: 200, body: utf8.encode('{}'));
    final gate = this.gate;
    if (gate != null) await gate.future;
    return response;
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

ApiRequest _request(
  String id,
  String path, {
  List<ApiKeyValue> headers = const [],
  List<ApiAssertion> tests = const [],
  List<ApiExtraction> extract = const [],
}) => ApiRequest(
  id: id,
  name: id,
  spec: ApiRequestSpec(
    method: 'GET',
    url: 'https://api.test$path',
    headers: headers,
  ),
  tests: tests,
  extract: extract,
);

ApiCollection _seed({bool withExtraction = true}) => ApiCollection(
  id: 'col_1',
  name: 'Payments',
  items: [
    _request(
      'req_login',
      '/login',
      extract: withExtraction
          ? [
              ApiExtraction(
                name: 'token',
                source: ApiExtractionSource.header,
                path: 'X-Token',
              ),
            ]
          : const [],
    ),
    _request(
      'req_me',
      '/me',
      headers: [ApiKeyValue(key: 'Authorization', value: 'Bearer {{token}}')],
    ),
  ],
);

Widget _page(ApiWorkspaceController controller) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1280, 820)),
      child: Align(
        alignment: Alignment.topLeft,
        child: SizedBox(
          width: 1280,
          height: 820,
          child: ApiClientPage(controller: controller, monacoEnabled: false),
        ),
      ),
    ),
  ),
);

Future<void> _pump(WidgetTester tester, Widget widget) async {
  tester.view.physicalSize = const Size(1280, 820);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(widget);
  await tester.pump();
  await tester.pump();
}

Future<void> _settle(WidgetTester tester, [int turns = 12]) async {
  for (var i = 0; i < turns; i++) {
    await tester.pump(const Duration(milliseconds: 10));
  }
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pump();
}

void main() {
  late Directory temp;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('htk-runner-view');
  });

  tearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  Future<ApiWorkspaceController> controllerFor(
    WidgetTester tester,
    _FakeApiClient client, {
    List<ApiCollection>? collections,
    bool connected = true,
  }) async {
    final controller = ApiWorkspaceController(downloadDirectory: temp.path);
    addTearDown(controller.dispose);
    if (connected) {
      controller.setClient(client, connected: true);
      await controller.loadCollections();
    }
    if (collections != null) {
      controller.collections = collections;
      controller.selectCollection(collections.first);
    }
    return controller;
  }

  testWidgets('runner tab runs iterations, streams rows and exports a report', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seed()]);
    client.respond = (url) => url.contains('/login')
        ? proto.ApiSendResponse(
            status: 201,
            headers: [proto.Header(name: 'x-token', value: 'tok-1')],
            body: utf8.encode('{"id":1}'),
            durationMs: Int64(4),
          )
        : proto.ApiSendResponse(
            status: 200,
            body: utf8.encode('{"ok":true}'),
            durationMs: Int64(3),
          );
    final controller = await controllerFor(
      tester,
      client,
      collections: [
        ApiCollection(id: 'col_1', name: 'Payments', items: _seed().items),
      ],
    );
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-sidebar-runner')));
    expect(find.byKey(const ValueKey('api-runner')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-runner-target')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-runner-iterations')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-runner-data-path')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-runner-stop-on-failure')),
      findsOneWidget,
    );
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('api-runner-stop')))
          .onPressed,
      isNull,
    );

    await tester.enterText(
      find.byKey(const ValueKey('api-runner-iterations')),
      '2',
    );
    await tester.pump();
    await _tap(tester, find.byKey(const ValueKey('api-runner-run')));
    await _settle(tester);

    expect(client.sent, hasLength(4));
    final second = jsonDecode(client.sent[1]) as Map;
    expect(
      ((second['headers'] as List).cast<Map>()).singleWhere(
        (header) => header['name'] == 'Authorization',
      )['value'],
      'Bearer tok-1',
    );
    expect(find.text('4 passed / 0 failed'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-runner-row-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-runner-progress')), findsOneWidget);
    expect(find.text('{{token}} = tok-1'), findsWidgets);

    final reports = temp
        .listSync()
        .whereType<File>()
        .where(
          (file) =>
              file.uri.pathSegments.last.startsWith('htk-run-payments-') &&
              file.path.endsWith('.json'),
        )
        .toList();
    expect(reports, hasLength(1));
    final report = reports.single;
    expect(jsonDecode(report.readAsStringSync())['summary']['passed'], 4);
    expect(
      RegExp(r'htk-run-payments-\d{8}-\d{6}\.json$').hasMatch(report.path),
      isTrue,
    );

    // The Export action rewrites the same report.
    report.deleteSync();
    await _tap(tester, find.byKey(const ValueKey('api-runner-export')));
    await _settle(tester);
    expect(report.existsSync(), isTrue);
  });

  testWidgets('stop-on-failure stops after the failing request', (
    tester,
  ) async {
    final collection = ApiCollection(
      id: 'col_stop',
      name: 'Stop',
      items: [
        _request('req_one', '/one'),
        _request(
          'req_two',
          '/two',
          tests: [
            ApiAssertion(
              type: ApiAssertionType.status,
              operator: ApiAssertionOperator.equals,
              expected: '200',
            ),
          ],
        ),
        _request('req_three', '/three'),
      ],
    );
    final client = _FakeApiClient(collections: [collection]);
    client.respond = (url) => url.endsWith('/two')
        ? proto.ApiSendResponse(status: 500, body: utf8.encode('{}'))
        : proto.ApiSendResponse(status: 200, body: utf8.encode('{}'));
    final controller = await controllerFor(
      tester,
      client,
      collections: [collection],
    );
    await _pump(tester, _page(controller));
    await _tap(tester, find.byKey(const ValueKey('api-sidebar-runner')));

    await _tap(
      tester,
      find.byKey(const ValueKey('api-runner-stop-on-failure')),
    );
    expect(controller.runStopOnFailure, isTrue);
    await _tap(tester, find.byKey(const ValueKey('api-runner-run')));
    await _settle(tester);

    expect(client.sent, hasLength(2));
    expect(controller.run!.stopped, isTrue);
    expect(controller.run!.rows, hasLength(2));
    expect(find.text('1 passed / 1 failed'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-runner-stopped')), findsOneWidget);
  });

  testWidgets('Stop cancels after the in-flight request and blocks overlaps', (
    tester,
  ) async {
    final collection = ApiCollection(
      id: 'col_stop',
      name: 'Stop',
      items: [_request('req_one', '/one'), _request('req_two', '/two')],
    );
    final client = _FakeApiClient(collections: [collection]);
    client.gate = Completer<void>();
    final controller = await controllerFor(
      tester,
      client,
      collections: [collection],
    );
    await _pump(tester, _page(controller));
    await _tap(tester, find.byKey(const ValueKey('api-sidebar-runner')));
    await _tap(tester, find.byKey(const ValueKey('api-runner-run')));
    await _settle(tester, 4);

    expect(controller.running, isTrue);
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('api-runner-run')))
          .onPressed,
      isNull,
    );
    final stop = tester.widget<HtkButton>(
      find.byKey(const ValueKey('api-runner-stop')),
    );
    expect(stop.onPressed, isNotNull);

    await _tap(tester, find.byKey(const ValueKey('api-runner-stop')));
    client.gate!.complete();
    await _settle(tester);

    expect(client.sent, hasLength(1));
    expect(controller.run!.rows, hasLength(1));
    expect(controller.run!.stopped, isTrue);
    expect(controller.running, isFalse);
  });

  testWidgets('data file validates inline and determines iterations', (
    tester,
  ) async {
    final collection = ApiCollection(
      id: 'col_data',
      name: 'Data',
      items: [_request('req_one', '/one')],
    );
    final client = _FakeApiClient(collections: [collection]);
    final controller = await controllerFor(
      tester,
      client,
      collections: [collection],
    );
    await _pump(tester, _page(controller));
    await _tap(tester, find.byKey(const ValueKey('api-sidebar-runner')));

    final csv = File('${temp.path}/rows.csv')
      ..writeAsStringSync('id,name\n1,Ada\n2,Grace\n');
    await tester.enterText(
      find.byKey(const ValueKey('api-runner-data-path')),
      csv.path,
    );
    await tester.pump();
    expect(
      find.byKey(const ValueKey('api-runner-data-summary')),
      findsOneWidget,
    );
    expect(find.textContaining('CSV · 2 rows · 2 columns'), findsOneWidget);

    // Iterations come from the data file even though the field says 5.
    await tester.enterText(
      find.byKey(const ValueKey('api-runner-iterations')),
      '5',
    );
    await tester.pump();
    await _tap(tester, find.byKey(const ValueKey('api-runner-run')));
    await _settle(tester);
    expect(client.sent, hasLength(2));
    expect(find.text('2 passed / 0 failed'), findsOneWidget);

    final invalid = File('${temp.path}/bad.csv')
      ..writeAsStringSync('a,a\n1,2\n');
    await tester.enterText(
      find.byKey(const ValueKey('api-runner-data-path')),
      invalid.path,
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('api-runner-data-error')), findsOneWidget);
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('api-runner-run')))
          .onPressed,
      isNull,
    );
  });

  testWidgets('folder target runs only that folder in order', (tester) async {
    final collection = ApiCollection(
      id: 'col_folder',
      name: 'Folders',
      items: [
        ApiFolder(
          id: 'fld_a',
          name: 'Group',
          items: [
            _request('req_in', '/inside'),
            ApiFolder(
              id: 'fld_b',
              name: 'Nested',
              items: [_request('req_nested', '/nested')],
            ),
          ],
        ),
        _request('req_out', '/outside'),
      ],
    );
    final client = _FakeApiClient(collections: [collection]);
    final controller = await controllerFor(
      tester,
      client,
      collections: [collection],
    );
    await _pump(tester, _page(controller));
    await _tap(tester, find.byKey(const ValueKey('api-sidebar-runner')));
    await _tap(tester, find.byKey(const ValueKey('api-runner-target')));
    expect(
      find.byKey(const ValueKey('api-runner-target-menu')),
      findsOneWidget,
    );
    await _tap(
      tester,
      find.byKey(const ValueKey('api-runner-target-folder-fld_a')),
    );
    expect(find.text('Folders / Group'), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-runner-run')));
    await _settle(tester);

    expect(client.sent, hasLength(2));
    final urls = [
      for (final document in client.sent)
        (jsonDecode(document) as Map)['url'] as String,
    ];
    expect(urls, ['https://api.test/inside', 'https://api.test/nested']);
  });

  testWidgets('offline runner is disabled', (tester) async {
    final controller = ApiWorkspaceController(downloadDirectory: temp.path);
    addTearDown(controller.dispose);
    controller.collections = [
      ApiCollection(
        id: 'col_off',
        name: 'Offline',
        items: [_request('r', '/x')],
      ),
    ];
    controller.selectCollection(controller.collections.single);
    await _pump(tester, _page(controller));
    await _tap(tester, find.byKey(const ValueKey('api-sidebar-runner')));

    expect(find.text('Runner is offline'), findsOneWidget);
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('api-runner-run')))
          .onPressed,
      isNull,
    );
    expect(controller.run, isNull);
  });

  testWidgets('extraction editor adds, reorders, persists and shows a result', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seed(withExtraction: false)]);
    client.respond = (_) => proto.ApiSendResponse(
      status: 200,
      headers: [proto.Header(name: 'X-Token', value: 'tok-9')],
      body: utf8.encode('{"id":8}'),
    );
    final controller = await controllerFor(tester, client);
    controller.selectCollection(controller.collections.single);
    controller.selectRequest(controller.collections.single.requests.first);
    await _pump(tester, _page(controller));

    await _tap(tester, find.byKey(const ValueKey('api-tab-tests')));
    expect(find.byKey(const ValueKey('api-extract-empty')), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('api-extract-empty-add')));
    expect(find.byKey(const ValueKey('api-extract-row-0')), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('api-extract-name-0')),
      'token',
    );
    await _tap(tester, find.byKey(const ValueKey('api-extract-source-0')));
    await _tap(
      tester,
      find.byKey(const ValueKey('api-extract-option-0-header')),
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-extract-path-0')),
      'X-Token',
    );
    await tester.pump();

    // Add a second row and reorder it above the first.
    await _tap(tester, find.byKey(const ValueKey('api-extract-add')));
    expect(find.byKey(const ValueKey('api-extract-row-1')), findsOneWidget);
    await tester.enterText(
      find.byKey(const ValueKey('api-extract-name-1')),
      'id',
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-extract-path-1')),
      r'$.id',
    );
    await tester.pump();
    await _tap(tester, find.byKey(const ValueKey('api-extract-up-1')));
    await tester.pump();
    expect(controller.selectedDraft!.extract.first.name, 'id');
    expect(controller.selectedDraft!.extract.last.name, 'token');

    await _tap(tester, find.byKey(const ValueKey('api-save')));
    await _settle(tester);
    final saved = jsonDecode(client.saved.last.document) as Map;
    final savedRequest = (saved['items'] as List).first as Map;
    expect(savedRequest['extract'], hasLength(2));
    expect(savedRequest['extract'][0]['name'], 'id');
    expect(savedRequest['extract'][1]['source'], 'header');

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await _settle(tester);
    expect(controller.extractionResults, hasLength(2));
    expect(controller.extractionResults.first.value, '8');
    expect(find.byKey(const ValueKey('api-extract-result-0')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('api-extract-remove-0')));
    expect(controller.selectedDraft!.extract, hasLength(1));
  });
}
