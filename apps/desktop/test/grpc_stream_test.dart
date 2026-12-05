import 'dart:async';
import 'dart:convert';

import 'package:fixnum/fixnum.dart';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/grpc_stream_dialog.dart';
import 'package:htk_desktop/src/grpc/grpc_compression.dart';
import 'package:htk_desktop/src/grpc/grpc_stream_controller.dart';
import 'package:htk_desktop/src/grpc/grpc_transport.dart';
import 'package:htk_desktop/src/grpc/proto_encode.dart';
import 'package:htk_desktop/src/grpc/proto_schema.dart';
import 'package:htk_desktop/src/grpc/proto_schema_store.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

const _source = '''
syntax = "proto3";
message Ping {
  string text = 1;
  int32 count = 2;
}
''';

proto.ApiStreamEvent _event(
  String kind, {
  int status = 0,
  List<int> data = const [],
  Map<String, String> headers = const {},
  Map<String, String> trailers = const {},
  String? error,
}) => proto.ApiStreamEvent(
  kind: kind,
  status: status,
  data: data,
  headers: [
    for (final entry in headers.entries)
      proto.Header(name: entry.key, value: entry.value),
  ],
  trailers: [
    for (final entry in trailers.entries)
      proto.Header(name: entry.key, value: entry.value),
  ],
  durationMs: Int64(12),
  finalUrl: 'https://api.example/demo.Pinger/Send',
  protocol: 'h2',
  error: error ?? '',
);

