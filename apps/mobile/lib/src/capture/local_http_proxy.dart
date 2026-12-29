import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'capture_platform.dart';
import 'proxy_tunnel.dart';

/// The desktop connection surface the local proxy needs.
///
/// Production uses [CompanionCaptureSource] over the authenticated
/// [CompanionClient]; tests use a fake that counts/open tunnels.
abstract class CaptureTunnelSource {
  bool get isConnected;

  /// Opens one tunnel over the paired TLS gRPC connection.
  Future<ProxyTunnel> openTunnel();

  /// Asks the desktop for a reply. After repeated failures [isConnected] turns
  /// false. Without this a dead link is only noticed while a session is open.
  Future<void> checkLink();

  /// Fetches the desktop CA certificate as PEM.
  Future<String> fetchCaCertificatePem();
}

/// The subset of the local proxy the capture controller drives. Tests swap in
/// a fake so VPN state transitions do not need real sockets.
abstract class CaptureProxy {
  bool get isRunning;
  int get port;
  int get activeTunnels;
  Future<int> start({int port = 0});
  Future<void> stop();
}

/// A phone-local HTTP proxy. It listens on loopback only, accepts absolute-form
/// HTTP requests and `CONNECT` tunnels, and forwards the raw bytes of one
/// client socket over one desktop `ProxyTunnel` stream.
///
/// Payload bytes are never logged. Only aggregate counters are exposed.
class LocalHttpProxy implements CaptureProxy {
  LocalHttpProxy({
    required this.source,
    this.maxConcurrentTunnels = 64,
    this.headerTimeout = const Duration(seconds: 20),
    this.openTimeout = const Duration(seconds: 15),
    this.idleTimeout = const Duration(minutes: 5),
    this.maxHeaderBytes = 64 * 1024,
    this.appForConnection,
  });

  final CaptureTunnelSource source;
  final int maxConcurrentTunnels;
  final Duration headerTimeout;
  final Duration openTimeout;
  final Duration idleTimeout;
  final int maxHeaderBytes;

  /// Names the app behind a connection. The desktop needs it to keep reading
  /// one app after another app refused the certificate for the same host.
  final Future<ConnectionApp?> Function(int clientPort, int proxyPort)?
  appForConnection;

  ServerSocket? _server;
  int? _port;
  int _occupancy = 0;
  int _accepted = 0;
  int _rejected = 0;
  int _opened = 0;
  final Set<_Relay> _relays = {};

  @override
  bool get isRunning => _server != null;

  @override
  int get port => _port ?? 0;

  @override
  int get activeTunnels => _relays.length;
  int get totalTunnels => _opened;
  int get acceptedConnections => _accepted;
  int get rejectedConnections => _rejected;

  /// Binds to `127.0.0.1:[port]` (0 picks an ephemeral port) and returns it.
  @override
  Future<int> start({int port = 0}) async {
    final existing = _server;
    if (existing != null) return existing.port;
    final server = await ServerSocket.bind(
      InternetAddress.loopbackIPv4,
      port,
      shared: false,
    );
    _server = server;
    _port = server.port;
    server.listen(
      _accept,
      onError: (Object _) {
        // A single failed accept does not stop the proxy.
      },
    );
    return server.port;
  }

  /// Stops accepting and tears down every relay. Safe to call twice.
  @override
  Future<void> stop() async {
    final server = _server;
    _server = null;
    _port = null;
    if (server != null) await server.close();
    final relays = List<_Relay>.of(_relays);
    await Future.wait([for (final relay in relays) relay.close()]);
    _relays.clear();
    _occupancy = 0;
  }

  void _accept(Socket socket) {
    _accepted++;
    if (_occupancy >= maxConcurrentTunnels) {
      _rejected++;
      unawaited(_reject(socket));
      return;
    }
    _occupancy++;
    unawaited(_run(socket));
  }

  Future<void> _reject(Socket socket) async {
    try {
      socket.write(
        'HTTP/1.1 ${HttpStatus.serviceUnavailable} Service Unavailable\r\n'
        'Content-Length: 0\r\n'
        'Retry-After: 1\r\n'
        'Connection: close\r\n\r\n',
      );
      await socket.flush();
    } on Object {
      // The client may already be gone.
    } finally {
      socket.destroy();
    }
  }

  Future<void> _run(Socket socket) async {
    _Relay? relay;
    final iterator = StreamIterator<List<int>>(socket);
    try {
      socket.setOption(SocketOption.tcpNoDelay, true);
      final clientPort = socket.remotePort;
      var head = await _readHead(iterator);
      if (head == null) return;
      if (!_hasProxyRequestLine(head.bytes)) {
        await _writeError(socket, HttpStatus.badRequest, 'Bad Request');
        return;
      }
      if (!source.isConnected) {
        await _writeError(
          socket,
          HttpStatus.badGateway,
          'Desktop disconnected',
        );
        return;
      }

      head = await _withApp(head, clientPort);
      final tunnel = await source.openTunnel().timeout(openTimeout);
      _opened++;
      relay = _Relay(
        socket: socket,
        tunnel: tunnel,
        iterator: iterator,
        idleTimeout: idleTimeout,
      );
      _relays.add(relay);
      await relay.start(head);
      await relay.finished;
      _relays.remove(relay);
    } on Object {
      if (relay != null) {
        await relay.close();
      } else {
        await _writeError(socket, HttpStatus.badGateway, 'Tunnel unavailable');
      }
    } finally {
      if (relay == null) {
        await iterator.cancel();
        socket.destroy();
      }
      _occupancy--;
    }
  }

