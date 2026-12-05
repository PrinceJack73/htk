import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/rules_overlay.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';
import 'package:htk_desktop/src/rules/pause_condition_store.dart';
import 'package:htk_desktop/src/rules/rules_model.dart';

/// Only the two rules RPCs matter here; the rest of the client surface is
/// unreachable from the overlay.
class _RulesClient implements CaptureClient {
  _RulesClient([this.rulesJson = '{"rules": []}']);

  String rulesJson;
  String? lastRulesJson;
  int saves = 0;

  @override
  Future<String> getRules() async => rulesJson;

  @override
  Future<String> setRules(String json) async {
    lastRulesJson = json;
    saves += 1;
    rulesJson = json;
    return json;
  }

  @override
  Future<PairingOffer> beginPairing({
    String deviceName = '',
    String deviceKind = '',
  }) async => PairingOffer(
    pairingId: 'pair_test',
    code: '123456',
    host: '127.0.0.1',
    port: 8091,
  );

  @override
  Future<List<PairedDevice>> listDevices() async => const [];

  @override
  Future<void> revokeDevice(String deviceId) async {}

  @override
  Future<RemoteStatus> getRemoteStatus() async =>
      RemoteStatus(listen: '0.0.0.0:8091');

  @override
  Future<RemoteStatus> setRemoteAccess({
    required bool enabled,
    String listen = '0.0.0.0:8091',
  }) async => RemoteStatus(enabled: enabled, listen: listen);

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _MemoryPauseConditionStore extends PauseConditionStore {
  _MemoryPauseConditionStore()
    : super(path: '/tmp/htk-memory-pause-conditions.json');

  Map<String, PauseConditions> saved = {};

  @override
  Future<Map<String, PauseConditions>> load() async => {
    for (final entry in saved.entries) entry.key: entry.value.copy(),
  };

  @override
  Future<void> save(Map<String, PauseConditions> conditions) async {
    saved = {
      for (final entry in conditions.entries) entry.key: entry.value.copy(),
    };
  }
}

Future<void> _pumpOverlay(
  WidgetTester tester,
  CaptureClient client, {
  PauseConditionStore? pauseConditionStore,
}) async {
  tester.view.physicalSize = const Size(1440, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    HtkThemeScope(
      brightness: Brightness.dark,
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: const MediaQueryData(size: Size(1440, 900)),
          child: Stack(
            children: [
              RulesOverlay(
                client: client,
                onClose: () {},
                pauseConditionStore:
                    pauseConditionStore ?? _MemoryPauseConditionStore(),
              ),
            ],
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump();
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  // A focused field may scroll itself back into view on the next frame.
  await tester.pumpAndSettle();
  await tester.tap(finder);
  await tester.pump();
}

List<Map<String, dynamic>> _savedRules(CaptureClient client) {
  final json = client is _RulesClient ? client.lastRulesJson : null;
  if (json == null) return const [];
  return [
    for (final rule in (jsonDecode(json) as Map)['rules'] as List)
      Map<String, dynamic>.from(rule as Map),
  ];
}

void main() {
  testWidgets('move up/down changes the order that Save writes', (
    tester,
  ) async {
    final client = _RulesClient(
      encodeRules([
        CaptureRule(id: 'a', name: 'A'),
        CaptureRule(id: 'b', name: 'B'),
        CaptureRule(id: 'c', name: 'C'),
      ]),
    );
    await _pumpOverlay(tester, client);

    expect(
      tester.widget<Text>(find.byKey(const ValueKey('rules-position-0'))).data,
      '1',
    );

    await _tap(tester, find.byKey(const ValueKey('rules-move-down-0')));
    await _tap(tester, find.text('Save'));
    await tester.pump();
    await tester.pump();

    expect(client.saves, 1);
    expect(_savedRules(client).map((rule) => rule['name']), ['B', 'A', 'C']);

    await _tap(tester, find.byKey(const ValueKey('rules-move-up-2')));
    await _tap(tester, find.text('Save'));
    await tester.pump();
    await tester.pump();

    expect(client.saves, 2);
    expect(_savedRules(client).map((rule) => rule['name']), ['B', 'C', 'A']);
  });

  testWidgets('export copies the rules JSON and shows Copied', (tester) async {
    final client = _RulesClient(
      encodeRules([CaptureRule(id: 'a', name: 'A', host: 'ads.test')]),
    );
    final calls = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        calls.add(call);
        return null;
      },
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    await _pumpOverlay(tester, client);

    await _tap(tester, find.byKey(const ValueKey('rules-export')));

    expect(find.text('Copied'), findsOneWidget);
    final copy = calls.singleWhere(
      (call) => call.method == 'Clipboard.setData',
    );
    final text = (copy.arguments as Map)['text'] as String;
    final decoded = jsonDecode(text) as Map;
    expect((decoded['rules'] as List).single['name'], 'A');
    expect(text, contains('"host": "ads.test"'));
  });

  testWidgets('import validates in memory and writes only on Save', (
    tester,
  ) async {
    final client = _RulesClient(encodeRules([CaptureRule(id: 'a', name: 'A')]));
    await _pumpOverlay(tester, client);

    await _tap(tester, find.byKey(const ValueKey('rules-import')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-import-text')),
      encodeRules([
        CaptureRule(id: 'b', name: 'B', method: 'POST'),
        CaptureRule(id: 'c', name: 'C', host: '*.test'),
      ]),
    );
    await _tap(tester, find.byKey(const ValueKey('rules-import-apply')));

    expect(client.lastRulesJson, isNull);
    expect(client.rulesJson, encodeRules([CaptureRule(id: 'a', name: 'A')]));
    expect(find.text('B'), findsWidgets);
    expect(find.text('A'), findsNothing);
    expect(find.textContaining('Save to apply'), findsOneWidget);

    await _tap(tester, find.text('Save'));
    await tester.pump();
    await tester.pump();

    expect(client.saves, 1);
    expect(_savedRules(client).map((rule) => rule['name']), ['B', 'C']);

    // A malformed document is reported and leaves both list and daemon alone.
    await _tap(tester, find.byKey(const ValueKey('rules-import')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-import-text')),
      '{"rules":[{"name":"bad","host_regex":"("}]}',
    );
    await _tap(tester, find.byKey(const ValueKey('rules-import-apply')));

    expect(find.textContaining('host regex'), findsOneWidget);
    expect(find.text('B'), findsWidgets);
    expect(client.saves, 1);
    expect(_savedRules(client).map((rule) => rule['name']), ['B', 'C']);
  });

  testWidgets('regex, request body and WebSocket mock persist', (tester) async {
    final client = _RulesClient();
    await _pumpOverlay(tester, client);
    await _tap(tester, find.text('Add rule'));

    await tester.enterText(
      find.byKey(const ValueKey('rules-name')),
      'Regex + socket',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-host-regex')),
      r'^api\.example\.com$',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-path-regex')),
      r'^/v1/\d+$',
    );

    await _tap(tester, find.byKey(const ValueKey('rules-request-body-base64')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-request-body')),
      'AAEC/w==',
    );

    await _tap(tester, find.text('Mock WebSocket off'));
    await tester.enterText(
      find.byKey(const ValueKey('rules-ws-subprotocol')),
      'graphql-ws',
    );
    await _tap(tester, find.byKey(const ValueKey('rules-ws-add-frame')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-ws-frame-0')),
      'hello',
    );
    await _tap(tester, find.byKey(const ValueKey('rules-ws-add-frame')));
    await _tap(tester, find.byKey(const ValueKey('rules-ws-frame-type-1')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-ws-frame-1')),
      'AAEC/w==',
    );
    await _tap(tester, find.text('Close after frames off'));

    await _tap(
      tester,
      find.byKey(const ValueKey('rules-response-body-base64-toggle')),
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-response-body-base64')),
      'AAEC/w==',
    );

    await _tap(tester, find.text('Save'));
    await tester.pump();
    await tester.pump();

    final saved = _savedRules(client).single;
    expect(saved['host_regex'], r'^api\.example\.com$');
    expect(saved['path_regex'], r'^/v1/\d+$');
    expect(saved['request_body_base64'], 'AAEC/w==');
    expect(saved.containsKey('request_body'), isFalse);
    expect(saved['response_body_base64'], 'AAEC/w==');
    expect(saved.containsKey('response_body'), isFalse);
    final webSocket = saved['mock_websocket'] as Map;
    expect(webSocket['subprotocol'], 'graphql-ws');
    expect(webSocket['close_after'], isTrue);
    expect(webSocket['frames'], [
      {'text': 'hello'},
      {'binary_base64': 'AAEC/w=='},
    ]);
  });

  testWidgets('response sequence add, reorder, remove and fallback persist', (
    tester,
  ) async {
    final client = _RulesClient(encodeRules([CaptureRule(id: 'a', name: 'A')]));
    await _pumpOverlay(tester, client);

    // The single mock remains the fallback/imported shape.
    await _tap(tester, find.text('Mock off'));
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-status')),
      '500',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-body')),
      'fallback',
    );

    await _tap(tester, find.byKey(const ValueKey('rules-mock-sequence-add')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-sequence-status-0')),
      '201',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-sequence-headers-0')),
      'X-Step: one',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-sequence-body-0')),
      'first',
    );

    await _tap(tester, find.byKey(const ValueKey('rules-mock-sequence-add')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-sequence-status-1')),
      '202',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-sequence-body-1')),
      'second',
    );

    await _tap(tester, find.byKey(const ValueKey('rules-mock-sequence-add')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-sequence-status-2')),
      '203',
    );
    await _tap(
      tester,
      find.byKey(const ValueKey('rules-mock-sequence-remove-2')),
    );

    // Reorder the remaining two: response 2 becomes first.
    await _tap(tester, find.byKey(const ValueKey('rules-mock-sequence-up-1')));

    await _tap(tester, find.text('Save'));
    await tester.pump();
    await tester.pump();

    final saved = _savedRules(client).single;
    expect((saved['mock'] as Map)['status'], 500);
    final sequence = saved['mock_sequence'] as List;
    expect(sequence, hasLength(2));
    expect((sequence[0] as Map)['status'], 202);
    expect((sequence[0] as Map)['body'], 'second');
    expect((sequence[1] as Map)['status'], 201);
    expect((sequence[1] as Map)['body'], 'first');
    expect((sequence[1] as Map)['headers'], [
      {'name': 'X-Step', 'value': 'one'},
    ]);
  });

  testWidgets('match tester lists matching rules in order with actions', (
    tester,
  ) async {
    final client = _RulesClient(
      encodeRules([
        CaptureRule(
          id: 'a',
          name: 'Mock all test',
          host: '*.test',
          mock: RuleMock(status: 418),
        ),
        CaptureRule(
          id: 'b',
          name: 'API header',
          hostRegex: '^api',
          setRequestHeaders: const [RuleHeader('x-rule', '1')],
        ),
        CaptureRule(
          id: 'c',
          name: 'Admin POST',
          method: 'POST',
          pathContains: '/admin',
        ),
      ]),
    );
    await _pumpOverlay(tester, client);

    await _tap(tester, find.byKey(const ValueKey('rules-tester-toggle')));
    await tester.enterText(
      find.byKey(const ValueKey('rules-tester-method')),
      'GET',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-tester-host')),
      'api.test',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-tester-path')),
      '/v1/items',
    );
    await tester.pump();

    expect(find.byKey(const ValueKey('rules-tester-result-1')), findsOneWidget);
    expect(find.byKey(const ValueKey('rules-tester-result-2')), findsOneWidget);
    expect(find.byKey(const ValueKey('rules-tester-result-3')), findsNothing);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('rules-tester-result-1')),
        matching: find.text('Mock all test'),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('rules-tester-result-2')),
        matching: find.text('API header'),
      ),
      findsOneWidget,
    );
    expect(find.textContaining('stops here · mock 418'), findsOneWidget);
    expect(
      find.textContaining('after mock · set 1 request header'),
      findsOneWidget,
    );

    // A request outside every constraint gets the explicit empty state.
    await tester.enterText(
      find.byKey(const ValueKey('rules-tester-host')),
      'other.org',
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('rules-tester-empty')), findsOneWidget);
    expect(find.byKey(const ValueKey('rules-tester-result-1')), findsNothing);
  });

  testWidgets('pause conditions persist and status ranges are validated', (
    tester,
  ) async {
    final store = _MemoryPauseConditionStore();
    final client = _RulesClient();
    await _pumpOverlay(tester, client, pauseConditionStore: store);
    await _tap(tester, find.text('Add rule'));
    await tester.enterText(
      find.byKey(const ValueKey('rules-name')),
      'Conditional',
    );

    await _tap(tester, find.text('Pause request (breakpoint) off'));
    await tester.ensureVisible(find.byKey(const ValueKey('rules-pause-url')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-url')),
      '/admin',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-request-headers')),
      'x-debug: yes',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-request-body')),
      'needle',
    );

    final pauseResponse = find.text('Pause response (breakpoint) off');
    await tester.ensureVisible(pauseResponse);
    await tester.pumpAndSettle();
    await tester.tap(pauseResponse);
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-response-headers')),
      'content-type: json',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-response-body')),
      'error',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-status-min')),
      '500',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-status-max')),
      '599',
    );

    expect(find.byKey(const ValueKey('rules-pause-summary')), findsOneWidget);
    expect(
      find.textContaining('Request: URL contains "/admin"'),
      findsOneWidget,
    );

    await _tap(tester, find.text('Save'));
    await tester.pump();
    await tester.pump();

    final saved = _savedRules(client).single;
    final conditions = Map<String, dynamic>.from(
      saved['pause_conditions'] as Map,
    );
    expect(conditions['url_contains'], '/admin');
    expect((conditions['request_headers'] as List).single, {
      'name': 'x-debug',
      'value': 'yes',
    });
    expect(conditions['request_body_contains'], 'needle');
    expect((conditions['response_headers'] as List).single, {
      'name': 'content-type',
      'value': 'json',
    });
    expect(conditions['response_body_contains'], 'error');
    expect(conditions['status_min'], 500);
    expect(conditions['status_max'], 599);
    expect(store.saved['Conditional']?.statusMin, 500);

    // An out-of-range bound blocks Save and names the condition field.
    await tester.enterText(
      find.byKey(const ValueKey('rules-pause-status-min')),
      '700',
    );
    await _tap(tester, find.text('Save'));
    expect(client.saves, 1);
    expect(
      find.textContaining('pause status min 700 is outside 100..599'),
      findsOneWidget,
    );
  });
}
