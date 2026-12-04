import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/team_bundle_dialog.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/share/team_bundle.dart';

Widget _dialog(ApiWorkspaceController controller) => HtkThemeScope(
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
          child: TeamBundleDialog(controller: controller, onClose: () {}),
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
    await Future<void>.delayed(const Duration(milliseconds: 30));
  });
  await tester.pump();
  await tester.pump();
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

    final collection = ApiCollection(
      id: 'col_1',
      name: 'Payments',
      items: [
        ApiRequest(
          id: 'req_1',
          name: 'Create payment',
          spec: ApiRequestSpec(
            method: 'POST',
            url: 'https://api.test/payments',
          ),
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
    controller.collections = [collection];
    controller.selectCollection(collection);

    await _pump(tester, _dialog(controller));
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
}
