import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

/// SHA-256 certificate fingerprints.
///
/// A pairing link carries the SHA-256 of the desktop's DER certificate. The
/// companion refuses to talk to a host whose leaf certificate does not hash to
/// that value, whether or not the platform trusts the chain.
abstract final class Fingerprint {
  static final RegExp _hex = RegExp(r'^[0-9a-f]{64}$');

  /// Normalises user input to 64 lowercase hex characters.
  ///
  /// Accepts uppercase hex, `:`/`-`/whitespace separators and a `sha256:`
  /// prefix. Throws [FormatException] for anything else.
  static String normalize(String input) {
    var value = input.trim();
    if (value.toLowerCase().startsWith('sha256:')) {
      value = value.substring(7);
    }
    value = value.replaceAll(RegExp(r'[\s:\-]'), '').toLowerCase();
    if (!_hex.hasMatch(value)) {
      throw const FormatException(
        'Expected a SHA-256 fingerprint (64 hexadecimal characters).',
      );
    }
    return value;
  }

  /// Returns the normalised fingerprint, or null when [input] is invalid.
  static String? tryNormalize(String input) {
    try {
      return normalize(input);
    } on FormatException {
      return null;
    }
  }

  static bool isValid(String input) => tryNormalize(input) != null;

  /// Lowercase hex SHA-256 of [bytes].
  static String ofBytes(List<int> bytes) =>
      sha256.convert(bytes).toString();

  /// Lowercase hex encoding (e.g. a raw fingerprint digest from the wire).
  static String hex(List<int> bytes) =>
      bytes.map((byte) => byte.toRadixString(16).padLeft(2, '0')).join();

  /// True when the DER certificate hashes to [expected] (in any accepted
  /// spelling). Invalid expectations never match.
  static bool matches(List<int> der, String expected) {
    final normalized = tryNormalize(expected);
    if (normalized == null) return false;
    return constantTimeEquals(ofBytes(der), normalized);
  }

  /// True when the PEM certificate hashes to [expected].
  static bool matchesPem(String pem, String expected) {
    try {
      return matches(pemToDer(pem), expected);
    } on FormatException {
      return false;
    }
  }

  /// Grouped uppercase display form: `AB:CD:…` (32 bytes).
  static String format(String input) {
    final normalized = normalize(input);
    final groups = <String>[];
    for (var i = 0; i < normalized.length; i += 2) {
      groups.add(normalized.substring(i, i + 2).toUpperCase());
    }
    return groups.join(':');
  }

  /// Decodes a single PEM certificate block into DER bytes.
  static Uint8List pemToDer(String pem) {
    final match = RegExp(
      r'-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----',
    ).firstMatch(pem);
    if (match == null) {
      throw const FormatException('Not a PEM certificate');
    }
    final body = match.group(1)!.replaceAll(RegExp(r'\s'), '');
    try {
      return Uint8List.fromList(base64.decode(body));
    } on FormatException {
      throw const FormatException('Malformed PEM certificate');
    }
  }

  /// Encodes DER bytes as a PEM certificate block (64-column base64).
  static String derToPem(List<int> der) {
    final encoded = base64.encode(der);
    final buffer = StringBuffer('-----BEGIN CERTIFICATE-----\n');
    for (var i = 0; i < encoded.length; i += 64) {
      final end = i + 64 < encoded.length ? i + 64 : encoded.length;
      buffer.writeln(encoded.substring(i, end));
    }
    buffer.write('-----END CERTIFICATE-----\n');
    return buffer.toString();
  }

  /// Length-independent comparison of two lowercase hex fingerprints.
  static bool constantTimeEquals(String a, String b) {
    if (a.length != b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) {
      diff |= a.codeUnitAt(i) ^ b.codeUnitAt(i);
    }
    return diff == 0;
  }
}
