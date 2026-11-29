import 'dart:async';
import 'dart:collection';
import 'dart:typed_data';

import 'package:grpc/grpc.dart';

import '../capture/proxy_tunnel.dart';
import '../proto/htk.pb.dart' as proto;
import 'errors.dart';

/// A bounded byte queue feeding the gRPC request stream.
///
/// The queue is pull-based: the gRPC transport consumes chunks only when it is
/// ready, and [add] waits while [maxBytes] are buffered. That is the
/// backpressure boundary for client -> desktop traffic.
class _ByteQueue {
  _ByteQueue({required this.maxBytes});

  final int maxBytes;
  final Queue<Uint8List> _chunks = Queue<Uint8List>();
  int _buffered = 0;
  bool _closed = false;
  Completer<void>? _space;
  Completer<void>? _data;

  bool get isClosed => _closed;

  Future<void> add(Uint8List chunk) async {
    while (!_closed && _buffered >= maxBytes) {
      await (_space ??= Completer<void>()).future;
    }
    if (_closed) {
      throw const ProxyTunnelException('The desktop closed the tunnel.');
    }
    _chunks.add(chunk);
    _buffered += chunk.length;
    final data = _data;
    _data = null;
    if (data != null && !data.isCompleted) data.complete();
  }

  void close() {
    if (_closed) return;
    _closed = true;
    final data = _data;
    _data = null;
    if (data != null && !data.isCompleted) data.complete();
    final space = _space;
    _space = null;
    if (space != null && !space.isCompleted) space.complete();
  }

  Stream<Uint8List> get stream async* {
    while (true) {
      if (_chunks.isNotEmpty) {
        final chunk = _chunks.removeFirst();
        _buffered -= chunk.length;
        final space = _space;
        _space = null;
        if (space != null && !space.isCompleted) space.complete();
        yield chunk;
        continue;
      }
      if (_closed) return;
      await (_data ??= Completer<void>()).future;
    }
  }
}

/// gRPC-backed tunnel: one bidi [CaptureService.ProxyTunnel] call.
class GrpcProxyTunnel implements ProxyTunnel {
  GrpcProxyTunnel({
    required ResponseStream<proto.TunnelData> Function(
      Stream<proto.TunnelData> request,
    )
    startCall,
    required CompanionException Function(Object error) classify,
    int maxQueuedBytes = 512 * 1024,
  }) : _queue = _ByteQueue(maxBytes: maxQueuedBytes),
       _incoming = StreamController<Uint8List>() {
    _doneCompleter = Completer<void>();
    _incoming.onPause = () => _subscription.pause();
    _incoming.onResume = () => _subscription.resume();
    _incoming.onCancel = () async {
      await _subscription.cancel();
    };
    final request = _queue.stream.map(
      (bytes) => proto.TunnelData(data: bytes),
    );
    final responses = startCall(request);
    _subscription = responses.listen(
      (message) {
        if (_incoming.isClosed) return;
        _incoming.add(Uint8List.fromList(message.data));
        if (_incoming.isPaused) _subscription.pause();
      },
      onError: (Object error, StackTrace stack) {
        _queue.close();
        final failure = classify(error);
        if (!_incoming.isClosed) _incoming.addError(failure, stack);
        _completeDone();
      },
      onDone: () {
        _queue.close();
        if (!_incoming.isClosed) _incoming.close();
        _completeDone();
      },
      cancelOnError: false,
    );
  }

  final _ByteQueue _queue;
  final StreamController<Uint8List> _incoming;
  late final StreamSubscription<proto.TunnelData> _subscription;
  late final Completer<void> _doneCompleter;
  bool _disposed = false;
  @override
  Stream<Uint8List> get incoming => _incoming.stream;

  @override
  Future<void> get done => _doneCompleter.future;

  void _completeDone() {
    if (!_doneCompleter.isCompleted) _doneCompleter.complete();
  }

  @override
  Future<void> send(List<int> data) async {
    if (_disposed) {
      throw const ProxyTunnelException('The tunnel is closed.');
    }
    if (data.isEmpty) return;
    await _queue.add(
      data is Uint8List ? data : Uint8List.fromList(data),
    );
  }

  @override
  Future<void> close() async {
    _queue.close();
  }

  @override
  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    _queue.close();
    try {
      await _subscription.cancel();
    } on Object {
      // Cancelling an already-finished stream is not an error.
    }
    if (!_incoming.isClosed) await _incoming.close();
    _completeDone();
  }
}
