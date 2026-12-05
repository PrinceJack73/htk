import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/grpc/grpc_bidi_controller.dart';
import 'package:htk_desktop/src/grpc/grpc_bidi_transport.dart';
import 'package:htk_desktop/src/grpc/grpc_compression.dart';
import 'package:htk_desktop/src/grpc/proto_encode.dart';
import 'package:htk_desktop/src/grpc/proto_schema.dart';

const _source = '''
syntax = "proto3";
package demo;

enum Kind {
  KIND_UNSPECIFIED = 0;
  PING = 1;
  PONG = 2;
}

message Inner {
  string note = 1;
  repeated int32 values = 2;
}

message Envelope {
  string id = 1;
  Kind kind = 2;
  Inner inner = 3;
  map<string, string> labels = 4;
  bytes blob = 5;
  double score = 6;
  bool ok = 7;
}
''';

class _FakeBidiTransport implements GrpcBidiTransport {
  final StreamController<GrpcBidiEvent> events =
      StreamController<GrpcBidiEvent>();
  final List<Uint8List> sent = [];
  final List<String> lifecycle = [];

  String? openedUrl;
  Map<String, String>? openedMetadata;
  GrpcCompression? openedCompression;
  int? openedTimeoutMs;
  Object? openError;
  int openCalls = 0;
  int closeSendCalls = 0;
  int cancelCalls = 0;

  @override
  Stream<GrpcBidiEvent> open({
    required String url,
    required Map<String, String> metadata,
    GrpcCompression compression = GrpcCompression.identity,
    int? timeoutMs,
  }) {
    openCalls++;
    openedUrl = url;
    openedMetadata = metadata;
    openedCompression = compression;
    openedTimeoutMs = timeoutMs;
    lifecycle.add('open');
    if (openError != null) throw openError!;
    return events.stream;
  }

  @override
  void send(List<int> data) {
    lifecycle.add('send');
    sent.add(Uint8List.fromList(data));
  }

  @override
  Future<void> closeSend() async {
    closeSendCalls++;
    lifecycle.add('closeSend');
  }

  @override
  Future<void> cancel() async {
    cancelCalls++;
    lifecycle.add('cancel');
  }
}

Future<void> _settle() => Future<void>.delayed(Duration.zero);

