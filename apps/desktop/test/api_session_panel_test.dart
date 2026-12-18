import 'dart:convert';
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_client_page.dart';
import 'package:htk_desktop/screens/api_session_panel.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_session.dart';
import 'package:htk_desktop/src/api/api_session_store.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/auth/cookie_jar.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_store.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _FakeSessionApiClient implements CaptureClient {
  _FakeSessionApiClient({List<ApiCollection>? collections}) {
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
  final List<String> sentDocuments = [];
  final List<String> clearedCookies = [];
  bool failClearCookies = false;
  proto.ApiSendResponse sendResult = proto.ApiSendResponse(
    status: 200,
    body: utf8.encode('{}'),
    headers: [proto.Header(name: 'content-type', value: 'application/json')],
  );

  @override
  Future<List<proto.ApiCollectionDocument>> listApiCollections() async =>
      documents;

  @override
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => proto.ApiHistoryResponse();

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    sentDocuments.add(document);
    return sendResult;
  }

  @override
  Future<void> clearApiCookies(String id) async {
    clearedCookies.add(id);
    if (failClearCookies) throw StateError('cookie clear failed');
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _PersistentMemorySecretStore extends MemorySecretStore {
  @override
  bool get persistent => true;
}

class _MemoryPluginStore extends PluginStore {
  _MemoryPluginStore() : super(path: 'htk-session-panel-test-plugins.json');

  @override
  Future<List<Plugin>> load() async => const [];

  @override
  Future<void> save(List<Plugin> next) async {}
}

ApiCollection _collection({
  String url = 'https://api.test/v1/payments',
  List<ApiKeyValue>? variables,
}) => ApiCollection(
  id: 'col_1',
  name: 'Session API',
  variables: variables,
  items: [
    ApiRequest(
      id: 'req_1',
      name: 'Login',
      spec: ApiRequestSpec(method: 'POST', url: url),
    ),
  ],
);

Future<ApiWorkspaceController> _controller(
  WidgetTester tester,
  Directory temp,
  _FakeSessionApiClient client, {
  SecretStore? secretStore,
}) async {
  final secrets = secretStore ?? MemorySecretStore();
  final controller = ApiWorkspaceController(
    downloadDirectory: temp.path,
    secretStore: secrets,
    environmentStore: ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    ),
    sessionStore: ApiSessionStore(
      secretStore: secrets,
      path: '${temp.path}/api-sessions.json',
    ),
    cookieJarStore: CookieJarStore(path: '${temp.path}/cookies.json'),
  );
  addTearDown(controller.dispose);
  controller.setClient(client, connected: true);
  await controller.loadCollections();
  await controller.loadHistory();
  return controller;
}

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
          child: ApiClientPage(
            controller: controller,
            monacoEnabled: false,
            pluginStore: _MemoryPluginStore(),
          ),
        ),
      ),
    ),
  ),
);

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 10));
  }
}

Future<void> _pumpPage(
  WidgetTester tester,
  ApiWorkspaceController controller,
) async {
  tester.view.physicalSize = const Size(1280, 820);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(_page(controller));
  await _settle(tester);
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pump();
}

void _selectRequest(ApiWorkspaceController controller) {
  final collection = controller.collections.single;
  controller.selectCollection(collection);
  controller.selectRequest(collection.requests.single);
}

String _panelText(WidgetTester tester) {
  final panel = find.byKey(const ValueKey('api-session-panel'));
  final buffer = StringBuffer();
  for (final text in tester.widgetList<Text>(
    find.descendant(of: panel, matching: find.byType(Text)),
  )) {
    buffer.writeln(text.data ?? text.textSpan?.toPlainText() ?? '');
  }
  return buffer.toString();
}

