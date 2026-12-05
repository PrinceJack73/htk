/// Client for a self-hosted team-bundle relay.
///
/// Only the encrypted `.htkteam` envelope is uploaded. Passphrases never leave
/// the app and are never part of a share link. The relay contract is:
///
/// * `POST <relay>/v1/bundles` with the envelope JSON, optional
///   `Authorization: Bearer <token>`, returning
///   `{"id":"…","expires_at_unix_ms":…}`.
/// * `GET <relay>/s/<id>` or `<relay>/v1/bundles/<id>` returning the envelope.
///
/// Share links use `<relay>/s/<id>`. This file deliberately depends only on
/// `dart:io` and `dart:convert` so it is easy to exercise against a local
/// [HttpServer].
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'team_share_settings.dart';

/// A user-facing relay failure. The message is shown directly in the dialog.
class TeamShareException implements Exception {
  const TeamShareException(this.message);

  final String message;

  @override
  String toString() => message;
}

class TeamShareUpload {
  const TeamShareUpload({
    required this.id,
    required this.relayUrl,
    required this.shareLink,
    this.expiresAt,
  });

  final String id;
  final String relayUrl;

  /// `<relay>/s/<id>`.
  final String shareLink;

  /// `expires_at_unix_ms` from the relay, if it reported one.
  final DateTime? expiresAt;
}

/// A parsed relay share or download link.
class TeamShareLink {
  const TeamShareLink({required this.relayUrl, required this.id});

  final String relayUrl;
  final String id;

  Uri get downloadUri =>
      TeamShareClient._teamShareUriWithSegments(relayUrl, ['s', id]);

  String get shareLink => downloadUri.toString();
}

class TeamShareClient {
  TeamShareClient({
    required String relayUrl,
    String? bearerToken,
    HttpClient? httpClient,
    this.timeout = const Duration(seconds: 20),
    this.maxResponseBytes = 16 * 1024 * 1024,
  }) : relayUrl = _normalizeRelay(relayUrl),
       bearerToken = bearerToken?.trim(),
       _httpClient = httpClient ?? HttpClient(),
       _ownsHttpClient = httpClient == null {
    final problem = _relayProblem(relayUrl);
    if (problem != null) throw TeamShareException(problem);
    if (maxResponseBytes <= 0) {
      throw const TeamShareException(
        'The maximum relay response size is invalid.',
      );
    }
    if (_ownsHttpClient) {
      _httpClient.connectionTimeout = timeout;
    }
  }

  /// Clean relay root without a trailing slash.
  final String relayUrl;

  /// Optional bearer token sent to [relayUrl] only.
  final String? bearerToken;

  /// Whole-request budget for connecting, sending and reading a response.
  final Duration timeout;

  /// Refuse to buffer a relay response larger than this many bytes.
  final int maxResponseBytes;

  final HttpClient _httpClient;
  final bool _ownsHttpClient;

