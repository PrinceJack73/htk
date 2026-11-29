import 'fingerprint.dart';

/// A validated pairing target: where to connect and which code/fingerprint to
/// expect.
class PairingTarget {
  const PairingTarget({
    required this.host,
    required this.port,
    required this.pairingId,
    required this.code,
    required this.fingerprint,
  });

  final String host;
  final int port;
  final String pairingId;
  final String code;

  /// Normalised lowercase hex SHA-256 of the desktop certificate's DER bytes.
  final String fingerprint;

  /// Validates manual form input. Throws [PairingException] naming the bad
  /// field so the form can highlight it.
  factory PairingTarget.fromFields({
    required String host,
    required String port,
    required String pairingId,
    required String code,
    required String fingerprint,
  }) {
    final cleanHost = _validateHost(host);
    final parsedPort = _parsePort(port);
    final id = pairingId.trim();
    if (id.isEmpty) {
      throw const PairingException('Pairing ID is required.', field: 'id');
    }
    final cleanCode = code.trim();
    if (cleanCode.isEmpty) {
      throw const PairingException('Pairing code is required.', field: 'code');
    }
    if (cleanCode.length > 128) {
      throw const PairingException('Pairing code is too long.', field: 'code');
    }
    final String fp;
    try {
      fp = Fingerprint.normalize(fingerprint);
    } on FormatException {
      throw const PairingException(
        'Fingerprint must be 64 hexadecimal characters.',
        field: 'fingerprint',
      );
    }
    return PairingTarget(
      host: cleanHost,
      port: parsedPort,
      pairingId: id,
      code: cleanCode,
      fingerprint: fp,
    );
  }

  /// Parses `htk://pair?host=…&port=…&id=…&code=…&fp=…`.
  factory PairingTarget.parseLink(String raw) {
    final value = raw.trim();
    if (value.isEmpty) {
      throw const PairingException('Paste a pairing link first.');
    }
    final Uri uri;
    try {
      uri = Uri.parse(value);
    } on FormatException {
      throw const PairingException('That is not a valid pairing link.');
    }
    if (uri.scheme.toLowerCase() != 'htk') {
      throw const PairingException('Pairing links start with htk://pair.');
    }
    if (uri.host.toLowerCase() != 'pair' && uri.path != 'pair') {
      throw const PairingException('Pairing links start with htk://pair.');
    }
    final query = uri.queryParameters;
    final host = query['host'];
    final port = query['port'];
    final id = query['id'];
    final code = query['code'];
    final fp = query['fp'] ?? query['fingerprint'];
    final missing = <String>[
      if (host == null || host.trim().isEmpty) 'host',
      if (port == null || port.trim().isEmpty) 'port',
      if (id == null || id.trim().isEmpty) 'id',
      if (code == null || code.trim().isEmpty) 'code',
      if (fp == null || fp.trim().isEmpty) 'fp',
    ];
    if (missing.isNotEmpty) {
      throw PairingException(
        'Pairing link is missing ${missing.join(', ')}.',
      );
    }
    return PairingTarget.fromFields(
      host: host!,
      port: port!,
      pairingId: id!,
      code: code!,
      fingerprint: fp!,
    );
  }

  static String _validateHost(String input) {
    var host = input.trim();
    if (host.isEmpty) {
      throw const PairingException('Host is required.', field: 'host');
    }
    if (host.startsWith('[') && host.endsWith(']')) {
      host = host.substring(1, host.length - 1);
    }
    if (host.contains(RegExp(r'[\s/?#]'))) {
      throw const PairingException(
        'Host must be a hostname or IP address.',
        field: 'host',
      );
    }
    if (host.length > 255) {
      throw const PairingException('Host is too long.', field: 'host');
    }
    return host;
  }

  static int _parsePort(String input) {
    final port = int.tryParse(input.trim());
    if (port == null || port < 1 || port > 65535) {
      throw const PairingException(
        'Port must be between 1 and 65535.',
        field: 'port',
      );
    }
    return port;
  }

  String get authority => host.contains(':') ? '[$host]:$port' : '$host:$port';
}

class PairingException implements Exception {
  const PairingException(this.message, {this.field});

  final String message;

  /// Form field name (`host`, `port`, `id`, `code`, `fingerprint`) when the
  /// error belongs to one input.
  final String? field;

  @override
  String toString() => message;
}
