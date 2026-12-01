/// Cookie inspection for captured request/response headers.
library;

import 'dart:io';

class SessionCookie {
  const SessionCookie({
    required this.name,
    required this.value,
    this.secure = false,
    this.httpOnly = false,
    this.sameSite = '',
    this.domain = '',
    this.path = '',
    this.expires,
    this.maxAge,
  });

  final String name;
  final String value;
  final bool secure;
  final bool httpOnly;
  final String sameSite;
  final String domain;
  final String path;
  final DateTime? expires;
  final int? maxAge;

  bool get expired {
    final at = expires;
    return at != null && !at.isAfter(DateTime.now());
  }

  List<String> get flags => [
    if (secure) 'Secure',
    if (httpOnly) 'HttpOnly',
    if (sameSite.isNotEmpty) 'SameSite=$sameSite',
    if (domain.isNotEmpty) 'Domain=$domain',
    if (path.isNotEmpty) 'Path=$path',
    if (maxAge != null) 'Max-Age=$maxAge',
    if (expires != null) 'Expires=${expires!.toUtc().toIso8601String()}',
  ];
}

List<SessionCookie> requestCookies(Map<String, String> headers) {
  final header = _header(headers, 'cookie');
  if (header == null || header.trim().isEmpty) return const [];
  return [
    for (final pair in header.split(';'))
      if (pair.contains('='))
        SessionCookie(
          name: pair.substring(0, pair.indexOf('=')).trim(),
          value: pair.substring(pair.indexOf('=') + 1).trim(),
        ),
  ];
}

List<SessionCookie> responseCookies(Map<String, String> headers) {
  final header = _header(headers, 'set-cookie');
  if (header == null || header.trim().isEmpty) return const [];
  final first = header.split(';').first;
  final equals = first.indexOf('=');
  if (equals < 0) return const [];
  var secure = false;
  var httpOnly = false;
  var sameSite = '';
  var domain = '';
  var path = '';
  DateTime? expires;
  int? maxAge;
  for (final attribute in header.split(';').skip(1)) {
    final trimmed = attribute.trim();
    final index = trimmed.indexOf('=');
    final name = (index < 0 ? trimmed : trimmed.substring(0, index))
        .trim()
        .toLowerCase();
    final value = index < 0 ? '' : trimmed.substring(index + 1).trim();
    switch (name) {
      case 'secure':
        secure = true;
      case 'httponly':
        httpOnly = true;
      case 'samesite':
        sameSite = value;
      case 'domain':
        domain = value;
      case 'path':
        path = value;
      case 'max-age':
        maxAge = int.tryParse(value);
      case 'expires':
        try {
          expires = HttpDate.parse(value);
        } on Object {
          // Keep the rest of the cookie even with an invalid date.
        }
    }
  }
  return [
    SessionCookie(
      name: first.substring(0, equals).trim(),
      value: first.substring(equals + 1).trim(),
      secure: secure,
      httpOnly: httpOnly,
      sameSite: sameSite,
      domain: domain,
      path: path,
      expires: expires,
      maxAge: maxAge,
    ),
  ];
}

String? _header(Map<String, String> headers, String name) {
  final lower = name.toLowerCase();
  for (final entry in headers.entries) {
    if (entry.key.toLowerCase() == lower) return entry.value;
  }
  return null;
}
