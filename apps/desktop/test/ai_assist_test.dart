import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/src/ai/ai_assist_client.dart';
import 'package:htk_desktop/src/ai/ai_assist_settings.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/ui/exchange_explainer.dart';

CapturedExchange _exchange({
  int status = 500,
  String path = '/v1/items?access_token=query-secret',
  Map<String, String> requestHeaders = const {
    'Authorization': 'Bearer secret-token',
  },
}) => CapturedExchange(
  time: '14:00:00',
  method: 'GET',
  status: status,
  host: 'api.example.com',
  path: path,
  scheme: 'https',
  protocol: 'h2',
  durationMs: 42,
  size: '1 kB',
  requestHeaders: requestHeaders,
  responseHeaders: const {'content-type': 'application/json'},
  responseBody: '{"error":"boom"}',
);

void main() {
  test('settings persist without the API key', () async {
    final dir = Directory.systemTemp.createTempSync('htk-ai-settings-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final secrets = MemorySecretStore();
    final store = AiAssistSettingsStore(
      path: '${dir.path}/ai.json',
      secrets: secrets,
    );

    expect(await store.load(), AiAssistSettings.defaults);
    expect(await store.readKey(), isNull);

    const settings = AiAssistSettings(
      enabled: true,
      baseUrl: 'https://models.example/v1',
      model: 'test-model',
    );
    await store.save(settings);
    expect(await store.load(), settings);

    expect(await store.writeKey('sk-secret'), isTrue);
    expect(await store.readKey(), 'sk-secret');
    expect(await store.clearKey(), isTrue);
    expect(await store.readKey(), isNull);

    final raw = File('${dir.path}/ai.json').readAsStringSync();
    expect(raw, contains('https://models.example/v1'));
    expect(raw, contains('test-model'));
    expect(raw, isNot(contains('sk-secret')));
  });

  test('enabled settings require a URL and model', () {
    expect(
      const AiAssistSettings(enabled: false, model: '').validate(),
      isNull,
    );
    expect(
      const AiAssistSettings(
        enabled: true,
        baseUrl: 'not-a-url',
        model: 'm',
      ).validate(),
      contains('Base URL'),
    );
    expect(
      const AiAssistSettings(
        enabled: true,
        baseUrl: 'https://api.example/v1',
        model: '',
      ).validate(),
      contains('Model'),
    );
  });

  test('prompt contains the redacted explanation only', () {
    final explanation = explainExchange(_exchange());
    final prompt = buildAiAssistPrompt(explanation);

    expect(prompt, contains('Server error (500)'));
    expect(prompt, contains('access_token=[redacted]'));
    expect(prompt, isNot(contains('query-secret')));
    expect(prompt, isNot(contains('secret-token')));
    expect(prompt, isNot(contains('No data left this Mac')));
  });

  test('posts an OpenAI-compatible completion request', () async {
    final received = <String, String>{};
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final responses = server.listen((request) async {
      received['path'] = request.uri.path;
      received['authorization'] =
          request.headers.value(HttpHeaders.authorizationHeader) ?? '';
      received['body'] = await utf8.decoder.bind(request).join();
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({
          'choices': [
            {
              'message': {
                'content': 'Likely cause: the origin failed.\n\nNext: retry.',
              },
            },
          ],
        }),
      );
      await request.response.close();
    });
    addTearDown(() => responses.cancel());

    final client = const AiAssistClient();
    final text = await client.complete(
      settings: AiAssistSettings(
        enabled: true,
        baseUrl: 'http://127.0.0.1:${server.port}/v1',
        model: 'test-model',
      ),
      apiKey: 'sk-test',
      prompt: 'redacted prompt',
    );

    expect(text, contains('Likely cause'));
    expect(received['path'], '/v1/chat/completions');
    expect(received['authorization'], 'Bearer sk-test');
    final body = jsonDecode(received['body']!) as Map;
    expect(body['model'], 'test-model');
    final messages = body['messages'] as List;
    expect(messages.first['role'], 'system');
    expect(messages.last['content'], 'redacted prompt');
  });

  test('surfaces provider errors without the API key', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    server.listen((request) async {
      request.response.statusCode = 401;
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({
          'error': {'message': 'invalid key'},
        }),
      );
      await request.response.close();
    });

    final client = const AiAssistClient();
    expect(
      () => client.complete(
        settings: AiAssistSettings(
          enabled: true,
          baseUrl: 'http://127.0.0.1:${server.port}/v1',
          model: 'test-model',
        ),
        apiKey: 'sk-secret',
        prompt: 'prompt',
      ),
      throwsA(
        isA<AiAssistException>()
            .having((error) => error.message, 'message', contains('HTTP 401'))
            .having(
              (error) => error.message,
              'message',
              isNot(contains('sk-secret')),
            ),
      ),
    );
  });

  test('normalizes the chat completions endpoint', () {
    expect(
      aiAssistEndpoint('https://api.example/v1/'),
      'https://api.example/v1/chat/completions',
    );
    expect(
      aiAssistEndpoint('https://api.example/v1/chat/completions'),
      'https://api.example/v1/chat/completions',
    );
  });
}
