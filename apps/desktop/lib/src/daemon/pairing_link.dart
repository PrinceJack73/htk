/// `htk://pair` link carried by the QR code and the copyable pairing text.
///
/// The link is the complete manual pairing form: where the companion should
/// connect, which one-time pairing it belongs to, the short code to claim it,
/// and the SHA-256 fingerprint the companion must pin before claiming.
///
/// Kept free of proto/Flutter imports so the codec can be unit-tested on its
/// own and used by any client surface.
library;

/// Canonical default listener for remote companion access.
const String defaultRemoteListen = '0.0.0.0:8091';

/// Pairing link scheme and authority.
const String pairingLinkScheme = 'htk';
const String pairingLinkAuthority = 'pair';

/// Immutable decoded pairing link.
class PairingLink {
  const PairingLink({
    required this.host,
    required this.port,
    required this.pairingId,
    required this.code,
    required this.fingerprint,
  });

  /// Host the daemon is reachable at (name, IPv4 or IPv6 without brackets).
  final String host;

  /// Listener port, 1–65535.
  final int port;

  /// Opaque daemon-side pairing identifier.
  final String pairingId;

  /// Short one-time code the user enters on the phone.
  final String code;

  /// Lower-case SHA-256 fingerprint, 64 hex characters.
  final String fingerprint;

  /// Encode as `htk://pair?host=…&port=…&id=…&code=…&fp=…`.
  Uri toUri() => Uri(
    scheme: pairingLinkScheme,
    host: pairingLinkAuthority,
    queryParameters: {
      'host': host,
      'port': '$port',
      'id': pairingId,
      'code': code,
      'fp': fingerprint,
    },
  );

  String encode() => toUri().toString();

  /// Parse a link, returning null when it is not a complete, valid pairing
  /// link. Empty and malformed input is rejected rather than partly accepted.
  static PairingLink? tryParse(String text) {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return null;
    final Uri uri;
    try {
      uri = Uri.parse(trimmed);
    } on FormatException {
      return null;
    }
    if (uri.scheme != pairingLinkScheme) return null;
    if (uri.host != pairingLinkAuthority) return null;
    if (uri.hasFragment) return null;

    String? parameter(String name) {
      final values = uri.queryParametersAll[name];
      if (values == null || values.length != 1) return null;
      return values.single;
    }

    final host = parameter('host')?.trim() ?? '';
    final port = int.tryParse(parameter('port')?.trim() ?? '');
    final pairingId = parameter('id')?.trim() ?? '';
    final code = parameter('code')?.trim() ?? '';
    final fingerprint = normalizeFingerprint(parameter('fp') ?? '');

    if (host.isEmpty || host.contains(RegExp(r'\s'))) return null;
    if (port == null || port < 1 || port > 65535) return null;
    if (pairingId.isEmpty) return null;
    if (code.isEmpty) return null;
    if (!isValidFingerprint(fingerprint)) return null;

    return PairingLink(
      host: host,
      port: port,
      pairingId: pairingId,
      code: code,
      fingerprint: fingerprint,
    );
  }

  /// Lower-case hex for raw SHA-256 bytes.
  static String fingerprintHex(List<int> bytes) =>
      bytes.map((byte) => byte.toRadixString(16).padLeft(2, '0')).join();

  /// Accepts the hex forms a user might paste: upper/lower case, with optional
  /// `:` or whitespace separators. Returns lower-case unseparated hex.
  static String normalizeFingerprint(String value) =>
      value.replaceAll(RegExp(r'[\s:]'), '').toLowerCase();

  /// Exactly 64 hex characters (SHA-256).
  static bool isValidFingerprint(String value) =>
      RegExp(r'^[0-9a-f]{64}$').hasMatch(normalizeFingerprint(value));

  /// Human-readable, colon-separated upper-case fingerprint for display.
  static String displayFingerprint(String value) {
    final hex = normalizeFingerprint(value).toUpperCase();
    if (hex.isEmpty) return '';
    return [
      for (var i = 0; i < hex.length; i += 2)
        hex.substring(i, (i + 2).clamp(0, hex.length)),
    ].join(':');
  }

  /// `host:port`, bracketing IPv6 literals.
  static String formatHostPort(String host, int port) {
    final bracketed = host.contains(':') && !host.startsWith('[')
        ? '[$host]'
        : host;
    return '$bracketed:$port';
  }

  @override
  bool operator ==(Object other) =>
      other is PairingLink &&
      other.host == host &&
      other.port == port &&
      other.pairingId == pairingId &&
      other.code == code &&
      other.fingerprint == fingerprint;

  @override
  int get hashCode => Object.hash(host, port, pairingId, code, fingerprint);

  @override
  String toString() => 'PairingLink(${toUri()})';
}
