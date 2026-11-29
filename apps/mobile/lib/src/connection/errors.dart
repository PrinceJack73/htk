import 'dart:async';
import 'dart:io';

import 'package:grpc/grpc.dart';

import '../pairing/fingerprint.dart';

enum CompanionFailure {
  /// The desktop rejected the bearer token (revoked device / stale pairing).
  unauthorized,

  /// Network/TLS-level failure, or the desktop did not answer.
  unavailable,

  /// The desktop answered but refused the request (bad/expired pairing code,
  /// invalid arguments, missing session).
  rejected,

  /// The leaf certificate did not match the pinned fingerprint.
  pinMismatch,

  /// TLS failed for a reason other than the pin.
  tls,

  /// Unexpected protocol/RPC shape.
  protocol,

  unknown,
}

/// Every client failure surfaced to the UI.
class CompanionException implements Exception {
  const CompanionException(this.failure, this.message, {this.cause});

  final CompanionFailure failure;
  final String message;
  final Object? cause;

  bool get isUnauthorized => failure == CompanionFailure.unauthorized;
  bool get isUnavailable => failure == CompanionFailure.unavailable;
  bool get isPinMismatch => failure == CompanionFailure.pinMismatch;

  @override
  String toString() => message;
}

/// Classifies a transport/RPC error without ever echoing a token.
CompanionException classifyError(Object error, {bool pinMismatch = false}) {
  if (error is CompanionException) return error;
  if (pinMismatch) {
    return CompanionException(
      CompanionFailure.pinMismatch,
      'The desktop certificate does not match the pinned fingerprint. '
      'Check the pairing link, then pair again.',
      cause: error,
    );
  }
  if (error is GrpcError) {
    final serverMessage = error.message?.trim();
    final detail = (serverMessage == null || serverMessage.isEmpty)
        ? null
        : serverMessage;
    switch (error.code) {
      case StatusCode.unauthenticated:
        return CompanionException(
          CompanionFailure.unauthorized,
          'This device is no longer authorized. Pair with the desktop again.',
          cause: error,
        );
      case StatusCode.unavailable:
        return CompanionException(
          CompanionFailure.unavailable,
          'Cannot reach the desktop. Check that remote access is enabled and '
          'both devices are online.',
          cause: error,
        );
      case StatusCode.deadlineExceeded:
        return CompanionException(
          CompanionFailure.unavailable,
          'The desktop did not respond in time.',
          cause: error,
        );
      case StatusCode.permissionDenied:
      case StatusCode.invalidArgument:
      case StatusCode.failedPrecondition:
      case StatusCode.notFound:
      case StatusCode.alreadyExists:
      case StatusCode.aborted:
      case StatusCode.resourceExhausted:
        return CompanionException(
          CompanionFailure.rejected,
          detail ?? 'The desktop rejected the request.',
          cause: error,
        );
      case StatusCode.unimplemented:
        return CompanionException(
          CompanionFailure.protocol,
          'The desktop does not support this companion feature. Update HTK '
          'on the desktop.',
          cause: error,
        );
      default:
        return CompanionException(
          CompanionFailure.unknown,
          detail ?? 'The desktop returned an unexpected error.',
          cause: error,
        );
    }
  }
  if (error is HandshakeException || error is TlsException) {
    return CompanionException(
      CompanionFailure.tls,
      'Secure connection failed. The desktop certificate could not be '
      'verified against the pinned fingerprint.',
      cause: error,
    );
  }
  if (error is SocketException) {
    return CompanionException(
      CompanionFailure.unavailable,
      'Cannot reach the desktop. Check the address and that remote access is '
      'enabled.',
      cause: error,
    );
  }
  if (error is TimeoutException) {
    return CompanionException(
      CompanionFailure.unavailable,
      'The connection timed out.',
      cause: error,
    );
  }
  if (error is FormatException || error is StateError) {
    return CompanionException(
      CompanionFailure.protocol,
      'Unexpected data from the desktop.',
      cause: error,
    );
  }
  return CompanionException(
    CompanionFailure.unknown,
    'Something went wrong while talking to the desktop.',
    cause: error,
  );
}

/// True when the fingerprint in [certificatePem] matches [fingerprint].
bool pemMatchesFingerprint(String certificatePem, String fingerprint) {
  if (certificatePem.trim().isEmpty) return false;
  return Fingerprint.matchesPem(certificatePem, fingerprint);
}
