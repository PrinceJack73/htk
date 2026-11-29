import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:grpc/grpc.dart';
import 'package:htk_companion/src/connection/errors.dart';
import 'package:htk_companion/src/pairing/fingerprint.dart';
import 'package:htk_companion/src/pairing/pairing_gateway.dart';

void main() {
  group('hostCertificatePem', () {
    final der = List<int>.generate(180, (index) => (index * 7) % 256);

    test('converts the DER bytes the daemon sends into PEM', () {
      final pem = hostCertificatePem(der);
      expect(pem, contains('-----BEGIN CERTIFICATE-----'));
      expect(Fingerprint.pemToDer(pem), der);
      expect(Fingerprint.matchesPem(pem, Fingerprint.ofBytes(der)), isTrue);
    });

    test('passes PEM text through unchanged (older daemons)', () {
      final pem = Fingerprint.derToPem(der);
      expect(hostCertificatePem(utf8.encode(pem)), pem);
    });

    test('returns empty for an absent certificate', () {
      expect(hostCertificatePem(const []), '');
    });
  });

  group('dialableHost', () {
    test('keeps the advertised host when it is usable', () {
      expect(dialableHost('192.168.1.20', '127.0.0.1'), '192.168.1.20');
      expect(dialableHost(' mac.local ', '127.0.0.1'), 'mac.local');
    });

    test('falls back when the desktop advertises a wildcard address', () {
      expect(dialableHost('', '127.0.0.1'), '127.0.0.1');
      expect(dialableHost('  ', '127.0.0.1'), '127.0.0.1');
      expect(dialableHost('0.0.0.0', '127.0.0.1'), '127.0.0.1');
      expect(dialableHost('::', '127.0.0.1'), '127.0.0.1');
    });
  });

  group('classifyPairingClaimError', () {
    test('a wrong code is a rejected pairing, not a revoked device', () {
      final error = classifyPairingClaimError(
        GrpcError.unauthenticated('invalid pairing code'),
        pinMismatch: false,
      );
      expect(error.failure, CompanionFailure.rejected);
      expect(error.message, contains('code'));
    });

    test('an expired code is a rejected pairing', () {
      final error = classifyPairingClaimError(
        GrpcError.deadlineExceeded('pairing code expired'),
        pinMismatch: false,
      );
      expect(error.failure, CompanionFailure.rejected);
      expect(error.message, contains('expired'));
    });

    test('exhausted attempts are explained without a server detail', () {
      final error = classifyPairingClaimError(
        GrpcError.resourceExhausted('too many pairing attempts'),
        pinMismatch: false,
      );
      expect(error.failure, CompanionFailure.rejected);
      expect(error.message, contains('attempts'));
    });

    test('a pin mismatch still wins over the server code', () {
      final error = classifyPairingClaimError(
        const SocketException('handshake failed'),
        pinMismatch: true,
      );
      expect(error.failure, CompanionFailure.pinMismatch);
    });

    test('unrelated RPC failures keep the normal classifier', () {
      final error = classifyPairingClaimError(
        GrpcError.unavailable('down'),
        pinMismatch: false,
      );
      expect(error.failure, CompanionFailure.unavailable);
    });
  });
}
