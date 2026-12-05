/// gRPC status trailer and timeout helpers.
///
/// The HTTP status and the gRPC status are unrelated: HTTP 200 only means the
/// response headers arrived, while `grpc-status` carries the actual RPC result.
/// These helpers keep the two separate and decode the gRPC trailers format.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'proto_wire.dart';

/// Decoded `grpc-status-details-bin` payload (`google.rpc.Status`).
///
/// The binary details are a serialized [google.rpc.Status]. This client keeps
/// the raw bytes and extracts the status code and message without requiring the
/// `google.rpc` descriptors; the repeated `details` Any fields stay raw.
class GrpcStatusDetails {
  const GrpcStatusDetails({required this.raw, this.code, this.message});

  final Uint8List raw;
  final int? code;
  final String? message;
}

/// The gRPC result parsed from response headers or trailers.
class GrpcStatusInfo {
  const GrpcStatusInfo({this.code, this.message, this.details});

  static const GrpcStatusInfo missing = GrpcStatusInfo();

  final int? code;
  final String? message;
  final GrpcStatusDetails? details;

  /// Whether the server reported a status and it was OK.
  bool get ok => code == 0;

  /// Whether the server reported a status at all.
  bool get hasStatus => code != null;
}

/// Parse `grpc-status`, `grpc-message` and `grpc-status-details-bin`.
///
/// Trailers take precedence over headers because a Trailers-Only response puts
/// the same fields in the initial headers. Missing or unparseable status codes
/// yield [GrpcStatusInfo.missing] (code null) rather than an HTTP-style status.
GrpcStatusInfo parseGrpcStatus({
  Map<String, String> headers = const {},
  Map<String, String> trailers = const {},
}) {
  final rawCode = trailers['grpc-status'] ?? headers['grpc-status'];
  final rawMessage = trailers['grpc-message'] ?? headers['grpc-message'];
  final rawDetails =
      trailers['grpc-status-details-bin'] ?? headers['grpc-status-details-bin'];
  final code = rawCode == null ? null : int.tryParse(rawCode.trim());
  final message = rawMessage == null ? null : decodeGrpcMessage(rawMessage);
  final details = parseGrpcStatusDetails(rawDetails);
  if (code == null && message == null && details == null) {
    return GrpcStatusInfo.missing;
  }
  return GrpcStatusInfo(code: code, message: message, details: details);
}

/// Decode a `grpc-message` value.
///
/// gRPC percent-encodes non-printable bytes in the message. `+` is a literal
/// plus here, not a space, so this avoids query-string decoding.
String decodeGrpcMessage(String value) {
  final trimmed = value.trim();
  if (!trimmed.contains('%')) return trimmed;
  try {
    return Uri.decodeComponent(trimmed);
  } on Object {
    return trimmed;
  }
}

/// Decode `grpc-status-details-bin`.
///
/// Binary gRPC metadata is base64. Invalid base64 or an unparseable protobuf
/// yields null instead of failing the call.
GrpcStatusDetails? parseGrpcStatusDetails(String? value) {
  final encoded = value?.trim() ?? '';
  if (encoded.isEmpty) return null;
  Uint8List raw;
  try {
    raw = base64.decode(base64.normalize(encoded));
  } on Object {
    return null;
  }
  int? code;
  String? message;
  try {
    final wire = ProtoWireMessage.parse(raw);
    code = wire.intValue(1);
    final text = wire.string(2);
    if (text.isNotEmpty) message = text;
  } on Object {
    // Keep the raw bytes; an unfamiliar google.rpc.Status shape is still
    // useful in the UI and must not end a healthy call.
  }
  return GrpcStatusDetails(raw: raw, code: code, message: message);
}

/// Format a timeout in milliseconds using the gRPC `grpc-timeout` grammar.
///
/// The value is a positive integer of at most eight digits followed by
/// `H`, `M`, `S`, `m`, `u` or `n`. Whole seconds are preferred so the default
/// 60000 ms becomes `60S`; sub-second timeouts stay in milliseconds.
String formatGrpcTimeout(int timeoutMs) {
  if (timeoutMs <= 0) return '1m';
  if (timeoutMs % 1000 == 0) {
    final seconds = timeoutMs ~/ 1000;
    if (seconds <= 99999999) return '${seconds}S';
  }
  if (timeoutMs % 60000 == 0) {
    final minutes = timeoutMs ~/ 60000;
    if (minutes <= 99999999) return '${minutes}M';
  }
  if (timeoutMs <= 99999999) return '${timeoutMs}m';
  final hours = (timeoutMs / 3600000).ceil();
  return '${hours <= 99999999 ? hours : 99999999}H';
}
