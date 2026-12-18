/// Token detection and expiry resolution for collection sessions.
///
/// This module is pure Dart: it reads a response view and returns ranked token
/// candidates without touching the UI, storage or network. The UI decides
/// whether to offer a candidate as a collection session.
library;

import 'dart:convert';
import 'dart:io' show HttpDate;

import 'api_history.dart';

/// Canonical `scheme://host[:port]` origin for an HTTP(S) URL, or null when
/// [rawUrl] is not an absolute HTTP(S) URL. Default ports are omitted and host
/// names are lowercased so equivalent origins compare equal.
String? apiOriginOfUrl(String? rawUrl) {
  final raw = rawUrl?.trim() ?? '';
  if (raw.isEmpty) return null;
  final uri = Uri.tryParse(raw);
  if (uri == null || !uri.hasAuthority) return null;
  final scheme = uri.scheme.toLowerCase();
  if (scheme != 'http' && scheme != 'https') return null;
  final host = uri.host.toLowerCase();
  if (host.isEmpty) return null;
  final defaultPort = scheme == 'https' ? 443 : 80;
  final port = uri.hasPort ? uri.port : defaultPort;
  if (port < 1 || port > 65535) return null;
  final displayHost = host.contains(':') ? '[$host]' : host;
  return port == defaultPort
      ? '$scheme://$displayHost'
      : '$scheme://$displayHost:$port';
}

/// Normalize and deduplicate an origin allow-list, dropping invalid entries.
List<String> apiNormalizeOrigins(Iterable<String> origins) {
  final normalized = <String>{};
  for (final origin in origins) {
    final value = apiOriginOfUrl(origin);
    if (value != null) normalized.add(value);
  }
  return List.unmodifiable(normalized);
}

/// One stored session for a collection.
///
/// [token] is secret and only ever handed to the OS secret store; metadata
/// serialization deliberately excludes it. [allowedOrigins] restricts where
/// the token may be injected (canonical origins from [apiOriginOfUrl]).
class ApiSession {
  ApiSession({
    required String collectionId,
    required this.token,
    required this.kind,
    required this.path,
    required Iterable<String> allowedOrigins,
    DateTime? expiresAt,
    this.expirySource,
    DateTime? createdAt,
  }) : collectionId = collectionId.trim(),
       allowedOrigins = apiNormalizeOrigins(allowedOrigins),
       expiresAt = expiresAt?.toUtc(),
       createdAt = (createdAt ?? DateTime.now()).toUtc();

  final String collectionId;
  final String token;
  final ApiSessionTokenKind kind;

  /// JSON path such as `data.accessToken`, or the cookie name.
  final String path;
  final List<String> allowedOrigins;
  final DateTime? expiresAt;
  final ApiSessionExpirySource? expirySource;
  final DateTime createdAt;

  factory ApiSession.fromCandidate({
    required String collectionId,
    required ApiSessionCandidate candidate,
    required String originUrl,
    Iterable<String>? allowedOrigins,
    DateTime? createdAt,
  }) => ApiSession(
    collectionId: collectionId,
    token: candidate.token,
    kind: candidate.kind,
    path: candidate.path,
    allowedOrigins: <String>{...?allowedOrigins, originUrl},
    expiresAt: candidate.expiresAt,
    expirySource: candidate.expirySource,
    createdAt: createdAt,
  );

