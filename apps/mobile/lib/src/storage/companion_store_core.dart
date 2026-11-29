import '../model/stored_companion.dart';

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
