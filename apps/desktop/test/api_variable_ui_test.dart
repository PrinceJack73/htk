import 'dart:convert';
import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_client_page.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_variable_text.dart';
import 'package:htk_desktop/src/api/api_variables.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _FakeApiClient implements CaptureClient {
  _FakeApiClient({required List<ApiCollection> collections}) {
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
  String? lastSendDocument;
  proto.ApiSendResponse sendResult = proto.ApiSendResponse(
    status: 200,
    body: utf8.encode('{"ok":true}'),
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
    return document;
  }

  @override
  Future<void> deleteApiCollection(String id) async {}

  @override
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => proto.ApiHistoryResponse(total: 0);

  @override
  Future<void> clearApiHistory() async {}

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    lastSendDocument = document;
    return sendResult;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

ApiCollection _seedCollection({
  String url = '{{baseUrl}}/v1',
  List<ApiKeyValue>? params,
  List<ApiKeyValue>? headers,
}) => ApiCollection(
  id: 'col_1',
  name: 'Payments',
  items: [
    ApiRequest(
      id: 'req_1',
      name: 'List payments',
      spec: ApiRequestSpec(method: 'GET', url: url, headers: headers ?? []),
      params: params ?? [],
    ),
  ],
);

Widget _page(ApiWorkspaceController controller) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1280, 820)),
      child: Overlay(
        initialEntries: [
          OverlayEntry(
            builder: (_) => SizedBox(
              width: 1280,
              height: 820,
              child: ApiClientPage(
                controller: controller,
                monacoEnabled: false,
              ),
            ),
          ),
        ],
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

Future<ApiWorkspaceController> _controller(
  WidgetTester tester,
  _FakeApiClient client, {
  List<ApiVariable> environment = const [],
  String environmentName = 'Local',
  List<ApiVariable> globals = const [],
}) async {
  final temp = Directory.systemTemp.createTempSync('htk-api-vars-ui');
  addTearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });
  final store = ApiEnvironmentStore(
    directory: '${temp.path}/environments',
    globalsPath: '${temp.path}/globals.json',
  );
  final controller = ApiWorkspaceController(
    environmentStore: store,
    secretStore: MemorySecretStore(),
  );
  addTearDown(controller.dispose);
  controller.setClient(client, connected: true);
  await controller.loadCollections();
  await controller.loadHistory();
  if (globals.isNotEmpty) {
    await controller.saveGlobals(ApiGlobals(variables: [...globals]));
  }
  if (environment.isNotEmpty) {
    final active = await controller.createEnvironment(environmentName);
    active.variables = [...environment];
    await controller.saveEnvironment(active);
    controller.selectEnvironment(active.id);
  }
  return controller;
}

void _openRequest(ApiWorkspaceController controller) {
  controller.selectCollection(controller.collections.single);
  controller.selectRequest(controller.collections.single.requests.single);
}

VariableTextEditingController _fieldController(WidgetTester tester, Key key) {
  final field = tester.widget<HtkTextField>(find.byKey(key));
  return field.controller as VariableTextEditingController;
}

TextSpan _fieldSpan(WidgetTester tester, Key key) {
  final controller = _fieldController(tester, key);
  return controller.buildTextSpan(
    context: tester.element(find.byKey(key)),
    style: const TextStyle(),
    withComposing: false,
  );
}

TextSpan? _spanWithText(TextSpan root, String text) {
  for (final child in root.children ?? const <InlineSpan>[]) {
    if (child is TextSpan && child.text == text) return child;
  }
  return null;
}

Offset _caretCenter(WidgetTester tester, Key key, int offset) {
  final editable = tester.state<EditableTextState>(
    find.descendant(of: find.byKey(key), matching: find.byType(EditableText)),
  );
  final renderEditable = editable.renderEditable;
  final rect = renderEditable.getLocalRectForCaret(
    TextPosition(offset: offset),
  );
  return renderEditable.localToGlobal(rect.center);
}

Future<TestGesture> _hover(WidgetTester tester, Offset position) async {
  final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
  await gesture.addPointer(location: Offset.zero);
  addTearDown(gesture.removePointer);
  await tester.pump();
  await gesture.moveTo(position);
  await tester.pump(const Duration(milliseconds: 200));
  await tester.pump();
  return gesture;
}