  factory ApiSession.fromMetadataJson(
    String collectionId,
    Object? raw, {
    required String token,
  }) {
    if (raw is! Map) {
      throw const FormatException('Session metadata is not an object.');
    }
    final map = Map<String, dynamic>.from(raw);
    final kind = switch (map['kind']) {
      'body' => ApiSessionTokenKind.body,
      'cookie' => ApiSessionTokenKind.cookie,
      _ => throw const FormatException('Unknown session token kind.'),
    };
    final path = map['path'];
    if (path is! String || path.trim().isEmpty) {
      throw const FormatException('Session token path is missing.');
    }
    final rawOrigins = map['allowed_origins'];
    if (rawOrigins is! List) {
      throw const FormatException('Session origin allow-list is missing.');
    }
    final origins = apiNormalizeOrigins([
      for (final origin in rawOrigins)
        if (origin is String) origin,
    ]);
    if (origins.isEmpty) {
      throw const FormatException('Session origin allow-list is empty.');
    }
    DateTime parseTime(String key) {
      final value = map[key];
      if (value is! String) {
        throw FormatException('Session $key is invalid.');
      }
      final parsed = DateTime.tryParse(value);
      if (parsed == null) throw FormatException('Session $key is invalid.');
      return parsed.toUtc();
    }

    final expiresAt = map['expires_at'] == null
        ? null
        : parseTime('expires_at');
    final createdAt = parseTime('created_at');
    final expirySource = switch (map['expiry_source']) {
      'jwt' => ApiSessionExpirySource.jwt,
      'body' => ApiSessionExpirySource.body,
      'cookie' => ApiSessionExpirySource.cookie,
      _ => null,
    };
    return ApiSession(
      collectionId: collectionId,
      token: token,
      kind: kind,
      path: path.trim(),
      allowedOrigins: origins,
      expiresAt: expiresAt,
      expirySource: expirySource,
      createdAt: createdAt,
    );
  }

  bool get isExpired => isExpiredAt(DateTime.now().toUtc());

  bool isExpiredAt(DateTime now) {
    final expiry = expiresAt;
    return expiry != null && !expiry.isAfter(now.toUtc());
  }

  bool allowsUrl(String url) {
    final origin = apiOriginOfUrl(url);
    return origin != null && allowedOrigins.contains(origin);
  }

  /// Metadata persisted on disk. Never include [token] here.
  Map<String, dynamic> toMetadataJson() => {
    'kind': kind.name,
    'path': path,
    'created_at': createdAt.toUtc().toIso8601String(),
    'expires_at': expiresAt?.toUtc().toIso8601String(),
    if (expirySource != null) 'expiry_source': expirySource!.name,
    'allowed_origins': allowedOrigins,
  };

  @override
  String toString() =>
      'ApiSession($collectionId, ${kind.name}:$path, origins: $allowedOrigins, '
      'expiresAt: $expiresAt)';
}

/// Where a detected token came from.
enum ApiSessionTokenKind { body, cookie }

/// Which source supplied the candidate's expiry.
enum ApiSessionExpirySource { jwt, body, cookie }

/// One token candidate found in a 2xx response.
class ApiSessionCandidate {
  const ApiSessionCandidate({
    required this.token,
    required this.kind,
    required this.path,
    this.expiresAt,
    this.expirySource,
  });

  /// Token value without a leading `Bearer ` prefix.
  final String token;

  /// Body JSON field or `Set-Cookie` header.
  final ApiSessionTokenKind kind;

  /// JSON path such as `data.accessToken`, or the cookie name.
  final String path;

  /// Resolved expiry in UTC, or null when unknown.
  final DateTime? expiresAt;

  /// Where [expiresAt] came from, or null when unknown.
  final ApiSessionExpirySource? expirySource;

  bool get isBody => kind == ApiSessionTokenKind.body;
  bool get isCookie => kind == ApiSessionTokenKind.cookie;

  /// True for a three-part base64url JWT-shaped value.
  bool get isJwtShaped => _jwtShape.hasMatch(token);

  @override
  bool operator ==(Object other) =>
      other is ApiSessionCandidate &&
      other.token == token &&
      other.kind == kind &&
      other.path == path &&
      other.expiresAt == expiresAt &&
      other.expirySource == expirySource;

  @override
  int get hashCode => Object.hash(token, kind, path, expiresAt, expirySource);

  @override
  String toString() =>
      'ApiSessionCandidate(${kind.name}:$path, expiresAt: $expiresAt, '
      'source: $expirySource)';
}

const int _maxBodyDepth = 5;

/// Preferred key names, in order, after lowercase and removing `_` / `-`.
const List<String> _preferredNames = [
  'accesstoken',
  'authtoken',
  'bearertoken',
  'jwt',
  'token',
  'sessiontoken',
  'idtoken',
];

const List<String> _cookieFragments = ['token', 'jwt', 'session', 'auth'];
const List<String> _excludedFragments = [
  'refresh',
  'csrf',
  'xsrf',
  'reset',
  'verif',
];

