/// Encrypted, portable team bundles of API collections.
///
/// A bundle is a password-encrypted file that can be handed to a teammate or
/// stored on a shared drive. It is deliberately **not** a cloud-sync feature:
/// the helper functions in this library only turn collection storage documents
/// into one encrypted envelope and back.
///
/// Plaintext payload (version 1):
/// ```json
/// {
///   "format": "htk.team-bundle",
///   "version": 1,
///   "created_at": "2026-12-04T10:00:00.000Z",
///   "app_version": "0.10.9",
///   "collections": [ { …ApiCollection.toJson()… } ]
/// }
/// ```
///
/// Envelope (the only thing written to disk):
/// ```json
/// {
///   "format": "htk.team-bundle.encrypted",
///   "version": 1,
///   "kdf": "PBKDF2-HMAC-SHA256",
///   "iterations": 200000,
///   "salt": "base64",
///   "cipher": "AES-256-GCM",
///   "nonce": "base64",
///   "ciphertext": "base64",
///   "mac": "base64"
/// }
/// ```
///
/// No collection name, request, comment or plaintext byte ever appears in the
/// envelope. Secret *variable* values are absent already because
/// [ApiCollection.toJson] writes them empty; this library does not add a second
/// redaction pass and never reads the Keychain.
library;

import 'dart:convert';
import 'dart:math';

import 'package:cryptography/cryptography.dart';

import '../api/api_models.dart';

/// Identifies the plaintext payload format.
const String teamBundleFormatId = 'htk.team-bundle';

/// Identifies the encrypted envelope format.
const String teamBundleEnvelopeFormatId = 'htk.team-bundle.encrypted';

/// Current payload and envelope version.
const int teamBundleVersion = 1;

const String teamBundleKdfAlgorithm = 'PBKDF2-HMAC-SHA256';
const String teamBundleCipherAlgorithm = 'AES-256-GCM';

/// PBKDF2 work factor. High enough to make offline guessing expensive, low
/// enough to keep a desktop export responsive.
const int teamBundleKdfIterations = 200000;

/// 16-byte salt and 12-byte GCM nonce, the usual safe sizes.
const int teamBundleSaltLength = 16;
const int teamBundleNonceLength = 12;

/// File extension used by the UI when writing a bundle to Downloads.
const String teamBundleFileExtension = 'htkb';

/// Injected file writer used by the workspace and tests.
///
/// Returns the path that should be shown to the user. The production writer
/// creates the file in the download directory; tests can capture the contents
/// without touching disk.
typedef TeamBundleFileWriter = Future<String> Function(
  String suggestedFileName,
  String contents,
);

/// A user-facing bundle failure. The message is shown directly in the dialog.
class TeamBundleException implements Exception {
  const TeamBundleException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// The decrypted contents of a bundle.
class TeamBundlePayload {
  TeamBundlePayload({
    required this.version,
    required this.createdAt,
    required this.appVersion,
    required List<Map<String, dynamic>> collections,
  }) : collections = List.unmodifiable(collections);

  /// Build a payload from live collections. Storage JSON already omits secret
  /// variable values, so the encrypted file inherits that guarantee.
  factory TeamBundlePayload.fromCollections(
    Iterable<ApiCollection> collections, {
    required String appVersion,
    DateTime? createdAt,
  }) {
    final documents = [
      for (final collection in collections) collection.toJson(),
    ];
    if (documents.isEmpty) {
      throw const TeamBundleException('There are no collections to export.');
    }
    return TeamBundlePayload(
      version: teamBundleVersion,
      createdAt: (createdAt ?? DateTime.now()).toUtc(),
      appVersion: appVersion,
      collections: documents,
    );
  }

  /// Parse and validate a decrypted payload document.
  factory TeamBundlePayload.fromJson(Object? raw) {
    final map = _jsonMap(raw);
    if (map == null) {
      throw const TeamBundleException(
        'The decrypted team bundle is not a JSON object.',
      );
    }
    if (map['format'] != teamBundleFormatId) {
      throw const TeamBundleException(
        'The decrypted data is not a team bundle payload.',
      );
    }
    final version = _intValue(map['version']);
    if (version == null) {
      throw const TeamBundleException('The team bundle has no version.');
    }
    if (version > teamBundleVersion) {
      throw TeamBundleException(
        'This team bundle uses unsupported payload version $version. '
        'Update the app to import it.',
      );
    }
    if (version < 1) {
      throw TeamBundleException(
        'This team bundle uses invalid payload version $version.',
      );
    }
    final rawCollections = map['collections'];
    if (rawCollections is! List) {
      throw const TeamBundleException(
        'The team bundle has no collection list.',
      );
    }
    final collections = <Map<String, dynamic>>[];
    for (final entry in rawCollections) {
      final document = _jsonMap(entry);
      if (document == null) {
        throw const TeamBundleException(
          'The team bundle contains an invalid collection document.',
        );
      }
      collections.add(document);
    }
    if (collections.isEmpty) {
      throw const TeamBundleException(
        'The team bundle contains no collections.',
      );
    }
    final created = _dateValue(map['created_at']);
    if (created == null) {
      throw const TeamBundleException(
        'The team bundle has an invalid creation time.',
      );
    }
    final appVersion = _stringValue(map['app_version']);
    if (appVersion.isEmpty) {
      throw const TeamBundleException('The team bundle has no app version.');
    }
    return TeamBundlePayload(
      version: version,
      createdAt: created.toUtc(),
      appVersion: appVersion,
      collections: collections,
    );
  }

