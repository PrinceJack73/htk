import 'dart:typed_data';

/// One bidirectional byte tunnel over the paired desktop connection.
///
/// The local proxy opens exactly one tunnel per accepted client socket and
/// relays bytes both ways. Implementations must never log payload bytes.
abstract class ProxyTunnel {
  /// Bytes arriving from the desktop proxy.
  Stream<Uint8List> get incoming;

  /// Completes when [incoming] is done or has failed.
  Future<void> get done;

  /// Queues [data] for the desktop. Completes when the chunk is accepted,
  /// applying backpressure when the tunnel is saturated.
  Future<void> send(List<int> data);

  /// Half-closes the outbound direction (the request stream). The inbound
  /// direction may still deliver buffered bytes.
  Future<void> close();

  /// Tears down both directions. Safe to call more than once.
  Future<void> dispose();
}

/// Thrown when a tunnel cannot be opened or has already closed.
class ProxyTunnelException implements Exception {
  const ProxyTunnelException(this.message, {this.cause});

  final String message;
  final Object? cause;

  @override
  String toString() => message;
}