void main() {
  testWidgets('URL, param and header fields highlight variable spans', (
    tester,
  ) async {
    final client = _FakeApiClient(
      collections: [
        _seedCollection(
          url: '{{baseUrl}}/v1/{{missing}}',
          params: [ApiKeyValue(key: 'q', value: '{{baseUrl}}')],
          headers: [ApiKeyValue(key: 'X-Trace', value: '{{missing}}')],
        ),
      ],
    );
    final controller = await _controller(
      tester,
      client,
      environment: [ApiVariable(key: 'baseUrl', value: 'https://api.test')],
    );
    _openRequest(controller);
    await _pump(tester, _page(controller));

    final urlSpan = _fieldSpan(tester, const ValueKey('api-url'));
    expect(urlSpan.toPlainText(), '{{baseUrl}}/v1/{{missing}}');
    expect(
      _spanWithText(urlSpan, '{{baseUrl}}')?.style?.color,
      HtkPalettes.dark.signal,
    );
    expect(
      _spanWithText(urlSpan, '{{missing}}')?.style?.color,
      HtkPalettes.dark.warn,
    );

    final paramId = controller.selectedDraft!.params.single.id;
    final paramSpan = _fieldSpan(tester, ValueKey('api-param-value-$paramId'));
    expect(
      _spanWithText(paramSpan, '{{baseUrl}}')?.style?.color,
      HtkPalettes.dark.signal,
    );

    await tester.tap(find.byKey(const ValueKey('api-tab-headers')));
    await tester.pump();
    final headerId = controller.selectedDraft!.spec.headers.single.id;
    final headerSpan = _fieldSpan(
      tester,
      ValueKey('api-header-value-$headerId'),
    );
    expect(
      _spanWithText(headerSpan, '{{missing}}')?.style?.color,
      HtkPalettes.dark.warn,
    );

    // Presentation only: the stored text is unchanged.
    expect(controller.selectedDraft!.spec.url, '{{baseUrl}}/v1/{{missing}}');
  });

  testWidgets('hover shows the resolved value and environment scope', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(
      tester,
      client,
      environment: [ApiVariable(key: 'baseUrl', value: 'https://api.test')],
    );
    _openRequest(controller);
    await _pump(tester, _page(controller));

    // Inside "baseUrl" in "{{baseUrl}}/v1".
    final gesture = await _hover(
      tester,
      _caretCenter(tester, const ValueKey('api-url'), 4),
    );
    expect(find.byKey(const ValueKey('api-variable-picker')), findsOneWidget);
    expect(find.text('baseUrl = https://api.test'), findsOneWidget);
    expect(find.textContaining('Environment “Local”'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-variable-option-baseUrl')),
      findsOneWidget,
    );

    // Editing hides the bubble immediately.
    await tester.enterText(find.byKey(const ValueKey('api-url')), 'x');
    await tester.pump();
    expect(find.byKey(const ValueKey('api-variable-picker')), findsNothing);
    expect(find.text('baseUrl = https://api.test'), findsNothing);
    await gesture.removePointer();
  });

  testWidgets('hover lists all variables and clicking one switches the token', (
    tester,
  ) async {
    final client = _FakeApiClient(collections: [_seedCollection()]);
    final controller = await _controller(
      tester,
      client,
      environment: [
        ApiVariable(key: 'baseUrl', value: 'https://api.test'),
        ApiVariable(key: 'altBase', value: 'https://alt.test'),
      ],
    );
    _openRequest(controller);
    await _pump(tester, _page(controller));

    final gesture = await _hover(
      tester,
      _caretCenter(tester, const ValueKey('api-url'), 4),
    );
    expect(
      find.byKey(const ValueKey('api-variable-option-baseUrl')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-variable-option-altBase')),
      findsOneWidget,
    );
    expect(find.text('altBase = https://alt.test'), findsOneWidget);

    // Moving into the popup keeps it open long enough to pick a row.
    final option = find.byKey(const ValueKey('api-variable-option-altBase'));
    final center = tester.getCenter(option);
    await gesture.moveTo(center);
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    expect(find.byKey(const ValueKey('api-variable-picker')), findsOneWidget);

    await tester.tap(option);
    await tester.pump();
    expect(controller.selectedDraft!.spec.url, '{{altBase}}/v1');
    expect(
      tester
          .widget<HtkTextField>(find.byKey(const ValueKey('api-url')))
          .controller
          .text,
      '{{altBase}}/v1',
    );
    expect(find.byKey(const ValueKey('api-variable-picker')), findsNothing);
    await gesture.removePointer();
  });

  testWidgets('hover masks secrets and flags an undefined variable', (
    tester,
  ) async {
    final client = _FakeApiClient(
      collections: [_seedCollection(url: '{{token}}/{{missing}}')],
    );
    final controller = await _controller(
      tester,
      client,
      environment: [
        ApiVariable(key: 'baseUrl', value: 'https://api.test'),
        ApiVariable(key: 'token', value: 's3cret', secret: true),
      ],
    );
    _openRequest(controller);
    await _pump(tester, _page(controller));

    final gesture = await _hover(
      tester,
      _caretCenter(tester, const ValueKey('api-url'), 3),
    );
    expect(find.text('token = $apiSecretMask'), findsOneWidget);
    expect(find.textContaining('secret value'), findsOneWidget);
    expect(find.textContaining('s3cret'), findsNothing);

    final missingStart = '{{token}}/'.length + 2;
    await gesture.moveTo(
      _caretCenter(tester, const ValueKey('api-url'), missingStart),
    );
    await tester.pump();
    await tester.pump();
    expect(find.text('missing'), findsOneWidget);
    expect(find.text('Undefined variable'), findsOneWidget);
    // The list stays available while hovering the undefined token, with the
    // secret still masked.
    expect(find.text('token = $apiSecretMask'), findsOneWidget);
    expect(find.textContaining('s3cret'), findsNothing);
    await gesture.removePointer();
  });

  testWidgets('a variable URL sends the same resolved RequestSpec', (
    tester,
  ) async {
    final client = _FakeApiClient(
      collections: [_seedCollection(url: '{{baseUrl}}/v2/{{resource}}')],
    );
    final controller = await _controller(
      tester,
      client,
      environment: [
        ApiVariable(key: 'baseUrl', value: 'https://api.test'),
        ApiVariable(key: 'resource', value: 'items'),
      ],
    );
    _openRequest(controller);
    await _pump(tester, _page(controller));

    await tester.enterText(
      find.byKey(const ValueKey('api-url')),
      '{{baseUrl}}/v2/{{resource}}?q=1',
    );
    await tester.pump();
    expect(
      controller.selectedDraft!.spec.url,
      '{{baseUrl}}/v2/{{resource}}?q=1',
    );

    await tester.tap(find.byKey(const ValueKey('api-send')));
    await tester.pump();
    await tester.pump();

    final sent = jsonDecode(client.lastSendDocument!) as Map;
    expect(sent['url'], 'https://api.test/v2/items?q=1');
    // Highlighting never rewrote the draft text.
    expect(
      controller.selectedDraft!.spec.url,
      '{{baseUrl}}/v2/{{resource}}?q=1',
    );
  });
}
