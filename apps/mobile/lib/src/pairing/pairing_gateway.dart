import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:grpc/grpc.dart';

import '../connection/errors.dart';
import '../connection/pinned_channel.dart';
import '../pairing/fingerprint.dart';
import '../pairing/pairing_link.dart';
import '../proto/htk.pb.dart' as proto;
import '../proto/htk.pbgrpc.dart' as rpc;
import '../model/stored_companion.dart';

/// Claims a pairing offer over pinned TLS and returns the stored credential
/// bundle. The implementation is faked in tests.
abstract class PairingGateway {
  Future<StoredCompanion> claim(
    PairingTarget target, {
    required String deviceName,
    required String deviceKey,
  });

  Future<void> close();
}

typedef PairingGatewayFactory = PairingGateway Function(PairingTarget);

PairingGateway defaultPairingGatewayFactory(PairingTarget target) =>
    PinnedPairingGateway(target);

class PinnedPairingGateway implements PairingGateway {
  PinnedPairingGateway(this.target)
    : _pin = PinnedTls(
        host: target.host,
        port: target.port,
        fingerprint: target.fingerprint,
        certificatePem: '',
      ) {
    _channel = _pin.open();
    _stub = rpc.PairingServiceClient(_channel);
  }

  final PairingTarget target;
  final PinnedTls _pin;
  late final ClientChannel _channel;
  late final rpc.PairingServiceClient _stub;

  @override
  Future<StoredCompanion> claim(
    PairingTarget target, {
    required String deviceName,
    required String deviceKey,
  }) async {
    try {
      final result = await _stub.claimPairing(
        proto.ClaimPairingRequest(
          pairingId: target.pairingId,
          code: target.code,
          devicePublicKey: deviceKey,
        ),
        options: CallOptions(timeout: const Duration(seconds: 25)),
      );

      final returnedFingerprint = result.hostCertificateFingerprint.isEmpty
          ? ''
          : Fingerprint.hex(result.hostCertificateFingerprint);
      if (returnedFingerprint.isNotEmpty &&
          !Fingerprint.constantTimeEquals(
            returnedFingerprint,
            target.fingerprint,
          )) {
        throw const CompanionException(
          CompanionFailure.pinMismatch,
          'The desktop returned a different certificate fingerprint. '
          'Pairing was refused.',
        );
      }

      final resultPem = hostCertificatePem(result.hostCertificate);
      final certificatePem = resultPem.isNotEmpty
          ? resultPem
          : (_pin.observedPem ?? '');
      final certError = verifyReturnedCertificate(
        certificatePem,
        target.fingerprint,
      );
      if (certError != null) throw certError;
      if (certificatePem.isEmpty) {
        throw const CompanionException(
          CompanionFailure.protocol,
          'The desktop did not provide its certificate. Pairing was refused.',
        );
      }
      if (result.accessToken.isEmpty) {
        throw const CompanionException(
          CompanionFailure.protocol,
          'The desktop did not issue an access token. Pairing was refused.',
        );
      }

      final host = dialableHost(result.host, target.host);
      final port = result.port == 0 ? target.port : result.port;
      return StoredCompanion(
        host: host,
        port: port,
        fingerprint: target.fingerprint,
        certificatePem: certificatePem,
        token: result.accessToken,
        deviceId: result.deviceId,
        deviceName: deviceName,
        pairedAt: DateTime.now().toUtc(),
      );
    } on Object catch (error) {
      throw classifyPairingClaimError(
        error,
        pinMismatch: _pin.sawMismatch,
      );
    }
  }

  @override
  Future<void> close() async {
    await _channel.shutdown();
  }
}

/// Decodes the `host_certificate` bytes from a pairing response.
///
/// Older daemons send PEM text, the current daemon sends the leaf DER bytes.
/// Both are accepted; an empty or unrecognisable value yields an empty string
/// so the caller can fall back to the certificate observed during the
/// handshake.
String hostCertificatePem(List<int> bytes) {
  if (bytes.isEmpty) return '';
  final text = utf8.decode(bytes, allowMalformed: true);
  if (text.contains('-----BEGIN CERTIFICATE-----')) return text;
  try {
    return Fingerprint.derToPem(bytes);
  } on Object {
    return '';
  }
}

/// Host to store after a claim: the desktop's advertised address when it is
/// dialable, otherwise the host the phone was already talking to.
String dialableHost(String advertised, String fallback) {
  final value = advertised.trim();
  if (value.isEmpty) return fallback;
  if (value == '0.0.0.0' || value == '::' || value == '[::]') return fallback;
  return value;
}

/// Classifies a failed [PairingService.ClaimPairing] call.
///
/// During pairing, UNAUTHENTICATED and DEADLINE_EXCEEDED mean "wrong code" and
/// "expired code" from the desktop, not a revoked device token. Mapping them to
/// [CompanionFailure.rejected] keeps the pair screen actionable.
CompanionException classifyPairingClaimError(
  Object error, {
  required bool pinMismatch,
}) {
  if (error is GrpcError) {
    if (error.code == StatusCode.unauthenticated) {
      return CompanionException(
        CompanionFailure.rejected,
        'The pairing code is incorrect or has expired. Start a new pairing on '
        'the desktop and try again.',
        cause: error,
      );
    }
    if (error.code == StatusCode.deadlineExceeded) {
      return CompanionException(
        CompanionFailure.rejected,
        'The pairing code has expired. Start a new pairing on the desktop.',
        cause: error,
      );
    }
    if (error.code == StatusCode.resourceExhausted) {
      return CompanionException(
        CompanionFailure.rejected,
        'Too many incorrect attempts. Start a new pairing on the desktop.',
        cause: error,
      );
    }
  }
  return classifyError(error, pinMismatch: pinMismatch);
}

/// A random 256-bit enrollment key. The daemon's pairing contract accepts an
/// opaque string; v1 has no server-side key challenge yet.
String generateDeviceKey([Random? random]) {
  final source = random ?? Random.secure();
  final bytes = List<int>.generate(32, (_) => source.nextInt(256));
  return base64UrlEncode(bytes);
}

/// The default device name shown in the desktop's paired-device list.
String defaultDeviceName() {
  if (Platform.isIOS) return 'iPhone';
  if (Platform.isAndroid) return 'Android device';
  return 'Companion';
}
