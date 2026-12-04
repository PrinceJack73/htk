import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/share/team_bundle.dart';

ApiCollection _collection() => ApiCollection(
  id: 'col_pay',
  name: 'Payments API',
  variables: [ApiKeyValue(key: 'baseUrl', value: 'https://api.test')],
  items: [
    ApiRequest(
      id: 'req_create',
      name: 'Create payment',
      spec: ApiRequestSpec(
        method: 'POST',
        url: 'https://api.test/v1/payments',
        body: ApiBody(mode: ApiBodyMode.json, text: '{"amount":100}'),
        settings: ApiSettings(timeoutMs: 1234),
      ),
      variables: [
        ApiVariable(key: 'requestToken', value: 'request-secret', secret: true),
      ],
      auth: ApiAuth(type: ApiAuthType.bearer, token: 'auth-header-value'),
      comments: [
        ApiComment(
          id: 'cmt_retry',
          author: 'Ada',
          text: 'Please use an idempotency key.',
          createdAt: DateTime.utc(2026, 12, 1, 12),
        ),
      ],
    ),
  ],
);

Future<String> _envelope({String passphrase = 'correct horse battery staple'}) {
  return createTeamBundleEnvelope(
    collections: [_collection()],
    appVersion: '0.10.9',
    passphrase: passphrase,
    createdAt: DateTime.utc(2026, 12, 4, 10),
  );
}

Map<String, dynamic> _envelopeMap(String envelope) =>
    jsonDecode(envelope) as Map<String, dynamic>;

String _rebuild(Map<String, dynamic> envelope) => jsonEncode(envelope);