final RegExp _jwtShape = RegExp(
  r'^[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]*={0,2}$',
);
final RegExp _bearerPrefix = RegExp(r'^bearer\s+', caseSensitive: false);
final RegExp _durationPattern = RegExp(r'^([0-9]+(?:\.[0-9]+)?)\s*([smhd])$');

/// Detect token candidates in a 2xx response and resolve their expiry.
///
/// Matches the policy in the collection-session plan:
/// - body fields at depth <= 5, value must be a non-empty string
/// - cookie names from separate `Set-Cookie` headers, including intermediate
///   redirect responses
/// - refresh/csrf/xsrf/reset/verif names excluded everywhere
/// - body candidates before cookies, JWT-shaped before opaque values, then
///   preferred name order
/// - duplicate token values removed, keeping the highest-ranked source
///
/// Non-2xx responses always return an empty list. [receivedAt] defaults to the
/// current UTC time and is injectable for deterministic tests.
List<ApiSessionCandidate> detectApiSessionTokens(
  ApiResponseView response, {
  DateTime? receivedAt,
}) {
  if (response.status < 200 || response.status >= 300) return const [];
  final now = (receivedAt ?? DateTime.now()).toUtc();
  final raw = <_RawCandidate>[];
  var order = 0;

  void addBody(
    String token,
    String path,
    String normalizedName,
    Map<String, dynamic> object,
    Map<String, dynamic>? parent,
  ) {
    DateTime? expiresAt;
    ApiSessionExpirySource? source;
    final jwtExpiry = _jwtExpiry(token);
    if (jwtExpiry != null) {
      expiresAt = jwtExpiry;
      source = ApiSessionExpirySource.jwt;
    } else {
      final bodyExpiry = _bodyExpiry(object, parent, now);
      if (bodyExpiry != null) {
        expiresAt = bodyExpiry;
        source = ApiSessionExpirySource.body;
      }
    }
    raw.add(
      _RawCandidate(
        candidate: ApiSessionCandidate(
          token: token,
          kind: ApiSessionTokenKind.body,
          path: path,
          expiresAt: expiresAt,
          expirySource: source,
        ),
        normalizedName: normalizedName,
        order: order++,
      ),
    );
  }

  final bodyText = utf8.decode(response.body, allowMalformed: true).trim();
  if (bodyText.isNotEmpty) {
    Object? decoded;
    try {
      decoded = jsonDecode(bodyText);
    } catch (_) {
      decoded = null;
    }
    if (decoded is Map || decoded is List) {
      _walkJson(
        decoded,
        '',
        0,
        null,
        onToken: (token, path, normalizedName, object, parent) {
          addBody(token, path, normalizedName, object, parent);
        },
      );
    }
  }

  for (final header in [...response.headers, ...response.redirectSetCookies]) {
    if (header.key.trim().toLowerCase() != 'set-cookie') continue;
    final cookie = _parseCookie(header.value, now);
    if (cookie == null) continue;
    final normalizedName = _normalizeName(cookie.name);
    if (!_isExcludedName(normalizedName)) {
      final exact = _preferredNames.contains(normalizedName);
      if (exact ||
          _cookieFragments.any(normalizedName.contains) ||
          _looksLikeOpaqueSessionCookie(normalizedName)) {
        final token = _cleanTokenValue(cookie.value);
        if (token != null) {
          DateTime? expiresAt;
          ApiSessionExpirySource? source;
          final jwtExpiry = _jwtExpiry(token);
          if (jwtExpiry != null) {
            expiresAt = jwtExpiry;
            source = ApiSessionExpirySource.jwt;
          } else if (cookie.expiresAt != null) {
            expiresAt = cookie.expiresAt;
            source = ApiSessionExpirySource.cookie;
          }
          raw.add(
            _RawCandidate(
              candidate: ApiSessionCandidate(
                token: token,
                kind: ApiSessionTokenKind.cookie,
                path: cookie.name,
                expiresAt: expiresAt,
                expirySource: source,
              ),
              normalizedName: normalizedName,
              order: order++,
            ),
          );
        }
      }
    }
  }

  raw.sort(_compareRawCandidates);
  final seenTokens = <String>{};
  final result = <ApiSessionCandidate>[];
  for (final entry in raw) {
    if (!seenTokens.add(entry.candidate.token)) continue;
    result.add(entry.candidate);
  }
  return List.unmodifiable(result);
}