  final int version;
  final DateTime createdAt;
  final String appVersion;

  /// Collection storage documents, exactly as [ApiCollection.toJson] writes
  /// them. Kept as maps so imports can validate each document separately.
  final List<Map<String, dynamic>> collections;

  int get collectionCount => collections.length;

  List<String> get collectionNames => [
    for (final document in collections) _collectionName(document),
  ];

  Map<String, dynamic> toJson() => {
    'format': teamBundleFormatId,
    'version': version,
    'created_at': createdAt.toUtc().toIso8601String(),
    'app_version': appVersion,
    'collections': collections,
  };

  String toJsonString() => jsonEncode(toJson());
}

/// Encrypt a payload with AES-GCM-256 and PBKDF2-HMAC-SHA256.
///
/// [random] is injectable for deterministic tests; production callers use a
/// system secure RNG. Returns the envelope JSON string.
Future<String> encryptTeamBundlePayload(
  TeamBundlePayload payload, {
  required String passphrase,
  Random? random,
  int iterations = teamBundleKdfIterations,
}) async {
  if (passphrase.isEmpty) {
    throw const TeamBundleException('Enter a passphrase to export the bundle.');
  }
  if (payload.collections.isEmpty) {
    throw const TeamBundleException('There are no collections to export.');
  }
  if (iterations < 1000) {
    throw const TeamBundleException(
      'The key derivation work factor is too low.',
    );
  }

  final generator = random ?? Random.secure();
  final salt = _randomBytes(teamBundleSaltLength, generator);
  final nonce = _randomBytes(teamBundleNonceLength, generator);

  final key = await _deriveKey(
    passphrase: passphrase,
    salt: salt,
    iterations: iterations,
  );
  final cipher = AesGcm.with256bits();
  final box = await cipher.encrypt(
    utf8.encode(payload.toJsonString()),
    secretKey: key,
    nonce: nonce,
  );

  final envelope = <String, dynamic>{
    'format': teamBundleEnvelopeFormatId,
    'version': teamBundleVersion,
    'kdf': teamBundleKdfAlgorithm,
    'iterations': iterations,
    'salt': base64Encode(salt),
    'cipher': teamBundleCipherAlgorithm,
    'nonce': base64Encode(box.nonce),
    'ciphertext': base64Encode(box.cipherText),
    'mac': base64Encode(box.mac.bytes),
  };
  return jsonEncode(envelope);
}

/// Build and encrypt a bundle from live collections in one step.
Future<String> createTeamBundleEnvelope({
  required Iterable<ApiCollection> collections,
  required String appVersion,
  required String passphrase,
  DateTime? createdAt,
  Random? random,
  int iterations = teamBundleKdfIterations,
}) {
  final payload = TeamBundlePayload.fromCollections(
    collections,
    appVersion: appVersion,
    createdAt: createdAt,
  );
  return encryptTeamBundlePayload(
    payload,
    passphrase: passphrase,
    random: random,
    iterations: iterations,
  );
}

/// Decrypt and validate an envelope, returning its plaintext payload.
Future<TeamBundlePayload> decryptTeamBundleEnvelope(
  String envelope, {
  required String passphrase,
}) async {
  if (passphrase.isEmpty) {
    throw const TeamBundleException('Enter the bundle passphrase.');
  }
  final trimmed = envelope.trim();
  if (trimmed.isEmpty) {
    throw const TeamBundleException('Paste a team bundle or enter a path.');
  }

  Object? decoded;
  try {
    decoded = jsonDecode(trimmed);
  } on FormatException {
    throw const TeamBundleException(
      'This is not a valid team bundle: the envelope is not JSON.',
    );
  }
  final map = _jsonMap(decoded);
  if (map == null) {
    throw const TeamBundleException(
      'This is not a valid team bundle: the envelope must be a JSON object.',
    );
  }
  if (map['format'] != teamBundleEnvelopeFormatId) {
    throw const TeamBundleException('This is not an HTK team bundle envelope.');
  }
  final version = _intValue(map['version']);
  if (version == null) {
    throw const TeamBundleException('The team bundle has no envelope version.');
  }
  if (version > teamBundleVersion) {
    throw TeamBundleException(
      'This team bundle uses unsupported envelope version $version. '
      'Update the app to import it.',
    );
  }
  if (version < 1) {
    throw TeamBundleException(
      'This team bundle uses invalid envelope version $version.',
    );
  }
  if (map['kdf'] != teamBundleKdfAlgorithm) {
    throw const TeamBundleException(
      'This team bundle uses an unsupported key derivation method.',
    );
  }
  if (map['cipher'] != teamBundleCipherAlgorithm) {
    throw const TeamBundleException(
      'This team bundle uses an unsupported encryption method.',
    );
  }
  final iterations = _intValue(map['iterations']);
  if (iterations == null || iterations < 1000) {
    throw const TeamBundleException(
      'This team bundle has invalid key derivation parameters.',
    );
  }
  final salt = _decodeBase64(map['salt']);
  final nonce = _decodeBase64(map['nonce']);
  final cipherText = _decodeBase64(map['ciphertext']);
  final mac = _decodeBase64(map['mac']);
  if (salt == null || salt.length != teamBundleSaltLength) {
    throw const TeamBundleException('This team bundle has an invalid salt.');
  }
  if (nonce == null || nonce.length != teamBundleNonceLength) {
    throw const TeamBundleException('This team bundle has an invalid nonce.');
  }
  if (cipherText == null || cipherText.isEmpty) {
    throw const TeamBundleException(
      'This team bundle has no encrypted payload.',
    );
  }
  if (mac == null || mac.length != 16) {
    throw const TeamBundleException(
      'This team bundle has an invalid authentication code.',
    );
  }

  final key = await _deriveKey(
    passphrase: passphrase,
    salt: salt,
    iterations: iterations,
  );
  final cipher = AesGcm.with256bits();
  List<int> clearText;
  try {
    clearText = await cipher.decrypt(
      SecretBox(cipherText, nonce: nonce, mac: Mac(mac)),
      secretKey: key,
    );
  } on SecretBoxAuthenticationError {
    throw const TeamBundleException(
      'Could not decrypt the team bundle. Check the passphrase and that the '
      'file was not modified.',
    );
  } catch (_) {
    throw const TeamBundleException(
      'Could not decrypt the team bundle. The file is damaged or the '
      'passphrase is wrong.',
    );
  }

  Object? payloadJson;
  try {
    payloadJson = jsonDecode(utf8.decode(clearText));
  } on FormatException {
    // The MAC verified, so this is a valid password over a payload that is not
    // JSON: treat it as a damaged/foreign bundle rather than a password error.
    throw const TeamBundleException(
      'The decrypted team bundle payload is not valid JSON.',
    );
  } on ArgumentError {
    throw const TeamBundleException(
      'The decrypted team bundle payload is not valid UTF-8.',
    );
  }
  return TeamBundlePayload.fromJson(payloadJson);
}

/// Suggested Downloads filename, e.g. `htk-team-bundle-20261204T100000Z.htkb`.
String teamBundleFileName(DateTime time) {
  final utc = time.toUtc();
  String two(int value) => value.toString().padLeft(2, '0');
  final stamp =
      '${utc.year}${two(utc.month)}${two(utc.day)}T'
      '${two(utc.hour)}${two(utc.minute)}${two(utc.second)}Z';
  return 'htk-team-bundle-$stamp.$teamBundleFileExtension';
}

Future<SecretKey> _deriveKey({
  required String passphrase,
  required List<int> salt,
  required int iterations,
}) {
  final pbkdf2 = Pbkdf2.hmacSha256(iterations: iterations, bits: 256);
  return pbkdf2.deriveKeyFromPassword(password: passphrase, nonce: salt);
}

List<int> _randomBytes(int length, Random random) => [
  for (var index = 0; index < length; index++) random.nextInt(256),
];

Map<String, dynamic>? _jsonMap(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) return Map<String, dynamic>.from(value);
  return null;
}

int? _intValue(Object? value) {
  if (value is int) return value;
  if (value is num) return value.toInt();
  if (value is String) return int.tryParse(value.trim());
  return null;
}

String _stringValue(Object? value) => value is String ? value.trim() : '';

DateTime? _dateValue(Object? value) {
  if (value is DateTime) return value;
  if (value is String && value.trim().isNotEmpty) {
    return DateTime.tryParse(value.trim());
  }
  return null;
}

List<int>? _decodeBase64(Object? value) {
  if (value is! String || value.isEmpty) return null;
  try {
    return base64Decode(value);
  } on FormatException {
    return null;
  }
}

String _collectionName(Map<String, dynamic> document) {
  final name = document['name'];
  if (name is String && name.trim().isNotEmpty) return name.trim();
  return 'Untitled collection';
}
