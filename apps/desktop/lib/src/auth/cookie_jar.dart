/// A small, persisted cookie jar for captured sessions and API drafts.
///
/// Values live only in `~/.htk/cookies.json` (or an injected path in tests).
/// They are never included in diagnostics or logs.
library;

import 'dart:convert';
import 'dart:io';

import 'cookies.dart';

class JarCookie {
  const JarCookie({
    required this.host,
    required this.name,
    this.value = '',
    this.path = '/',
    this.domain = '',
    this.secure = false,
    this.httpOnly = false,
    this.sameSite = '',
    this.expires,
  });

  /// The captured/exchange host this cookie belongs to. Used as the default
  /// domain when [domain] is empty (host-only cookie).
  final String host;
  final String name;
  final String value;
  final String path;
  final String domain;
  final bool secure;
  final bool httpOnly;
  final String sameSite;
  final DateTime? expires;

  String get effectiveDomain =>
      (domain.trim().isEmpty ? host : domain).trim().toLowerCase();

  bool isExpiredAt(DateTime now) {
    final at = expires;
    return at != null && !at.isAfter(now);
  }

  /// True when the cookie can be sent to [targetHost].
  ///
  /// A cookie without an explicit Domain is host-only: subdomains do not
  /// receive it. A Domain cookie also matches its subdomains.
  bool matchesHost(String targetHost) {
    final target = _bareHost(targetHost);
    if (target.isEmpty) return false;
    if (domain.trim().isEmpty) return target == _bareHost(host);
    final domainHost = _bareHost(domain);
    if (domainHost.isEmpty) return false;
    return target == domainHost || target.endsWith('.$domainHost');
  }

  /// Stable identity for upserts and deletes: host + domain + path + name.
  String get key => [
    _bareHost(host),
    _bareHost(effectiveDomain),
    path.trim().isEmpty ? '/' : path.trim(),
    name,
  ].join('\u0000');

  JarCookie copyWith({
    String? host,
    String? name,
    String? value,
    String? path,
    String? domain,
    bool? secure,
    bool? httpOnly,
    String? sameSite,
    DateTime? expires,
    bool clearExpires = false,
  }) => JarCookie(
    host: host ?? this.host,
    name: name ?? this.name,
    value: value ?? this.value,
    path: path ?? this.path,
    domain: domain ?? this.domain,
    secure: secure ?? this.secure,
    httpOnly: httpOnly ?? this.httpOnly,
    sameSite: sameSite ?? this.sameSite,
    expires: clearExpires ? null : (expires ?? this.expires),
  );

  List<String> get attributes => [
    'host=$host',
    if (domain.isNotEmpty) 'domain=$domain',
    if (path.isNotEmpty) 'path=$path',
    if (secure) 'Secure',
    if (httpOnly) 'HttpOnly',
    if (sameSite.isNotEmpty) 'SameSite=$sameSite',
    if (expires != null) 'expires=${expires!.toUtc().toIso8601String()}',
  ];

  Map<String, dynamic> toJson() => {
    'host': host,
    'name': name,
    'value': value,
    'path': path,
    'domain': domain,
    'secure': secure,
    'httpOnly': httpOnly,
    'sameSite': sameSite,
    'expires': expires?.toUtc().toIso8601String(),
  };

  factory JarCookie.fromJson(Object? raw) {
    final map = raw is Map ? Map<String, dynamic>.from(raw) : const {};
    return JarCookie(
      host: _text(map['host']),
      name: _text(map['name']),
      value: _text(map['value']),
      path: _text(map['path'], '/'),
      domain: _text(map['domain']),
      secure: map['secure'] == true,
      httpOnly: map['httpOnly'] == true || map['http_only'] == true,
      sameSite: _text(map['sameSite'] ?? map['same_site']),
      expires: parseCookieExpiry(map['expires']),
    );
  }
}

String defaultCookieJarPath({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return '${Directory.systemTemp.path}${Platform.pathSeparator}'
        'cookies.json';
  }
  return '$resolved${Platform.pathSeparator}.htk'
      '${Platform.pathSeparator}cookies.json';
}

/// Reads and writes the JSON cookie jar, replacing the file atomically.
class CookieJarStore {
  CookieJarStore({String? path}) : path = path ?? defaultCookieJarPath();

  final String path;

  Future<List<JarCookie>> load() async {
    final file = File(path);
    if (!await file.exists()) return const [];
    try {
      final decoded = jsonDecode(await file.readAsString());
      final rows = switch (decoded) {
        List() => decoded,
        Map() => decoded['cookies'],
        _ => null,
      };
      if (rows is! List) return const [];
      return [
        for (final row in rows)
          if (row is Map) JarCookie.fromJson(row),
      ].where((cookie) => cookie.name.isNotEmpty).toList();
    } on Object {
      return const [];
    }
  }

