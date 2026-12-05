import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/share/team_share_client.dart';

const _envelope = '{"format":"htk.team-bundle.encrypted","version":1}';

Future<HttpServer> _server(
  FutureOr<void> Function(HttpRequest request) handle,
) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  addTearDown(() => server.close(force: true));
  server.listen((request) async {
    try {
      await handle(request);
    } catch (_) {
      // The client may have timed out or closed the connection first.
    }
  });
  return server;
}

String _relay(HttpServer server) =>
    'http://${InternetAddress.loopbackIPv4.address}:${server.port}';

Matcher _shareError(String message) => isA<TeamShareException>().having(
  (error) => error.message,
  'message',
  contains(message),
);

void main() {
  test('uploads the envelope with path, auth and JSON body', () async {
    final seen = <String, String>{};
    final server = await _server((request) async {
      seen['method'] = request.method;
      seen['path'] = request.uri.path;
      seen['authorization'] =
          request.headers.value(HttpHeaders.authorizationHeader) ?? '';
      seen['contentType'] =
          request.headers.value(HttpHeaders.contentTypeHeader) ?? '';
      seen['body'] = await utf8.decoder.bind(request).join();
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({'id': 'bundle_abc', 'expires_at_unix_ms': 1767225600000}),
      );
      await request.response.close();
    });
    final client = TeamShareClient(
      relayUrl: _relay(server),
      bearerToken: 'secret-token',
    );
    addTearDown(client.close);

    final result = await client.upload(_envelope);

    expect(seen['method'], 'POST');
    expect(seen['path'], '/v1/bundles');
    expect(seen['authorization'], 'Bearer secret-token');
    expect(seen['contentType'], startsWith('application/json'));
    expect(seen['body'], _envelope);
    expect(result.id, 'bundle_abc');
    expect(result.shareLink, '${_relay(server)}/s/bundle_abc');
    expect(result.expiresAt, DateTime.utc(2026, 1, 1));
  });

  test('omits authorization when no token is configured', () async {
    String? authorization;
    final server = await _server((request) async {
      authorization = request.headers.value(HttpHeaders.authorizationHeader);
      request.response.write(jsonEncode({'id': 'no-auth'}));
      await request.response.close();
    });
    final client = TeamShareClient(relayUrl: _relay(server));
    addTearDown(client.close);

    await client.upload(_envelope);

    expect(authorization, isNull);
  });

  test('downloads by share link and by id with the configured token', () async {
    final paths = <String>[];
    String? authorization;
    final server = await _server((request) async {
      paths.add(request.uri.path);
      authorization = request.headers.value(HttpHeaders.authorizationHeader);
      request.response.write(_envelope);
      await request.response.close();
    });
    final client = TeamShareClient(
      relayUrl: _relay(server),
      bearerToken: 'secret-token',
    );
    addTearDown(client.close);

    expect(await client.downloadByLink('${_relay(server)}/s/abc'), _envelope);
    expect(await client.downloadById('abc'), _envelope);
    expect(
      await client.download('${_relay(server)}/v1/bundles/abc'),
      _envelope,
    );
    expect(await client.download('abc'), _envelope);

    expect(paths, ['/s/abc', '/v1/bundles/abc', '/s/abc', '/v1/bundles/abc']);
    expect(authorization, 'Bearer secret-token');
  });

  test('does not send the configured token to another relay', () async {
    final seen = <String?>[];
    final first = await _server((request) async {
      seen.add(request.headers.value(HttpHeaders.authorizationHeader));
      request.response.write(_envelope);
      await request.response.close();
    });
    final second = await _server((request) async {
      seen.add(request.headers.value(HttpHeaders.authorizationHeader));
      request.response.write(_envelope);
      await request.response.close();
    });
    final client = TeamShareClient(
      relayUrl: _relay(first),
      bearerToken: 'first-only',
    );
    addTearDown(client.close);

    await client.downloadByLink('${_relay(second)}/s/other');

    expect(seen, [null]);
  });

  test('surfaces auth, not-found and invalid upload responses', () async {
    final unauthorized = await _server((request) async {
      request.response.statusCode = 401;
      request.response.write('no');
      await request.response.close();
    });
    final client = TeamShareClient(
      relayUrl: _relay(unauthorized),
      bearerToken: 'do-not-leak',
    );
    addTearDown(client.close);
    await expectLater(
      client.downloadById('abc'),
      throwsA(
        isA<TeamShareException>()
            .having(
              (error) => error.message,
              'message',
              contains('The relay rejected the share token (HTTP 401)'),
            )
            .having(
              (error) => error.toString(),
              'toString',
              isNot(contains('do-not-leak')),
            ),
      ),
    );

    final missing = await _server((request) async {
      request.response.statusCode = 404;
      await request.response.close();
    });
    final missingClient = TeamShareClient(relayUrl: _relay(missing));
    addTearDown(missingClient.close);
    await expectLater(
      missingClient.downloadById('gone'),
      throwsA(_shareError('HTTP 404')),
    );

    final invalid = await _server((request) async {
      request.response.write('not json');
      await request.response.close();
    });
    final invalidClient = TeamShareClient(relayUrl: _relay(invalid));
    addTearDown(invalidClient.close);
    await expectLater(
      invalidClient.upload(_envelope),
      throwsA(_shareError('invalid JSON')),
    );
  });

  test('rejects an oversized relay response', () async {
    final server = await _server((request) async {
      request.response.write('x' * 200);
      await request.response.close();
    });
    final client = TeamShareClient(
      relayUrl: _relay(server),
      maxResponseBytes: 32,
    );
    addTearDown(client.close);

    await expectLater(
      client.downloadById('large'),
      throwsA(_shareError('larger than')),
    );
  });

  test('times out a relay that never responds', () async {
    final server = await _server((request) async {
      await Future<void>.delayed(const Duration(milliseconds: 400));
      request.response.write(_envelope);
      await request.response.close();
    });
    final client = TeamShareClient(
      relayUrl: _relay(server),
      timeout: const Duration(milliseconds: 80),
    );
    addTearDown(client.close);

    await expectLater(
      client.downloadById('slow'),
      throwsA(_shareError('did not respond in time')),
    );
  });

  test('parses share and download links', () {
    final share = TeamShareClient.parseShareLink(
      'https://relay.example/s/bundle_1',
    );
    expect(share, isNotNull);
    expect(share!.relayUrl, 'https://relay.example');
    expect(share.id, 'bundle_1');
    expect(share.shareLink, 'https://relay.example/s/bundle_1');

    final prefixed = TeamShareClient.parseShareLink(
      'https://relay.example/team/v1/bundles/bundle_2',
    );
    expect(prefixed, isNotNull);
    expect(prefixed!.relayUrl, 'https://relay.example/team');
    expect(prefixed.id, 'bundle_2');
    expect(
      prefixed.downloadUri.toString(),
      'https://relay.example/team/s/bundle_2',
    );

    expect(TeamShareClient.parseShareLink('https://relay.example'), isNull);
    expect(
      TeamShareClient.parseShareLink('https://relay.example/?moved=1'),
      isNull,
    );
    expect(TeamShareClient.parseShareLink('/tmp/bundle.htkb'), isNull);
    expect(TeamShareClient.parseShareLink('bundle_1'), isNull);
  });
}