  /// Adds the app to a CONNECT head, which the desktop reads and never forwards.
  Future<_Head> _withApp(_Head head, int clientPort) async {
    final lookup = appForConnection;
    final proxyPort = _port;
    if (lookup == null || proxyPort == null) return head;
    final lineEnd = head.bytes.indexOf(10) + 1;
    final line = String.fromCharCodes(head.bytes, 0, lineEnd);
    if (!line.toUpperCase().startsWith('CONNECT ')) return head;
    ConnectionApp? app;
    try {
      app = await lookup(
        clientPort,
        proxyPort,
      ).timeout(const Duration(seconds: 1));
    } on Object {
      // The connection matters more than its name.
    }
    if (app == null) return head;
    // First, so an app cannot pass itself off as another one.
    final header =
        'x-htk-app: ${Uri.encodeComponent(app.id)} '
        '${Uri.encodeComponent(app.label)}\r\n';
    final bytes = BytesBuilder(copy: false)
      ..add(Uint8List.sublistView(head.bytes, 0, lineEnd))
      ..add(header.codeUnits)
      ..add(Uint8List.sublistView(head.bytes, lineEnd));
    return _Head(bytes.takeBytes(), head.remainder);
  }

  Future<_Head?> _readHead(StreamIterator<List<int>> iterator) async {
    var buffer = Uint8List(0);
    while (true) {
      final hasData = await iterator.moveNext().timeout(headerTimeout);
      if (!hasData) return null;
      final chunk = iterator.current;
      final next = Uint8List(buffer.length + chunk.length)
        ..setRange(0, buffer.length, buffer)
        ..setRange(buffer.length, buffer.length + chunk.length, chunk);
      buffer = next;
      final end = _headEnd(buffer);
      if (end >= 0) {
        return _Head(
          Uint8List.sublistView(buffer, 0, end),
          Uint8List.sublistView(buffer, end),
        );
      }
      if (buffer.length > maxHeaderBytes) {
        throw const FormatException('Proxy request headers are too large');
      }
    }
  }

  static int _headEnd(Uint8List bytes) {
    for (var i = 3; i < bytes.length; i++) {
      if (bytes[i - 3] == 13 &&
          bytes[i - 2] == 10 &&
          bytes[i - 1] == 13 &&
          bytes[i] == 10) {
        return i + 1;
      }
    }
    return -1;
  }

  static bool _hasProxyRequestLine(Uint8List head) {
    final end = head.indexOf(13);
    if (end <= 0) return false;
    final line = String.fromCharCodes(head.sublist(0, end));
    final parts = line.split(' ');
    if (parts.length != 3) return false;
    if (parts[0].isEmpty || parts[1].isEmpty) return false;
    return parts[2].startsWith('HTTP/');
  }

  Future<void> _writeError(Socket socket, int status, String message) async {
    try {
      socket.write(
        'HTTP/1.1 $status $message\r\n'
        'Content-Length: 0\r\n'
        'Connection: close\r\n\r\n',
      );
      await socket.flush();
    } on Object {
      // Best effort: the client may have closed.
    }
  }
}

class _Head {
  const _Head(this.bytes, this.remainder);

  final Uint8List bytes;
  final Uint8List remainder;
}

/// Relays one accepted socket over one tunnel, both directions, raw bytes.
class _Relay {
  _Relay({
    required this.socket,
    required this.tunnel,
    required this.iterator,
    required this.idleTimeout,
  });

  final Socket socket;
  final ProxyTunnel tunnel;
  final StreamIterator<List<int>> iterator;
  final Duration idleTimeout;
  final Completer<void> _finished = Completer<void>();
  Timer? _idle;
  bool _closed = false;
  bool _responded = false;

  Future<void> get finished => _finished.future;

  Future<void> start(_Head head) async {
    _touch();
    try {
      await tunnel.send(head.bytes);
      if (head.remainder.isNotEmpty) await tunnel.send(head.remainder);
    } on Object {
      await close();
      return;
    }
    unawaited(_pumpClient());
    unawaited(_pumpTunnel());
  }

  Future<void> _pumpClient() async {
    try {
      while (!_closed && await iterator.moveNext()) {
        _touch();
        await tunnel.send(iterator.current);
      }
      await tunnel.close();
    } on Object {
      await close();
    }
  }

  Future<void> _pumpTunnel() async {
    try {
      await for (final chunk in tunnel.incoming) {
        if (_closed) break;
        _touch();
        _responded = true;
        socket.add(chunk);
        await socket.flush();
      }
    } on Object {
      // The desktop can refuse a tunnel after it opened (limit reached, proxy
      // down). Say so instead of dropping the client without a response.
      if (!_closed && !_responded) {
        try {
          socket.write(
            'HTTP/1.1 ${HttpStatus.badGateway} Tunnel refused\r\n'
            'Content-Length: 0\r\n'
            'Connection: close\r\n\r\n',
          );
          await socket.flush();
        } on Object {
          // The client may already be gone.
        }
      }
    } finally {
      await close();
    }
  }

  void _touch() {
    _idle?.cancel();
    _idle = Timer(idleTimeout, () => unawaited(close()));
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _idle?.cancel();
    _idle = null;
    try {
      await iterator.cancel();
    } on Object {
      // Already cancelled.
    }
    try {
      await tunnel.dispose();
    } on Object {
      // Already gone.
    }
    socket.destroy();
    if (!_finished.isCompleted) _finished.complete();
  }
}
