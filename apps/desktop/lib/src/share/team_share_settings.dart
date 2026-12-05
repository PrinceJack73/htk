/// Self-hosted relay configuration for encrypted team bundles.
///
/// The relay base URL is a non-secret setting stored in
/// `~/.htk/team_share.json`; the optional bearer token is written through
/// [SecretStore] (the macOS Keychain in the app) and never lands in that
/// document. Sharing is off by default: a bundle is only uploaded when the
/// user configures a relay and presses **Upload & copy link**.
library;

import 'dart:convert';
import 'dart:io';

import '../api/api_secrets.dart';

/// Keychain account used for the optional relay bearer token.
const String teamShareTokenAccount = 'team.share.token';

class TeamShareSettings {
  const TeamShareSettings({this.enabled = false, this.relayUrl = ''});

  final bool enabled;

  /// Relay root, e.g. `https://relay.example.com` or
  /// `https://example.com/team-relay`. A trailing slash is dropped.
  final String relayUrl;

  static const defaults = TeamShareSettings();

  factory TeamShareSettings.fromJson(Object? json) {
    if (json is! Map) return defaults;
    final relay = json['relay_url'] is String
        ? (json['relay_url'] as String).trim()
        : '';
    return TeamShareSettings(
      enabled: json['enabled'] == true,
      relayUrl: normalizeTeamRelayUrl(relay),
    );
  }

  Map<String, Object?> toJson() => {'enabled': enabled, 'relay_url': relayUrl};

  /// Null when the configuration can be used. Disabled settings need no URL,
  /// but any URL that is present must be a valid http(s) relay root.
  String? validate() {
    if (relayUrl.trim().isEmpty) {
      return enabled
          ? 'Relay URL is required when team sharing is enabled.'
          : null;
    }
    return teamRelayUrlProblem(relayUrl);
  }

  @override
  bool operator ==(Object other) =>
      other is TeamShareSettings &&
      other.enabled == enabled &&
      other.relayUrl == relayUrl;

  @override
  int get hashCode => Object.hash(enabled, relayUrl);
}

/// `~/.htk/team_share.json` by default; tests inject a temporary path.
String defaultTeamShareSettingsPath({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return '${Directory.systemTemp.path}${Platform.pathSeparator}'
        'team_share.json';
  }
  return '$resolved${Platform.pathSeparator}.htk'
      '${Platform.pathSeparator}team_share.json';
}

/// Return a clean relay root (no trailing slash) or the trimmed input when it
/// cannot be parsed. Validation is done separately by [teamRelayUrlProblem].
String normalizeTeamRelayUrl(String raw) {
  var value = raw.trim();
  while (value.endsWith('/')) {
    value = value.substring(0, value.length - 1);
  }
  return value;
}

/// Human-readable problem with a relay root, or null when it is usable.
String? teamRelayUrlProblem(String raw) {
  final value = normalizeTeamRelayUrl(raw);
  if (value.isEmpty) return 'Relay URL is required.';
  final uri = Uri.tryParse(value);
  if (uri == null ||
      (uri.scheme != 'http' && uri.scheme != 'https') ||
      uri.host.isEmpty) {
    return 'Relay URL must be an http(s) URL.';
  }
  if (uri.hasQuery || uri.hasFragment || uri.userInfo.isNotEmpty) {
    return 'Relay URL must not contain a query, fragment or credentials.';
  }
  return null;
}

class TeamShareSettingsStore {
  TeamShareSettingsStore({String? path, SecretStore? secrets})
    : path = path ?? defaultTeamShareSettingsPath(),
      secrets = secrets ?? MemorySecretStore();

  final String path;
  final SecretStore secrets;

  Future<TeamShareSettings> load() async {
    final file = File(path);
    if (!await file.exists()) return TeamShareSettings.defaults;
    try {
      return TeamShareSettings.fromJson(jsonDecode(await file.readAsString()));
    } on Object {
      return TeamShareSettings.defaults;
    }
  }

  Future<void> save(TeamShareSettings settings) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    await file.writeAsString(
      const JsonEncoder.withIndent('  ').convert(settings.toJson()),
      flush: true,
    );
  }

  Future<String?> readToken() => secrets.read(teamShareTokenAccount);

  Future<bool> writeToken(String token) =>
      secrets.write(teamShareTokenAccount, token);

  Future<bool> clearToken() => secrets.delete(teamShareTokenAccount);
}
