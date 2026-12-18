import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/graphql_schema_store.dart';

void main() {
  late Directory directory;

  setUp(() {
    directory = Directory.systemTemp.createTempSync('htk_schema_store_');
  });

  tearDown(() {
    if (directory.existsSync()) directory.deleteSync(recursive: true);
  });

  String storePath([String name = 'graphql_schema_refs.json']) =>
      '${directory.path}${Platform.pathSeparator}$name';

  test('locations compare by kind and location and display a name', () {
    const file = GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.file,
      location: '/tmp/schemas/schema.graphql',
    );
    const same = GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.file,
      location: '/tmp/schemas/schema.graphql',
    );
    const url = GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.url,
      location: 'https://api.test/graphql',
    );
    expect(file, same);
    expect(file.hashCode, same.hashCode);
    expect(file == url, isFalse);
    expect(file.displayName, 'schema.graphql');
    expect(url.displayName, 'https://api.test/graphql');
  });

  test('persists recent locations and local request files', () async {
    final path = storePath();
    final store = GraphqlSchemaStore(path: path);
    await store.ensureLoaded();
    expect(store.recent, isEmpty);
    expect(store.localFileFor('req_1'), isNull);

    const url = GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.url,
      location: 'https://api.test/graphql',
    );
    const file = GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.file,
      location: '/tmp/schema.graphql',
    );
    await store.rememberRecent(url);
    await store.rememberRecent(file);
    await store.rememberRecent(url);
    expect(store.recent, [url, file]);

    await store.setLocalFile(' req_1 ', ' /tmp/local.graphql ');
    expect(store.localFileFor('req_1'), '/tmp/local.graphql');

    final document =
        jsonDecode(File(path).readAsStringSync()) as Map<String, dynamic>;
    expect(document['version'], 1);
    expect(document['recent'], [
      {'kind': 'url', 'location': 'https://api.test/graphql'},
      {'kind': 'file', 'location': '/tmp/schema.graphql'},
    ]);
    expect(document['request_files'], {'req_1': '/tmp/local.graphql'});

    final reloaded = GraphqlSchemaStore(path: path);
    await reloaded.ensureLoaded();
    expect(reloaded.recent, [url, file]);
    expect(reloaded.localFileFor('req_1'), '/tmp/local.graphql');

    await reloaded.forgetRecent(url);
    expect(reloaded.recent, [file]);
    await reloaded.clearLocalFile('req_1');
    expect(reloaded.localFileFor('req_1'), isNull);

    final after =
        jsonDecode(File(path).readAsStringSync()) as Map<String, dynamic>;
    expect(after['recent'], [
      {'kind': 'file', 'location': '/tmp/schema.graphql'},
    ]);
    expect(after['request_files'], isEmpty);

    final third = GraphqlSchemaStore(path: path);
    await third.ensureLoaded();
    expect(third.recent, [file]);
    expect(third.localFileFor('req_1'), isNull);
  });

  test('tolerates malformed stored documents and notifies listeners', () async {
    final path = storePath('broken.json');
    File(path).writeAsStringSync('{not valid json');
    final store = GraphqlSchemaStore(path: path);
    var notified = 0;
    store.addListener(() => notified++);
    await store.ensureLoaded();
    expect(store.recent, isEmpty);

    const url = GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.url,
      location: 'https://api.test/graphql',
    );
    await store.rememberRecent(url);
    expect(notified, 1);
    await store.setLocalFile('req', '/tmp/a.graphql');
    expect(store.localFileFor('req'), '/tmp/a.graphql');
    expect(notified, 2);
    await store.setLocalFile('req', '');
    expect(store.localFileFor('req'), isNull);
    expect(notified, 3);
    store.dispose();

    final invalidEntries = storePath('invalid_entries.json');
    File(invalidEntries).writeAsStringSync(
      jsonEncode({
        'version': 99,
        'recent': [
          {'kind': 'file', 'location': '  /tmp/schema.graphql  '},
          {'kind': 'file', 'location': '  /tmp/schema.graphql  '},
          {'kind': 'other', 'location': '/tmp/ignored'},
          'nope',
        ],
        'request_files': {'req': '/tmp/a.graphql', 'bad': 7},
      }),
    );
    final tolerant = GraphqlSchemaStore(path: invalidEntries);
    await tolerant.ensureLoaded();
    expect(tolerant.recent, [
      const GraphqlSchemaLocation(
        kind: GraphqlSchemaLocationKind.file,
        location: '/tmp/schema.graphql',
      ),
    ]);
    expect(tolerant.localFileFor('req'), '/tmp/a.graphql');
    expect(tolerant.localFileFor('bad'), isNull);
    tolerant.dispose();
  });

  test('default path lives under the htk data directory', () {
    final path = GraphqlSchemaStore.defaultPath();
    expect(path, endsWith('graphql_schema_refs.json'));
    expect(path, contains('.htk'));
    final store = GraphqlSchemaStore(path: storePath());
    expect(store.isLoaded, isFalse);
    store.dispose();
    expect(
      GraphqlSchemaStore.instance.path,
      endsWith('graphql_schema_refs.json'),
    );
  });
}
