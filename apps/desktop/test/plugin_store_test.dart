import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_store.dart';

void main() {
  late Directory directory;
  late String path;

  setUp(() {
    directory = Directory.systemTemp.createTempSync('htk-plugins-test-');
    path = '${directory.path}/nested/plugins.json';
  });

  tearDown(() {
    if (directory.existsSync()) directory.deleteSync(recursive: true);
  });

  test('default path points at ~/.htk/plugins.json', () {
    expect(
      defaultPluginsPath(home: '/Users/tester'),
      '/Users/tester/.htk/plugins.json',
    );
    expect(defaultPluginsPath(home: ''), endsWith('.htk/plugins.json'));
  });

  test('save and load round-trip every field', () async {
    final store = PluginStore(path: path);
    const plugin = Plugin(
      id: 'redact',
      name: 'Redact response',
      description: 'Shows how many keys were removed.',
      enabled: false,
      source: 'async function hook(input) { return input.exchange.status; }',
      hooks: ['exchange'],
    );

    await store.save([plugin]);
    final loaded = await store.load();

    expect(loaded, hasLength(1));
    expect(loaded.single.id, plugin.id);
    expect(loaded.single.name, plugin.name);
    expect(loaded.single.description, plugin.description);
    expect(loaded.single.enabled, isFalse);
    expect(loaded.single.source, plugin.source);
    expect(loaded.single.hooks, ['exchange']);
  });

  test('save writes atomically and leaves no temporary file', () async {
    final store = PluginStore(path: path);
    await store.save([const Plugin(id: 'first', name: 'First')]);

    await store.save([
      const Plugin(id: 'second', name: 'Second', enabled: false),
    ]);

    final encoded = File(path).readAsStringSync();
    expect(encoded, contains('"second"'));
    expect(encoded, isNot(contains('"first"')));
    expect(File('$path.tmp').existsSync(), isFalse);
    expect(jsonDecode(encoded), containsPair('version', 1));
  });

  test('load tolerates a bare list and skips malformed entries', () async {
    final store = PluginStore(path: path);
    final file = File(path);
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(
      jsonEncode([
        {'id': 'kept', 'name': 'Kept'},
        {'id': '', 'name': 'No id'},
        'not a map',
        {'id': 'fallback-name', 'hooks': 'exchange'},
        {
          'id': 'typed',
          'description': 42,
          'enabled': 'yes',
          'source': null,
          'hooks': [' Exchange ', 'exchange', 7, ''],
        },
        {'id': 'kept', 'name': 'Duplicate id'},
      ]),
    );

    final loaded = await store.load();

    expect(loaded.map((plugin) => plugin.id), [
      'kept',
      'fallback-name',
      'typed',
    ]);
    expect(loaded[0].name, 'Kept');
    expect(loaded[1].name, 'fallback-name');
    expect(loaded[1].hooks, ['exchange']);
    expect(loaded[2].description, '');
    expect(loaded[2].enabled, isTrue);
    expect(loaded[2].source, '');
    expect(loaded[2].hooks, ['exchange']);
  });

  test(
    'malformed JSON, wrong shapes and missing files load as empty',
    () async {
      final store = PluginStore(path: path);
      expect(await store.load(), isEmpty);

      File(path).parent.createSync(recursive: true);
      File(path).writeAsStringSync('{nope');
      expect(await store.load(), isEmpty);

      File(path).writeAsStringSync('{"plugins": "nope"}');
      expect(await store.load(), isEmpty);

      File(path).writeAsStringSync('{"version": 1}');
      expect(await store.load(), isEmpty);
    },
  );

  test('plugins without hooks default to the exchange hook', () {
    final plugin = Plugin.fromJson({'id': 'x', 'name': 'X'});
    expect(plugin, isNotNull);
    expect(plugin!.hooks, ['exchange']);
    expect(plugin.supports('exchange'), isTrue);
  });

  test('hook parsing normalises and de-duplicates ids', () {
    expect(parsePluginHooks(' Exchange, request\nexchange '), [
      'exchange',
      'request',
    ]);
    expect(parsePluginHooks(' , '), isEmpty);
  });

  test('request and response hooks round-trip and validate', () {
    const plugin = Plugin(
      id: 'transformer',
      name: 'Transformer',
      hooks: ['request', 'response', 'exchange'],
    );
    final restored = Plugin.fromJson(plugin.toJson());
    expect(restored, isNotNull);
    expect(restored!.hooks, ['request', 'response', 'exchange']);
    expect(restored.supports(requestHookId), isTrue);
    expect(restored.supports(responseHookId), isTrue);
    expect(validatePlugin(restored), isNull);

    expect(validatePlugin(plugin.copyWith(hooks: const ['request'])), isNull);
    expect(
      validatePlugin(plugin.copyWith(hooks: const ['onLoad'])),
      contains('Unknown hook'),
    );
  });

  test('view hooks parse, validate, round-trip and are offered in help', () {
    const plugin = Plugin(id: 'viewer', name: 'Viewer', hooks: [viewHookId]);
    expect(validatePlugin(plugin), isNull);
    const withAll = Plugin(
      id: 'all',
      name: 'All',
      hooks: ['exchange', 'view', 'request', 'response'],
    );
    expect(validatePlugin(withAll), isNull);
    final restored = Plugin.fromJson(plugin.toJson());
    expect(restored, isNotNull);
    expect(restored!.hooks, ['view']);
    expect(restored.supports(viewHookId), isTrue);
    expect(parsePluginHooks(' View, exchange\nview '), ['view', 'exchange']);
    expect(
      validatePlugin(plugin.copyWith(hooks: const ['views'])),
      allOf(contains('Unknown hook'), contains('view')),
    );
  });

  test('unknown stored hooks survive so a newer file is not destroyed', () {
    final plugin = Plugin.fromJson({
      'id': 'future',
      'hooks': ['request', 'future-hook'],
    });
    expect(plugin!.hooks, ['request', 'future-hook']);
    expect(plugin.supports(requestHookId), isTrue);
  });
}
