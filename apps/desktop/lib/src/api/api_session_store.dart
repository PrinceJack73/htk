/// Persistent metadata and secure token storage for collection sessions.
///
/// One active session is kept per collection. Non-secret metadata lives in
/// `~/.htk/api-sessions.json`; the token itself is written only to the
/// injected [SecretStore] (OS Keychain/Credential Manager in production,
/// memory in tests). Expired, malformed and token-less entries are cleared
/// when loaded, and metadata writes go through a temp file and rename.
library;

import 'dart:convert';
import 'dart:io';

import '../platform/platform_paths.dart';
import 'api_secrets.dart';
import 'api_session.dart';

class ApiSessionStore {
  ApiSessionStore({required this.secretStore, String? path})
    : path = path ?? defaultPath();

  final SecretStore secretStore;
  final String path;

  /// `~/.htk/api-sessions.json`, with a working-directory fallback like the
  /// other API stores.
  static String defaultPath() {
    final home = userHomeDirectory;
    if (home != null && home.isNotEmpty) {
      return '$home${Platform.pathSeparator}.htk'
          '${Platform.pathSeparator}api-sessions.json';
    }
    return '${Directory.current.path}${Platform.pathSeparator}.htk'
        '${Platform.pathSeparator}api-sessions.json';
  }

  Future<ApiSession?> load(
    String collectionId, {
    DateTime? now,
    List<String>? warnings,
  }) async {
    final id = collectionId.trim();
    if (id.isEmpty) return null;
    final sessions = _readSessions(warnings);
    if (!sessions.containsKey(id)) return null;
    final account = apiSessionSecretAccount(id);
    final token = await secretStore.read(account);
    if (token == null || token.isEmpty) {
      warnings?.add(
        'The stored session token is unavailable; the session was cleared.',
      );
      await _removeEntry(id, sessions, warnings: warnings);
      return null;
    }
    ApiSession session;
    try {
      session = ApiSession.fromMetadataJson(id, sessions[id], token: token);
    } on Object catch (error) {
      warnings?.add('Skipped an unreadable session: $error');
      await _removeEntry(id, sessions, warnings: warnings);
      return null;
    }
    if (session.isExpiredAt(now ?? DateTime.now())) {
      warnings?.add('The stored session expired and was cleared.');
      await _removeEntry(id, sessions, warnings: warnings);
      return null;
    }
    // A legacy or hand-edited metadata entry could still carry a plaintext
    // token field. The secret store is authoritative; strip it from disk.
    final rawMetadata = sessions[id];
    if (rawMetadata is Map && rawMetadata.containsKey('token')) {
      try {
        _writeSessions(sessions);
      } catch (_) {
        await _removeEntry(id, sessions, warnings: warnings);
        warnings?.add(
          'Could not remove a plaintext token from the session metadata; '
          'the session was cleared.',
        );
        return null;
      }
    }
    return session;
  }

  /// Replace the one active session for [session.collectionId].
  Future<bool> save(ApiSession session, {List<String>? warnings}) async {
    final id = session.collectionId;
    if (id.isEmpty || session.token.isEmpty || session.allowedOrigins.isEmpty) {
      warnings?.add('Session is incomplete and was not saved.');
      return false;
    }
    final sessions = _readSessions(warnings);
    final account = apiSessionSecretAccount(id);
    final previousSecret = await secretStore.read(account);
    final stored = await secretStore.write(account, session.token);
    if (!stored) {
      warnings?.add(
        'Session token could not be stored securely; the session was not saved.',
      );
      return false;
    }
    final previousMetadata = sessions[id];
    sessions[id] = session.toMetadataJson();
    try {
      _writeSessions(sessions);
    } catch (error) {
      if (previousMetadata == null) {
        sessions.remove(id);
      } else {
        sessions[id] = previousMetadata;
      }
      // Best-effort rollback so a failed metadata write cannot leave a new
      // token paired with old (or absent) metadata.
      if (previousSecret == null || previousSecret.isEmpty) {
        await secretStore.delete(account);
      } else {
        await secretStore.write(account, previousSecret);
      }
      warnings?.add('Could not save the collection session: $error');
      return false;
    }
    return true;
  }

  /// Remove the active session and its secure token for one collection.
  Future<bool> clear(String collectionId, {List<String>? warnings}) async {
    final id = collectionId.trim();
    if (id.isEmpty) {
      warnings?.add('Collection id is required to clear a session.');
      return false;
    }
    final sessions = _readSessions(warnings);
    final removed = sessions.remove(id) != null;
    var ok = true;
    if (removed) {
      try {
        _writeSessions(sessions);
      } catch (error) {
        ok = false;
        warnings?.add(
          'Could not update the stored collection sessions: $error',
        );
      }
    }
    final deleted = await secretStore.delete(apiSessionSecretAccount(id));
    if (!deleted) {
      ok = false;
      warnings?.add('Could not remove the session token from secure storage.');
    }
    return ok;
  }

  Future<void> _removeEntry(
    String id,
    Map<String, dynamic> sessions, {
    List<String>? warnings,
  }) async {
    sessions.remove(id);
    try {
      _writeSessions(sessions);
    } catch (error) {
      warnings?.add('Could not update the stored collection sessions: $error');
    }
    final deleted = await secretStore.delete(apiSessionSecretAccount(id));
    if (!deleted) {
      warnings?.add(
        'Could not remove the expired or unreadable session token from secure storage.',
      );
    }
  }

  Map<String, dynamic> _readSessions(List<String>? warnings) {
    try {
      final file = File(path);
      if (!file.existsSync()) return <String, dynamic>{};
      final decoded = jsonDecode(file.readAsStringSync());
      if (decoded is! Map) {
        warnings?.add('Could not read API sessions: expected a JSON object.');
        return <String, dynamic>{};
      }
      final rawSessions = decoded['sessions'];
      if (rawSessions == null) return <String, dynamic>{};
      if (rawSessions is! Map) {
        warnings?.add(
          'Could not read API sessions: sessions is not an object.',
        );
        return <String, dynamic>{};
      }
      return Map<String, dynamic>.from(rawSessions);
    } on FormatException {
      // jsonDecode includes a source snippet in its error text; a corrupted
      // metadata file must never echo its contents (which could include a
      // pasted or legacy plaintext token) into a warning or log.
      warnings?.add(
        'Could not read API sessions: the metadata file is not valid JSON.',
      );
      return <String, dynamic>{};
    } catch (_) {
      warnings?.add(
        'Could not read API sessions: the metadata file is unreadable.',
      );
      return <String, dynamic>{};
    }
  }

  void _writeSessions(Map<String, dynamic> sessions) {
    final file = File(path);
    file.parent.createSync(recursive: true);
    // Defense in depth: never persist a token key, even if a legacy or
    // hand-edited map carried one into a rewrite of another entry.
    final sanitized = <String, dynamic>{};
    for (final entry in sessions.entries) {
      final value = entry.value;
      if (value is Map) {
        final metadata = Map<String, dynamic>.from(value)..remove('token');
        sanitized[entry.key] = metadata;
      } else {
        sanitized[entry.key] = value;
      }
    }
    final contents = const JsonEncoder.withIndent('  ')
        .convert({'version': 1, 'sessions': sanitized});
    final temp = File('${file.path}.tmp');
    temp.writeAsStringSync(contents, flush: true);
    temp.renameSync(file.path);
  }
}
