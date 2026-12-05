import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/plugins_section.dart';
import 'package:htk_desktop/screens/run_plugin_dialog.dart';
import 'package:htk_desktop/screens/view_plugin_dialog.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';
import 'package:htk_desktop/src/plugins/plugin_store.dart';

class _MemoryPluginStore extends PluginStore {
  _MemoryPluginStore([List<Plugin> initial = const []])
    : saved = List.of(initial),
      super(path: '/tmp/htk-plugin-ui-test.json');

  List<Plugin> saved;
  Object? loadError;
  Object? saveError;

  @override
  Future<List<Plugin>> load() async {
    final error = loadError;
    if (error != null) throw error;
    return List.of(saved);
  }

  @override
  Future<void> save(List<Plugin> plugins) async {
    final error = saveError;
    if (error != null) throw error;
    saved = List.of(plugins);
  }
}

class _FakeRunner extends PluginHookRunner {
  HookRunRequest? lastRequest;
  HookRunResult result = const HookRunResult.success('{"ok":true}');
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

Widget _wrap(Widget child, {Size size = const Size(1200, 1400)}) =>
    HtkThemeScope(
      brightness: Brightness.dark,
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: MediaQueryData(size: size),
          child: child,
        ),
      ),
    );

void _size(WidgetTester tester) {
  tester.view.physicalSize = const Size(1200, 1400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

Widget _section(
  PluginStore store, {
  String? sandboxLabel,
  String? sandboxDetail,
}) => _wrap(
  SingleChildScrollView(
    padding: const EdgeInsets.all(24),
    child: PluginsSection(
      store: store,
      sandboxLabel: sandboxLabel,
      sandboxDetail: sandboxDetail,
    ),
  ),
);

Widget _dialog(
  PluginStore store,
  PluginHookRunner runner, {
  Duration timeout = const Duration(seconds: 2),
  Map<String, Object?> input = const {
    'hook': 'exchange',
    'exchange': {'method': 'GET', 'status': 200},
  },
}) => _wrap(
  SizedBox(
    width: 1200,
    height: 900,
    child: RunPluginDialog(
      store: store,
      runner: runner,
      input: input,
      exchangeLabel: 'GET api.example.com/items',
      timeout: timeout,
      onClose: () {},
    ),
  ),
);

Widget _viewDialog(
  PluginStore store,
  PluginHookRunner runner, {
  Duration timeout = const Duration(seconds: 2),
  Map<String, Object?> input = const {
    'hook': 'view',
    'exchange': {'method': 'GET', 'status': 200},
  },
}) => _wrap(
  SizedBox(
    width: 1200,
    height: 900,
    child: ViewPluginDialog(
      store: store,
      runner: runner,
      input: input,
      exchangeLabel: 'GET api.example.com/items',
      timeout: timeout,
      onClose: () {},
    ),
  ),
);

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

void main() {
  testWidgets('plugin section adds, edits, toggles and deletes plugins', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore();
    await tester.pumpWidget(_section(store));
    await _settle(tester);

    expect(find.byKey(const ValueKey('plugins-empty')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('plugins-add')));
    await tester.enterText(
      find.byKey(const ValueKey('plugin-form-name')),
      'Response size',
    );
    await tester.enterText(
      find.byKey(const ValueKey('plugin-form-description')),
      'Reports the status code',
    );
    await tester.enterText(
      find.byKey(const ValueKey('plugin-form-source')),
      'async function hook(input) { return input.exchange.status; }',
    );
    await _tap(tester, find.byKey(const ValueKey('plugin-form-save')));

    expect(store.saved, hasLength(1));
    final id = store.saved.single.id;
    expect(store.saved.single.name, 'Response size');
    expect(store.saved.single.description, 'Reports the status code');
    expect(store.saved.single.hooks, ['exchange']);
    expect(find.byKey(ValueKey('plugin-row-$id')), findsOneWidget);

    await _tap(tester, find.byKey(ValueKey('plugin-toggle-$id')));
    expect(store.saved.single.enabled, isFalse);

    await _tap(tester, find.byKey(ValueKey('plugin-edit-$id')));
    await tester.enterText(
      find.byKey(const ValueKey('plugin-form-name')),
      'Renamed plugin',
    );
    await _tap(tester, find.byKey(const ValueKey('plugin-form-save')));
    expect(store.saved.single.name, 'Renamed plugin');
    expect(store.saved.single.id, id);

    await _tap(tester, find.byKey(ValueKey('plugin-delete-$id')));
    expect(store.saved, isEmpty);
    expect(find.byKey(const ValueKey('plugins-empty')), findsOneWidget);
  });

  testWidgets('plugin section shows the active hook sandbox', (tester) async {
    _size(tester);
    await tester.pumpWidget(
      _section(
        _MemoryPluginStore(),
        sandboxLabel: 'Node process sandbox (sandbox-exec)',
        sandboxDetail: 'Network and file writes are denied.',
      ),
    );
    await _settle(tester);

    expect(find.byKey(const ValueKey('plugins-sandbox')), findsOneWidget);
    expect(find.textContaining('Node process sandbox'), findsOneWidget);
    expect(find.textContaining('file writes are denied'), findsOneWidget);
  });

  testWidgets('plugin section rejects an unknown hook and save failures', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore();
    await tester.pumpWidget(_section(store));
    await _settle(tester);

    await _tap(tester, find.byKey(const ValueKey('plugins-add')));
    await tester.enterText(
      find.byKey(const ValueKey('plugin-form-name')),
      'Bad hook',
    );
    await tester.enterText(
      find.byKey(const ValueKey('plugin-form-hooks')),
      'onLoad',
    );
    await _tap(tester, find.byKey(const ValueKey('plugin-form-save')));

    expect(store.saved, isEmpty);
    expect(find.byKey(const ValueKey('plugins-error')), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('plugin-form-hooks')),
      'exchange',
    );
    store.saveError = StateError('disk full');
    await _tap(tester, find.byKey(const ValueKey('plugin-form-save')));
    expect(find.textContaining('disk full'), findsOneWidget);
  });

  testWidgets(
    'run dialog lists only enabled exchange plugins and shows output',
    (tester) async {
      _size(tester);
      final store = _MemoryPluginStore([
        const Plugin(
          id: 'run-me',
          name: 'Run me',
          description: 'Counts the status',
          source:
              'async function hook(input) { return input.exchange.status; }',
        ),
        const Plugin(
          id: 'disabled',
          name: 'Disabled',
          enabled: false,
          source: 'async function hook(input) { return 1; }',
        ),
        const Plugin(
          id: 'other-hook',
          name: 'Other hook',
          hooks: ['request'],
          source: 'async function hook(input) { return 2; }',
        ),
      ]);
      final runner = _FakeRunner()..result = const HookRunResult.success('200');
      await tester.pumpWidget(_dialog(store, runner));
      await _settle(tester);

      expect(
        find.byKey(const ValueKey('plugin-run-option-run-me')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('plugin-run-option-disabled')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('plugin-run-option-other-hook')),
        findsNothing,
      );

      await _tap(tester, find.byKey(const ValueKey('plugin-run-start')));
      await _settle(tester);

      expect(runner.calls, 1);
      expect(runner.lastRequest!.hook, 'exchange');
      expect(runner.lastRequest!.input['hook'], 'exchange');
      expect(find.byKey(const ValueKey('plugin-run-output')), findsOneWidget);
      expect(find.text('200'), findsOneWidget);
      expect(find.byKey(const ValueKey('plugin-run-status')), findsOneWidget);
    },
  );

  testWidgets('run dialog shows runner errors and the bounded input', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore([
      const Plugin(
        id: 'fail',
        name: 'Fail',
        source: 'async function hook() { throw new Error("boom"); }',
      ),
    ]);
    final runner = _FakeRunner()
      ..result = const HookRunResult.failure('plugin threw: boom');
    await tester.pumpWidget(_dialog(store, runner));
    await _settle(tester);

    expect(find.textContaining('"method": "GET"'), findsOneWidget);
    await _tap(tester, find.byKey(const ValueKey('plugin-run-start')));
    await _settle(tester);

    expect(find.byKey(const ValueKey('plugin-run-error')), findsOneWidget);
    expect(find.textContaining('boom'), findsOneWidget);
  });

  testWidgets('run dialog enforces its timeout with a hanging runner', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore([
      const Plugin(
        id: 'slow',
        name: 'Slow',
        source: 'async function hook() { return 1; }',
      ),
    ]);
    final runner = _FakeRunner()..hang = Completer<HookRunResult>();
    await tester.pumpWidget(
      _dialog(store, runner, timeout: const Duration(milliseconds: 20)),
    );
    await _settle(tester);

    await tester.tap(find.byKey(const ValueKey('plugin-run-start')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 500));

    expect(find.byKey(const ValueKey('plugin-run-error')), findsOneWidget);
    expect(find.textContaining('timed out'), findsOneWidget);
  });

  testWidgets('run dialog explains when no runnable plugin exists', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore([
      const Plugin(
        id: 'off',
        name: 'Off',
        enabled: false,
        source: 'async function hook() { return 1; }',
      ),
    ]);
    await tester.pumpWidget(_dialog(store, _FakeRunner()));
    await _settle(tester);

    expect(find.byKey(const ValueKey('plugin-run-empty')), findsOneWidget);
    expect(find.textContaining('Settings → Plugins'), findsOneWidget);
  });

  testWidgets('run dialog reports a store read failure', (tester) async {
    _size(tester);
    final store = _MemoryPluginStore()..loadError = StateError('unreadable');
    await tester.pumpWidget(_dialog(store, _FakeRunner()));
    await _settle(tester);

    expect(find.byKey(const ValueKey('plugin-run-load-error')), findsOneWidget);
    expect(find.textContaining('unreadable'), findsOneWidget);
  });

  testWidgets(
    'view dialog lists enabled view plugins, auto-runs and copies output',
    (tester) async {
      _size(tester);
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
          id: 'viewer',
          name: 'Renderer',
          description: 'Renders a local card',
          hooks: ['view'],
          source: 'async function hook(input) { return "rendered"; }',
        ),
        const Plugin(
          id: 'disabled',
          name: 'Disabled view',
          enabled: false,
          hooks: ['view'],
          source: 'async function hook() { return "off"; }',
        ),
        const Plugin(
          id: 'exchange-only',
          name: 'Exchange only',
          source: 'async function hook() { return "exchange"; }',
        ),
      ]);
      final runner = _FakeRunner()
        ..result = const HookRunResult.success('rendered preview');
      await tester.pumpWidget(_viewDialog(store, runner));
      await _settle(tester);

      expect(
        find.byKey(const ValueKey('plugin-view-option-viewer')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('plugin-view-option-disabled')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('plugin-view-option-exchange-only')),
        findsNothing,
      );
      expect(runner.calls, 1);
      expect(runner.lastRequest!.hook, viewHookId);
      expect(runner.lastRequest!.input['hook'], viewHookId);
      expect(
        find.byKey(const ValueKey('plugin-view-local-note')),
        findsOneWidget,
      );
      expect(find.textContaining('Local-only'), findsWidgets);
      expect(find.text('OUTPUT · RENDERER'), findsOneWidget);
      expect(find.text('rendered preview'), findsOneWidget);

      await _tap(tester, find.byKey(const ValueKey('plugin-view-copy')));
      expect(clipboard, ['rendered preview']);
      expect(find.text('Copied'), findsOneWidget);
      await tester.pump(const Duration(milliseconds: 1600));
      expect(find.text('Copied'), findsNothing);
    },
  );

  testWidgets('view dialog reruns another plugin and shows runner errors', (
    tester,
  ) async {
    _size(tester);
    final store = _MemoryPluginStore([
      const Plugin(
        id: 'alpha',
        name: 'Alpha',
        hooks: ['view'],
        source: 'async function hook() { return "alpha"; }',
      ),
      const Plugin(
        id: 'beta',
        name: 'Beta',
        hooks: ['view'],
        source: 'async function hook() { return "beta"; }',
      ),
    ]);
    final runner = _FakeRunner()
      ..result = const HookRunResult.success('alpha output');
    await tester.pumpWidget(_viewDialog(store, runner));
    await _settle(tester);

    expect(runner.calls, 1);
    expect(find.text('alpha output'), findsOneWidget);

    runner.result = const HookRunResult.success('beta output');
    await _tap(tester, find.byKey(const ValueKey('plugin-view-option-beta')));

    expect(runner.calls, 2);
    expect(runner.lastRequest!.hook, viewHookId);
    expect(find.text('beta output'), findsOneWidget);
    expect(find.text('OUTPUT · BETA'), findsOneWidget);

    runner.result = const HookRunResult.failure('plugin threw: boom');
    await _tap(tester, find.byKey(const ValueKey('plugin-view-run')));

    expect(find.byKey(const ValueKey('plugin-view-error')), findsOneWidget);
    expect(find.textContaining('boom'), findsOneWidget);
  });

  testWidgets('view dialog explains empty and unreadable plugin stores', (
    tester,
  ) async {
    _size(tester);
    final empty = _MemoryPluginStore([
      const Plugin(
        id: 'only-exchange',
        name: 'Only exchange',
        source: 'async function hook() { return 1; }',
      ),
    ]);
    await tester.pumpWidget(_viewDialog(empty, _FakeRunner()));
    await _settle(tester);

    expect(find.byKey(const ValueKey('plugin-view-empty')), findsOneWidget);
    expect(find.textContaining('Settings → Plugins'), findsOneWidget);
    expect(find.textContaining('"view"'), findsOneWidget);

    await tester.pumpWidget(_wrap(const SizedBox()));
    await _settle(tester);
    final broken = _MemoryPluginStore()..loadError = StateError('unreadable');
    await tester.pumpWidget(_viewDialog(broken, _FakeRunner()));
    await _settle(tester);
    expect(
      find.byKey(const ValueKey('plugin-view-load-error')),
      findsOneWidget,
    );
    expect(find.textContaining('unreadable'), findsOneWidget);
  });
}
