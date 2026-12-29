import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/capture/capture_platform.dart';
import 'package:htk_companion/src/capture/local_http_proxy.dart';
import 'package:htk_companion/src/capture/proxy_tunnel.dart';

import 'support/fakes.dart';

Future<Uint8List> readExactly(Socket socket, int length) async {
  final out = BytesBuilder(copy: true);
  final done = Completer<void>();
  late StreamSubscription<List<int>> subscription;
  subscription = socket.listen(
    (data) {
      out.add(data);
      if (out.length >= length && !done.isCompleted) done.complete();
    },
    onError: (Object error, StackTrace stack) {
      if (!done.isCompleted) done.completeError(error, stack);
    },
    onDone: () {
      if (!done.isCompleted) done.complete();
    },
    cancelOnError: false,
  );
  try {
    await done.future.timeout(const Duration(seconds: 3));
  } finally {
    await subscription.cancel();
  }
  return out.toBytes();
}

Future<Uint8List> readAll(Socket socket) async {
  final out = BytesBuilder(copy: true);
  final done = Completer<void>();
  late StreamSubscription<List<int>> subscription;
  subscription = socket.listen(
    out.add,
    onError: (Object error, StackTrace stack) {
      // A reset while closing still counts as the proxy closing the socket.
      if (!done.isCompleted) done.complete();
    },
    onDone: () {
      if (!done.isCompleted) done.complete();
    },
    cancelOnError: false,
  );
  await done.future.timeout(const Duration(seconds: 3));
  await subscription.cancel();
  return out.toBytes();
}

