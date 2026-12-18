import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_session.dart';
import 'package:htk_desktop/src/api/api_session_store.dart';

class _FlakySecretStore implements SecretStore {
  final Map<String, String> values = {};
  bool failWrite = false;
  bool failDelete = false;

  @override
  bool get persistent => true;

  @override
  Future<String?> read(String account) async => values[account];

  @override
  Future<bool> write(String account, String value) async {
    if (failWrite) return false;
    values[account] = value;
    return true;
  }

  @override
  Future<bool> delete(String account) async {
    if (failDelete) return false;
    values.remove(account);
    return true;
  }
}

ApiSession _session(
  String collectionId,
  String token, {
  List<String> origins = const ['https://api.test'],
  String path = 'data.accessToken',
  DateTime? expiresAt,
}) => ApiSession(
  collectionId: collectionId,
  token: token,
  kind: ApiSessionTokenKind.body,
  path: path,
  allowedOrigins: origins,
  expiresAt: expiresAt,
  expirySource: expiresAt == null ? null : ApiSessionExpirySource.jwt,
  createdAt: DateTime.utc(2026, 6, 1, 12),
);

Map<String, dynamic> _metadata(ApiSessionStore store) =>
    jsonDecode(File(store.path).readAsStringSync()) as Map<String, dynamic>;

