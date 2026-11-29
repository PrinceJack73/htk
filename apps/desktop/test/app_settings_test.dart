import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/ui/app_settings.dart';

void main() {
  test('parses a daemon settings document and falls back per field', () {
    final settings = AppSettings.parse(
      '{"max_sessions":7,"h3_listen":"off",'
      '"upstream_cas":["/tmp/a.pem"," /tmp/b.pem "],"max_body_bytes":4096}',
    );
    expect(settings, isNotNull);
    expect(settings!.maxSessions, 7);
    expect(settings.h3Listen, 'off');
    expect(settings.upstreamCas, ['/tmp/a.pem', '/tmp/b.pem']);
    expect(settings.maxBodyBytes, 4096);
    expect(settings.h3Svcb, isTrue);
    expect(settings.h3ZeroRtt, isTrue);
    expect(settings.h3Push, isTrue);
    expect(
      settings.maxSessionExchanges,
      AppSettings.defaults.maxSessionExchanges,
    );
  });

  test('parses and re-encodes the h3 discovery switches', () {
    final off = AppSettings.parse(
      '{"h3_svcb":"off","h3_0rtt":"off","h3_push":"off"}',
    );
    expect(off, isNotNull);
    expect(off!.h3Svcb, isFalse);
    expect(off.h3ZeroRtt, isFalse);
    expect(off.h3Push, isFalse);

    final document = jsonDecode(off.encode()) as Map;
    expect(document['h3_svcb'], 'off');
    expect(document['h3_0rtt'], 'off');
    expect(document['h3_push'], 'off');

    final on = AppSettings.parse(
      '{"h3_svcb":true,"h3_0rtt":"on","h3_push":"on"}',
    );
    expect(on!.h3Svcb, isTrue);
    expect(on.h3ZeroRtt, isTrue);
    expect(on.h3Push, isTrue);
  });

  test('rejects malformed JSON instead of throwing', () {
    expect(AppSettings.parse('{nope'), isNull);
    expect(AppSettings.parse(''), isNull);
    expect(AppSettings.parse(null), isNull);
  });

  test('round-trips through the wire document', () {
    const settings = AppSettings(
      maxSessions: 3,
      maxSessionExchanges: 4,
      maxFramePayloadBytes: 5,
      maxExchangePayloadBytes: 6,
      pauseTimeoutSecs: 7,
      h3Listen: '127.0.0.1:9443',
      upstreamCas: ['/tmp/ca.pem'],
      maxBodyBytes: 8,
    );
    final encoded = settings.encode();
    expect(jsonDecode(encoded), isA<Map>());
    expect(AppSettings.parse(encoded), settings);
  });

  test('validates the values the daemon rejects', () {
    expect(AppSettings.defaults.validate(), isNull);

    String? problem(AppSettings settings) => settings.validate();
    expect(
      problem(AppSettings.defaults.copyWith(pauseTimeoutSecs: 0)),
      contains('Pause timeout'),
    );
    expect(
      problem(AppSettings.defaults.copyWith(h3Listen: 'nope')),
      contains('HTTP/3 listener'),
    );
    expect(
      problem(AppSettings.defaults.copyWith(maxSessions: -1)),
      contains('Max sessions'),
    );
    expect(
      problem(AppSettings.defaults.copyWith(upstreamCas: const [''])),
      contains('Upstream CA'),
    );
  });
}