class _RawCandidate {
  const _RawCandidate({
    required this.candidate,
    required this.normalizedName,
    required this.order,
  });

  final ApiSessionCandidate candidate;
  final String normalizedName;
  final int order;
}

int _compareRawCandidates(_RawCandidate a, _RawCandidate b) {
  final kindA = a.candidate.isBody ? 0 : 1;
  final kindB = b.candidate.isBody ? 0 : 1;
  if (kindA != kindB) return kindA.compareTo(kindB);

  final jwtA = a.candidate.isJwtShaped ? 0 : 1;
  final jwtB = b.candidate.isJwtShaped ? 0 : 1;
  if (jwtA != jwtB) return jwtA.compareTo(jwtB);

  final rankA = _nameRank(a.normalizedName);
  final rankB = _nameRank(b.normalizedName);
  if (rankA != rankB) return rankA.compareTo(rankB);

  final nameOrder = a.normalizedName.compareTo(b.normalizedName);
  if (nameOrder != 0) return nameOrder;

  return a.order.compareTo(b.order);
}

int _nameRank(String normalizedName) {
  final index = _preferredNames.indexOf(normalizedName);
  return index >= 0 ? index : _preferredNames.length;
}

String _normalizeName(String value) {
  var normalized = value.trim().toLowerCase().replaceAll('_', '');
  normalized = normalized.replaceAll('-', '');
  return normalized;
}

bool _isExcludedName(String normalizedName) =>
    _excludedFragments.any(normalizedName.contains);

bool _looksLikeOpaqueSessionCookie(String normalizedName) =>
    normalizedName == 'sid' || normalizedName.endsWith('sid');

String? _cleanTokenValue(String raw) {
  var value = raw.trimLeft();
  final prefix = _bearerPrefix.matchAsPrefix(value);
  if (prefix != null) {
    value = value.substring(prefix.end);
  }
  value = value.trim();
  return value.isEmpty ? null : value;
}

void _walkJson(
  Object? node,
  String path,
  int depth,
  Map<String, dynamic>? parent, {
  required void Function(
    String token,
    String path,
    String normalizedName,
    Map<String, dynamic> object,
    Map<String, dynamic>? parent,
  )
  onToken,
}) {
  if (depth > _maxBodyDepth) return;
  if (node is Map) {
    final map = Map<String, dynamic>.from(node);
    for (final entry in map.entries) {
      final key = entry.key;
      final normalized = _normalizeName(key);
      final childPath = path.isEmpty ? key : '$path.$key';
      if (!_isExcludedName(normalized) &&
          _preferredNames.contains(normalized) &&
          entry.value is String) {
        final token = _cleanTokenValue(entry.value as String);
        if (token != null) onToken(token, childPath, normalized, map, parent);
      }
      if (depth < _maxBodyDepth) {
        final value = entry.value;
        if (value is Map || value is List) {
          _walkJson(value, childPath, depth + 1, map, onToken: onToken);
        }
      }
    }
    return;
  }
  if (node is List) {
    for (var index = 0; index < node.length; index++) {
      final item = node[index];
      if (depth < _maxBodyDepth && (item is Map || item is List)) {
        _walkJson(item, '$path[$index]', depth + 1, parent, onToken: onToken);
      }
    }
  }
}

class _ParsedCookie {
  const _ParsedCookie({
    required this.name,
    required this.value,
    this.expiresAt,
  });

  final String name;
  final String value;
  final DateTime? expiresAt;
}