  Future<void> save(List<JarCookie> cookies) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    final encoded = const JsonEncoder.withIndent('  ').convert({
      'cookies': [for (final cookie in cookies) cookie.toJson()],
    });
    final temporary = File('$path.tmp');
    await temporary.writeAsString(encoded, flush: true);
    try {
      await temporary.rename(path);
    } on FileSystemException {
      // Windows cannot always replace an existing file in one rename.
      if (await file.exists()) await file.delete();
      await temporary.rename(path);
    }
  }
}

/// Parse an ISO-8601 string or epoch milliseconds. Returns null for blank or
/// unreadable values so a malformed cookie still loads.
DateTime? parseCookieExpiry(Object? raw) {
  if (raw == null) return null;
  if (raw is num) {
    final value = raw.toInt();
    if (value <= 0) return null;
    return DateTime.fromMillisecondsSinceEpoch(value, isUtc: true);
  }
  final text = _text(raw).trim();
  if (text.isEmpty) return null;
  final epoch = int.tryParse(text);
  if (epoch != null) {
    if (epoch <= 0) return null;
    return DateTime.fromMillisecondsSinceEpoch(epoch, isUtc: true);
  }
  return DateTime.tryParse(text)?.toUtc();
}

/// Import every cookie from a captured request `Cookie` header.
List<JarCookie> jarCookiesFromRequest(
  String host,
  Map<String, String> headers,
) {
  return [
    for (final cookie in requestCookies(headers))
      JarCookie(
        host: host,
        name: cookie.name,
        value: cookie.value,
        path: '/',
        // Request cookies do not carry attributes; import as host-only.
        expires: null,
      ),
  ].where((cookie) => cookie.name.isNotEmpty).toList();
}

/// Import response `Set-Cookie` values. The capture stores one header value,
/// so multi-cookie responses folded by the daemon import their first cookie.
List<JarCookie> jarCookiesFromResponse(
  String host,
  Map<String, String> headers, {
  DateTime Function()? clock,
}) {
  final now = (clock ?? DateTime.now)();
  return [
    for (final cookie in responseCookies(headers))
      JarCookie(
        host: host,
        name: cookie.name,
        value: cookie.value,
        path: cookie.path.trim().isEmpty ? '/' : cookie.path,
        domain: cookie.domain,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expires:
            cookie.expires ??
            (cookie.maxAge != null
                ? now.add(Duration(seconds: cookie.maxAge!))
                : null),
      ),
  ].where((cookie) => cookie.name.isNotEmpty).toList();
}

/// Cookies that may be sent to [host] right now. Expired cookies and cookies
/// for other domains are dropped.
List<JarCookie> activeJarCookies(
  Iterable<JarCookie> cookies,
  String host, {
  DateTime Function()? clock,
}) {
  final now = (clock ?? DateTime.now)();
  final active =
      [
        for (final cookie in cookies)
          if (cookie.matchesHost(host) && !cookie.isExpiredAt(now)) cookie,
      ]..sort((a, b) {
        final byPath = b.path.length.compareTo(a.path.length);
        return byPath != 0 ? byPath : a.name.compareTo(b.name);
      });
  return active;
}

/// Build the value for one `Cookie` request header, or an empty string.
String cookieHeaderValue(Iterable<JarCookie> cookies) =>
    [for (final cookie in cookies) '${cookie.name}=${cookie.value}'].join('; ');

/// Add the jar's active cookies to [headers] when the request has no Cookie
/// header yet. Returns the original map unchanged when there is nothing to add.
Map<String, String> withJarCookieHeader(
  Map<String, String> headers,
  String host,
  Iterable<JarCookie> cookies, {
  DateTime Function()? clock,
}) {
  final hasCookie = headers.keys.any((name) => name.toLowerCase() == 'cookie');
  if (hasCookie) return headers;
  final value = cookieHeaderValue(
    activeJarCookies(cookies, host, clock: clock),
  );
  if (value.isEmpty) return headers;
  return {...headers, 'Cookie': value};
}

/// Upsert by [JarCookie.key], keeping the later entry.
List<JarCookie> upsertJarCookies(
  Iterable<JarCookie> existing,
  Iterable<JarCookie> additions,
) {
  final byKey = <String, JarCookie>{
    for (final cookie in existing) cookie.key: cookie,
  };
  for (final cookie in additions) {
    byKey[cookie.key] = cookie;
  }
  return byKey.values.toList()..sort((a, b) {
    final byHost = a.host.toLowerCase().compareTo(b.host.toLowerCase());
    if (byHost != 0) return byHost;
    return a.name.toLowerCase().compareTo(b.name.toLowerCase());
  });
}

String _bareHost(String value) {
  var host = value.trim().toLowerCase();
  if (host.startsWith('[')) return host;
  final colon = host.indexOf(':');
  if (colon >= 0) host = host.substring(0, colon);
  return host.startsWith('.') ? host.substring(1) : host;
}

String _text(Object? value, [String fallback = '']) {
  if (value == null) return fallback;
  return value is String ? value : '$value';
}
