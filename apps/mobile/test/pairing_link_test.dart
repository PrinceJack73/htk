import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/pairing/fingerprint.dart';
import 'package:htk_companion/src/pairing/pairing_link.dart';

const _shaAbc =
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const _zeros =
    '0000000000000000000000000000000000000000000000000000000000000000';

void main() {
  group('PairingTarget.parseLink', () {
    test('parses a complete htk pairing link', () {
      final target = PairingTarget.parseLink(
        'htk://pair?host=192.168.1.5&port=8091&id=p%2F1&code=12%2034'
        '&fp=BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23'
        ':B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD',
      );
      expect(target.host, '192.168.1.5');
      expect(target.port, 8091);
      expect(target.pairingId, 'p/1');
      expect(target.code, '12 34');
      expect(target.fingerprint, _shaAbc);
      expect(target.authority, '192.168.1.5:8091');
    });

    test('accepts a bracketed IPv6 host and extra query fields', () {
      final target = PairingTarget.parseLink(
        'htk://pair?host=%5Bfd00::5%5D&port=9000&id=id&code=code'
        '&fp=$_shaAbc&utm=x',
      );
      expect(target.host, 'fd00::5');
      expect(target.authority, '[fd00::5]:9000');
    });

    test('rejects a non-htk scheme', () {
      expect(
        () => PairingTarget.parseLink(
          'https://pair?host=a&port=1&id=i&code=c&fp=$_shaAbc',
        ),
        throwsA(
          isA<PairingException>().having(
            (error) => error.message,
            'message',
            contains('htk://pair'),
          ),
        ),
      );
    });

    test('rejects a link with missing fields and names them', () {
      expect(
        () => PairingTarget.parseLink('htk://pair?host=a'),
        throwsA(
          isA<PairingException>().having(
            (error) => error.message,
            'message',
            contains('port, id, code, fp'),
          ),
        ),
      );
    });

    test('rejects an empty link', () {
      expect(
        () => PairingTarget.parseLink('   '),
        throwsA(isA<PairingException>()),
      );
    });

    test('rejects an invalid port', () {
      expect(
        () => PairingTarget.parseLink(
          'htk://pair?host=a&port=70000&id=i&code=c&fp=$_shaAbc',
        ),
        throwsA(
          isA<PairingException>().having(
            (error) => error.field,
            'field',
            'port',
          ),
        ),
      );
    });

    test('rejects an invalid fingerprint', () {
      expect(
        () => PairingTarget.parseLink(
          'htk://pair?host=a&port=1&id=i&code=c&fp=not-a-fingerprint',
        ),
        throwsA(
          isA<PairingException>().having(
            (error) => error.field,
            'field',
            'fingerprint',
          ),
        ),
      );
    });

    test('accepts a sha256: prefix on the fingerprint', () {
      final target = PairingTarget.fromFields(
        host: 'desktop.local',
        port: '8091',
        pairingId: 'id',
        code: 'code',
        fingerprint: 'sha256:$_shaAbc',
      );
      expect(target.fingerprint, _shaAbc);
    });
  });

  group('PairingTarget.fromFields', () {
    test('validates each manual field', () {
      expect(
        () => PairingTarget.fromFields(
          host: ' ',
          port: '8091',
          pairingId: 'id',
          code: 'code',
          fingerprint: _shaAbc,
        ),
        throwsA(
          isA<PairingException>().having(
            (error) => error.field,
            'field',
            'host',
          ),
        ),
      );
      expect(
        () => PairingTarget.fromFields(
          host: 'a',
          port: 'x',
          pairingId: 'id',
          code: 'code',
          fingerprint: _shaAbc,
        ),
        throwsA(
          isA<PairingException>().having(
            (error) => error.field,
            'field',
            'port',
          ),
        ),
      );
      expect(
        () => PairingTarget.fromFields(
          host: 'a',
          port: '8091',
          pairingId: '',
          code: 'code',
          fingerprint: _shaAbc,
        ),
        throwsA(
          isA<PairingException>().having((error) => error.field, 'field', 'id'),
        ),
      );
      expect(
        () => PairingTarget.fromFields(
          host: 'a',
          port: '8091',
          pairingId: 'id',
          code: '',
          fingerprint: _shaAbc,
        ),
        throwsA(
          isA<PairingException>().having(
            (error) => error.field,
            'field',
            'code',
          ),
        ),
      );
    });

    test('rejects hosts with separators or spaces', () {
      expect(
        () => PairingTarget.fromFields(
          host: 'http://desktop',
          port: '8091',
          pairingId: 'id',
          code: 'code',
          fingerprint: _shaAbc,
        ),
        throwsA(isA<PairingException>()),
      );
    });
  });

  group('Fingerprint', () {
    test('normalises separators, case and a sha256 prefix', () {
      expect(
        Fingerprint.normalize(
          'SHA256:BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:'
          'B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD',
        ),
        _shaAbc,
      );
      expect(Fingerprint.normalize(_shaAbc.toUpperCase()), _shaAbc);
    });

    test('computes the SHA-256 of DER bytes', () {
      expect(Fingerprint.ofBytes([97, 98, 99]), _shaAbc);
      expect(Fingerprint.matches([97, 98, 99], _shaAbc), isTrue);
      expect(Fingerprint.matches([97, 98, 99], _shaAbc.toUpperCase()), isTrue);
    });

    test('rejects a mismatched, malformed or empty fingerprint', () {
      expect(Fingerprint.matches([97, 98, 99], _zeros), isFalse);
      expect(Fingerprint.matches([97, 98, 99], 'abc'), isFalse);
      expect(Fingerprint.matches([97, 98, 99], ''), isFalse);
    });

    test('round-trips a PEM block and verifies it', () {
      final der = [1, 2, 3, 4, 5, 250, 251, 252];
      final pem = Fingerprint.derToPem(der);
      expect(Fingerprint.pemToDer(pem), der);
      expect(Fingerprint.matchesPem(pem, Fingerprint.ofBytes(der)), isTrue);
      expect(Fingerprint.matchesPem(pem, _zeros), isFalse);
    });

    test('formats grouped uppercase display form', () {
      expect(Fingerprint.format(_shaAbc).substring(0, 11), 'BA:78:16:BF');
    });

    test('rejects malformed PEM', () {
      expect(() => Fingerprint.pemToDer('not pem'), throwsFormatException);
    });
  });
}