void main() {
  testWidgets('shows the empty state and memory-only storage', (tester) async {
    final temp = Directory.systemTemp.createTempSync('htk-session-panel-');
    addTearDown(() => temp.deleteSync(recursive: true));
    final client = _FakeSessionApiClient(collections: [_collection()]);
    final controller = await _controller(tester, temp, client);
    _selectRequest(controller);
    await _pumpPage(tester, controller);

    expect(find.byKey(const ValueKey('api-session-panel')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-session-empty')), findsOneWidget);
    expect(
      find.textContaining('No active session for Session API.'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('api-session-active')), findsNothing);
    expect(find.byKey(const ValueKey('api-session-clear')), findsNothing);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('api-session-storage')))
          .data,
      'Secure storage: memory-only',
    );
  });

  testWidgets('body and cookie candidates are ranked and only apply saves', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-session-panel-');
    addTearDown(() => temp.deleteSync(recursive: true));
    const bodyToken = 'body-secret-token-123';
    const cookieToken = 'cookie-other-token-999';
    final secrets = MemorySecretStore();
    final client = _FakeSessionApiClient(
      collections: [
        _collection(
          url: '{{baseUrl}}/login',
          variables: [ApiKeyValue(key: 'baseUrl', value: 'https://api.test')],
        ),
      ],
    );
    client.sendResult = proto.ApiSendResponse(
      status: 200,
      body: utf8.encode(
        jsonEncode({
          'data': {'accessToken': bodyToken, 'expires_in': 3600},
        }),
      ),
      headers: [
        proto.Header(name: 'content-type', value: 'application/json'),
        proto.Header(
          name: 'Set-Cookie',
          value: 'session_id=$cookieToken; Path=/; Max-Age=3600',
        ),
      ],
    );
    final controller = await _controller(
      tester,
      temp,
      client,
      secretStore: secrets,
    );
    _selectRequest(controller);
    await _pumpPage(tester, controller);

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await _settle(tester);

    expect(
      find.byKey(const ValueKey('api-session-candidates')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-session-candidate-0')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-session-candidate-1')),
      findsOneWidget,
    );
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey('api-session-candidate-source-0')),
          )
          .data,
      contains('body · data.accessToken'),
    );
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey('api-session-candidate-source-1')),
          )
          .data,
      contains('cookie · session_id'),
    );
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey('api-session-candidate-expiry-0')),
          )
          .data,
      contains('Expires:'),
    );

    // Detection never saves on its own.
    expect(await controller.sessionStore.load('col_1'), isNull);
    expect(secrets.values, isEmpty);
    final beforeApply = _panelText(tester);
    expect(beforeApply, isNot(contains(bodyToken)));
    expect(beforeApply, isNot(contains(cookieToken)));

    await _tap(tester, find.byKey(const ValueKey('api-session-apply-0')));
    await _settle(tester);

    final saved = await controller.sessionStore.load('col_1');
    expect(saved, isNotNull);
    expect(saved!.kind, ApiSessionTokenKind.body);
    expect(saved.token, bodyToken);
    expect(saved.path, 'data.accessToken');
    expect(saved.allowedOrigins, ['https://api.test']);
    expect(saved.expiresAt, isNotNull);
    expect(saved.expirySource, ApiSessionExpirySource.body);

    expect(find.byKey(const ValueKey('api-session-active')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-session-candidates')), findsNothing);
    final panel = _panelText(tester);
    expect(panel, contains('Token: $apiSessionTokenMask'));
    expect(panel, contains('Kind: body'));
    expect(panel, contains('Source: data.accessToken'));
    expect(panel, contains('Allowed origins: https://api.test'));
    expect(panel, isNot(contains(bodyToken)));
    expect(panel, isNot(contains(cookieToken)));
  });

  testWidgets('adopts a cookie token detected from redirect Set-Cookie', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-session-panel-');
    addTearDown(() => temp.deleteSync(recursive: true));
    const cookieToken = 'redirect-cookie-secret-456';
    final client = _FakeSessionApiClient(
      collections: [_collection(url: 'https://api.test/start')],
    );
    client.sendResult = proto.ApiSendResponse(
      status: 200,
      body: utf8.encode('{}'),
      headers: [proto.Header(name: 'content-type', value: 'application/json')],
      finalUrl: 'https://login.api.test/callback?code=1',
      redirectSetCookies: [
        proto.Header(
          name: 'Set-Cookie',
          value: 'session_id=$cookieToken; Path=/; Max-Age=3600; HttpOnly',
        ),
      ],
    );
    final controller = await _controller(tester, temp, client);
    _selectRequest(controller);
    await _pumpPage(tester, controller);

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await _settle(tester);

    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey('api-session-candidate-source-0')),
          )
          .data,
      contains('cookie · session_id'),
    );
    expect(find.textContaining(cookieToken), findsNothing);
    expect(await controller.sessionStore.load('col_1'), isNull);

    await _tap(tester, find.byKey(const ValueKey('api-session-apply-0')));
    await _settle(tester);

    final saved = await controller.sessionStore.load('col_1');
    expect(saved, isNotNull);
    expect(saved!.kind, ApiSessionTokenKind.cookie);
    expect(saved.token, cookieToken);
    expect(saved.path, 'session_id');
    expect(saved.allowedOrigins, ['https://login.api.test']);
    expect(saved.expiresAt, isNotNull);
    expect(saved.expirySource, ApiSessionExpirySource.cookie);

    final panel = _panelText(tester);
    expect(panel, contains('Kind: cookie'));
    expect(panel, contains('Source: session_id'));
    expect(panel, contains('Allowed origins: https://login.api.test'));
    expect(panel, contains('Token: $apiSessionTokenMask'));
    expect(panel, isNot(contains(cookieToken)));
    expect(find.textContaining(cookieToken), findsNothing);
  });

  testWidgets('clearing the session clears cookies and shows empty state', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-session-panel-');
    addTearDown(() => temp.deleteSync(recursive: true));
    const token = 'persisted-session-secret-789';
    final secrets = _PersistentMemorySecretStore();
    final client = _FakeSessionApiClient(collections: [_collection()]);
    final controller = await _controller(
      tester,
      temp,
      client,
      secretStore: secrets,
    );
    await controller.saveCollectionSession(
      ApiSession(
        collectionId: 'col_1',
        token: token,
        kind: ApiSessionTokenKind.body,
        path: 'data.accessToken',
        allowedOrigins: const ['https://api.test'],
        expiresAt: DateTime.now().toUtc().add(const Duration(hours: 1)),
        expirySource: ApiSessionExpirySource.body,
      ),
    );
    _selectRequest(controller);
    await _pumpPage(tester, controller);

    expect(find.byKey(const ValueKey('api-session-active')), findsOneWidget);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('api-session-storage')))
          .data,
      'Secure storage: persistent',
    );
    final activePanel = _panelText(tester);
    expect(activePanel, contains('Token: $apiSessionTokenMask'));
    expect(activePanel, contains('Source: data.accessToken'));
    expect(activePanel, contains('Allowed origins: https://api.test'));
    expect(activePanel, contains('Expires:'));
    expect(activePanel, isNot(contains(token)));
    expect(find.textContaining(token), findsNothing);

    await _tap(tester, find.byKey(const ValueKey('api-session-clear')));
    await _settle(tester);

    expect(client.clearedCookies, ['col_1']);
    expect(await controller.sessionStore.load('col_1'), isNull);
    expect(await secrets.read(apiSessionSecretAccount('col_1')), isNull);
    expect(find.byKey(const ValueKey('api-session-active')), findsNothing);
    expect(find.byKey(const ValueKey('api-session-empty')), findsOneWidget);
    expect(find.textContaining('No active session'), findsOneWidget);
    expect(find.textContaining(token), findsNothing);
  });

  testWidgets('clear warnings are shown and the local session is gone', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-session-panel-');
    addTearDown(() => temp.deleteSync(recursive: true));
    const token = 'warning-clear-secret-321';
    final client = _FakeSessionApiClient(collections: [_collection()]);
    client.failClearCookies = true;
    final controller = await _controller(tester, temp, client);
    await controller.saveCollectionSession(
      ApiSession(
        collectionId: 'col_1',
        token: token,
        kind: ApiSessionTokenKind.cookie,
        path: 'session_id',
        allowedOrigins: const ['https://api.test'],
      ),
    );
    _selectRequest(controller);
    await _pumpPage(tester, controller);

    await _tap(tester, find.byKey(const ValueKey('api-session-clear')));
    await _settle(tester);

    expect(client.clearedCookies, ['col_1']);
    expect(find.byKey(const ValueKey('api-session-active')), findsNothing);
    expect(find.byKey(const ValueKey('api-session-warnings')), findsOneWidget);
    expect(
      find.textContaining('Could not clear collection cookies'),
      findsOneWidget,
    );
    expect(await controller.sessionStore.load('col_1'), isNull);
    expect(find.textContaining(token), findsNothing);
  });

  testWidgets('an expired stored session warns instead of showing active', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-session-panel-');
    addTearDown(() => temp.deleteSync(recursive: true));
    const token = 'expired-session-secret-555';
    final client = _FakeSessionApiClient(collections: [_collection()]);
    final controller = await _controller(tester, temp, client);
    await controller.sessionStore.save(
      ApiSession(
        collectionId: 'col_1',
        token: token,
        kind: ApiSessionTokenKind.body,
        path: 'data.accessToken',
        allowedOrigins: const ['https://api.test'],
        expiresAt: DateTime.now().toUtc().subtract(const Duration(minutes: 5)),
      ),
    );
    _selectRequest(controller);
    await _pumpPage(tester, controller);

    expect(find.byKey(const ValueKey('api-session-active')), findsNothing);
    expect(find.byKey(const ValueKey('api-session-empty')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-session-warnings')), findsOneWidget);
    expect(find.textContaining('expired and was cleared'), findsOneWidget);
    expect(await controller.sessionStore.load('col_1'), isNull);
    expect(find.textContaining(token), findsNothing);
  });

  testWidgets('blocked-origin send warning is shown without the token', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-session-panel-');
    addTearDown(() => temp.deleteSync(recursive: true));
    const token = 'blocked-origin-session-secret-654';
    final client = _FakeSessionApiClient(
      collections: [_collection(url: 'https://other.test/v1/items')],
    );
    final controller = await _controller(tester, temp, client);
    await controller.saveCollectionSession(
      ApiSession(
        collectionId: 'col_1',
        token: token,
        kind: ApiSessionTokenKind.body,
        path: 'data.accessToken',
        allowedOrigins: const ['https://api.test'],
      ),
    );
    _selectRequest(controller);
    await _pumpPage(tester, controller);

    await _tap(tester, find.byKey(const ValueKey('api-send')));
    await _settle(tester);

    expect(
      controller.sessionWarnings.join('\n'),
      contains('is not in the session origin allow-list'),
    );
    expect(find.byKey(const ValueKey('api-session-warnings')), findsOneWidget);
    expect(
      find.textContaining('is not in the session origin allow-list'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('api-session-active')), findsOneWidget);
    expect(_panelText(tester), isNot(contains(token)));
    expect(find.textContaining(token), findsNothing);
  });
}