void main() {
  group('team bundle crypto', () {
    test('round-trips collections, comments and settings', () async {
      final envelope = await _envelope();
      final payload = await decryptTeamBundleEnvelope(
        envelope,
        passphrase: 'correct horse battery staple',
      );

      expect(payload.version, 1);
      expect(payload.appVersion, '0.10.9');
      expect(payload.createdAt, DateTime.utc(2026, 12, 4, 10));
      expect(payload.collectionNames, ['Payments API']);

      final collection = ApiCollection.fromJson(payload.collections.single);
      expect(collection.name, 'Payments API');
      expect(collection.requests.single.name, 'Create payment');
      expect(collection.requests.single.spec.method, 'POST');
      expect(collection.requests.single.spec.body.text, '{"amount":100}');
      expect(collection.requests.single.spec.settings.timeoutMs, 1234);
      expect(collection.requests.single.comments.single.author, 'Ada');
      expect(
        collection.requests.single.comments.single.text,
        'Please use an idempotency key.',
      );
      expect(
        collection.requests.single.comments.single.createdAt.toUtc(),
        DateTime.utc(2026, 12, 1, 12),
      );

      // Secret-flagged variables stay empty, matching normal collection storage.
      expect(collection.variables.first.value, 'https://api.test');
      expect(collection.requests.single.variables.single.value, isEmpty);
    });

    test('envelope has only kdf/crypto fields and no plaintext', () async {
      final envelope = await _envelope();
      final map = _envelopeMap(envelope);

      expect(map.keys.toSet(), {
        'format',
        'version',
        'kdf',
        'iterations',
        'salt',
        'cipher',
        'nonce',
        'ciphertext',
        'mac',
      });
      expect(map['format'], teamBundleEnvelopeFormatId);
      expect(map['version'], 1);
      expect(map['kdf'], teamBundleKdfAlgorithm);
      expect(map['iterations'], teamBundleKdfIterations);
      expect(map['cipher'], teamBundleCipherAlgorithm);

      for (final plaintext in [
        'Payments API',
        'Create payment',
        'Please use an idempotency key.',
        'collection-secret-value',
        'request-secret',
        'https://api.test',
        '{"amount":100}',
      ]) {
        expect(
          envelope,
          isNot(contains(plaintext)),
          reason: 'envelope leaked "$plaintext"',
        );
      }
    });

    test('uses a fresh salt and nonce for every export', () async {
      final first = _envelopeMap(await _envelope());
      final second = _envelopeMap(await _envelope());

      expect(first['salt'], isNot(second['salt']));
      expect(first['nonce'], isNot(second['nonce']));
      expect(first['ciphertext'], isNot(second['ciphertext']));
    });

    test('wrong passphrase is a clear TeamBundleException', () async {
      final envelope = await _envelope();
      await expectLater(
        decryptTeamBundleEnvelope(envelope, passphrase: 'wrong'),
        throwsA(
          isA<TeamBundleException>().having(
            (error) => error.message,
            'message',
            contains('passphrase'),
          ),
        ),
      );
    });

    test('tampered ciphertext and MAC are rejected', () async {
      final envelope = await _envelope();
      final map = _envelopeMap(envelope);

      final cipherText = base64Decode(map['ciphertext'] as String);
      cipherText[0] ^= 0x01;
      map['ciphertext'] = base64Encode(cipherText);
      await expectLater(
        decryptTeamBundleEnvelope(
          _rebuild(map),
          passphrase: 'correct horse battery staple',
        ),
        throwsA(
          isA<TeamBundleException>().having(
            (error) => error.message,
            'message',
            contains('not modified'),
          ),
        ),
      );

      final second = _envelopeMap(envelope);
      final mac = base64Decode(second['mac'] as String);
      mac[0] ^= 0x01;
      second['mac'] = base64Encode(mac);
      await expectLater(
        decryptTeamBundleEnvelope(
          _rebuild(second),
          passphrase: 'correct horse battery staple',
        ),
        throwsA(isA<TeamBundleException>()),
      );
    });

    test('rejects invalid and unsupported envelopes', () async {
      Future<void> expectMessage(String envelope, String message) async {
        await expectLater(
          decryptTeamBundleEnvelope(
            envelope,
            passphrase: 'correct horse battery staple',
          ),
          throwsA(
            isA<TeamBundleException>().having(
              (error) => error.message,
              'message',
              contains(message),
            ),
          ),
        );
      }

      await expectMessage('', 'Paste a team bundle');
      await expectMessage('not json', 'not JSON');
      await expectMessage('[]', 'JSON object');
      await expectMessage(
        jsonEncode({'format': 'something.else', 'version': 1}),
        'not an HTK',
      );

      final map = _envelopeMap(await _envelope());
      map['version'] = 999;
      await expectMessage(_rebuild(map), 'unsupported envelope version 999');

      final badSalt = _envelopeMap(await _envelope());
      badSalt['salt'] = 'not-base64';
      await expectMessage(_rebuild(badSalt), 'invalid salt');

      final badMac = _envelopeMap(await _envelope());
      badMac['mac'] = base64Encode([1, 2, 3]);
      await expectMessage(_rebuild(badMac), 'authentication code');
    });

    test('rejects empty passphrases and empty bundles', () async {
      await expectLater(
        encryptTeamBundlePayload(
          TeamBundlePayload.fromCollections([
            _collection(),
          ], appVersion: '0.10.9'),
          passphrase: '',
        ),
        throwsA(
          isA<TeamBundleException>().having(
            (error) => error.message,
            'message',
            contains('passphrase'),
          ),
        ),
      );

      expect(
        () => TeamBundlePayload.fromCollections(
          const <ApiCollection>[],
          appVersion: '0.10.9',
        ),
        throwsA(
          isA<TeamBundleException>().having(
            (error) => error.message,
            'message',
            contains('no collections'),
          ),
        ),
      );

      await expectLater(
        decryptTeamBundleEnvelope(await _envelope(), passphrase: ''),
        throwsA(isA<TeamBundleException>()),
      );
    });

    test('rejects unsupported payload versions before decryption', () {
      expect(
        () => TeamBundlePayload.fromJson({
          'format': teamBundleFormatId,
          'version': 2,
          'created_at': DateTime.utc(2026).toIso8601String(),
          'app_version': '0.10.9',
          'collections': [
            {'name': 'x'},
          ],
        }),
        throwsA(
          isA<TeamBundleException>().having(
            (error) => error.message,
            'message',
            contains('unsupported payload version 2'),
          ),
        ),
      );
    });
  });
}
