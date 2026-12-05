/// Transport requested for a streaming gRPC call.
///
/// [auto] lets the daemon use HTTP/3 when the origin advertises it and fall
/// back to HTTP/2 otherwise. [h2] and [h3] force one transport.
enum GrpcTransport {
  auto('auto', 'Auto'),
  h2('h2', 'H2'),
  h3('h3', 'H3');

  const GrpcTransport(this.wireName, this.label);

  /// Value sent as `settings.http_version` in the request document.
  final String wireName;

  /// Short label for the composer selector.
  final String label;
}
