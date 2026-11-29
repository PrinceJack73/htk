import 'dart:convert';
import 'dart:io';

import 'package:grpc/grpc.dart';

import '../pairing/fingerprint.dart';
import 'errors.dart';

/// A self-signed certificate that is never a real desktop certificate.
///
/// grpc-dart has no API to inject a `SecurityContext`, so the only way to force
/// every handshake through [ChannelCredentials.onBadCertificate] is to trust a
/// certificate that the desktop cannot present. The callback then accepts only
/// a leaf whose SHA-256 equals the pinned fingerprint. Used during the first
/// pairing claim, when no certificate PEM is known yet.
const _pinOnlySentinelPem = '''
-----BEGIN CERTIFICATE-----
MIIDEjCCAfqgAwIBAgIULRRQtxUca8xinJrgGdKuxUddlocwDQYJKoZIhvcNAQEL
BQAwKDEmMCQGA1UEAwwdaHRrLXBpbi1vbmx5LXNlbnRpbmVsLmludmFsaWQwIBcN
MjYxMTI5MjAwMTQwWhgPMjEyNjExMDUyMDAxNDBaMCgxJjAkBgNVBAMMHWh0ay1w
aW4tb25seS1zZW50aW5lbC5pbnZhbGlkMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A
MIIBCgKCAQEA77ri9bMBRLksUkQ3nrt8PP2EYMIPCEokkgSzntEixC+nhy9CvfdP
++GWUG4qg68pWimGkUF6KzEPrAlxEh8k02ZBdVMKnNs0mAUZq6p2eN1n2Ste6GUT
khTS9x4M0p8bXI0EZ5D+NHaXND01qTtjou/uT6nwduhQaTI8ViArkG4s8gRGMz9N
Iu7Mu0hIBvaPRO8uKjAGQdfIeKF21Y7ghCZtXtIKC6NicJ5EL/F+Intb3LHgpF1j
Rc6Kz4JokKCOLrS1R3oUt4i7h5GL2xgMbX2CBtWwHsFUk8n5gEsJLxJpC8faesGA
SeEwN3l7G/flHQl4MgBD5yyBdS0fHjZviwIDAQABozIwMDAdBgNVHQ4EFgQUApMY
k2uy3mfl+3xvk6o4X1Bx2NYwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsF
AAOCAQEARqi0c0yqkxuIRWHjIfbO55TmqXursCHlwqoDjNpPA01m4QYPB4yOZ89v
Yx8U/WabQdzFsE8+S58MhWzP4x24ozGiS3VdWCobwHgJC0LRyeK5TN1fJLlNFdYW
UqICZFg2CoYTkxb4ctiNHohfI2Y2//qo7if1H7CKa212qU/xOjwWsgG2X+fYAN3I
lPZXv0LPtWClbpJt4lrZhZ93RE9/T6FA20Dds9X5btuy1notKJPyBe0BCVTpkvXM
2Ru83Sa+53zgZLjU/KOF72GDdJel0D/tyfq4YW/9Tk1mSpkL3Ci2yY4ay+ImB+9E
L+FLyf8g+hOOcbUUWdGe/iJMLuuzYg==
-----END CERTIFICATE-----
''';

/// TLS credentials that trust only the certificate pinned by [fingerprint].
///
/// When a PEM is stored, the platform trust store is bypassed and only that
/// certificate is trusted. When it is not (first claim), the sentinel above
/// forces the bad-certificate callback for every connection. In both cases the
/// callback re-checks the SHA-256 of the presented DER bytes and rejects a
/// mismatch; there is no "allow anyway" path.
class PinnedTls {
  PinnedTls({
    required this.host,
    required this.port,
    required this.fingerprint,
    required this.certificatePem,
  }) {
    if (!Fingerprint.isValid(fingerprint)) {
      throw const CompanionException(
        CompanionFailure.pinMismatch,
        'The pairing fingerprint is not a SHA-256 certificate hash.',
      );
    }
    if (certificatePem.trim().isNotEmpty &&
        !Fingerprint.matchesPem(certificatePem, fingerprint)) {
      throw const CompanionException(
        CompanionFailure.pinMismatch,
        'The stored certificate does not match its pinned fingerprint. '
        'Pair with the desktop again.',
      );
    }
  }

  final String host;
  final int port;
  final String fingerprint;
  final String certificatePem;

  X509Certificate? observedCertificate;
  bool _rejected = false;

  bool get sawMismatch =>
      _rejected ||
      (observedCertificate != null &&
          !Fingerprint.matches(observedCertificate!.der, fingerprint));

  /// The leaf certificate observed during the handshake, as PEM.
  String? get observedPem => observedCertificate?.pem;

  bool _validate(X509Certificate certificate, String authority) {
    observedCertificate = certificate;
    final accepted = Fingerprint.matches(certificate.der, fingerprint);
    if (!accepted) _rejected = true;
    return accepted;
  }

  ChannelCredentials credentials() {
    final pem = certificatePem.trim().isEmpty
        ? _pinOnlySentinelPem
        : certificatePem;
    return ChannelCredentials.secure(
      certificates: utf8.encode(pem),
      onBadCertificate: _validate,
    );
  }

  ChannelOptions channelOptions() => ChannelOptions(
    credentials: credentials(),
    connectTimeout: const Duration(seconds: 10),
    idleTimeout: const Duration(minutes: 5),
    connectionTimeout: const Duration(minutes: 10),
    userAgent: 'htk-companion/0.1.0',
  );

  ClientChannel open() =>
      ClientChannel(host, port: port, options: channelOptions());
}

/// Verifies a PEM certificate returned by the desktop against the pin.
CompanionException? verifyReturnedCertificate(
  String pem,
  String fingerprint,
) {
  if (pem.trim().isEmpty) return null;
  if (Fingerprint.matchesPem(pem, fingerprint)) return null;
  return const CompanionException(
    CompanionFailure.pinMismatch,
    'The desktop returned a certificate that does not match the pairing '
    'fingerprint. Pairing was refused.',
  );
}
