import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/annotations/annotation_store.dart';

void main() {
  test('parses and deduplicates tags', () {
    expect(parseTags('bug, auth  flaky\nbug'), ['bug', 'auth', 'flaky']);
    expect(parseTags('   '), isEmpty);
  });

  test('round-trips annotations and omits empty entries', () async {
    final dir = await Directory.systemTemp.createTemp('htk-annotations-');
    addTearDown(() => dir.delete(recursive: true));
    final store = AnnotationStore(path: '${dir.path}/annotations.json');
    await store.save({
      'sess/ex': const ExchangeAnnotation(
        note: 'Check the retry',
        tags: ['bug', 'flaky'],
      ),
      'sess/empty': ExchangeAnnotation.empty,
    });

    final loaded = await store.load();
    expect(loaded.keys, ['sess/ex']);
    expect(loaded['sess/ex']!.note, 'Check the retry');
    expect(loaded['sess/ex']!.tags, ['bug', 'flaky']);
  });

  test('tolerates a missing or malformed file', () async {
    final dir = await Directory.systemTemp.createTemp('htk-annotations-');
    addTearDown(() => dir.delete(recursive: true));
    final store = AnnotationStore(path: '${dir.path}/missing.json');
    expect(await store.load(), isEmpty);

    File(store.path).writeAsStringSync('not json');
    expect(await store.load(), isEmpty);
  });
}
