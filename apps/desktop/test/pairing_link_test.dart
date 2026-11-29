import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/pairing_link.dart';

const _fingerprint =
    '9f2c1a4b6d8e0f1a3c5b7d9e1f2a4c6b8d0e2f4a6c8b0d2e4f6a8c0b2d4e6f8a';

void main() {
  group('PairingLink.encode', () {
    test('carries host, port, id, code and fingerprint', () {
      const link = PairingLink(
        host: '192.168.1.24',
        port: 8091,
        pairingId: 'pair_abc123',
        code: '482913',
        fingerprint: _fingerprint,
      );

      final uri = link.toUri();
      expect(uri.scheme, 'htk');
      expect(uri.host, 'pair');
      expect(uri.queryParameters['host'], '192.168.1.24');
      expect(uri.queryParameters['port'], '8091');
      expect(uri.queryParameters['id'], 'pair_abc123');
      expect(uri.queryParameters['code'], '482913');
      expect(uri.queryParameters['fp'], _fingerprint);
      expect(link.encode(), startsWith('htk://pair?'));
    });

    test('round-trips an IPv4 link', () {
      const link = PairingLink(
        host: '192.168.1.24',
        port: 8091,
        pairingId: 'pair_abc123',
        code: '482913',
        fingerprint: _fingerprint,
      );
      expect(PairingLink.tryParse(link.encode()), link);
    });

    test('round-trips an IPv6 literal', () {
      const link = PairingLink(
        host: 'fe80::1',
        port: 8443,
        pairingId: 'pair_v6',
        code: '000042',
        fingerprint: _fingerprint,
      );
      final parsed = PairingLink.tryParse(link.encode());
      expect(parsed, link);
      expect(parsed!.host, 'fe80::1');
    });

    test('round-trips a hostname and trims surrounding whitespace', () {
      const link = PairingLink(
        host: 'macbook.local',
        port: 8091,
        pairingId: 'pair_1',
        code: 'A1B2C3',
        fingerprint: _fingerprint,
      );
      expect(PairingLink.tryParse('  ${link.encode()}\n'), link);
    });
  });

  group('PairingLink.tryParse', () {
    PairingLink? parseWith({
      String host = '127.0.0.1',
      String port = '8091',
      String id = 'pair_1',
      String code = '123456',
      String fp = _fingerprint,
      String scheme = 'htk',
      String authority = 'pair',
    }) {
      final uri = Uri(
        scheme: scheme,
        host: authority,
        queryParameters: {
          'host': host,
          'port': port,
          'id': id,
          'code': code,
          'fp': fp,
        },
      );
      return PairingLink.tryParse(uri.toString());
    }

    test('rejects a different scheme or authority', () {
      expect(parseWith(scheme: 'https'), isNull);
      expect(parseWith(authority: 'other'), isNull);
    });

    test('rejects an empty or unparseable string', () {
      expect(PairingLink.tryParse(''), isNull);
      expect(PairingLink.tryParse('   '), isNull);
      expect(PairingLink.tryParse('not a uri'), isNull);
      expect(PairingLink.tryParse('htk://pair'), isNull);
    });

    test('rejects missing or empty required fields', () {
      expect(parseWith(host: ''), isNull);
      expect(parseWith(id: ''), isNull);
      expect(parseWith(code: ''), isNull);
      expect(parseWith(fp: ''), isNull);
    });

    test('rejects a bad port', () {
      expect(parseWith(port: '0'), isNull);
      expect(parseWith(port: '65536'), isNull);
      expect(parseWith(port: '-1'), isNull);
      expect(parseWith(port: 'abc'), isNull);
      expect(parseWith(port: ''), isNull);
    });

    test('rejects malformed or short fingerprints', () {
      expect(parseWith(fp: 'abcd'), isNull);
      expect(parseWith(fp: 'z' * 64), isNull);
      expect(parseWith(fp: '${_fingerprint.substring(0, 62)}zz'), isNull);
    });

    test('rejects duplicate query parameters', () {
      final uri = Uri.parse(
        'htk://pair?host=127.0.0.1&port=8091&id=pair_1&code=1&'
        'fp=$_fingerprint&fp=$_fingerprint',
      );
      expect(PairingLink.tryParse(uri.toString()), isNull);
    });

    test('rejects a fragment', () {
      final link = PairingLink(
        host: '127.0.0.1',
        port: 8091,
        pairingId: 'pair_1',
        code: '123456',
        fingerprint: _fingerprint,
      );
      expect(PairingLink.tryParse('${link.encode()}#fragment'), isNull);
    });
  });

  group('fingerprint helpers', () {
    test('encodes bytes as lower-case hex', () {
      expect(PairingLink.fingerprintHex([0x00, 0x0a, 0xff]), '000aff');
    });

    test('normalizes separators and case', () {
      final display = PairingLink.displayFingerprint(_fingerprint);
      expect(display, contains(':'));
      expect(PairingLink.normalizeFingerprint(display), _fingerprint);
      expect(
        PairingLink.normalizeFingerprint(' ${_fingerprint.toUpperCase()} '),
        _fingerprint,
      );
    });

    test('display groups 64 hex characters into colon pairs', () {
      final display = PairingLink.displayFingerprint(_fingerprint);
      expect(display.split(':'), hasLength(32));
      expect(display.split(':').first, '9F');
    });
  });

  group('host:port formatting', () {
    test('brackets IPv6 literals only', () {
      expect(PairingLink.formatHostPort('127.0.0.1', 8091), '127.0.0.1:8091');
      expect(PairingLink.formatHostPort('fe80::1', 8091), '[fe80::1]:8091');
      expect(PairingLink.formatHostPort('[fe80::1]', 8091), '[fe80::1]:8091');
    });
  });
}
