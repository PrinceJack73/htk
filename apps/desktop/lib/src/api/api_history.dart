/// API client history and response view models.
library;

import 'dart:convert';
import 'dart:typed_data';

import '../proto/htk.pb.dart' as proto;
import 'api_models.dart';

/// One daemon history row. The request spec travels inline so reopening a row
/// never depends on the collection still existing.
class ApiHistoryEntry {
  ApiHistoryEntry({
    required this.id,
    required this.method,
    required this.url,
    required this.status,
    required this.durationMs,
    required this.startedAtUnixMs,
    required this.requestDocument,
  });

  final String id;
  final String method;
  final String url;
  final int status;
  final int durationMs;
  final int startedAtUnixMs;

  /// JSON RequestSpec.
  final String requestDocument;

  factory ApiHistoryEntry.fromProto(proto.ApiHistoryEntry entry) =>
      ApiHistoryEntry(
        id: entry.id,
        method: entry.method,
        url: entry.url,
        status: entry.status,
        durationMs: entry.durationMs.toInt(),
        startedAtUnixMs: entry.startedAtUnixMs.toInt(),
        requestDocument: entry.requestDocument,
      );

  /// Parse the stored spec into a builder draft. Bad rows return null.
  ApiRequest? toRequest({List<String>? warnings}) {
    if (requestDocument.trim().isEmpty) return null;
    try {
      final request = ApiRequest.fromSpecJson(
        requestDocument,
        warnings: warnings,
      );
      request.name = request.name.trim().isEmpty
          ? 'History request'
          : request.name;
      return request;
    } catch (_) {
      return null;
    }
  }

  /// Draft name shown when the spec has no useful name.
  String get label {
    final uri = Uri.tryParse(url);
    final path = uri?.path ?? '';
    return path.isEmpty ? url : path;
  }

  String get requestDocumentPretty {
    try {
      return const JsonEncoder.withIndent('  ')
          .convert(jsonDecode(requestDocument));
    } catch (_) {
      return requestDocument;
    }
  }
}

/// One page of history plus the daemon's total row count.
class ApiHistoryPage {
  const ApiHistoryPage({
    required this.entries,
    required this.total,
    required this.offset,
    required this.limit,
  });

  final List<ApiHistoryEntry> entries;
  final int total;
  final int offset;
  final int limit;

  bool get hasMore => offset + entries.length < total;

  factory ApiHistoryPage.fromProto(
    proto.ApiHistoryResponse response, {
    required int offset,
    required int limit,
  }) => ApiHistoryPage(
    entries: [
      for (final entry in response.entries) ApiHistoryEntry.fromProto(entry),
    ],
    total: response.total,
    offset: offset,
    limit: limit,
  );
}

/// A completed API send, already decoded for the response pane.
class ApiResponseView {
  ApiResponseView({
    required this.status,
    this.headers = const [],
    this.trailers = const [],
    this.redirectSetCookies = const [],
    Uint8List? body,
    this.durationMs = 0,
    this.finalUrl = '',
    this.redirectCount = 0,
    this.protocol = '',
    this.error = '',
  }) : body = body ?? Uint8List(0);

  final int status;
  final List<ApiKeyValue> headers;
  final List<ApiKeyValue> trailers;

  /// Raw `Set-Cookie` headers from intermediate redirect responses, in hop
  /// order. The final response's own headers stay in [headers].
  final List<ApiKeyValue> redirectSetCookies;
  final Uint8List body;
  final int durationMs;
  final String finalUrl;
  final int redirectCount;
  final String protocol;

  /// Transport/validation error returned with OK status; empty on success.
  final String error;

  bool get isError => error.isNotEmpty;

  String? headerValue(String name) {
    for (final header in headers) {
      if (header.key.toLowerCase() == name.toLowerCase()) return header.value;
    }
    return null;
  }

  factory ApiResponseView.fromProto(proto.ApiSendResponse response) =>
      ApiResponseView(
        status: response.status,
        headers: [
          for (final header in response.headers)
            ApiKeyValue(key: header.name, value: header.value),
        ],
        trailers: [
          for (final header in response.trailers)
            ApiKeyValue(key: header.name, value: header.value),
        ],
        redirectSetCookies: [
          for (final header in response.redirectSetCookies)
            ApiKeyValue(key: header.name, value: header.value),
        ],
        body: Uint8List.fromList(response.body),
        durationMs: response.durationMs.toInt(),
        finalUrl: response.finalUrl,
        redirectCount: response.redirectCount,
        protocol: response.protocol,
        error: response.error,
      );
}
