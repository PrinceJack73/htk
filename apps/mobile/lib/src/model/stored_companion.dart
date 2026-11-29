import 'dart:convert';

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
