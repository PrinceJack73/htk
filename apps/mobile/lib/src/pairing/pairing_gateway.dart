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
import '../storage/companion_store.dart';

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

      final resultPem = result.hostCertificate.isEmpty
          ? ''
          : utf8.decode(result.hostCertificate, allowMalformed: false);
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

      final host = result.host.isEmpty ? target.host : result.host;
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
      throw classifyError(error, pinMismatch: _pin.sawMismatch);
    }
  }

  @override
  Future<void> close() async {
    await _channel.shutdown();
  }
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
