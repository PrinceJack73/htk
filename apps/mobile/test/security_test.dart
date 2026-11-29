import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:grpc/grpc.dart';
import 'package:htk_companion/src/connection/backoff.dart';
import 'package:htk_companion/src/connection/companion_client.dart';
import 'package:htk_companion/src/connection/errors.dart';
import 'package:htk_companion/src/pairing/fingerprint.dart';
import 'package:htk_companion/src/storage/companion_store.dart';
import 'package:htk_companion/src/util/body_render.dart';

import 'support/fakes.dart';

void main() {
  group('SecureCompanionStore', () {
    test('saves metadata and token in separate keystore entries', () async {
      final keys = MemoryKeyValueStore();
      final store = SecureCompanionStore(keyValues: keys);
      final companion = testCompanion(token: 'tok-secret');

      await store.save(companion);

      expect(keys.values[SecureCompanionStore.tokenKey], 'tok-secret');
      final metadata = keys.values[SecureCompanionStore.metadataKey]!;
      expect(metadata.contains('tok-secret'), isFalse);
      final decoded = jsonDecode(metadata) as Map<String, dynamic>;
      expect(decoded['host'], companion.host);
      expect(decoded['fingerprint'], companion.fingerprint);
      expect(decoded['deviceId'], companion.deviceId);

      final loaded = await store.load();
      expect(loaded, isNotNull);
      expect(loaded!.token, 'tok-secret');
      expect(loaded.certificatePem, companion.certificatePem);
      expect(loaded.pairedAt, companion.pairedAt);
    });

    test('clear removes both entries', () async {
      final keys = MemoryKeyValueStore();
      final store = SecureCompanionStore(keyValues: keys);
      await store.save(testCompanion());
      await store.clear();
      expect(keys.values, isEmpty);
      expect(await store.load(), isNull);
    });

    test('returns null for absent or malformed metadata', () async {
      final keys = MemoryKeyValueStore();
      final store = SecureCompanionStore(keyValues: keys);
      expect(await store.load(), isNull);
      await keys.write(SecureCompanionStore.tokenKey, 'token');
      await keys.write(SecureCompanionStore.metadataKey, '{bad json');
      expect(await store.load(), isNull);
    });

    test('refuses to persist an empty token', () async {
      final store = SecureCompanionStore(keyValues: MemoryKeyValueStore());
      expect(
        () => store.save(testCompanion(token: '')),
        throwsArgumentError,
      );
    });
  });

  group('MemoryCompanionStore', () {
    test('tracks save and clear calls', () async {
      final store = MemoryCompanionStore(testCompanion());
      expect((await store.load())!.deviceId, 'device-1');
      await store.save(testCompanion(token: 'next'));
      expect(store.saves, 1);
      await store.clear();
      expect(store.clears, 1);
      expect(await store.load(), isNull);
    });
  });

  group('BackoffPolicy', () {
    test('doubles from one second and caps at thirty', () {
      final policy = BackoffPolicy();
      expect(
        [for (var i = 0; i < 7; i++) policy.next()],
        const [
          Duration(seconds: 1),
          Duration(seconds: 2),
          Duration(seconds: 4),
          Duration(seconds: 8),
          Duration(seconds: 16),
          Duration(seconds: 30),
          Duration(seconds: 30),
        ],
      );
      expect(policy.attempt, 7);
      policy.reset();
      expect(policy.attempt, 0);
      expect(policy.next(), const Duration(seconds: 1));
    });

    test('honours a custom initial/max and exposes delayFor', () {
      final policy = BackoffPolicy(
        initial: const Duration(milliseconds: 250),
        max: const Duration(seconds: 1),
      );
      expect(policy.delayFor(0), const Duration(milliseconds: 250));
      expect(policy.delayFor(1), const Duration(milliseconds: 500));
      expect(policy.delayFor(2), const Duration(seconds: 1));
      expect(policy.delayFor(9), const Duration(seconds: 1));
    });
  });

  group('client auth metadata', () {
    test('always sends a bearer token and nothing else', () {
      final metadata = GrpcCompanionClient.authMetadata('abc123');
      expect(metadata, {'authorization': 'Bearer abc123'});
      expect(metadata.length, 1);
    });
  });

  group('failure classification', () {
    test('unauthenticated means the device was revoked', () {
      final failure = classifyError(GrpcError.unauthenticated('revoked'));
      expect(failure.failure, CompanionFailure.unauthorized);
      expect(failure.message, contains('no longer authorized'));
    });

    test('unavailable and deadline errors are retryable', () {
      expect(
        classifyError(GrpcError.unavailable()).failure,
        CompanionFailure.unavailable,
      );
      expect(
        classifyError(GrpcError.deadlineExceeded()).failure,
        CompanionFailure.unavailable,
      );
    });

    test('rejected pairing codes keep the server message', () {
      final failure = classifyError(
        GrpcError.failedPrecondition('Pairing code expired'),
      );
      expect(failure.failure, CompanionFailure.rejected);
      expect(failure.message, 'Pairing code expired');
    });

    test('a pin mismatch takes priority over the transport error', () {
      final failure = classifyError(
        GrpcError.unavailable(),
        pinMismatch: true,
      );
      expect(failure.failure, CompanionFailure.pinMismatch);
      expect(failure.message, contains('pinned fingerprint'));
    });

    test('handshake failures are reported as TLS failures', () {
      expect(
        classifyError(HandshakeException('bad cert')).failure,
        CompanionFailure.tls,
      );
    });
  });

  group('renderBody', () {
    test('pretty-prints JSON detected by content type', () {
      final rendered = renderBody(
        utf8.encode('{"a":1}'),
        contentType: 'application/json; charset=utf-8',
      );
      expect(rendered.mode, BodyRenderMode.pretty);
      expect(rendered.text, contains('"a": 1'));
      expect(rendered.binary, isFalse);
    });

    test('pretty-prints JSON detected by shape', () {
      final rendered = renderBody(utf8.encode('  [1,2]'));
      expect(rendered.mode, BodyRenderMode.pretty);
      expect(rendered.text, contains('1'));
    });

    test('renders UTF-8 text', () {
      final rendered = renderBody(utf8.encode('hello world'));
      expect(rendered.mode, BodyRenderMode.raw);
      expect(rendered.text, 'hello world');
    });

    test('falls back to hex for binary bodies', () {
      final rendered = renderBody(Uint8List.fromList([0, 1, 2, 3, 255]));
      expect(rendered.mode, BodyRenderMode.hex);
      expect(rendered.binary, isTrue);
      expect(rendered.text, contains('00000000'));
      expect(rendered.text, contains('00 01 02 03 ff'));
    });

    test('keeps invalid JSON as text instead of failing', () {
      final rendered = renderBody(
        utf8.encode('{not json'),
        contentType: 'application/json',
      );
      expect(rendered.mode, BodyRenderMode.raw);
      expect(rendered.text, '{not json');
    });

    test('reports truncation against the stored size', () {
      final rendered = renderBody(
        utf8.encode('abc'),
        totalSize: 4096,
      );
      expect(rendered.truncated, isTrue);
      expect(rendered.note, contains('larger'));
    });

    test('returns empty for no bytes', () {
      expect(renderBody(bytes(0)).isEmpty, isTrue);
    });
  });

  group('pemMatchesFingerprint', () {
    test('accepts a matching PEM and rejects a mismatch/empty value', () {
      final der = [9, 8, 7];
      final pem = Fingerprint.derToPem(der);
      final fp = Fingerprint.ofBytes(der);
      expect(pemMatchesFingerprint(pem, fp), isTrue);
      expect(pemMatchesFingerprint(pem, '0000000000000000000000000000000000000000000000000000000000000000'), isFalse);
      expect(pemMatchesFingerprint('', fp), isFalse);
    });
  });
}

Uint8List bytes(int length) => Uint8List(length);
