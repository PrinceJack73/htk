import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/exchange_explainer_dialog.dart';
import 'package:htk_desktop/src/ai/ai_assist_client.dart';
import 'package:htk_desktop/src/ai/ai_assist_settings.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';

class _FakeAiStore extends AiAssistSettingsStore {
  _FakeAiStore(this.settings, this.key)
    : super(path: '/tmp/htk-ai-test.json', secrets: MemorySecretStore());

  final AiAssistSettings settings;
  final String? key;

  @override
  Future<AiAssistSettings> load() async => settings;

  @override
  Future<String?> readKey() async => key;
}

class _FakeAiClient extends AiAssistClient {
  String? prompt;
  String? apiKey;
  AiAssistSettings? settings;

  @override
  Future<String> complete({
    required AiAssistSettings settings,
    required String apiKey,
    required String prompt,
    Duration timeout = const Duration(seconds: 30),
  }) async {
    this.settings = settings;
    this.apiKey = apiKey;
    this.prompt = prompt;
    return 'Likely cause: the origin failed.\n\n1. Retry once.';
  }
}

Widget _dialog(
  CapturedExchange exchange, {
  AiAssistSettingsStore? aiStore,
  AiAssistClient aiClient = const AiAssistClient(),
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1000, 800)),
      child: SizedBox(
        width: 1000,
        height: 800,
        child: ExchangeExplainerDialog(
          exchange: exchange,
          aiStore: aiStore,
          aiClient: aiClient,
          onClose: () {},
        ),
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

  testWidgets('previews and sends only the redacted explanation', (
    tester,
  ) async {
    final exchange = CapturedExchange(
      time: '14:00:00',
      method: 'GET',
      status: 500,
      host: 'api.example.com',
      path: '/v1/items?access_token=query-secret',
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

    final store = _FakeAiStore(
      const AiAssistSettings(
        enabled: true,
        baseUrl: 'https://models.example/v1',
        model: 'test-model',
      ),
      'sk-test',
    );
    final client = _FakeAiClient();
    await tester.pumpWidget(
      _dialog(exchange, aiStore: store, aiClient: client),
    );
    await tester.pump();

    await tester.fling(
      find.byType(ListView).first,
      const Offset(0, -600),
      1200,
    );
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(const ValueKey('explain-ai-ask')));
    await tester.tap(find.byKey(const ValueKey('explain-ai-ask')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('explain-ai-preview')), findsOneWidget);
    expect(find.textContaining('models.example'), findsOneWidget);
    expect(find.textContaining('test-model'), findsOneWidget);
    final prompt =
        find
                .descendant(
                  of: find.byKey(const ValueKey('explain-ai-prompt')),
                  matching: find.byType(EditableText),
                )
                .evaluate()
                .single
                .widget
            as EditableText;
    expect(prompt.controller.text, contains('Server error (500)'));
    expect(prompt.controller.text, isNot(contains('query-secret')));
    expect(prompt.controller.text, isNot(contains('secret-token')));
    expect(prompt.controller.text, isNot(contains('No data left this Mac')));

    await tester.fling(
      find.byType(ListView).first,
      const Offset(0, -500),
      1200,
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('explain-ai-send')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('explain-ai-response')), findsOneWidget);
    expect(client.apiKey, 'sk-test');
    expect(client.settings?.model, 'test-model');
    expect(client.prompt, isNot(contains('secret-token')));

    await tester.fling(
      find.byType(ListView).first,
      const Offset(0, -300),
      1200,
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('explain-ai-copy')));
    await tester.pump();
    expect(clipboardCalls, hasLength(1));
    expect(clipboardCalls.single.arguments['text'], contains('Likely cause'));
  });
}
