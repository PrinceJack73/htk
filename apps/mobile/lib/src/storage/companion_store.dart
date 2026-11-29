import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// A paired desktop plus its bearer token.
///
/// [token] is only ever written to the platform keystore (Keychain /
/// EncryptedSharedPreferences). It must never be logged or placed in ordinary
/// preferences.
class StoredCompanion {
  const StoredCompanion({
    required this.host,
    required this.port,
    required this.fingerprint,
    required this.certificatePem,
    required this.token,
    required this.deviceId,
    required this.deviceName,
    required this.pairedAt,
  });

  final String host;
  final int port;

  /// Normalised lowercase hex SHA-256 of the pinned certificate.
  final String fingerprint;
  final String certificatePem;
  final String token;
  final String deviceId;
  final String deviceName;
  final DateTime pairedAt;

  String get authority => host.contains(':') ? '[$host]:$port' : '$host:$port';

  StoredCompanion copyWith({String? token, String? certificatePem}) {
    return StoredCompanion(
      host: host,
      port: port,
      fingerprint: fingerprint,
      certificatePem: certificatePem ?? this.certificatePem,
      token: token ?? this.token,
      deviceId: deviceId,
      deviceName: deviceName,
      pairedAt: pairedAt,
    );
  }

  Map<String, Object?> toMetadataJson() => {
    'v': 1,
    'host': host,
    'port': port,
    'fingerprint': fingerprint,
    'certificatePem': certificatePem,
    'deviceId': deviceId,
    'deviceName': deviceName,
    'pairedAt': pairedAt.toUtc().toIso8601String(),
  };

  static StoredCompanion? fromMetadataJson(String? raw, String token) {
    if (raw == null || raw.isEmpty) return null;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return null;
      final host = decoded['host'];
      final port = decoded['port'];
      final fingerprint = decoded['fingerprint'];
      final pem = decoded['certificatePem'];
      final deviceId = decoded['deviceId'];
      final deviceName = decoded['deviceName'];
      final pairedAt = decoded['pairedAt'];
      if (host is! String ||
          port is! int ||
          fingerprint is! String ||
          pem is! String ||
          deviceId is! String ||
          deviceName is! String ||
          pairedAt is! String) {
        return null;
      }
      final timestamp = DateTime.tryParse(pairedAt);
      if (timestamp == null || token.isEmpty) return null;
      return StoredCompanion(
        host: host,
        port: port,
        fingerprint: fingerprint,
        certificatePem: pem,
        token: token,
        deviceId: deviceId,
        deviceName: deviceName,
        pairedAt: timestamp,
      );
    } on FormatException {
      return null;
    }
  }
}

/// Secure persistence seam. Tests use an in-memory implementation; the app
/// uses [SecureCompanionStore] over the platform keystore.
abstract class CompanionStore {
  Future<StoredCompanion?> load();
  Future<void> save(StoredCompanion companion);
  Future<void> clear();
}

/// Minimal keystore interface, faked in unit tests.
abstract class KeyValueStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

class SecureKeyValueStore implements KeyValueStore {
  SecureKeyValueStore({FlutterSecureStorage? storage})
    : _storage =
          storage ??
          const FlutterSecureStorage(
            iOptions: IOSOptions(
              accessibility: KeychainAccessibility.first_unlock_this_device,
            ),
          );

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read(String key) => _storage.read(key: key);

  @override
  Future<void> write(String key, String value) =>
      _storage.write(key: key, value: value);

  @override
  Future<void> delete(String key) => _storage.delete(key: key);
}

class SecureCompanionStore implements CompanionStore {
  SecureCompanionStore({KeyValueStore? keyValues})
    : _keyValues = keyValues ?? SecureKeyValueStore();

  static const metadataKey = 'htk.companion.pairing.v1';
  static const tokenKey = 'htk.companion.token.v1';

  final KeyValueStore _keyValues;

  @override
  Future<StoredCompanion?> load() async {
    final metadata = await _keyValues.read(metadataKey);
    final token = await _keyValues.read(tokenKey);
    if (metadata == null || token == null || token.isEmpty) return null;
    return StoredCompanion.fromMetadataJson(metadata, token);
  }

  @override
  Future<void> save(StoredCompanion companion) async {
    if (companion.token.isEmpty) {
      throw ArgumentError('Refusing to store an empty token');
    }
    await _keyValues.write(metadataKey, jsonEncode(companion.toMetadataJson()));
    await _keyValues.write(tokenKey, companion.token);
  }

  @override
  Future<void> clear() async {
    await _keyValues.delete(tokenKey);
    await _keyValues.delete(metadataKey);
  }
}

class MemoryKeyValueStore implements KeyValueStore {
  final Map<String, String> values = {};

  @override
  Future<String?> read(String key) async => values[key];

  @override
  Future<void> write(String key, String value) async => values[key] = value;

  @override
  Future<void> delete(String key) async => values.remove(key);
}

class MemoryCompanionStore implements CompanionStore {
  StoredCompanion? value;
  int saves = 0;
  int clears = 0;

  MemoryCompanionStore([this.value]);

  @override
  Future<StoredCompanion?> load() async => value;

  @override
  Future<void> save(StoredCompanion companion) async {
    value = companion;
    saves++;
  }

  @override
  Future<void> clear() async {
    value = null;
    clears++;
  }
}
