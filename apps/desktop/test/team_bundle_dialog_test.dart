import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/team_bundle_dialog.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/share/team_bundle.dart';
import 'package:htk_desktop/src/share/team_share_client.dart';
import 'package:htk_desktop/src/share/team_share_settings.dart';

Widget _dialog(
  ApiWorkspaceController controller, {
  TeamShareSettingsStore? shareSettingsStore,
  TeamShareClipboardWriter? copyToClipboard,
  TeamShareClientFactory? shareClientFactory,
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1280, 900)),
      child: Align(
        alignment: Alignment.topLeft,
        child: SizedBox(
          width: 1280,
          height: 900,
          child: TeamBundleDialog(
            controller: controller,
            onClose: () {},
            shareSettingsStore: shareSettingsStore,
            copyToClipboard: copyToClipboard,
            shareClientFactory: shareClientFactory,
          ),
        ),
      ),
    ),
  ),
);

Future<void> _pump(WidgetTester tester, Widget widget) async {
  tester.view.physicalSize = const Size(1280, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(widget);
  await tester.pump();
  await tester.pump();
}

Future<void> _settle(WidgetTester tester) async {
  await tester.runAsync(
    () => Future<void>.delayed(const Duration(milliseconds: 30)),
  );
  await tester.pump();
  await tester.pump();
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pump();
}

/// Like [_tap], but lets real crypto futures run before the next frame.
Future<void> _tapAsync(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.runAsync(() async {
    await tester.tap(finder);
    await Future<void>.delayed(const Duration(milliseconds: 150));
  });
  await tester.pump();
  await tester.pump();
}

ApiCollection _payments() => ApiCollection(
  id: 'col_1',
  name: 'Payments',
  items: [
    ApiRequest(
      id: 'req_1',
      name: 'Create payment',
      spec: ApiRequestSpec(method: 'POST', url: 'https://api.test/payments'),
      comments: [
        ApiComment(
          id: 'cmt_1',
          author: 'Ada',
          text: 'Keep the retry note.',
          createdAt: DateTime.utc(2026, 12, 1),
        ),
      ],
    ),
  ],
);

class _MemoryShareStore extends TeamShareSettingsStore {
  _MemoryShareStore({this.settings = TeamShareSettings.defaults, this.token})
    : super(secrets: MemorySecretStore());

  final TeamShareSettings settings;
  final String? token;

  @override
  Future<TeamShareSettings> load() async => settings;

  @override
  Future<String?> readToken() async => token;
}

TeamShareSettingsStore _shareStore({
  TeamShareSettings settings = TeamShareSettings.defaults,
  String? token,
}) => _MemoryShareStore(settings: settings, token: token);

class _FakeShareClient extends TeamShareClient {
  _FakeShareClient({
    required super.relayUrl,
    super.bearerToken,
    this.onUpload,
    this.onDownload,
  });

  final Future<TeamShareUpload> Function(String envelope)? onUpload;
  final Future<String> Function(String link)? onDownload;

  @override
  Future<TeamShareUpload> upload(String envelope) =>
      onUpload?.call(envelope) ?? (throw StateError('unexpected upload'));

  @override
  Future<String> downloadByLink(String link) =>
      onDownload?.call(link) ?? (throw StateError('unexpected download'));
}

void main() {
  testWidgets('export and import dialog uses the injected file writer', (
    tester,
  ) async {
    final writes = <String>[];
    final controller = ApiWorkspaceController(
      teamBundleWorkFactor: 1000,
      teamBundleFileWriter: (fileName, contents) async {
        writes.add(contents);
        return '/fake/Downloads/$fileName';
      },
    );
    addTearDown(controller.dispose);

    final collection = _payments();
    controller.collections = [collection];
    controller.selectCollection(collection);

    await _pump(tester, _dialog(controller, shareSettingsStore: _shareStore()));
    await _settle(tester);
    expect(
      find.byKey(const ValueKey('api-team-bundle-dialog')),
      findsOneWidget,
    );

    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-export-passphrase')),
      'bundle passphrase',
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-export-confirm')),
      'bundle passphrase',
    );
    await _tapAsync(
      tester,
      find.byKey(const ValueKey('api-team-bundle-export-action')),
    );

    expect(writes, hasLength(1));
    expect(writes.single, isNot(contains('Payments')));
    expect(writes.single, isNot(contains('Keep the retry note.')));
    expect(find.textContaining('Exported to /fake/Downloads/'), findsOneWidget);

    final payload = await decryptTeamBundleEnvelope(
      writes.single,
      passphrase: 'bundle passphrase',
    );
    expect(payload.collectionNames, ['Payments']);

    await _tap(
      tester,
      find.byKey(const ValueKey('api-team-bundle-tab-import')),
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-import-source')),
      writes.single,
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-import-passphrase')),
      'bundle passphrase',
    );
    await _tapAsync(
      tester,
      find.byKey(const ValueKey('api-team-bundle-preview-action')),
    );

    expect(
      find.byKey(const ValueKey('api-team-bundle-preview')),
      findsOneWidget,
    );
    expect(find.textContaining('Payments'), findsWidgets);

    await _tapAsync(
      tester,
      find.byKey(const ValueKey('api-team-bundle-import-action')),
    );

    expect(
      find.byKey(const ValueKey('api-team-bundle-import-summary')),
      findsOneWidget,
    );
    expect(find.textContaining('Added 1 collection'), findsOneWidget);
    expect(controller.collections, hasLength(2));
    final imported = controller.collections.last;
    expect(imported.name, 'Payments');
    expect(imported.id, isNot('col_1'));
    expect(
      imported.requests.single.comments.single.text,
      'Keep the retry note.',
    );
  });

  testWidgets('uploads only on the explicit action and copies the link', (
    tester,
  ) async {
    final copies = <String>[];
    final uploads = <Map<String, String>>[];
    const relay = 'https://relay.example';
    final store = _shareStore(
      settings: const TeamShareSettings(enabled: true, relayUrl: relay),
      token: 'relay-token',
    );
    final controller = ApiWorkspaceController(teamBundleWorkFactor: 1000);
    addTearDown(controller.dispose);
    final collection = _payments();
    controller.collections = [collection];
    controller.selectCollection(collection);

    await _pump(
      tester,
      _dialog(
        controller,
        shareSettingsStore: store,
        copyToClipboard: (text) async => copies.add(text),
        shareClientFactory: (relayUrl, token) => _FakeShareClient(
          relayUrl: relayUrl,
          bearerToken: token,
          onUpload: (envelope) async {
            uploads.add({
              'path': '/v1/bundles',
              'authorization': 'Bearer ${token ?? ''}',
              'body': envelope,
            });
            return TeamShareUpload(
              id: 'shared_1',
              relayUrl: relayUrl,
              shareLink: '$relayUrl/s/shared_1',
              expiresAt: DateTime.utc(2026, 1, 1),
            );
          },
        ),
      ),
    );
    await _settle(tester);

    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-export-passphrase')),
      'bundle passphrase',
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-export-confirm')),
      'bundle passphrase',
    );

    // Nothing is uploaded until the button is pressed.
    expect(uploads, isEmpty);

    await _tapAsync(
      tester,
      find.byKey(const ValueKey('api-team-bundle-upload-action')),
    );
    expect(uploads, hasLength(1));
    expect(uploads.single['path'], '/v1/bundles');
    expect(uploads.single['authorization'], 'Bearer relay-token');
    expect(uploads.single['body'], isNot(contains('Payments')));
    expect(
      jsonDecode(uploads.single['body']!) as Map,
      containsPair('format', teamBundleEnvelopeFormatId),
    );
    expect(copies, ['$relay/s/shared_1']);
    expect(find.text('$relay/s/shared_1'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-team-bundle-share-expiry')),
      findsOneWidget,
    );
    expect(find.textContaining('Expires'), findsOneWidget);
    expect(find.textContaining('copied the link'), findsOneWidget);

    // Copy again from the dialog.
    await _tap(tester, find.byKey(const ValueKey('api-team-bundle-copy-link')));
    await _settle(tester);
    expect(copies, ['$relay/s/shared_1', '$relay/s/shared_1']);
  });

  testWidgets('upload surfaces missing relay configuration', (tester) async {
    final controller = ApiWorkspaceController(teamBundleWorkFactor: 1000);
    addTearDown(controller.dispose);
    final collection = _payments();
    controller.collections = [collection];
    controller.selectCollection(collection);

    await _pump(tester, _dialog(controller, shareSettingsStore: _shareStore()));
    await _settle(tester);

    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-export-passphrase')),
      'bundle passphrase',
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-export-confirm')),
      'bundle passphrase',
    );
    await _tap(
      tester,
      find.byKey(const ValueKey('api-team-bundle-upload-action')),
    );
    await tester.pump();

    expect(
      find.byKey(const ValueKey('api-team-bundle-upload-error')),
      findsOneWidget,
    );
    expect(find.textContaining('Relay sharing is off'), findsWidgets);
  });

  testWidgets('imports by relay link after downloading the envelope', (
    tester,
  ) async {
    final envelope = (await tester.runAsync(
      () => createTeamBundleEnvelope(
        collections: [_payments()],
        appVersion: '0.10.17',
        passphrase: 'bundle passphrase',
        iterations: 1000,
      ),
    ))!;
    final downloaded = <String>[];
    const link = 'https://relay.example/s/downloaded_1';

    final controller = ApiWorkspaceController(teamBundleWorkFactor: 1000);
    addTearDown(controller.dispose);
    await _pump(
      tester,
      _dialog(
        controller,
        shareSettingsStore: _shareStore(),
        shareClientFactory: (relayUrl, token) => _FakeShareClient(
          relayUrl: relayUrl,
          bearerToken: token,
          onDownload: (link) async {
            downloaded.add(link);
            return envelope;
          },
        ),
      ),
    );
    await _settle(tester);

    await _tap(
      tester,
      find.byKey(const ValueKey('api-team-bundle-tab-import')),
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-import-source')),
      link,
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-import-passphrase')),
      'bundle passphrase',
    );
    expect(find.text('Download & preview'), findsOneWidget);
    await _tapAsync(
      tester,
      find.byKey(const ValueKey('api-team-bundle-preview-action')),
    );

    expect(downloaded, [link]);
    expect(
      find.textContaining('Downloaded the encrypted bundle'),
      findsOneWidget,
    );
    expect(find.textContaining('Payments'), findsWidgets);

    await _tapAsync(
      tester,
      find.byKey(const ValueKey('api-team-bundle-import-action')),
    );

    expect(find.textContaining('Added 1 collection'), findsOneWidget);
    expect(controller.collections, hasLength(1));
    expect(controller.collections.single.name, 'Payments');
  });

  testWidgets('import surfaces relay download failures', (tester) async {
    final controller = ApiWorkspaceController(teamBundleWorkFactor: 1000);
    addTearDown(controller.dispose);

    await _pump(
      tester,
      _dialog(
        controller,
        shareSettingsStore: _shareStore(),
        shareClientFactory: (relayUrl, token) => _FakeShareClient(
          relayUrl: relayUrl,
          bearerToken: token,
          onDownload: (link) async => throw const TeamShareException(
            'The relay has no bundle with that id (HTTP 404).',
          ),
        ),
      ),
    );
    await _settle(tester);

    await _tap(
      tester,
      find.byKey(const ValueKey('api-team-bundle-tab-import')),
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-import-source')),
      'https://relay.example/s/missing',
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-team-bundle-import-passphrase')),
      'bundle passphrase',
    );
    await _tapAsync(
      tester,
      find.byKey(const ValueKey('api-team-bundle-preview-action')),
    );

    expect(find.textContaining('HTTP 404'), findsOneWidget);
  });
}
