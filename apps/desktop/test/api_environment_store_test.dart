import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';

void main() {
  late Directory temp;
  late ApiEnvironmentStore store;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('htk-env-store');
    store = ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    );
  });

  tearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  test('round-trips environments and leaves no temp file', () async {
    final environment = ApiEnvironment(
      id: 'env_1',
      name: 'Local',
      variables: [
        ApiVariable(key: 'baseUrl', value: 'https://api.test'),
        ApiVariable(key: 'token', secret: true),
      ],
    );
    expect(await store.save(environment), isTrue);
    expect(File(store.pathFor('env_1')).existsSync(), isTrue);
    expect(File('${store.pathFor('env_1')}.tmp').existsSync(), isFalse);

    final loaded = await store.loadAll();
    expect(loaded.single.id, 'env_1');
    expect(loaded.single.name, 'Local');
    expect(loaded.single.variables.first.value, 'https://api.test');
    expect(loaded.single.variables.last.secret, isTrue);

    final document =
        jsonDecode(File(store.pathFor('env_1')).readAsStringSync()) as Map;
    final variables = (document['variables'] as List).cast<Map>();
    expect(variables.last['value'], '');
    expect(variables.last['secret'], isTrue);
  });

  test('skips malformed files with a warning instead of failing', () async {
    Directory(store.directory).createSync(recursive: true);
    File('${store.directory}/broken.json').writeAsStringSync('{ not json');
    await store.save(
      ApiEnvironment(id: 'env_ok', name: 'Good', variables: const []),
    );
    final warnings = <String>[];
    final loaded = await store.loadAll(warnings: warnings);
    expect(loaded.single.name, 'Good');
    expect(warnings.join('\n'), contains('broken.json'));
  });

  test('uses the filename as the stable id when a document loses it', () async {
    Directory(store.directory).createSync(recursive: true);
    File('${store.directory}/env_file.json')
        .writeAsStringSync(jsonEncode({'name': 'From file', 'variables': []}));
    final loaded = await store.loadAll();
    expect(loaded.single.id, 'env_file');
  });

  test('round-trips globals and deletes environments', () async {
    final globals = ApiGlobals(
      variables: [
        ApiVariable(key: 'shared', value: 'yes'),
        ApiVariable(key: 'secret', secret: true, value: 'hidden'),
      ],
    );
    expect(await store.saveGlobals(globals), isTrue);
    final loaded = await store.loadGlobals();
    expect(loaded.variables.first.key, 'shared');
    expect(loaded.variables.last.value, '');
    final raw = File(store.globalsPath).readAsStringSync();
    expect(raw, isNot(contains('hidden')));

    final environment = ApiEnvironment(id: 'env_del', name: 'Delete me');
    await store.save(environment);
    expect(await store.delete('env_del'), isTrue);
    expect(File(store.pathFor('env_del')).existsSync(), isFalse);
    expect(await store.loadAll(), isEmpty);
  });
}