void main() {
  final schema = ProtoSchema.parse(_source);

  test('builds a framed gRPC request document with an auto transport', () {
    final document = buildGrpcStreamDocument(
      schema: schema,
      messageName: 'Ping',
      url: 'https://api.example/demo.Pinger/Send',
      messageJson: '{"text":"hello","count":2}',
      metadata: const {'x-tenant': 'demo'},
    );
    final decoded = jsonDecode(document) as Map<String, dynamic>;
    expect(decoded['method'], 'POST');
    expect(decoded['url'], 'https://api.example/demo.Pinger/Send');
    expect((decoded['settings'] as Map)['http_version'], 'auto');
    final headers = decoded['headers'] as List;
    expect(
      headers.any(
        (header) =>
            header['name'] == 'content-type' &&
            header['value'] == 'application/grpc+proto',
      ),
      isTrue,
    );
    expect(
      headers.any(
        (header) => header['name'] == 'x-tenant' && header['value'] == 'demo',
      ),
      isTrue,
    );
    expect((decoded['body'] as Map)['mode'], 'base64');
  });

  test('passes an explicit h2 or h3 transport into the document', () {
    for (final transport in [GrpcTransport.h2, GrpcTransport.h3]) {
      final document = buildGrpcStreamDocument(
        schema: schema,
        messageName: 'Ping',
        url: 'https://api.example/demo.Pinger/Send',
        messageJson: '{}',
        transport: transport,
      );
      final settings =
          (jsonDecode(document) as Map<String, dynamic>)['settings'] as Map;
      expect(settings['http_version'], transport.wireName);
    }
  });

  test('rejects insecure URLs and invalid JSON', () {
    expect(
      () => buildGrpcStreamDocument(
        schema: schema,
        messageName: 'Ping',
        url: 'http://api.example/demo.Pinger/Send',
        messageJson: '{}',
      ),
      throwsA(isA<GrpcStreamException>()),
    );
    expect(
      () => buildGrpcStreamDocument(
        schema: schema,
        messageName: 'Ping',
        url: 'https://api.example/demo.Pinger/Send',
        messageJson: '{',
      ),
      throwsA(isA<GrpcStreamException>()),
    );
  });

  test('builds a message template for the composer', () {
    final template = grpcMessageTemplate(schema, 'Ping');
    final decoded = jsonDecode(template) as Map;
    expect(decoded['text'], '');
    expect(decoded['count'], 0);
  });

  test('splits streamed data and decodes complete messages', () async {
    final events = StreamController<proto.ApiStreamEvent>();
    String? sent;
    final controller = GrpcStreamController(
      send: (document) {
        sent = document;
        return events.stream;
      },
      schema: schema,
      messageName: 'Ping',
      url: 'https://api.example/demo.Pinger/Send',
      messageJson: '{"text":"hi","count":2}',
    );
    addTearDown(controller.dispose);

    controller.start();
    expect(controller.running, isTrue);
    expect(sent, contains('application/grpc+proto'));

    final framed = GrpcFrameCodec().encode(
      encodeMessage(schema, 'Ping', {'text': 'one', 'count': 1}),
    );
    events.add(
      _event(
        'headers',
        status: 200,
        headers: {'content-type': 'application/grpc'},
      ),
    );
    events.add(_event('data', data: framed.sublist(0, 3)));
    events.add(_event('data', data: framed.sublist(3)));
    events.add(_event('data', data: framed));
    events.add(_event('trailers', trailers: {'grpc-status': '0'}));
    events.add(_event('complete', status: 200));
    await events.close();
    await Future<void>.delayed(Duration.zero);

    expect(controller.status, 200);
    expect(controller.headers['content-type'], 'application/grpc');
    expect(controller.trailers['grpc-status'], '0');
    expect(controller.messages, hasLength(2));
    expect(controller.messages.first.decoded, contains('"one"'));
    expect(controller.messages.last.decoded, contains('"one"'));
    expect(controller.running, isFalse);
    expect(controller.done, isTrue);
  });

  test('builds a gzip-compressed request with encoding and timeout', () {
    final document = buildGrpcStreamDocument(
      schema: schema,
      messageName: 'Ping',
      url: 'https://api.example/demo.Pinger/Send',
      messageJson: '{"text":"hello","count":2}',
      compression: GrpcCompression.gzip,
    );
    final decoded = jsonDecode(document) as Map<String, dynamic>;
    final headers = {
      for (final header in decoded['headers'] as List)
        header['name'] as String: header['value'] as String,
    };
    expect(headers['grpc-encoding'], 'gzip');
    expect(headers['grpc-accept-encoding'], contains('gzip'));
    expect(headers['grpc-timeout'], '60S');

    final body = decoded['body'] as Map;
    final framed = base64Decode(body['base64'] as String);
    expect(framed[0], 1, reason: 'compressed flag');
    final wirePayload = GrpcFrameCodec().decode(framed).message;
    final payload = decompressGrpcMessage(GrpcCompression.gzip, wirePayload);
    expect(decodeMessage(schema, 'Ping', payload), {
      'text': 'hello',
      'count': 2,
    });
  });

  test('decompresses inbound frames and exposes the gRPC status', () async {
    final events = StreamController<proto.ApiStreamEvent>();
    final controller = GrpcStreamController(
      send: (_) => events.stream,
      schema: schema,
      messageName: 'Ping',
      url: 'https://api.example/demo.Pinger/Send',
      messageJson: '{}',
    );
    addTearDown(controller.dispose);
    controller.start();

    final payload = encodeMessage(schema, 'Ping', {'text': 'zipped'});
    final framed = GrpcFrameCodec().encode(
      compressGrpcMessage(GrpcCompression.deflate, payload),
      compressed: true,
    );
    events.add(
      _event('headers', status: 200, headers: {'grpc-encoding': 'deflate'}),
    );
    events.add(_event('data', data: framed));
    events.add(
      _event(
        'trailers',
        trailers: {'grpc-status': '2', 'grpc-message': 'bad%20request'},
      ),
    );
    events.add(_event('complete', status: 200));
    await events.close();
    await Future<void>.delayed(Duration.zero);

    expect(controller.messages, hasLength(1));
    expect(controller.messages.single.decoded, contains('zipped'));
    expect(controller.messages.single.compressed, isTrue);
    expect(controller.status, 200);
    expect(controller.grpcStatus, 2);
    expect(controller.grpcMessage, 'bad request');
    expect(controller.grpcOk, isFalse);
  });

  test('surfaces an unsupported response encoding', () async {
    final events = StreamController<proto.ApiStreamEvent>();
    final controller = GrpcStreamController(
      send: (_) => events.stream,
      schema: schema,
      messageName: 'Ping',
      url: 'https://api.example/demo.Pinger/Send',
      messageJson: '{}',
    );
    addTearDown(controller.dispose);
    controller.start();

    events.add(
      _event('headers', status: 200, headers: {'grpc-encoding': 'br'}),
    );
    await events.close();
    await Future<void>.delayed(Duration.zero);

    expect(controller.error, contains('Unsupported grpc-encoding "br"'));
    expect(controller.done, isTrue);
  });

  test('reports stream errors', () async {
    final events = StreamController<proto.ApiStreamEvent>();
    final controller = GrpcStreamController(
      send: (_) => events.stream,
      schema: schema,
      messageName: 'Ping',
      url: 'https://api.example/demo.Pinger/Send',
      messageJson: '{}',
    );
    addTearDown(controller.dispose);
    controller.start();
    events.add(_event('error', error: 'boom'));
    await events.close();
    await Future<void>.delayed(Duration.zero);
    expect(controller.error, 'boom');
    expect(controller.done, isTrue);
  });

  testWidgets('composer sends and renders stream messages', (tester) async {
    tester.view.physicalSize = const Size(1400, 1000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    ProtoSchemaStore.instance.apply(schema, 'Ping', sourceName: 'test.proto');
    addTearDown(ProtoSchemaStore.instance.clear);

    final events = StreamController<proto.ApiStreamEvent>();
    String? sentDocument;
    final framed = GrpcFrameCodec().encode(
      encodeMessage(schema, 'Ping', {'text': 'hello', 'count': 1}),
    );
    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1400, 1000)),
            child: SizedBox(
              width: 1400,
              height: 1000,
              child: GrpcStreamDialog(
                send: (document) {
                  sentDocument = document;
                  return events.stream;
                },
                initialUrl: 'https://api.example/demo.Pinger/Send',
                onClose: () {},
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    expect(find.byKey(const ValueKey('grpc-stream-dialog')), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey('grpc-stream-compression-gzip')),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('grpc-stream-transport-h3')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('grpc-stream-send')));
    await tester.pump();
    expect(sentDocument, isNotNull);
    expect(
      (jsonDecode(sentDocument!) as Map)['settings']['http_version'],
      'h3',
    );
    final sentHeaders = {
      for (final header in (jsonDecode(sentDocument!) as Map)['headers'])
        header['name'] as String: header['value'] as String,
    };
    expect(sentHeaders['grpc-encoding'], 'gzip');
    expect(sentHeaders['grpc-timeout'], '60S');
    events.add(
      _event(
        'headers',
        status: 200,
        headers: {'content-type': 'application/grpc'},
      ),
    );
    events.add(_event('data', data: framed));
    events.add(_event('complete', status: 200));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('grpc-stream-status')), findsOneWidget);
    expect(find.byKey(const ValueKey('grpc-stream-message-0')), findsOneWidget);
    expect(find.textContaining('hello'), findsOneWidget);

    await events.close();
    await tester.pump();
  });

  testWidgets('shows a non-zero gRPC status separately from HTTP', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1400, 1000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    ProtoSchemaStore.instance.apply(schema, 'Ping', sourceName: 'test.proto');
    addTearDown(ProtoSchemaStore.instance.clear);

    final events = StreamController<proto.ApiStreamEvent>();
    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1400, 1000)),
            child: SizedBox(
              width: 1400,
              height: 1000,
              child: GrpcStreamDialog(
                send: (_) => events.stream,
                initialUrl: 'https://api.example/demo.Pinger/Send',
                onClose: () {},
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('grpc-stream-send')));
    await tester.pump();

    events.add(_event('headers', status: 200));
    events.add(
      _event(
        'trailers',
        trailers: {'grpc-status': '5', 'grpc-message': 'not%20found'},
      ),
    );
    events.add(_event('complete', status: 200));
    await tester.pump();
    await tester.pump();

    expect(find.text('HTTP 200'), findsOneWidget);
    expect(find.text('gRPC 5'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('grpc-stream-grpc-message')),
      findsOneWidget,
    );
    expect(find.textContaining('not found'), findsOneWidget);

    await events.close();
    await tester.pump();
  });
}
