/// Lightweight JWT decoding for captured sessions.
///
/// This only reads the token; it never verifies signatures and never stores or
/// logs the raw value beyond the inspected exchange.
library;

import 'dart:convert';

enum JwtValidity { valid, expired, notYetValid, noExpiry }

class JwtToken {
  JwtToken({required this.raw, required this.header, required this.payload});

  final String raw;
  final Map<String, dynamic> header;
  final Map<String, dynamic> payload;

  String? get algorithm => _string(header['alg']);
  String? get type => _string(header['typ']);
  String? get issuer => _string(payload['iss']);
  String? get subject => _string(payload['sub']);
  String? get tokenId => _string(payload['jti']);

  List<String> get audience {
    final value = payload['aud'];
    if (value is String && value.isNotEmpty) return [value];
    if (value is List) {
      return [
        for (final item in value)
          if (item is String) item,
      ];
    }
    return const [];
  }

  DateTime? get expiresAt => _date(payload['exp']);
  DateTime? get issuedAt => _date(payload['iat']);
  DateTime? get notBefore => _date(payload['nbf']);

  List<String> get scopes {
    final value = payload['scope'] ?? payload['scp'];
    if (value is String) {
      return value.split(RegExp(r'\s+')).where((s) => s.isNotEmpty).toList();
    }
    if (value is List) {
      return [
        for (final item in value)
          if (item is String) item,
      ];
    }
    return const [];
  }

  JwtValidity validityAt(DateTime now) {
    final expires = expiresAt;
    if (expires != null && !expires.isAfter(now)) return JwtValidity.expired;
    final notBeforeAt = notBefore;
    if (notBeforeAt != null && notBeforeAt.isAfter(now)) {
      return JwtValidity.notYetValid;
    }
    if (expires == null) return JwtValidity.noExpiry;
    return JwtValidity.valid;
  }

  String expiryLabel(DateTime now) {
    final expires = expiresAt;
    if (expires == null) return 'no expiry';
    final delta = expires.difference(now);
    if (delta.isNegative) return 'expired ${_duration(-delta)} ago';
    return 'expires in ${_duration(delta)}';
  }

  String prettyHeader() => const JsonEncoder.withIndent('  ').convert(header);

  String prettyPayload() => const JsonEncoder.withIndent('  ').convert(payload);

  static String _duration(Duration value) {
    if (value.inDays >= 1) return '${value.inDays}d';
    if (value.inHours >= 1) return '${value.inHours}h';
    if (value.inMinutes >= 1) return '${value.inMinutes}m';
    return '${value.inSeconds}s';
  }
}

/// Finds the first JWT on the request: Authorization, common token headers, or
/// a cookie value. Returns null for opaque tokens and malformed input.
JwtToken? jwtFromHeaders(Map<String, String> headers) {
  String? valueFor(String name) {
    final lower = name.toLowerCase();
    for (final entry in headers.entries) {
      if (entry.key.toLowerCase() == lower) return entry.value;
    }
    return null;
  }

  final authorization = valueFor('authorization');
  if (authorization != null) {
    final token = parseJwt(authorization);
    if (token != null) return token;
  }
  for (final name in const [
    'x-access-token',
    'x-auth-token',
    'x-jwt',
    'x-id-token',
  ]) {
    final value = valueFor(name);
    if (value == null) continue;
    final token = parseJwt(value);
    if (token != null) return token;
  }

  final cookie = valueFor('cookie');
  if (cookie != null) {
    for (final pair in cookie.split(';')) {
      final equals = pair.indexOf('=');
      if (equals < 0) continue;
      final token = parseJwt(pair.substring(equals + 1));
      if (token != null) return token;
    }
  }
  return null;
}

JwtToken? parseJwt(String value) {
  final token = value.trim().replaceFirst(
    RegExp(r'^(Bearer|Token|JWT)\s+', caseSensitive: false),
    '',
  );
  final parts = token.split('.');
  if (parts.length != 3 || parts.any((part) => part.isEmpty)) return null;
  try {
    final header = _jsonObject(parts[0]);
    final payload = _jsonObject(parts[1]);
    if (header == null || payload == null) return null;
    return JwtToken(raw: token, header: header, payload: payload);
  } on Object {
    return null;
  }
}

Map<String, dynamic>? _jsonObject(String part) {
  final decoded = utf8.decode(base64Url.decode(base64Url.normalize(part)));
  final value = jsonDecode(decoded);
  if (value is! Map) return null;
  return Map<String, dynamic>.from(value);
}

DateTime? _date(Object? value) {
  if (value is num) {
    return DateTime.fromMillisecondsSinceEpoch(
      (value * 1000).round(),
      isUtc: true,
    );
  }
  if (value is String) {
    final parsed = int.tryParse(value);
    if (parsed != null) {
      return DateTime.fromMillisecondsSinceEpoch(parsed * 1000, isUtc: true);
    }
  }
  return null;
}

String? _string(Object? value) =>
    value is String && value.isNotEmpty ? value : null;
