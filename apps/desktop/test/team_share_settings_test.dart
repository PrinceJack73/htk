import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/share/team_share_settings.dart';

void main() {
  test('relay settings round-trip without the token', () async {
    final dir = Directory.systemTemp.createTempSync('htk-team-share-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final secrets = MemorySecretStore();
    final store = TeamShareSettingsStore(
      path: '${dir.path}/team_share.json',
      secrets: secrets,
    );

    expect(await store.load(), TeamShareSettings.defaults);
    expect(await store.readToken(), isNull);

    const settings = TeamShareSettings(
      enabled: true,
      relayUrl: 'https://relay.example/team',
    );
    await store.save(settings);
    expect(await store.load(), settings);

    expect(await store.writeToken('relay-secret-token'), isTrue);
    expect(await store.readToken(), 'relay-secret-token');
    expect(secrets.values[teamShareTokenAccount], 'relay-secret-token');

    final raw = File('${dir.path}/team_share.json').readAsStringSync();
    expect(raw, contains('https://relay.example/team'));
    expect(raw, isNot(contains('relay-secret-token')));

    expect(await store.clearToken(), isTrue);
    expect(await store.readToken(), isNull);
  });

  test('disabled settings need no URL, enabled ones validate it', () {
    expect(TeamShareSettings.defaults.validate(), isNull);
    expect(
      const TeamShareSettings(enabled: true).validate(),
      contains('Relay URL'),
    );
    expect(
      const TeamShareSettings(
        enabled: false,
        relayUrl: 'relay.example',
      ).validate(),
      contains('http(s)'),
    );
    expect(
      const TeamShareSettings(
        enabled: true,
        relayUrl: 'ftp://relay.example',
      ).validate(),
      contains('http(s)'),
    );
    expect(
      const TeamShareSettings(
        enabled: true,
        relayUrl: 'https://relay.example/share?token=x',
      ).validate(),
      contains('query'),
    );
    expect(
      const TeamShareSettings(
        enabled: true,
        relayUrl: 'https://relay.example/team/',
      ).validate(),
      isNull,
    );
  });

  test('normalizes a trailing slash on load', () async {
    final dir = Directory.systemTemp.createTempSync('htk-team-share-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final file = File('${dir.path}/team_share.json');
    file.writeAsStringSync(
      '{"enabled":true,"relay_url":"https://relay.example/team/"}',
    );
    final store = TeamShareSettingsStore(
      path: file.path,
      secrets: MemorySecretStore(),
    );
    expect(
      await store.load(),
      const TeamShareSettings(
        enabled: true,
        relayUrl: 'https://relay.example/team',
      ),
    );
  });
}