_ParsedCookie? _parseCookie(String raw, DateTime now) {
  final text = raw.trim();
  if (text.isEmpty) return null;
  final parts = text.split(';');
  final first = parts.first;
  final equals = first.indexOf('=');
  if (equals <= 0) return null;
  final name = first.substring(0, equals).trim();
  var value = first.substring(equals + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.substring(1, value.length - 1);
  }
  if (name.isEmpty || value.isEmpty) return null;

  int? maxAge;
  DateTime? expires;
  for (final part in parts.skip(1)) {
    final split = part.indexOf('=');
    if (split <= 0) continue;
    final attribute = part.substring(0, split).trim().toLowerCase();
    final attributeValue = part.substring(split + 1).trim();
    if (attribute == 'max-age') {
      final parsed = int.tryParse(attributeValue);
      if (parsed != null) maxAge = parsed;
    } else if (attribute == 'expires') {
      try {
        expires = HttpDate.parse(attributeValue).toUtc();
      } catch (_) {
        // Malformed Expires is ignored; the cookie stays a session cookie.
      }
    }
  }

  DateTime? expiresAt;
  if (maxAge != null) {
    if (maxAge <= 0) return null;
    expiresAt = now.add(Duration(seconds: maxAge));
  } else if (expires != null) {
    if (!expires.isAfter(now)) return null;
    expiresAt = expires;
  }
  return _ParsedCookie(name: name, value: value, expiresAt: expiresAt);
}

DateTime? _jwtExpiry(String token) {
  if (!_jwtShape.hasMatch(token)) return null;
  final parts = token.split('.');
  if (parts.length != 3 || parts[1].isEmpty) return null;
  try {
    final payload = parts[1];
    final padding = '=' * ((4 - payload.length % 4) % 4);
    final bytes = base64Url.decode('$payload$padding');
    final decoded = jsonDecode(utf8.decode(bytes));
    if (decoded is! Map) return null;
    final exp = decoded['exp'];
    num? seconds;
    if (exp is num) {
      seconds = exp;
    } else if (exp is String) {
      seconds = num.tryParse(exp.trim());
    }
    if (seconds == null || !seconds.isFinite) return null;
    return DateTime.fromMillisecondsSinceEpoch(
      (seconds * 1000).round(),
      isUtc: true,
    );
  } catch (_) {
    return null;
  }
}

DateTime? _bodyExpiry(
  Map<String, dynamic> object,
  Map<String, dynamic>? parent,
  DateTime receivedAt,
) {
  final scopes = <Map<String, dynamic>>[object, ?parent];
  for (final scope in scopes) {
    final normalized = <String, Object?>{};
    for (final entry in scope.entries) {
      normalized[_normalizeName(entry.key)] = entry.value;
    }
    if (normalized.containsKey('expiresin')) {
      final seconds = _parseDurationSeconds(normalized['expiresin']);
      if (seconds != null) {
        return receivedAt.add(Duration(milliseconds: (seconds * 1000).round()));
      }
    }
    for (final key in const ['expiresat', 'expires']) {
      if (!normalized.containsKey(key)) continue;
      final absolute = _parseAbsoluteExpiry(normalized[key]);
      if (absolute != null) return absolute;
    }
  }
  return null;
}

double? _parseDurationSeconds(Object? value) {
  if (value is num) return value.isFinite ? value.toDouble() : null;
  if (value is! String) return null;
  final text = value.trim().toLowerCase();
  if (text.isEmpty) return null;
  final numeric = double.tryParse(text);
  if (numeric != null) return numeric.isFinite ? numeric : null;
  final match = _durationPattern.firstMatch(text);
  if (match == null) return null;
  final amount = double.tryParse(match.group(1)!);
  if (amount == null || !amount.isFinite) return null;
  final multiplier = switch (match.group(2)) {
    's' => 1,
    'm' => 60,
    'h' => 3600,
    'd' => 86400,
    _ => 1,
  };
  return amount * multiplier;
}

DateTime? _parseAbsoluteExpiry(Object? value) {
  if (value == null) return null;
  if (value is num) return _epochToDateTime(value);
  if (value is! String) return null;
  final text = value.trim();
  if (text.isEmpty) return null;
  final numeric = num.tryParse(text);
  if (numeric != null) return _epochToDateTime(numeric);
  final parsed = DateTime.tryParse(text);
  return parsed?.toUtc();
}

DateTime? _epochToDateTime(num value) {
  if (!value.isFinite) return null;
  final millis = value >= 1e11 ? value : value * 1000;
  return DateTime.fromMillisecondsSinceEpoch(millis.round(), isUtc: true);
}