void main() {
  final schema = ProtoSchema.parse(_source);
  const url = 'https://api.example/chat.Chat/Converse';

  GrpcBidiController controllerFor(
    _FakeBidiTransport transport, {
    GrpcBidiMode mode = GrpcBidiMode.bidi,
    int timeoutMs = 60000,
    GrpcCompression compression = GrpcCompression.identity,
  }) {
    return GrpcBidiController(
      transport: transport,
      schema: schema,
      messageName: 'Envelope',
      url: url,
      metadata: const {'x-tenant': 'demo'},
      mode: mode,
      timeoutMs: timeoutMs,
      compression: compression,
    );
  }

  void tearDownCall(
    GrpcBidiController controller,
    _FakeBidiTransport transport,
  ) {
    addTearDown(() async {
      controller.dispose();
      await transport.events.close();
    });
  }

  Uint8List frame(Map<String, Object?> value) =>
      GrpcFrameCodec().encode(encodeMessage(schema, 'Envelope', value));

  Uint8List payload(Uint8List frame) => GrpcFrameCodec().decode(frame).message;

  group('GrpcBidiMode', () {
    test('closes the send side after one request only when not streaming', () {
      expect(GrpcBidiMode.unary.closesSendAfterFirstMessage, isTrue);
      expect(GrpcBidiMode.serverStreaming.closesSendAfterFirstMessage, isTrue);
      expect(GrpcBidiMode.clientStreaming.closesSendAfterFirstMessage, isFalse);
      expect(GrpcBidiMode.bidi.closesSendAfterFirstMessage, isFalse);

      expect(
        grpcClosesSendAfterFirstMessage(GrpcBidiMode.serverStreaming),
        isTrue,
      );
      expect(grpcClosesSendAfterFirstMessage(GrpcBidiMode.bidi), isFalse);
    });

    test('derives modes from method streaming flags', () {
      expect(
        GrpcBidiMode.fromMethodType(
          clientStreaming: false,
          serverStreaming: false,
        ),
        GrpcBidiMode.unary,
      );
      expect(
        GrpcBidiMode.fromMethodType(
          clientStreaming: true,
          serverStreaming: false,
        ),
        GrpcBidiMode.clientStreaming,
      );
      expect(
        GrpcBidiMode.fromMethodType(
          clientStreaming: false,
          serverStreaming: true,
        ),
        GrpcBidiMode.serverStreaming,
      );
      expect(
        GrpcBidiMode.fromMethodType(
          clientStreaming: true,
          serverStreaming: true,
        ),
        GrpcBidiMode.bidi,
      );
    });
  });

  test(
    'open sends framed messages in order and closeSend half-closes',
    () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport);
      tearDownCall(controller, transport);

      controller.open();
      expect(transport.openCalls, 1);
      expect(transport.openedUrl, url);
      expect(transport.openedMetadata, const {'x-tenant': 'demo'});
      expect(controller.running, isTrue);

      controller.sendJson('{"id":"one","kind":"PING"}');
      controller.sendJson('{"id":"two","kind":"PONG"}');

      expect(transport.lifecycle, ['open', 'send', 'send']);
      expect(transport.sent, hasLength(2));
      expect(transport.closeSendCalls, 0);
      expect(controller.sentMessages, hasLength(2));
      expect(
        controller.sentBytes,
        transport.sent[0].length + transport.sent[1].length,
      );

      final first = decodeMessage(
        schema,
        'Envelope',
        payload(transport.sent[0]),
      ) as Map<String, dynamic>;
      final second = decodeMessage(
        schema,
        'Envelope',
        payload(transport.sent[1]),
      ) as Map<String, dynamic>;
      expect(first['id'], 'one');
      expect(first['kind'], 'PING');
      expect(second['id'], 'two');
      expect(second['kind'], 'PONG');
      expect(
        controller.sentMessages.first.byteCount,
        transport.sent.first.length,
      );
      expect(controller.sentMessages.last.index, 1);

      expect(controller.sendClosed, isFalse);
      await controller.closeSend();
      expect(controller.sendClosed, isTrue);
      expect(transport.closeSendCalls, 1);
      expect(transport.lifecycle, ['open', 'send', 'send', 'closeSend']);

      expect(
        () => controller.sendJson('{"id":"three"}'),
        throwsA(isA<GrpcBidiException>()),
      );
    },
  );

  test('splits inbound frames across chunks and preserves order', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport);
    tearDownCall(controller, transport);
    controller.open();

    final first = frame({'id': 'one', 'kind': 'PING', 'ok': true});
    final second = frame({'id': 'two', 'kind': 'PONG', 'ok': false});
    final combined = Uint8List.fromList([...first, ...second]);

    transport.events.add(
      const GrpcBidiHeaders(
        status: 200,
        headers: [GrpcBidiHeader('content-type', 'application/grpc+proto')],
        protocol: 'h2',
        finalUrl: url,
      ),
    );
    transport.events.add(
      GrpcBidiData(Uint8List.fromList(combined.sublist(0, 3))),
    );
    transport.events.add(
      GrpcBidiData(Uint8List.fromList(combined.sublist(3, first.length + 2))),
    );
    transport.events.add(
      GrpcBidiData(Uint8List.fromList(combined.sublist(first.length + 2))),
    );
    transport.events.add(
      const GrpcBidiTrailers([GrpcBidiHeader('grpc-status', '0')]),
    );
    transport.events.add(
      const GrpcBidiComplete(
        status: 200,
        durationMs: 12,
        protocol: 'h2',
        finalUrl: url,
      ),
    );
    await _settle();

    expect(controller.messages, hasLength(2));
    expect((controller.messages[0].value as Map)['id'], 'one');
    expect((controller.messages[0].value as Map)['kind'], 'PING');
    expect((controller.messages[1].value as Map)['id'], 'two');
    expect(controller.messages[0].json, contains('"one"'));
    expect(controller.messages[1].index, 1);
    expect(controller.messages[0].byteCount, payload(first).length);
    expect(controller.messages[1].byteCount, payload(second).length);
    expect(controller.receivedBytes, combined.length);
    expect(controller.headers['content-type'], 'application/grpc+proto');
    expect(controller.trailers['grpc-status'], '0');
    expect(controller.status, 200);
    expect(controller.protocol, 'h2');
    expect(controller.finalUrl, url);
    expect(controller.durationMs, 12);
    expect(controller.pendingBytes, 0);
    expect(controller.running, isFalse);
    expect(controller.done, isTrue);
  });

  test(
    'client-streaming flushes queued messages then closes the send side',
    () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(
        transport,
        mode: GrpcBidiMode.clientStreaming,
      );
      tearDownCall(controller, transport);

      controller.sendJson('{"id":"one"}');
      controller.sendJson('{"id":"two"}');
      expect(controller.queuedMessages, 2);

      await controller.closeSend();
      expect(transport.closeSendCalls, 0);
      expect(transport.sent, isEmpty);

      controller.open();
      await _settle();

      expect(transport.lifecycle, ['open', 'send', 'send', 'closeSend']);
      expect(transport.sent, hasLength(2));
      expect(
        (decodeMessage(schema, 'Envelope', payload(transport.sent[0]))
            as Map)['id'],
        'one',
      );
      expect(
        (decodeMessage(schema, 'Envelope', payload(transport.sent[1]))
            as Map)['id'],
        'two',
      );
      expect(controller.sendClosed, isTrue);
      expect(controller.queuedMessages, 0);
    },
  );

  test('bidi keeps the send side open until closeSend', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport);
    tearDownCall(controller, transport);
    controller.open();

    controller.sendJson('{"id":"one"}');
    controller.sendJson('{"id":"two"}');
    await _settle();

    expect(transport.sent, hasLength(2));
    expect(transport.closeSendCalls, 0);
    expect(controller.sendClosed, isFalse);

    await controller.closeSend();
    expect(transport.closeSendCalls, 1);
    expect(controller.sendClosed, isTrue);
  });

  test('unary and server-streaming close after the first message', () async {
    for (final mode in [GrpcBidiMode.unary, GrpcBidiMode.serverStreaming]) {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport, mode: mode);
      tearDownCall(controller, transport);
      controller.open();

      controller.sendJson('{"id":"only"}');
      await _settle();
      expect(transport.closeSendCalls, 1, reason: '${mode.name} auto-closes');
      expect(controller.sendClosed, isTrue);
      expect(
        () => controller.sendJson('{"id":"again"}'),
        throwsA(isA<GrpcBidiException>()),
        reason: '${mode.name} rejects a second request',
      );
    }
  });

  test('reports transport errors and ignores later sends', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport);
    tearDownCall(controller, transport);
    controller.open();

    transport.events.add(const GrpcBidiError('boom'));
    await _settle();

    expect(controller.error, 'boom');
    expect(controller.running, isFalse);
    expect(controller.done, isTrue);
    expect(
      () => controller.sendJson('{"id":"late"}'),
      throwsA(isA<GrpcBidiException>()),
    );
  });

  test('times out an idle call and cancels the transport', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport, timeoutMs: 20);
    tearDownCall(controller, transport);
    controller.open();

    await Future<void>.delayed(const Duration(milliseconds: 80));

    expect(controller.error, contains('timed out'));
    expect(controller.running, isFalse);
    expect(controller.done, isTrue);
    expect(transport.cancelCalls, greaterThanOrEqualTo(1));
  });

  test('fails on a malformed frame header and cancels the call', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport);
    tearDownCall(controller, transport);
    controller.open();

    // Flag byte 2 is not a valid gRPC compressed flag.
    transport.events.add(GrpcBidiData(Uint8List.fromList([2, 0, 0, 0, 0])));
    await _settle();

    expect(controller.error, contains('gRPC frames'));
    expect(controller.running, isFalse);
    expect(controller.done, isTrue);
    expect(transport.cancelCalls, greaterThanOrEqualTo(1));
  });

  test('fails when completion leaves an incomplete frame', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport);
    tearDownCall(controller, transport);
    controller.open();

    final completeFrame = frame({'id': 'one'});
    transport.events.add(
      GrpcBidiData(Uint8List.fromList(completeFrame.sublist(0, 3))),
    );
    transport.events.add(const GrpcBidiComplete(status: 200));
    await _settle();

    expect(controller.error, contains('incomplete gRPC frame'));
    expect(controller.done, isTrue);
  });

  test('cancel stops the call and rejects further messages', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport);
    tearDownCall(controller, transport);
    controller.open();
    controller.sendJson('{"id":"one"}');

    await controller.cancel();

    expect(controller.running, isFalse);
    expect(controller.done, isTrue);
    expect(controller.error, isNull);
    expect(transport.cancelCalls, 1);
    expect(
      () => controller.sendJson('{"id":"two"}'),
      throwsA(isA<GrpcBidiException>()),
    );
  });

  test(
    'round-trips a representative schema through send and receive',
    () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport);
      tearDownCall(controller, transport);
      controller.open();

      const messageJson =
          '{"id":"abc","kind":"PONG","inner":{"note":"hi","values":[1,2,3]},'
          '"labels":{"env":"test"},"blob":"aGVsbG8=","score":1.5,"ok":true}';
      controller.sendJson(messageJson);
      await controller.closeSend();

      final sentFrame = transport.sent.single;
      final sentValue = decodeMessage(
        schema,
        'Envelope',
        payload(sentFrame),
      ) as Map<String, dynamic>;
      expect(sentValue['id'], 'abc');
      expect(sentValue['kind'], 'PONG');
      expect(sentValue['inner']['note'], 'hi');
      expect(sentValue['inner']['values'], [1, 2, 3]);
      expect(sentValue['labels'], {'env': 'test'});
      expect(sentValue['blob'], 'aGVsbG8=');
      expect(sentValue['score'], 1.5);
      expect(sentValue['ok'], isTrue);
      expect(
        jsonDecode(controller.sentMessages.single.json),
        jsonDecode(messageJson),
      );

      // The server can send the same framed payload back.
      transport.events.add(GrpcBidiData(sentFrame));
      transport.events.add(const GrpcBidiComplete(status: 200));
      await _settle();

      expect(controller.messages, hasLength(1));
      expect(controller.messages.single.value, sentValue);
      expect(controller.messages.single.decodeError, isNull);
      expect(controller.messages.single.json, contains('"PONG"'));
      expect(controller.messages.single.byteCount, payload(sentFrame).length);
    },
  );

  test('records inbound decode failures without ending the call', () async {
    final transport = _FakeBidiTransport();
    final controller = controllerFor(transport);
    tearDownCall(controller, transport);
    controller.open();

    // A trailing field with wire type 7 cannot be decoded as Envelope.
    transport.events.add(
      GrpcBidiData(GrpcFrameCodec().encode(Uint8List.fromList([0x0f]))),
    );
    await _settle();

    expect(controller.messages, hasLength(1));
    expect(controller.messages.single.decodeError, isNotNull);
    expect(controller.messages.single.value, isNull);
    expect(controller.messages.single.json, isNull);
    expect(controller.done, isFalse);

    transport.events.add(const GrpcBidiComplete(status: 200));
    await _settle();
    expect(controller.done, isTrue);
  });

  group('compression', () {
    test('sends compressed frames and advertises grpc-encoding', () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(
        transport,
        compression: GrpcCompression.gzip,
      );
      tearDownCall(controller, transport);
      controller.open();

      expect(transport.openedCompression, GrpcCompression.gzip);
      expect(transport.openedTimeoutMs, 60000);

      controller.sendJson('{"id":"zip"}');
      await _settle();

      final framed = transport.sent.single;
      expect(framed[0], 1, reason: 'compressed flag');
      final wirePayload = GrpcFrameCodec().decode(framed).message;
      final decoded = decompressGrpcMessage(GrpcCompression.gzip, wirePayload);
      expect((decodeMessage(schema, 'Envelope', decoded) as Map)['id'], 'zip');
      expect(controller.sentMessages.single.bytes, isNot(wirePayload));
    });

    test('decompresses inbound gzip frames from the response header', () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport);
      tearDownCall(controller, transport);
      controller.open();

      final payload = encodeMessage(schema, 'Envelope', {'id': 'zipped'});
      final frame = GrpcFrameCodec().encode(
        compressGrpcMessage(GrpcCompression.gzip, payload),
        compressed: true,
      );
      transport.events.add(
        const GrpcBidiHeaders(
          status: 200,
          headers: [GrpcBidiHeader('grpc-encoding', 'gzip')],
        ),
      );
      transport.events.add(GrpcBidiData(frame));
      await _settle();

      expect(controller.messages, hasLength(1));
      expect((controller.messages.single.value as Map)['id'], 'zipped');
      expect(controller.messages.single.compressed, isTrue);
      expect(controller.error, isNull);
    });

    test('rejects an unsupported response encoding', () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport);
      tearDownCall(controller, transport);
      controller.open();

      transport.events.add(
        const GrpcBidiHeaders(
          status: 200,
          headers: [GrpcBidiHeader('grpc-encoding', 'br')],
        ),
      );
      await _settle();

      expect(controller.error, contains('Unsupported grpc-encoding "br"'));
      expect(controller.done, isTrue);
      expect(transport.cancelCalls, greaterThanOrEqualTo(1));
    });

    test('rejects a compressed frame with an invalid payload', () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport);
      tearDownCall(controller, transport);
      controller.open();

      transport.events.add(
        const GrpcBidiHeaders(
          status: 200,
          headers: [GrpcBidiHeader('grpc-encoding', 'gzip')],
        ),
      );
      transport.events.add(
        GrpcBidiData(
          GrpcFrameCodec().encode(
            Uint8List.fromList([1, 2, 3, 4]),
            compressed: true,
          ),
        ),
      );
      await _settle();

      expect(controller.error, contains('Could not decompress'));
      expect(controller.done, isTrue);
    });
  });

  group('gRPC status', () {
    test('exposes trailers status separately from the HTTP status', () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport);
      tearDownCall(controller, transport);
      controller.open();

      transport.events.add(const GrpcBidiHeaders(status: 200));
      transport.events.add(
        const GrpcBidiTrailers([
          GrpcBidiHeader('grpc-status', '5'),
          GrpcBidiHeader('grpc-message', 'missing%20item'),
        ]),
      );
      transport.events.add(const GrpcBidiComplete(status: 200));
      await _settle();

      expect(controller.status, 200);
      expect(controller.grpcStatus, 5);
      expect(controller.grpcMessage, 'missing item');
      expect(controller.grpcOk, isFalse);
    });

    test('missing grpc-status is not OK', () async {
      final transport = _FakeBidiTransport();
      final controller = controllerFor(transport);
      tearDownCall(controller, transport);
      controller.open();

      transport.events.add(const GrpcBidiHeaders(status: 200));
      transport.events.add(const GrpcBidiComplete(status: 200));
      await _settle();

      expect(controller.grpcStatus, isNull);
      expect(controller.grpcMessage, isNull);
      expect(controller.grpcOk, isFalse);
    });
  });
}
