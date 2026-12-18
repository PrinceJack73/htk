/// Best-effort format detection for the API import menu.
library;

import 'dart:convert';

import 'bruno_import.dart';
import 'curl_import.dart';
import 'har_collection_import.dart';
import 'requestly_import.dart';

enum ApiImportFormat {
  postman,
  openapi,
  httpFile,
  insomnia,
  curl,
  har,
  bruno,
  requestly,
}

/// Detect a supported API collection/spec format from pasted text.
///
/// Returns null when the text is not confidently one of the supported formats,
/// so the UI can ask the user to choose explicitly.
ApiImportFormat? detectApiImportFormat(String source) {
  final trimmed = source.trim();
  if (trimmed.isEmpty) return null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    Object? decoded;
    try {
      decoded = jsonDecode(trimmed);
    } on FormatException {
      return null;
    }
    if (decoded is! Map) return null;
    if (looksLikeRequestlyDocument(trimmed)) {
      return ApiImportFormat.requestly;
    }
    if (looksLikeHarDocument(trimmed)) return ApiImportFormat.har;
    final map = Map<String, dynamic>.from(decoded);
    final type = '${map['_type'] ?? ''}'.toLowerCase();
    if (type == 'export' || type == 'workspace') {
      final resources = map['resources'];
      if (resources is List &&
          resources.any(
            (item) =>
                item is Map &&
                '${item['_type'] ?? ''}'.toLowerCase() == 'request',
          )) {
        return ApiImportFormat.insomnia;
      }
    }
    if (map['openapi'] != null || map['swagger'] != null) {
      return ApiImportFormat.openapi;
    }
    final info = map['info'];
    if (info is Map) {
      final schema = '${info['schema'] ?? ''}'.toLowerCase();
      if (schema.contains('postman') ||
          info['_postman_id'] != null ||
          map['_postman_id'] != null) {
        return ApiImportFormat.postman;
      }
    }
    if (map['info'] is Map && map['item'] is List) {
      return ApiImportFormat.postman;
    }
    return null;
  }

  if (RegExp(r'^(openapi|swagger)\s*:', multiLine: true).hasMatch(trimmed)) {
    return ApiImportFormat.openapi;
  }
  if (looksLikeBrunoDocument(trimmed)) {
    return ApiImportFormat.bruno;
  }
  if (trimmed.contains('###') ||
      RegExp(
        r'^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+',
        multiLine: true,
        caseSensitive: false,
      ).hasMatch(trimmed)) {
    return ApiImportFormat.httpFile;
  }
  if (looksLikeCurlDocument(trimmed)) {
    return ApiImportFormat.curl;
  }
  return null;
}
