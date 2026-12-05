/// gRPC message compression codecs.
///
/// gRPC compresses each message separately and sets the per-frame compressed
/// flag. The wire compression is advertised in the `grpc-encoding` header and
/// is one of `identity`, `gzip` or `deflate`. gRPC's `deflate` is zlib-wrapped
/// (RFC 1950), which is what `dart:io`'s [ZLibCodec] produces.
library;

import 'dart:io';
import 'dart:typed_data';

/// A gRPC message compression algorithm.
enum GrpcCompression {
  identity('identity', 'Identity'),
  gzip('gzip', 'Gzip'),
  deflate('deflate', 'Deflate');

  const GrpcCompression(this.wireName, this.label);

  /// Name used in the `grpc-encoding` and `grpc-accept-encoding` headers.
  final String wireName;

  /// Short name for the composer's selector.
  final String label;

  bool get isIdentity => this == GrpcCompression.identity;

  /// Parse a wire name, returning null when the value is unsupported.
  ///
  /// A missing or empty value means `identity`, the gRPC default.
  static GrpcCompression? tryParse(String? value) {
    final normalized = value?.split(',').first.trim().toLowerCase() ?? '';
    if (normalized.isEmpty || normalized == 'identity') {
      return GrpcCompression.identity;
    }
    for (final compression in GrpcCompression.values) {
      if (compression.wireName == normalized) return compression;
    }
    return null;
  }
}

/// Encodings this client accepts in responses, advertised in
/// `grpc-accept-encoding`.
const String grpcAcceptedEncodings = 'identity, gzip, deflate';

/// A compression or decompression failure surfaced to the call composer.
class GrpcCompressionException implements Exception {
  const GrpcCompressionException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Resolve a response `grpc-encoding` value, throwing a clear error when the
/// peer advertises an encoding this client cannot decode.
GrpcCompression grpcCompressionFromHeader(String? value) {
  final compression = GrpcCompression.tryParse(value);
  if (compression != null) return compression;
  throw GrpcCompressionException(
    'Unsupported grpc-encoding "$value". This client supports '
    '${GrpcCompression.values.map((value) => value.wireName).join(', ')}.',
  );
}

/// Compress one protobuf payload for the wire.
///
/// [identity] returns the input unchanged so callers can use one path for all
/// encodings.
Uint8List compressGrpcMessage(GrpcCompression compression, List<int> bytes) {
  final input = bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
  switch (compression) {
    case GrpcCompression.identity:
      return input;
    case GrpcCompression.gzip:
      return _codec(compression, () => Uint8List.fromList(gzip.encode(input)));
    case GrpcCompression.deflate:
      return _codec(compression, () => Uint8List.fromList(zlib.encode(input)));
  }
}

/// Decompress one received protobuf payload.
///
/// Throws [GrpcCompressionException] with a readable message when the payload
/// is not valid for [compression]. [identity] returns the input unchanged.
Uint8List decompressGrpcMessage(GrpcCompression compression, List<int> bytes) {
  final input = bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
  switch (compression) {
    case GrpcCompression.identity:
      return input;
    case GrpcCompression.gzip:
      return _codec(compression, () => Uint8List.fromList(gzip.decode(input)));
    case GrpcCompression.deflate:
      return _codec(compression, () => Uint8List.fromList(zlib.decode(input)));
  }
}

Uint8List _codec(GrpcCompression compression, Uint8List Function() operation) {
  try {
    return operation();
  } on Object catch (error) {
    throw GrpcCompressionException(
      'Could not ${compression == GrpcCompression.identity ? 'process' : 'decode'} '
      '${compression.wireName} gRPC data: $error',
    );
  }
}