void main() {
  test('answers 502 when the desktop refuses an opened tunnel', () async {
    final tunnel = FakeProxyTunnel();
    final source = FakeCaptureTunnelSource()..tunnelFactory = () => tunnel;
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    await client.flush();
    tunnel.fail(const ProxyTunnelException('too many active proxy tunnels'));

    final response = utf8.decode(await readAll(client));
    expect(response, startsWith('HTTP/1.1 502 '));
  });

  test('relays an absolute-form HTTP proxy request byte-exactly', () async {
    final source = FakeCaptureTunnelSource();
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    final request = Uint8List.fromList(
      utf8.encode(
        'GET http://example.com/items?q=1 HTTP/1.1\r\n'
        'Host: example.com\r\n'
        'Proxy-Connection: keep-alive\r\n'
        '\r\n',
      ),
    );
    client.add(request);
    await client.flush();

    final echoed = await readExactly(client, request.length);

    expect(echoed, request);
    expect(source.openCalls, 1);
    expect(
      (source.tunnels.single as FakeProxyTunnel).received.toBytes(),
      request,
    );
    expect(proxy.activeTunnels, 1);
  });

  test('names the app on CONNECT, ahead of what the app sent', () async {
    final source = FakeCaptureTunnelSource();
    final ports = <int>[];
    final proxy = LocalHttpProxy(
      source: source,
      appForConnection: (clientPort, proxyPort) async {
        ports.addAll([clientPort, proxyPort]);
        return const ConnectionApp(id: 'com.example.app', label: 'My Café');
      },
    );
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write(
      'CONNECT a.test:443 HTTP/1.1\r\nx-htk-app: other\r\n\r\nhello',
    );
    await client.flush();
    const expected =
        'CONNECT a.test:443 HTTP/1.1\r\n'
        'x-htk-app: com.example.app My%20Caf%C3%A9\r\n'
        'x-htk-app: other\r\n\r\nhello';
    final echoed = await readExactly(client, expected.length);

    expect(utf8.decode(echoed), expected);
    expect(ports, [client.port, port]);
  });

  test('a failed app lookup does not break the connection', () async {
    final proxy = LocalHttpProxy(
      source: FakeCaptureTunnelSource(),
      appForConnection: (_, _) => throw StateError('no lookup'),
    );
    addTearDown(proxy.stop);
    final client = await Socket.connect(
      InternetAddress.loopbackIPv4,
      await proxy.start(),
    );
    addTearDown(client.destroy);

    const request = 'CONNECT a.test:443 HTTP/1.1\r\n\r\n';
    client.write(request);
    expect(utf8.decode(await readExactly(client, request.length)), request);
  });

  test('relays CONNECT headers, TLS bytes and backpressure chunks', () async {
    final source = FakeCaptureTunnelSource();
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    final connectHead = Uint8List.fromList(
      utf8.encode(
        'CONNECT secure.example.com:443 HTTP/1.1\r\n'
        'Host: secure.example.com:443\r\n'
        '\r\n',
      ),
    );
    final tlsBytes = Uint8List.fromList([
      0x16,
      0x03,
      0x01,
      0x00,
      0x45,
      0x01,
      0x00,
      0x00,
      0x41,
      0xff,
      0x00,
      0x7f,
    ]);
    client.add(connectHead);
    client.add(tlsBytes);
    await client.flush();

    final expected = Uint8List.fromList([...connectHead, ...tlsBytes]);
    final echoed = await readExactly(client, expected.length);

    expect(echoed, expected);
    expect(
      (source.tunnels.single as FakeProxyTunnel).received.toBytes(),
      expected,
    );
    expect(proxy.totalTunnels, 1);
  });

  test('returns 502 when the desktop is offline', () async {
    final source = FakeCaptureTunnelSource(connected: false);
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write(
      'GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n',
    );
    await client.flush();

    final response = utf8.decode(await readAll(client));
    expect(response, startsWith('HTTP/1.1 502'));
    expect(source.openCalls, 0);
  });

  test('returns 502 when the tunnel cannot be opened', () async {
    final source = FakeCaptureTunnelSource()
      ..tunnelError = const ProxyTunnelException('desktop rejected tunnel');
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    await client.flush();

    final response = utf8.decode(await readAll(client));
    expect(response, startsWith('HTTP/1.1 502'));
  });

  test('closes the client socket when a live tunnel fails', () async {
    final tunnel = FakeProxyTunnel();
    final source = FakeCaptureTunnelSource()..tunnelFactory = () => tunnel;
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    await client.flush();
    await Future<void>.delayed(const Duration(milliseconds: 20));

    // Once bytes were relayed, no error response may be injected.
    tunnel.addToClient([1, 2, 3]);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    tunnel.fail(const ProxyTunnelException('desktop closed'));
    final received = await readAll(client);
    expect(received, [1, 2, 3]);
    expect(proxy.activeTunnels, 0);
  });

  test('closes the client socket when the desktop closes the tunnel', () async {
    final tunnel = FakeProxyTunnel();
    final source = FakeCaptureTunnelSource()..tunnelFactory = () => tunnel;
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    await client.flush();
    await Future<void>.delayed(const Duration(milliseconds: 20));

    tunnel.addToClient([1, 2, 3]);
    await tunnel.close();
    final remaining = await readAll(client);
    expect(remaining, [1, 2, 3]);
    expect(proxy.activeTunnels, 0);
  });

  test('rejects malformed proxy requests with 400', () async {
    final source = FakeCaptureTunnelSource();
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write('not an http request\r\n\r\n');
    await client.flush();

    final response = utf8.decode(await readAll(client));
    expect(response, startsWith('HTTP/1.1 400'));
  });

  test('enforces the max concurrent tunnel limit', () async {
    final source = FakeCaptureTunnelSource();
    final proxy = LocalHttpProxy(source: source, maxConcurrentTunnels: 1);
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final first = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(first.destroy);

    first.write('CONNECT first.example.com:443 HTTP/1.1\r\n\r\n');
    await first.flush();
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(proxy.activeTunnels, 1);

    final second = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(second.destroy);
    second.write('CONNECT second.example.com:443 HTTP/1.1\r\n\r\n');
    await second.flush();

    final response = utf8.decode(await readAll(second));
    expect(response, startsWith('HTTP/1.1 503'));
    expect(source.openCalls, 1);
    expect(proxy.rejectedConnections, 1);
  });

  test('times out clients that never finish their headers', () async {
    final source = FakeCaptureTunnelSource();
    final proxy = LocalHttpProxy(
      source: source,
      headerTimeout: const Duration(milliseconds: 50),
    );
    addTearDown(proxy.stop);
    final port = await proxy.start();
    final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
    addTearDown(client.destroy);

    client.write('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n');
    await client.flush();

    final response = utf8.decode(await readAll(client));
    expect(response, startsWith('HTTP/1.1 502'));
    expect(source.openCalls, 0);
  });

  test('never logs proxy payload bytes', () async {
    final logs = <String>[];
    final source = FakeCaptureTunnelSource();
    final proxy = LocalHttpProxy(source: source);
    addTearDown(proxy.stop);
    await runZoned(
      () async {
        final port = await proxy.start();
        final client = await Socket.connect(InternetAddress.loopbackIPv4, port);
        client.write(
          'POST http://example.com/secret HTTP/1.1\r\n'
          'Authorization: Bearer super-secret-token\r\n\r\n'
          'payload-with-secret-bytes',
        );
        await client.flush();
        await readExactly(client, 1);
        client.destroy();
        await Future<void>.delayed(const Duration(milliseconds: 20));
      },
      zoneSpecification: ZoneSpecification(
        print: (self, parent, zone, line) => logs.add(line),
      ),
    );
    expect(logs, isEmpty);
  });
}
