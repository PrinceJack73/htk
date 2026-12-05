import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/export_plugin_dialog.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';
import 'package:htk_desktop/src/plugins/plugin_store.dart';

class _MemoryPluginStore extends PluginStore {
  _MemoryPluginStore([List<Plugin> initial = const []])
    : saved = List.of(initial),
      super(path: '/tmp/htk-plugin-export-ui-test.json');

  List<Plugin> saved;
  Object? loadError;

  @override
  Future<List<Plugin>> load() async {
    final error = loadError;
    if (error != null) throw error;
    return List.of(saved);
  }
}

class _FakeRunner extends PluginHookRunner {
  HookRunRequest? lastRequest;
  HookRunResult result = const HookRunResult.success('# Report\n- one');
  Object? throwError;
  Completer<HookRunResult>? hang;
  int calls = 0;

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) {
    calls++;
    lastRequest = request;
    final error = throwError;
    if (error != null) return Future<HookRunResult>.error(error);
    final waiting = hang;
    if (waiting != null) return waiting.future;
    return Future<HookRunResult>.value(result);
  }
}

Widget _wrap(Widget child) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1200, 1400)),
      child: child,
    ),
  ),
);

Widget _dialog(
  PluginStore store,
  PluginHookRunner runner, {
  String? saveDirectory,
  Duration timeout = const Duration(seconds: 2),
}) => _wrap(
  SizedBox(
    width: 1200,
    height: 900,
    child: ExportPluginDialog(
      store: store,
      runner: runner,
      input: const {
        'hook': 'export',
        'exchange': {'method': 'GET', 'status': 200},
      },
      exchangeLabel: 'GET api.example.com/items',
      timeout: timeout,
      saveDirectory: saveDirectory,
      onClose: () {},
    ),
  ),
);