void main() {
  late Directory temp;
  late MemorySecretStore secrets;
  late ApiSessionStore store;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('htk-session-store');
    secrets = MemorySecretStore();
    store = ApiSessionStore(
      secretStore: secrets,
      path: '${temp.path}/api-sessions.json',
    );
  });

  tearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  test('stores token only in the secret store and metadata on disk', () async {
    final expiry = DateTime.utc(2026, 6, 1, 13);
    final session = _session(
      'col_a',
      'super-secret-token',
      origins: const ['https://API.test:443/v1', 'https://api.test'],
      expiresAt: expiry,
    );

    expect(await store.save(session), isTrue);
    expect(
      await secrets.read(apiSessionSecretAccount('col_a')),
      'super-secret-token',
    );

    final file = File(store.path);
    expect(file.existsSync(), isTrue);
    final raw = file.readAsStringSync();
    expect(raw, isNot(contains('super-secret-token')));
    final decoded = _metadata(store);
    expect(decoded['version'], 1);
    final meta = (decoded['sessions'] as Map)['col_a'] as Map;
    expect(meta.containsKey('token'), isFalse);
    expect(meta['kind'], 'body');
    expect(meta['path'], 'data.accessToken');
    expect(meta['allowed_origins'], ['https://api.test']);
    expect(meta['expires_at'], expiry.toIso8601String());
    expect(meta['expiry_source'], 'jwt');

    final loaded = await store.load(
      'col_a',
      now: DateTime.utc(2026, 6, 1, 12, 30),
    );
    expect(loaded, isNotNull);
    expect(loaded!.collectionId, 'col_a');
    expect(loaded.token, 'super-secret-token');
    expect(loaded.kind, ApiSessionTokenKind.body);
    expect(loaded.path, 'data.accessToken');
    expect(loaded.allowedOrigins, ['https://api.test']);
    expect(loaded.expiresAt, expiry);
    expect(loaded.expirySource, ApiSessionExpirySource.jwt);
    expect(loaded.createdAt, DateTime.utc(2026, 6, 1, 12));
    expect(loaded.toString(), isNot(contains('super-secret-token')));
    expect(File('${store.path}.tmp').existsSync(), isFalse);
  });

  test('persists across store instances sharing secure storage', () async {
    await store.save(_session('col_a', 'token-a'));
    final reopened = ApiSessionStore(secretStore: secrets, path: store.path);
    expect((await reopened.load('col_a'))!.token, 'token-a');
  });

  test(
    'keeps exactly one session per collection and isolates collections',
    () async {
      await store.save(_session('col_a', 'old-token', path: 'token'));
      await store.save(_session('col_b', 'token-b'));
      await store.save(
        _session('col_a', 'new-token', origins: ['https://other.test']),
      );

      expect(await secrets.read(apiSessionSecretAccount('col_a')), 'new-token');
      expect(await secrets.read(apiSessionSecretAccount('col_b')), 'token-b');
      final sessions = (_metadata(store)['sessions'] as Map);
      expect(sessions.keys.toSet(), {'col_a', 'col_b'});
      expect((sessions['col_a'] as Map)['allowed_origins'], [
        'https://other.test',
      ]);

      final a = await store.load('col_a');
      expect(a!.token, 'new-token');
      expect(a.allowedOrigins, ['https://other.test']);
      expect((await store.load('col_b'))!.token, 'token-b');
    },
  );

  test('clears one collection without touching others', () async {
    await store.save(_session('col_a', 'token-a'));
    await store.save(_session('col_b', 'token-b'));

    expect(await store.clear('col_a'), isTrue);
    expect(await secrets.read(apiSessionSecretAccount('col_a')), isNull);
    expect(await secrets.read(apiSessionSecretAccount('col_b')), 'token-b');
    expect(await store.load('col_a'), isNull);
    expect((await store.load('col_b'))!.token, 'token-b');
    expect(((_metadata(store)['sessions'] as Map).keys).toSet(), {'col_b'});

    // Clearing an absent session still clears any orphan secret and succeeds.
    await secrets.write(apiSessionSecretAccount('col_orphan'), 'orphan');
    expect(await store.clear('col_orphan'), isTrue);
    expect(await secrets.read(apiSessionSecretAccount('col_orphan')), isNull);
    expect(await store.clear('   '), isFalse);
  });

  test('expired sessions are removed with their secret on load', () async {
    final now = DateTime.utc(2026, 6, 1, 12);
    await store.save(_session('col_a', 'expired', expiresAt: now));
    await store.save(
      _session('col_b', 'valid', expiresAt: now.add(const Duration(hours: 1))),
    );

    final warnings = <String>[];
    expect(await store.load('col_a', now: now, warnings: warnings), isNull);
    expect(warnings.join('\n'), contains('expired'));
    expect(await secrets.read(apiSessionSecretAccount('col_a')), isNull);
    expect((_metadata(store)['sessions'] as Map).containsKey('col_a'), isFalse);
    expect((await store.load('col_b', now: now))!.token, 'valid');
  });

  test('a missing secure token clears stale metadata and never falls back to plaintext', () async {
    await store.save(_session('col_a', 'secret-a'));
    await secrets.delete(apiSessionSecretAccount('col_a'));

    // Even a plaintext token injected into metadata is ignored.
    final decoded = _metadata(store);
    ((decoded['sessions'] as Map)['col_a'] as Map)['token'] =
        'plaintext-fallback';
    File(store.path).writeAsStringSync(jsonEncode(decoded));

    final warnings = <String>[];
    expect(await store.load('col_a', warnings: warnings), isNull);
    expect(warnings.join('\n'), contains('unavailable'));
    expect((_metadata(store)['sessions'] as Map).containsKey('col_a'), isFalse);
  });

  test('malformed session metadata is skipped and cleaned up', () async {
    await secrets.write(apiSessionSecretAccount('col_bad'), 'token');
    File(store.path).writeAsStringSync(
      jsonEncode({
        'version': 1,
        'sessions': {
          'col_bad': {
            'kind': 'unknown',
            'path': 'token',
            'created_at': DateTime.utc(2026).toIso8601String(),
            'allowed_origins': ['https://api.test'],
          },
        },
      }),
    );

    final warnings = <String>[];
    expect(await store.load('col_bad', warnings: warnings), isNull);
    expect(warnings.join('\n'), contains('unreadable'));
    expect(await secrets.read(apiSessionSecretAccount('col_bad')), isNull);
    expect((_metadata(store)['sessions'] as Map), isEmpty);
  });

  test('malformed metadata JSON is tolerated and can be overwritten', () async {
    File(store.path).writeAsStringSync('{not json');
    final warnings = <String>[];
    expect(await store.load('col_a', warnings: warnings), isNull);
    expect(warnings.join('\n'), contains('Could not read API sessions'));

    expect(
      await store.save(_session('col_a', 'token-a'), warnings: warnings),
      isTrue,
    );
    expect((await store.load('col_a'))!.token, 'token-a');
  });

  test('a secret-store write failure prevents saving metadata', () async {
    final flaky = _FlakySecretStore();
    final flakyStore = ApiSessionStore(
      secretStore: flaky,
      path: '${temp.path}/flaky-sessions.json',
    );
    flaky.failWrite = true;
    final warnings = <String>[];
    expect(
      await flakyStore.save(_session('col_a', 'token-a'), warnings: warnings),
      isFalse,
    );
    expect(File(flakyStore.path).existsSync(), isFalse);
    expect(warnings.join('\n'), contains('securely'));

    flaky.failWrite = false;
    expect(await flakyStore.save(_session('col_a', 'token-a')), isTrue);
    flaky.failWrite = true;
    expect(await flakyStore.save(_session('col_a', 'replacement')), isFalse);
    expect(flaky.values[apiSessionSecretAccount('col_a')], 'token-a');
    final loaded = await flakyStore.load('col_a');
    expect(loaded!.token, 'token-a');
  });

  test('a failed metadata write rolls back the new token', () async {
    final flaky = _FlakySecretStore();
    final directoryAtPath = Directory('${temp.path}/not-a-file')..createSync();
    final failedStore = ApiSessionStore(
      secretStore: flaky,
      path: directoryAtPath.path,
    );
    final warnings = <String>[];
    expect(
      await failedStore.save(_session('col_a', 'token-a'), warnings: warnings),
      isFalse,
    );
    expect(flaky.values.containsKey(apiSessionSecretAccount('col_a')), isFalse);
    expect(
      warnings.join('\n'),
      contains('Could not save the collection session'),
    );
  });

  test('reports clear failures when secure storage rejects deletion', () async {
    final flaky = _FlakySecretStore();
    final flakyStore = ApiSessionStore(
      secretStore: flaky,
      path: '${temp.path}/flaky-clear.json',
    );
    await flakyStore.save(_session('col_a', 'token-a'));
    flaky.failDelete = true;
    final warnings = <String>[];
    expect(await flakyStore.clear('col_a', warnings: warnings), isFalse);
    expect(warnings.join('\n'), contains('secure storage'));
  });
}
