import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/grpc/grpc_compression.dart';
import 'package:htk_desktop/src/grpc/grpc_status.dart';
import 'package:htk_desktop/src/grpc/proto_encode.dart';
import 'package:htk_desktop/src/grpc/proto_wire.dart';

void main() {
  group('GrpcCompression', () {
    test('parses wire names case-insensitively and defaults to identity', () {
      expect(GrpcCompression.tryParse(null), GrpcCompression.identity);
      expect(GrpcCompression.tryParse(''), GrpcCompression.identity);
      expect(GrpcCompression.tryParse('identity'), GrpcCompression.identity);
      expect(GrpcCompression.tryParse('GZip'), GrpcCompression.gzip);
      expect(GrpcCompression.tryParse('deflate'), GrpcCompression.deflate);
      expect(GrpcCompression.tryParse('br'), isNull);
      expect(grpcCompressionFromHeader('gzip'), GrpcCompression.gzip);
      expect(
        () => grpcCompressionFromHeader('br'),
        throwsA(
          isA<GrpcCompressionException>().having(
            (error) => error.message,
            'message',
            contains('Unsupported grpc-encoding "br"'),
          ),
        ),
      );
    });

    test('round-trips gzip and deflate payloads', () {
      final payload = Uint8List.fromList(
        utf8.encode('hello compressed gRPC world ' * 100),
      );
      for (final compression in [
        GrpcCompression.gzip,
        GrpcCompression.deflate,
      ]) {
        final compressed = compressGrpcMessage(compression, payload);
        expect(compressed.length, lessThan(payload.length));
        expect(decompressGrpcMessage(compression, compressed), payload);
      }
    });

    test('identity returns the payload unchanged', () {
      final payload = Uint8List.fromList([1, 2, 3]);
      expect(compressGrpcMessage(GrpcCompression.identity, payload), payload);
      expect(decompressGrpcMessage(GrpcCompression.identity, payload), payload);
    });

    test('invalid compressed data throws a readable error', () {
      expect(
        () => decompressGrpcMessage(
          GrpcCompression.gzip,
          Uint8List.fromList([1, 2, 3]),
        ),
        throwsA(
          isA<GrpcCompressionException>().having(
            (error) => error.message,
            'message',
            contains('gzip gRPC data'),
          ),
        ),
      );
    });

    test('sets the compressed flag only for non-identity encodings', () {
      final codec = GrpcFrameCodec();
      final payload = Uint8List.fromList([4, 5, 6]);
      expect(codec.encode(payload)[0], 0);
      final compressed = codec.encode(payload, compressed: true);
      expect(compressed[0], 1);
      expect(codec.decode(compressed).compressed, isTrue);
      expect(codec.decode(compressed).message, payload);
    });
  });

  group('formatGrpcTimeout', () {
    test('uses whole seconds for the default timeout', () {
      expect(formatGrpcTimeout(60000), '60S');
      expect(formatGrpcTimeout(120000), '120S');
    });

    test('uses milliseconds for sub-second timeouts', () {
      expect(formatGrpcTimeout(500), '500m');
      expect(formatGrpcTimeout(1), '1m');
    });

    test('clamps non-positive timeouts to a positive value', () {
      expect(formatGrpcTimeout(0), '1m');
      expect(formatGrpcTimeout(-10), '1m');
    });

    test('falls back to hours when seconds exceed eight digits', () {
      // 100,000,000 seconds is one digit beyond the gRPC limit.
      expect(formatGrpcTimeout(100000000000), '27778H');
    });
  });

  group('parseGrpcStatus', () {
    test('parses an OK status', () {
      final status = parseGrpcStatus(trailers: {'grpc-status': '0'});
      expect(status.hasStatus, isTrue);
      expect(status.code, 0);
      expect(status.ok, isTrue);
      expect(status.message, isNull);
    });

    test('parses a non-zero status with a percent-encoded message', () {
      final status = parseGrpcStatus(
        trailers: {'grpc-status': '5', 'grpc-message': 'missing%20item%3A+id'},
      );
      expect(status.code, 5);
      expect(status.ok, isFalse);
      expect(status.message, 'missing item:+id');
    });

    test('reports a missing status without inventing HTTP semantics', () {
      final status = parseGrpcStatus(
        headers: {'content-type': 'application/grpc'},
      );
      expect(status.hasStatus, isFalse);
      expect(status.code, isNull);
      expect(status.ok, isFalse);
    });

    test('trailers override headers in a Trailers-Only response', () {
      final status = parseGrpcStatus(
        headers: {'grpc-status': '0', 'grpc-message': 'stale'},
        trailers: {'grpc-status': '3', 'grpc-message': 'current'},
      );
      expect(status.code, 3);
      expect(status.message, 'current');
    });

    test('decodes grpc-status-details-bin into code and message', () {
      final writer = ProtoWireWriter()
        ..varintField(1, 3)
        ..stringField(2, 'invalid argument');
      final encoded = base64Encode(writer.takeBytes());
      final status = parseGrpcStatus(
        trailers: {
          'grpc-status': '3',
          'grpc-message': 'invalid argument',
          'grpc-status-details-bin': encoded,
        },
      );
      expect(status.details, isNotNull);
      expect(status.details!.code, 3);
      expect(status.details!.message, 'invalid argument');
      expect(status.details!.raw, isNotEmpty);
    });

    test('keeps raw details when the payload is not parseable', () {
      final status = parseGrpcStatus(
        trailers: {
          'grpc-status': '2',
          'grpc-status-details-bin': base64Encode([0xff, 0xff]),
        },
      );
      expect(status.code, 2);
      expect(status.details, isNotNull);
      expect(status.details!.code, isNull);
      expect(status.details!.raw, [0xff, 0xff]);
    });

    test('ignores invalid base64 details', () {
      final status = parseGrpcStatus(
        trailers: {'grpc-status': '2', 'grpc-status-details-bin': '***'},
      );
      expect(status.code, 2);
      expect(status.details, isNull);
    });
  });
}