void _size(WidgetTester tester) {
  tester.view.physicalSize = const Size(1200, 1400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await _settle(tester);
}

HtkTextField _field(WidgetTester tester, String key) =>
    tester.widget<HtkTextField>(find.byKey(ValueKey(key)));

void main() {
  testWidgets('lists export plugins and never runs on open or selection', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore([
      const Plugin(
        id: 'alpha',
        name: 'Alpha',
        hooks: ['export'],
        source: 'async function hook() { return "a"; }',
      ),
      const Plugin(
        id: 'beta',
        name: 'Beta',
        hooks: ['export'],
        source: 'async function hook() { return "b"; }',
      ),
      const Plugin(
        id: 'disabled',
        name: 'Disabled',
        enabled: false,
        hooks: ['export'],
        source: 'async function hook() { return "off"; }',
      ),
      const Plugin(
        id: 'viewer',
        name: 'Viewer',
        hooks: ['view'],
        source: 'async function hook() { return "view"; }',
      ),
    ]);
    final runner = _FakeRunner();
    await tester.pumpWidget(_dialog(store, runner));
    await _settle(tester);

    expect(
      find.byKey(const ValueKey('plugin-export-option-alpha')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('plugin-export-option-beta')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('plugin-export-option-disabled')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey('plugin-export-option-viewer')),
      findsNothing,
    );
    expect(runner.calls, 0);
    expect(
      _field(tester, 'plugin-export-filename').controller.text,
      endsWith('.md'),
    );

    await _tap(tester, find.byKey(const ValueKey('plugin-export-option-beta')));
    expect(runner.calls, 0);
    expect(find.byKey(const ValueKey('plugin-export-output')), findsNothing);
    expect(
      find.byKey(const ValueKey('plugin-export-local-note')),
      findsOneWidget,
    );
  });

  testWidgets('generates, previews, copies and saves only on explicit Save', (
    tester,
  ) async {
    _size(tester);
    final temp = Directory.systemTemp.createTempSync('htk-export-ui-');
    addTearDown(() {
      if (temp.existsSync()) temp.deleteSync(recursive: true);
    });
    final clipboard = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
          if (call.method == 'Clipboard.setData') {
            clipboard.add((call.arguments as Map)['text'] as String);
          }
          return null;
        });
    addTearDown(
      () => TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final store = _MemoryPluginStore([
      const Plugin(
        id: 'writer',
        name: 'Writer',
        description: 'Markdown report',
        hooks: ['export'],
        source: 'async function hook() { return "# Report"; }',
      ),
    ]);
    final runner = _FakeRunner()
      ..result = const HookRunResult.success('# Report\n\n- one');
    await tester.pumpWidget(_dialog(store, runner, saveDirectory: temp.path));
    await _settle(tester);

    expect(temp.listSync(), isEmpty);

    await _tap(tester, find.byKey(const ValueKey('plugin-export-run')));
    expect(runner.calls, 1);
    expect(runner.lastRequest!.hook, exportHookId);
    expect(runner.lastRequest!.input['hook'], exportHookId);
    expect(find.byKey(const ValueKey('plugin-export-output')), findsOneWidget);
    expect(find.textContaining('# Report'), findsOneWidget);
    expect(
      _field(tester, 'plugin-export-filename').controller.text,
      endsWith('.md'),
    );
    expect(find.byKey(const ValueKey('plugin-export-status')), findsOneWidget);
    expect(temp.listSync(), isEmpty);

    await _tap(tester, find.byKey(const ValueKey('plugin-export-copy')));
    expect(clipboard, ['# Report\n\n- one']);
    expect(find.text('Copied'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('plugin-export-filename')),
      'my report.json',
    );
    await _tap(tester, find.byKey(const ValueKey('plugin-export-save')));

    final files = temp.listSync().whereType<File>().toList();
    expect(files, hasLength(1));
    expect(files.single.path, endsWith('my report.json'));
    expect(files.single.readAsStringSync(), '# Report\n\n- one');
    expect(find.byKey(const ValueKey('plugin-export-saved')), findsOneWidget);
    expect(find.textContaining('Saved to'), findsOneWidget);
  });

  testWidgets('shows timeout, truncated output and save failures', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore([
      const Plugin(
        id: 'writer',
        name: 'Writer',
        hooks: ['export'],
        source: 'async function hook() { return "x"; }',
      ),
    ]);
    final runner = _FakeRunner()
      ..result = const HookRunResult.failure(
        'Plugin timed out after 2 s.',
        timedOut: true,
      );
    await tester.pumpWidget(_dialog(store, runner));
    await _settle(tester);

    await _tap(tester, find.byKey(const ValueKey('plugin-export-run')));
    expect(find.byKey(const ValueKey('plugin-export-error')), findsOneWidget);
    expect(find.textContaining('timed out'), findsOneWidget);
    expect(
      tester
          .widget<HtkButton>(find.byKey(const ValueKey('plugin-export-save')))
          .onPressed,
      isNull,
    );

    runner.result = HookRunResult.success(
      '${'x' * pluginHookMaxOutputChars}\n'
      '… [output truncated at ${pluginHookMaxOutputChars ~/ 1024} KiB]',
    );
    await _tap(tester, find.byKey(const ValueKey('plugin-export-run')));
    expect(
      find.byKey(const ValueKey('plugin-export-truncated')),
      findsOneWidget,
    );

    final file = File('${Directory.systemTemp.path}/htk-export-not-a-dir')
      ..writeAsStringSync('x');
    addTearDown(() {
      if (file.existsSync()) file.deleteSync();
    });
    await tester.pumpWidget(_dialog(store, runner, saveDirectory: file.path));
    await _settle(tester);
    await _tap(tester, find.byKey(const ValueKey('plugin-export-run')));
    await _tap(tester, find.byKey(const ValueKey('plugin-export-save')));

    expect(
      find.byKey(const ValueKey('plugin-export-save-error')),
      findsOneWidget,
    );
    expect(find.textContaining('Could not save export'), findsOneWidget);
  });

  testWidgets('explains empty and unreadable plugin stores', (tester) async {
    _size(tester);
    final empty = _MemoryPluginStore([
      const Plugin(
        id: 'viewer',
        name: 'Viewer',
        hooks: ['view'],
        source: 'async function hook() { return "view"; }',
      ),
    ]);
    await tester.pumpWidget(_dialog(empty, _FakeRunner()));
    await _settle(tester);

    expect(find.byKey(const ValueKey('plugin-export-empty')), findsOneWidget);
    expect(find.textContaining('Settings → Plugins'), findsOneWidget);
    expect(find.textContaining('"export"'), findsOneWidget);

    await tester.pumpWidget(_wrap(const SizedBox()));
    await _settle(tester);
    final broken = _MemoryPluginStore()..loadError = StateError('unreadable');
    await tester.pumpWidget(_dialog(broken, _FakeRunner()));
    await _settle(tester);
    expect(
      find.byKey(const ValueKey('plugin-export-load-error')),
      findsOneWidget,
    );
    expect(find.textContaining('unreadable'), findsOneWidget);
  });
}
