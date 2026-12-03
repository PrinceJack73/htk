/// OAuth 2.0 token exchange for the API client.
///
/// The token request is a normal `SendApiRequest` (form-urlencoded) so it uses
/// the same HTTP/1.1–3 engine as every other request. Tokens are cached in
/// memory until `expires_in` (minus a small skew) and never written to disk.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'api_history.dart';
import 'api_models.dart';

class OAuth2Exception implements Exception {
  OAuth2Exception(this.message);

  final String message;

  @override
  String toString() => 'OAuth2Exception: $message';
}

class _CachedToken {
  _CachedToken(this.headerValue, this.expiresAt);

  final String headerValue;
  final DateTime expiresAt;

  bool isValid(DateTime now) => now.isBefore(expiresAt);
}

/// Sends one token request and returns the daemon response.
typedef OAuthSend = Future<ApiResponseView> Function(String document);

class OAuth2TokenProvider {
  OAuth2TokenProvider({
    required this.send,
    DateTime Function()? clock,
    this.cacheSkew = const Duration(seconds: 30),
  }) : _clock = clock ?? DateTime.now;

  final OAuthSend send;
  final DateTime Function() _clock;
  final Duration cacheSkew;

  final Map<String, _CachedToken> _cache = {};

  /// Number of real token requests (cache misses); useful in tests.
  int requestCount = 0;

  String _cacheKey(ApiAuth auth) => [
    auth.oauthTokenUrl,
    auth.oauthClientId,
    auth.oauthClientSecret,
    auth.oauthScope,
    auth.oauthGrant.name,
    auth.oauthRefreshToken,
    auth.username,
    auth.password,
  ].join('\u0000');

  void clearCache() => _cache.clear();

  /// Return a ready `Authorization` header value (`Bearer …`).
  Future<String> obtain(ApiAuth auth, {bool forceRefresh = false}) async {
    if (auth.oauthTokenUrl.trim().isEmpty) {
      throw OAuth2Exception('OAuth 2.0 token URL is empty.');
    }
    if (auth.oauthGrant == ApiOAuth2Grant.refreshToken &&
        auth.oauthRefreshToken.trim().isEmpty) {
      throw OAuth2Exception('OAuth 2.0 refresh token is empty.');
    }
    final key = _cacheKey(auth);
    final cached = _cache[key];
    if (!forceRefresh && cached != null && cached.isValid(_clock())) {
      return cached.headerValue;
    }

    final form = <String, String>{
      'grant_type': switch (auth.oauthGrant) {
        ApiOAuth2Grant.password => 'password',
        ApiOAuth2Grant.refreshToken => 'refresh_token',
        ApiOAuth2Grant.clientCredentials => 'client_credentials',
      },
      if (auth.oauthClientId.isNotEmpty) 'client_id': auth.oauthClientId,
      if (auth.oauthClientSecret.isNotEmpty)
        'client_secret': auth.oauthClientSecret,
      if (auth.oauthScope.isNotEmpty) 'scope': auth.oauthScope,
      if (auth.oauthGrant == ApiOAuth2Grant.password) ...{
        'username': auth.username,
        'password': auth.password,
      },
      if (auth.oauthGrant == ApiOAuth2Grant.refreshToken)
        'refresh_token': auth.oauthRefreshToken,
    };
    final document = jsonEncode({
      'method': 'POST',
      'url': auth.oauthTokenUrl,
      'headers': [
        {'name': 'Content-Type', 'value': 'application/x-www-form-urlencoded'},
        {'name': 'Accept', 'value': 'application/json'},
      ],
      'body': {'mode': 'raw', 'text': Uri(queryParameters: form).query},
      'settings': {
        'timeout_ms': 30000,
        'follow_redirects': true,
        'max_redirects': 0,
        'http_version': 'auto',
        'verify_tls': true,
        'cookies': false,
      },
    });

    requestCount++;
    ApiResponseView response;
    try {
      response = await send(document);
    } catch (error) {
      throw OAuth2Exception('Token request failed: $error');
    }
    if (response.isError) {
      throw OAuth2Exception('Token request failed: ${response.error}');
    }
    final bytes = response.body;
    final text = bytes.isEmpty ? '' : utf8.decode(bytes, allowMalformed: true);
    if (response.status < 200 || response.status >= 300) {
      throw OAuth2Exception(
        'Token endpoint returned HTTP ${response.status}'
        '${text.isEmpty ? '.' : ': ${_snippet(text)}'}',
      );
    }

    Object? decoded;
    try {
      decoded = jsonDecode(text);
    } catch (_) {
      throw OAuth2Exception('Token endpoint did not return JSON.');
    }
    if (decoded is! Map) {
      throw OAuth2Exception('Token endpoint returned a non-object JSON body.');
    }
    final accessToken = decoded['access_token'];
    if (accessToken is! String || accessToken.isEmpty) {
      final error = decoded['error'];
      throw OAuth2Exception(
        error is String && error.isNotEmpty
            ? 'Token endpoint error: $error'
            : 'Token endpoint response has no access_token.',
      );
    }
    final type = decoded['token_type'];
    final prefix = type is String && type.isNotEmpty ? type : 'Bearer';
    final headerValue = '$prefix $accessToken';

    final expiresIn = decoded['expires_in'];
    final seconds = expiresIn is num
        ? expiresIn.toInt()
        : int.tryParse('$expiresIn');
    if (seconds != null && seconds > 0) {
      final skew = cacheSkew.inSeconds;
      final lifetime = seconds - (skew < seconds ? skew : 0);
      _cache[key] = _CachedToken(
        headerValue,
        _clock().add(Duration(seconds: lifetime)),
      );
    } else {
      // No expiry advertisement: do not cache a token indefinitely.
      _cache.remove(key);
    }
    return headerValue;
  }

  static String _snippet(String text) {
    final compact = text.replaceAll(RegExp(r'\s+'), ' ').trim();
    return compact.length <= 160 ? compact : '${compact.substring(0, 160)}…';
  }
}

/// Convenience for tests and previews.
Uint8List oauthJsonBytes(Object? value) =>
    Uint8List.fromList(utf8.encode(jsonEncode(value)));
