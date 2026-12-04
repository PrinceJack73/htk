import 'package:flutter_test/flutter_test.dart';
import 'package:grpc/grpc.dart';
import 'package:htk_desktop/src/proto/htk.pbgrpc.dart';

void main() {
  test(
    'CaptureServiceClient exposes server-streaming StreamApiRequest',
    () async {
      final channel = ClientChannel(
        '127.0.0.1',
        port: 1,
        options: const ChannelOptions(
          credentials: ChannelCredentials.insecure(),
        ),
      );
      final client = CaptureServiceClient(channel);

      // Taking the tear-off type-checks the generated RPC and its message types
      // without starting a network call.
      final ResponseStream<ApiStreamEvent> Function(
        ApiSendRequest, {
        CallOptions? options,
      })
      method = client.streamApiRequest;
      expect(method, isNotNull);

      await channel.shutdown();
    },
  );

  test('CaptureServiceClient exposes bidirectional BidiApiRequest', () async {
    final channel = ClientChannel(
      '127.0.0.1',
      port: 1,
      options: const ChannelOptions(credentials: ChannelCredentials.insecure()),
    );
    final client = CaptureServiceClient(channel);

    // Taking the tear-off type-checks the generated bidi RPC and its request
    // stream type without starting a network call.
    final ResponseStream<ApiStreamEvent> Function(
      Stream<ApiStreamClientMessage>, {
      CallOptions? options,
    })
    method = client.bidiApiRequest;
    expect(method, isNotNull);

    final message = ApiStreamClientMessage(
      kind: 'data',
      document: '',
      data: const [1, 2, 3],
    );
    expect(message.kind, 'data');
    expect(message.data, const [1, 2, 3]);

    await channel.shutdown();
  });
}