  /// Upload the encrypted envelope and return the relay id/share link.
  Future<TeamShareUpload> upload(String envelope) async {
    final body = envelope.trim();
    if (body.isEmpty) {
      throw const TeamShareException('There is no encrypted bundle to upload.');
    }
    final uri = _teamShareUriWithSegments(relayUrl, ['v1', 'bundles']);
    HttpClientRequest? request;
    HttpClientResponse? response;
    try {
      request = await _httpClient
          .postUrl(uri)
          .timeout(timeout, onTimeout: _timeout);
      request.headers.contentType = ContentType.json;
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      final token = bearerToken;
      if (token != null && token.isNotEmpty) {
        request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
      }
      request.add(utf8.encode(body));
      response = await request.close().timeout(timeout, onTimeout: _timeout);
      final bytes = await _readBody(
        response,
        label: 'The relay response',
      ).timeout(timeout, onTimeout: _timeout);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw _httpError(response.statusCode, bytes);
      }
      return _parseUpload(bytes);
    } on TeamShareException {
      rethrow;
    } on TimeoutException {
      throw const TeamShareException(
        'The relay did not respond in time. Check the URL and try again.',
      );
    } on SocketException catch (error) {
      throw TeamShareException(
        'Could not reach the relay at $relayUrl: '
        '${error.osError?.message ?? error.message}.',
      );
    } on HttpException catch (error) {
      throw TeamShareException(
        'The relay connection failed: ${error.message}.',
      );
    } on HandshakeException catch (error) {
      throw TeamShareException(
        'Could not establish TLS with the relay: ${error.message}.',
      );
    } on FormatException {
      throw const TeamShareException(
        'The relay returned an invalid upload response.',
      );
    }
  }

  /// Download a bare relay bundle id through `<relay>/v1/bundles/<id>`.
  Future<String> downloadById(String id) async {
    final clean = id.trim();
    if (clean.isEmpty || clean.contains('/') || clean.contains(r'\')) {
      throw const TeamShareException('Enter a relay bundle id or share link.');
    }
    final uri = _teamShareUriWithSegments(relayUrl, ['v1', 'bundles', clean]);
    return _download(uri, includeToken: true);
  }

  /// Download a share link, which may point at a different relay. The bearer
  /// token is only attached when the link targets the configured relay.
  Future<String> downloadByLink(String link) async {
    final parsed = parseShareLink(link);
    if (parsed == null) {
      throw const TeamShareException(
        'That is not a complete relay share link. Expected '
        'https://relay.example/s/<id>.',
      );
    }
    return _download(
      parsed.downloadUri,
      includeToken: _sameRelay(parsed.relayUrl, relayUrl),
    );
  }

  /// Download by share link, `/v1/bundles/<id>` URL or bare id.
  Future<String> download(String source) async {
    final value = source.trim();
    if (parseShareLink(value) != null) return downloadByLink(value);
    if (_looksLikeHttpUrl(value)) {
      throw const TeamShareException(
        'That relay URL has no bundle id. Paste a share link ending in '
        '/s/<id>.',
      );
    }
    return downloadById(value);
  }

  Future<String> _download(Uri uri, {required bool includeToken}) async {
    HttpClientRequest? request;
    try {
      request = await _httpClient
          .getUrl(uri)
          .timeout(timeout, onTimeout: _timeout);
      request.headers.set(
        HttpHeaders.acceptHeader,
        'application/json, application/octet-stream;q=0.9, */*;q=0.1',
      );
      final token = bearerToken;
      if (includeToken && token != null && token.isNotEmpty) {
        request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
      }
      final response = await request.close().timeout(
        timeout,
        onTimeout: _timeout,
      );
      final bytes = await _readBody(
        response,
        label: 'The bundle',
      ).timeout(timeout, onTimeout: _timeout);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw _httpError(response.statusCode, bytes);
      }
      final text = utf8.decode(bytes, allowMalformed: true).trim();
      if (text.isEmpty) {
        throw const TeamShareException('The relay returned an empty bundle.');
      }
      return text;
    } on TeamShareException {
      rethrow;
    } on TimeoutException {
      throw const TeamShareException(
        'The relay did not respond in time. Check the URL and try again.',
      );
    } on SocketException catch (error) {
      throw TeamShareException(
        'Could not reach the relay at $uri.host: '
        '${error.osError?.message ?? error.message}.',
      );
    } on HttpException catch (error) {
      throw TeamShareException(
        'The relay connection failed: ${error.message}.',
      );
    } on HandshakeException catch (error) {
      throw TeamShareException(
        'Could not establish TLS with the relay: ${error.message}.',
      );
    }
  }

  Future<List<int>> _readBody(
    HttpClientResponse response, {
    required String label,
  }) async {
    final declared = response.contentLength;
    if (declared > maxResponseBytes) {
      throw TeamShareException(
        '$label is larger than the ${_formatBytes(maxResponseBytes)} limit.',
      );
    }
    final bytes = <int>[];
    await for (final chunk in response) {
      bytes.addAll(chunk);
      if (bytes.length > maxResponseBytes) {
        throw TeamShareException(
          '$label is larger than the ${_formatBytes(maxResponseBytes)} limit.',
        );
      }
    }
    return bytes;
  }

  TeamShareUpload _parseUpload(List<int> bodyOf) {
    Object? decoded;
    try {
      decoded = jsonDecode(utf8.decode(bodyOf, allowMalformed: true));
    } on FormatException {
      throw const TeamShareException(
        'The relay returned invalid JSON instead of an upload result.',
      );
    }
    if (decoded is! Map) {
      throw const TeamShareException(
        'The relay upload result is not a JSON object.',
      );
    }
    final idValue = decoded['id'];
    final id = idValue is String ? idValue.trim() : '';
    if (id.isEmpty) {
      throw const TeamShareException(
        'The relay upload result has no bundle id.',
      );
    }
    final expiresValue = decoded['expires_at_unix_ms'];
    DateTime? expiresAt;
    if (expiresValue is num) {
      expiresAt = DateTime.fromMillisecondsSinceEpoch(
        expiresValue.toInt(),
        isUtc: true,
      );
    } else if (expiresValue is String) {
      final millis = int.tryParse(expiresValue.trim());
      if (millis != null) {
        expiresAt = DateTime.fromMillisecondsSinceEpoch(millis, isUtc: true);
      }
    }
    return TeamShareUpload(
      id: id,
      relayUrl: relayUrl,
      shareLink: _teamShareUriWithSegments(relayUrl, ['s', id]).toString(),
      expiresAt: expiresAt,
    );
  }

  TeamShareException _httpError(int status, List<int> body) {
    if (status == HttpStatus.unauthorized || status == HttpStatus.forbidden) {
      return TeamShareException(
        'The relay rejected the share token (HTTP $status). Check the bearer '
        'token in Settings → Team sharing.',
      );
    }
    if (status == HttpStatus.notFound) {
      return const TeamShareException(
        'The relay has no bundle with that id (HTTP 404). The link may have '
        'expired or already been deleted.',
      );
    }
    if (status == HttpStatus.requestEntityTooLarge ||
        status == HttpStatus.tooManyRequests) {
      return TeamShareException(
        status == HttpStatus.tooManyRequests
            ? 'The relay is rate limiting uploads (HTTP 429). Try again later.'
            : 'The relay rejected the bundle as too large (HTTP $status).',
      );
    }
    final detail = _relayErrorDetail(body);
    return TeamShareException(
      'The relay returned HTTP $status${detail == null ? '' : ': $detail'}.',
    );
  }

  /// Close the underlying client only when this instance created it.
  void close() {
    if (_ownsHttpClient) _httpClient.close(force: true);
  }

  /// Parse `<relay>/s/<id>` and `<relay>/v1/bundles/<id>` links. Returns null
  /// for anything that is not an http(s) URL with a bundle marker.
  static TeamShareLink? parseShareLink(String raw) {
    final value = raw.trim();
    if (value.isEmpty) return null;
    final uri = Uri.tryParse(value);
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty ||
        uri.hasQuery ||
        uri.hasFragment) {
      return null;
    }
    final segments = [
      for (final segment in uri.pathSegments)
        if (segment.isNotEmpty) segment,
    ];
    int marker;
    if (segments.length >= 2 && segments[segments.length - 2] == 's') {
      marker = segments.length - 2;
    } else if (segments.length >= 3 &&
        segments[segments.length - 3] == 'v1' &&
        segments[segments.length - 2] == 'bundles') {
      marker = segments.length - 3;
    } else {
      return null;
    }
    final id = segments.last.trim();
    if (id.isEmpty) return null;
    final prefix = segments.sublist(0, marker);
    final base = uri.replace(pathSegments: prefix);
    return TeamShareLink(relayUrl: _normalizeRelay(base.toString()), id: id);
  }

  static bool _sameRelay(String first, String second) =>
      _normalizeRelay(first).toLowerCase() ==
      _normalizeRelay(second).toLowerCase();

  static bool _looksLikeHttpUrl(String value) {
    final uri = Uri.tryParse(value);
    return uri != null &&
        (uri.scheme == 'http' || uri.scheme == 'https') &&
        uri.host.isNotEmpty;
  }

  static String _normalizeRelay(String raw) {
    var value = normalizeTeamRelayUrl(raw);
    final uri = Uri.tryParse(value);
    if (uri != null && uri.hasAuthority && uri.path == '/') {
      value = value.substring(0, value.length - 1);
    }
    return value;
  }

  static String? _relayProblem(String raw) {
    final uri = Uri.tryParse(raw);
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty) {
      return 'Relay URL must be an http(s) URL.';
    }
    if (uri.hasQuery || uri.hasFragment || uri.userInfo.isNotEmpty) {
      return 'Relay URL must not contain a query, fragment or credentials.';
    }
    return null;
  }

  static Uri _teamShareUriWithSegments(String relay, List<String> extra) {
    final base = Uri.parse(relay);
    final segments = [
      for (final segment in base.pathSegments)
        if (segment.isNotEmpty) segment,
      ...extra,
    ];
    return base.replace(pathSegments: segments);
  }

  static String? _relayErrorDetail(List<int> body) {
    if (body.isEmpty) return null;
    final text = utf8.decode(body, allowMalformed: true).trim();
    if (text.isEmpty) return null;
    try {
      final decoded = jsonDecode(text);
      if (decoded is Map) {
        for (final key in ['error', 'message', 'detail']) {
          final value = decoded[key];
          if (value is String && value.trim().isNotEmpty) {
            return _clip(value);
          }
        }
      }
    } on FormatException {
      // Plain-text relay errors are useful too, but keep them short.
    }
    if (text.startsWith('<') || text.startsWith('{') || text.startsWith('[')) {
      return null;
    }
    return _clip(text);
  }

  static String _clip(String value) {
    final collapsed = value.trim().replaceAll(RegExp(r'\s+'), ' ');
    if (collapsed.length <= 160) return collapsed;
    return '${collapsed.substring(0, 157)}…';
  }

  static String _formatBytes(int bytes) {
    if (bytes >= 1024 * 1024) {
      final mb = bytes / (1024 * 1024);
      return '${mb.toStringAsFixed(mb == mb.roundToDouble() ? 0 : 1)} MB';
    }
    if (bytes >= 1024) return '${(bytes / 1024).ceil()} kB';
    return '$bytes bytes';
  }

  static Never _timeout() {
    throw const TeamShareException(
      'The relay did not respond in time. Check the URL and try again.',
    );
  }
}
