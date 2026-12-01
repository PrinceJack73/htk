/// Optional AI-assist provider configuration.
///
/// Non-secret settings live in `~/.htk/ai_assist.json`; the API key is written
/// through [SecretStore] (the macOS Keychain in the app) and never lands in
/// that document. The feature is disabled by default and every request still
/// shows a redacted preview before sending.
library;

import 'dart:convert';
import 'dart:io';

import '../api/api_secrets.dart';

const String aiAssistSecretAccount = 'ai.provider.apiKey';

class AiAssistSettings {
  const AiAssistSettings({
    this.enabled = false,
    this.baseUrl = 'https://api.openai.com/v1',
    this.model = '',
  });

  final bool enabled;
  final String baseUrl;
  final String model;

  static const defaults = AiAssistSettings();

  factory AiAssistSettings.fromJson(Object? json) {
    if (json is! Map) return defaults;
    return AiAssistSettings(
      enabled: json['enabled'] == true,
      baseUrl: json['base_url'] is String
          ? (json['base_url'] as String).trim()
          : defaults.baseUrl,
      model: json['model'] is String ? (json['model'] as String).trim() : '',
    );
  }

  Map<String, Object?> toJson() => {
    'enabled': enabled,
    'base_url': baseUrl,
    'model': model,
  };

  String? validate() {
    if (!enabled) return null;
    final uri = Uri.tryParse(baseUrl.trim());
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty) {
      return 'Base URL must be an http(s) URL.';
    }
    if (model.trim().isEmpty) return 'Model is required when AI assist is on.';
    return null;
  }

  @override
  bool operator ==(Object other) =>
      other is AiAssistSettings &&
      other.enabled == enabled &&
      other.baseUrl == baseUrl &&
      other.model == model;

  @override
  int get hashCode => Object.hash(enabled, baseUrl, model);
}

/// `~/.htk/ai_assist.json` by default; tests inject a temp path.
String defaultAiAssistPath({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return '${Directory.systemTemp.path}${Platform.pathSeparator}'
        'ai_assist.json';
  }
  return '$resolved${Platform.pathSeparator}.htk'
      '${Platform.pathSeparator}ai_assist.json';
}

class AiAssistSettingsStore {
  AiAssistSettingsStore({String? path, SecretStore? secrets})
    : path = path ?? defaultAiAssistPath(),
      secrets = secrets ?? MemorySecretStore();

  final String path;
  final SecretStore secrets;

  Future<AiAssistSettings> load() async {
    final file = File(path);
    if (!await file.exists()) return AiAssistSettings.defaults;
    try {
      final decoded = jsonDecode(await file.readAsString());
      return AiAssistSettings.fromJson(decoded);
    } on Object {
      return AiAssistSettings.defaults;
    }
  }

  Future<void> save(AiAssistSettings settings) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    await file.writeAsString(
      const JsonEncoder.withIndent('  ').convert(settings.toJson()),
      flush: true,
    );
  }

  Future<String?> readKey() => secrets.read(aiAssistSecretAccount);

  Future<bool> writeKey(String key) =>
      secrets.write(aiAssistSecretAccount, key);

  Future<bool> clearKey() => secrets.delete(aiAssistSecretAccount);
}
