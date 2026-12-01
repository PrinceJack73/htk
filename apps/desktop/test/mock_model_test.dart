import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/rules/mock_model.dart';
import 'package:htk_desktop/src/rules/rules_model.dart';

void main() {
  test('builds a mock from a capture without framing headers', () {
    final mock = mockFromCapture(
      id: 'm1',
      method: 'post',
      host: 'api.example.com',
      path: '/v1/items?x=1',
      status: 201,
      responseHeaders: const {
        'content-type': 'application/json',
        'content-length': '12',
        'connection': 'keep-alive',
      },
      body: '{"ok":true}',
    );
    expect(mock.method, 'POST');
    expect(mock.status, 201);
    expect(mock.headers.map((header) => header.name), ['content-type']);
    final rule = mock.toRule();
    expect(rule.id, 'mock:m1');
    expect(rule.host, 'api.example.com');
    expect(rule.method, 'POST');
    expect(rule.pathRegex, r'^/v1/items(\?.*)?$');
    expect(rule.mock?.status, 201);
  });

  test('merges mocks without dropping hand-written rules', () {
    final hand = CaptureRule(id: 'hand', name: 'Hand', host: 'api.test');
    final old = CaptureRule(id: 'mock:old', name: 'Old');
    final mock = MockEntry(
      id: 'new',
      name: 'New',
      method: 'GET',
      host: 'api.test',
      path: '/x',
      status: 200,
    );
    final merged = applyMocksToRules([hand, old], [mock]);
    expect(merged.map((rule) => rule.id), ['hand', 'mock:new']);
  });

  test('persists the mock library', () async {
    final dir = await Directory.systemTemp.createTemp('htk-mocks-');
    addTearDown(() => dir.delete(recursive: true));
    final store = MockStore(path: '${dir.path}/mocks.json');
    final mock = MockEntry(
      id: 'm1',
      name: 'Mock GET /x',
      method: 'GET',
      host: 'api.test',
      path: '/x',
      status: 503,
      headers: const [RuleHeader('retry-after', '5')],
      body: 'busy',
      delayMs: 250,
    );
    await store.save([mock]);
    final loaded = await store.load();
    expect(loaded, hasLength(1));
    expect(loaded.single.status, 503);
    expect(loaded.single.headers.single.value, '5');
    expect(loaded.single.delayMs, 250);
  });
}
