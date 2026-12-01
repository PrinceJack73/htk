/// Minimal OpenAI-compatible chat client for the optional AI-assist path.
///
/// Only the redacted local explanation is sent; no request/response bodies or
/// header values. The endpoint is user-configured and disabled by default.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import '../ui/exchange_explainer.dart';
import 'ai_assist_settings.dart';

class AiAssistException implements Exception {
  const AiAssistException(this.message);

  final String message;

  @override
  String toString() => message;
}

String buildAiAssistPrompt(ExchangeExplanation explanation) {
  const limit = 6000;
  final text = explanation.toPromptText();
  if (text.length <= limit) return text;
  return '${text.substring(0, limit)}\n… truncated for the model request.';
}

String aiAssistEndpoint(String baseUrl) {
  var base = baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
  if (base.endsWith('/chat/completions')) return base;
  return '$base/chat/completions';
}

class AiAssistClient {
  const AiAssistClient();

  static const String _systemPrompt =
      'You are a concise API debugging assistant. Use only the supplied local '
      'explanation. Reply with: likely cause in 1-2 sentences, then 3-5 '
      'concrete next checks, then one small test or mock idea. Do not invent '
      'secrets, request bodies or header values that are not present.';

  Future<String> complete({
    required AiAssistSettings settings,
    required String apiKey,
    required String prompt,
    Duration timeout = const Duration(seconds: 30),
  }) async {
    final problem = settings.validate();
    if (problem != null) throw AiAssistException(problem);
    final key = apiKey.trim();
    if (key.isEmpty) {
      throw const AiAssistException('No API key is stored for AI assist.');
    }
    final uri = Uri.tryParse(aiAssistEndpoint(settings.baseUrl));
    if (uri == null) {
      throw const AiAssistException('The AI base URL is invalid.');
    }

    final http = HttpClient()..connectionTimeout = const Duration(seconds: 10);
    try {
      final request = await http.postUrl(uri).timeout(timeout);
      request.headers.contentType = ContentType.json;
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $key');
      request.write(
        jsonEncode({
          'model': settings.model,
          'messages': [
            {'role': 'system', 'content': _systemPrompt},
            {'role': 'user', 'content': prompt},
          ],
          'temperature': 0.2,
          'max_tokens': 500,
        }),
      );
      final response = await request.close().timeout(timeout);
      final body = await utf8.decoder.bind(response).join().timeout(timeout);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw AiAssistException(_providerError(response.statusCode, body));
      }
      return _completionText(body);
    } on AiAssistException {
      rethrow;
    } on TimeoutException {
      throw const AiAssistException('The model provider timed out.');
    } on SocketException catch (error) {
      throw AiAssistException(
        'Could not reach the model provider: ${error.message}',
      );
    } on HandshakeException {
      throw const AiAssistException(
        'TLS failed while contacting the model provider.',
      );
    } on FormatException {
      throw const AiAssistException(
        'The model provider returned a non-JSON response.',
      );
    } finally {
      http.close(force: true);
    }
  }

  static String _completionText(String body) {
    final decoded = jsonDecode(body);
    if (decoded is Map) {
      final choices = decoded['choices'];
      if (choices is List && choices.isNotEmpty) {
        final first = choices.first;
        if (first is Map) {
          final message = first['message'];
          if (message is Map && message['content'] is String) {
            final text = (message['content'] as String).trim();
            if (text.isNotEmpty) return text;
          }
        }
      }
    }
    throw const AiAssistException(
      'The model provider returned an unexpected response.',
    );
  }

  static String _providerError(int status, String body) {
    final detail = _errorDetail(body);
    if (status == 401 || status == 403) {
      return 'The model provider rejected the API key (HTTP $status)'
          '${detail.isEmpty ? '.' : ': $detail'}';
    }
    if (status == 429) {
      return 'The model provider rate-limited the request (HTTP 429)'
          '${detail.isEmpty ? '.' : ': $detail'}';
    }
    return 'The model provider returned HTTP $status'
        '${detail.isEmpty ? '.' : ': $detail'}';
  }

  static String _errorDetail(String body) {
    try {
      final decoded = jsonDecode(body);
      if (decoded is Map) {
        final error = decoded['error'];
        if (error is Map && error['message'] is String) {
          return _short(error['message'] as String);
        }
        if (decoded['message'] is String) {
          return _short(decoded['message'] as String);
        }
      }
    } on Object {
      // Fall back to a bounded plain-text preview.
    }
    return _short(body);
  }

  static String _short(String text) {
    final clean = text.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (clean.length <= 240) return clean;
    return '${clean.substring(0, 240)}…';
  }
}
