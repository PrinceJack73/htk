import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/exchange_explainer_dialog.dart';

Widget _dialog(CapturedExchange exchange) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1000, 800)),
      child: SizedBox(
        width: 1000,
        height: 800,
        child: ExchangeExplainerDialog(exchange: exchange, onClose: () {}),
      ),
    ),
  ),
);

void main() {
  testWidgets('shows the local explanation, evidence and next checks', (
    tester,
  ) async {
    final exchange = CapturedExchange(
      time: '14:00:00',
      method: 'GET',
      status: 500,
      host: 'api.example.com',
      path: '/v1/items',
      scheme: 'https',
      protocol: 'h2',
      durationMs: 42,
      size: '1 kB',
      requestHeaders: const {'Authorization': 'Bearer secret-token'},
      responseHeaders: const {'content-type': 'application/json'},
      responseBody: '{"error":"boom"}',
    );

    final clipboardCalls = <MethodCall>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clipboardCalls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    await tester.pumpWidget(_dialog(exchange));
    await tester.pump();

    expect(find.byKey(const ValueKey('explain-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('explain-local-badge')), findsOneWidget);
    expect(find.text('Server error (500)'), findsOneWidget);
    expect(find.byKey(const ValueKey('explain-summary')), findsOneWidget);
    expect(find.byKey(const ValueKey('explain-cause')), findsOneWidget);
    expect(find.byKey(const ValueKey('explain-evidence')), findsOneWidget);
    expect(find.byKey(const ValueKey('explain-next')), findsOneWidget);
    expect(find.textContaining('value not shown'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('explain-copy')));
    await tester.pump();

    expect(clipboardCalls, hasLength(1));
    final text = clipboardCalls.single.arguments['text'] as String;
    expect(text, contains('HTK local explanation'));
    expect(text, contains('Server error (500)'));
    expect(text, contains('No data left this Mac'));
    expect(text, isNot(contains('secret-token')));
  });
}
