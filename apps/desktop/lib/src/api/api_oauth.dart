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

/// One successful token response.
///
/// [refreshToken] is only set when the token endpoint returned a rotated
/// refresh token. [expiresAt] is the advertised expiry in the provider clock's
/// time zone; both are safe metadata for the auth editor. The access token
/// itself stays in memory and is never written to the collection document.
class OAuth2Token {
  const OAuth2Token({
    required this.accessToken,
    required this.headerValue,
    required this.issuedAt,
    this.refreshToken,
    this.tokenType = 'Bearer',
    this.scope = '',
    this.expiresAt,
  });

  final String accessToken;
  final String headerValue;

  /// When this token was actually exchanged. Reused for cached tokens so a
  /// caller can record an accurate last-refresh time without a new request.
  final DateTime issuedAt;

  /// A refresh token returned by the token endpoint, if it rotated one.
  final String? refreshToken;
  final String tokenType;
  final String scope;
  final DateTime? expiresAt;
}

class _CachedToken {
  _CachedToken(this.token, this.validUntil);

  final OAuth2Token token;
  final DateTime validUntil;

  bool isValid(DateTime now) => now.isBefore(validUntil);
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

  String _cacheKey(ApiAuth auth, {String? refreshToken}) => [
    auth.oauthTokenUrl,
    auth.oauthClientId,
    auth.oauthClientSecret,
    auth.oauthScope,
    auth.oauthGrant.name,
    refreshToken ?? auth.oauthRefreshToken,
    auth.username,
    auth.password,
  ].join('\u0000');

  void clearCache() => _cache.clear();

  /// Return a ready `Authorization` header value (`Bearer …`).
  Future<String> obtain(ApiAuth auth, {bool forceRefresh = false}) async =>
      (await obtainToken(auth, forceRefresh: forceRefresh)).headerValue;

  /// Exchange (or reuse) a token and expose the rotated refresh token and
  /// expiry so the caller can persist the non-secret metadata.
  Future<OAuth2Token> obtainToken(
    ApiAuth auth, {
    bool forceRefresh = false,
  }) async {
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
      return cached.token;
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
    final prefix = type is String && type.isNotEmpty ? type.trim() : 'Bearer';
    final accessTokenValue = normalizeApiBearerToken(accessToken);
    if (accessTokenValue.isEmpty) {
      throw OAuth2Exception('Token endpoint returned an empty access_token.');
    }
    final headerValue = '$prefix $accessTokenValue';

    final rotated = decoded['refresh_token'];
    final refreshToken = rotated is String && rotated.isNotEmpty
        ? rotated
        : null;
    final scope = decoded['scope'];
    final issuedAt = _clock();

    final expiresIn = decoded['expires_in'];
    final seconds = expiresIn is num
        ? expiresIn.toInt()
        : int.tryParse('$expiresIn');
    DateTime? expiresAt;
    if (seconds != null && seconds > 0) {
      expiresAt = issuedAt.add(Duration(seconds: seconds));
      final skew = cacheSkew.inSeconds;
      final lifetime = seconds - (skew < seconds ? skew : 0);
      final token = OAuth2Token(
        accessToken: accessToken,
        headerValue: headerValue,
        issuedAt: issuedAt,
        refreshToken: refreshToken,
        tokenType: prefix,
        scope: scope is String ? scope : '',
        expiresAt: expiresAt,
      );
      final entry = _CachedToken(
        token,
        issuedAt.add(Duration(seconds: lifetime)),
      );
      _cache[key] = entry;
      // A rotated refresh token changes the auth cache key. Keep the new
      // entry reachable for callers that have not written the token back yet.
      final rotatedKey = _cacheKey(auth, refreshToken: refreshToken);
      if (rotatedKey != key) _cache[rotatedKey] = entry;
    } else {
      // No expiry advertisement: do not cache a token indefinitely.
      _cache.remove(key);
    }
    return OAuth2Token(
      accessToken: accessToken,
      headerValue: headerValue,
      issuedAt: issuedAt,
      refreshToken: refreshToken,
      tokenType: prefix,
      scope: scope is String ? scope : '',
      expiresAt: expiresAt,
    );
  }

  static String _snippet(String text) {
    final compact = text.replaceAll(RegExp(r'\s+'), ' ').trim();
    return compact.length <= 160 ? compact : '${compact.substring(0, 160)}…';
  }
}

/// Convenience for tests and previews.
Uint8List oauthJsonBytes(Object? value) =>
    Uint8List.fromList(utf8.encode(jsonEncode(value)));
