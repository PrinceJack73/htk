import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../model/stored_companion.dart';
import 'companion_store_core.dart';

export '../model/stored_companion.dart';
export 'companion_store_core.dart';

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
