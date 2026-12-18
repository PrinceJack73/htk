/// Secret storage for API variables and auth values.
///
/// On macOS values live in the login Keychain through the `htk/shell` channel
/// (service = bundle id); everywhere else — and in tests — an in-memory store
/// is used. The Keychain implementation never keeps a plaintext copy on disk.
library;

import '../platform/app_shell.dart';

/// Account names shared by the store, the workspace and the UI.
String apiEnvironmentSecretAccount(String environmentId, String key) =>
    'api.environment.$environmentId.$key';

String apiGlobalsSecretAccount(String key) => 'api.globals.$key';

String apiRequestSecretAccount(String requestId, String key) =>
    'api.request.$requestId.$key';

/// One secure-store account per collection session token.
String apiSessionSecretAccount(String collectionId) =>
    'api.session.$collectionId';

abstract class SecretStore {
  /// True when values survive an app restart.
  bool get persistent;

  Future<String?> read(String account);
  Future<bool> write(String account, String value);
  Future<bool> delete(String account);
}

/// Process-local fallback: never written to disk and gone on restart.
class MemorySecretStore implements SecretStore {
  MemorySecretStore([Map<String, String>? initial]) : _values = {...?initial};

  final Map<String, String> _values;

  @override
  bool get persistent => false;

  @override
  Future<String?> read(String account) async => _values[account];

  @override
  Future<bool> write(String account, String value) async {
    _values[account] = value;
    return true;
  }

  @override
  Future<bool> delete(String account) async {
    _values.remove(account);
    return true;
  }

  /// Test/debug access to the raw map.
  Map<String, String> get values => Map.unmodifiable(_values);
}

/// macOS Keychain through [AppShell]. Failures degrade to "not stored" instead
/// of crashing the API page.
class KeychainSecretStore implements SecretStore {
  KeychainSecretStore(this.shell);

  final AppShell shell;

  @override
  bool get persistent => shell.canStoreSecrets;

  @override
  Future<String?> read(String account) => shell.secretGet(account);

  @override
  Future<bool> write(String account, String value) =>
      shell.secretSet(account, value);

  @override
  Future<bool> delete(String account) => shell.secretDelete(account);
}
