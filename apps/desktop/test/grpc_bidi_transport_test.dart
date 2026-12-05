import 'dart:async';
import 'dart:convert';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/grpc_bidi_dialog.dart';
import 'package:htk_desktop/src/grpc/grpc_bidi_transport.dart';
import 'package:htk_desktop/src/grpc/grpc_transport.dart';
import 'package:htk_desktop/src/grpc/htk_grpc_bidi_transport.dart';
import 'package:htk_desktop/src/grpc/proto_encode.dart';
import 'package:htk_desktop/src/grpc/proto_schema.dart';
import 'package:htk_desktop/src/grpc/proto_schema_store.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

const _source = '''
syntax = "proto3";
message Ping { string text = 1; }
''';

proto.ApiStreamEvent _event(
  String kind, {
  int status = 0,
  List<int> data = const [],
  Map<String, String> headers = const {},
  Map<String, String> trailers = const {},
  String error = '',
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
  finalUrl: 'https://api.example/demo.Pinger/Chat',
  protocol: 'h2',
  error: error,
);

void main() {
  test('maps daemon messages to the neutral transport', () async {
    final outbound = <proto.ApiStreamClientMessage>[];
    final inbound = StreamController<proto.ApiStreamEvent>();
    final transport = HtkGrpcBidiTransport(
      start: (messages) {
        messages.listen(outbound.add);
        return inbound.stream;
      },
    );
    final events = <GrpcBidiEvent>[];
    final sub = transport
        .open(
          url: 'https://api.example/demo.Pinger/Chat',
          metadata: const {'x-tenant': 'demo'},
        )
        .listen(events.add);
    await Future<void>.delayed(Duration.zero);

    expect(outbound, hasLength(1));
    expect(outbound.first.kind, 'open');
    expect(outbound.first.document, contains('application/grpc+proto'));
    expect(outbound.first.document, contains('"http_version":"auto"'));

    transport.send([1, 2, 3]);
    await Future<void>.delayed(Duration.zero);
    expect(outbound.last.kind, 'data');
    expect(outbound.last.data, [1, 2, 3]);

    inbound.add(
      _event(
        'headers',
        status: 200,
        headers: {'content-type': 'application/grpc'},
      ),
    );
    inbound.add(_event('data', data: [4, 5]));
    inbound.add(_event('trailers', trailers: {'grpc-status': '0'}));
    inbound.add(_event('complete', status: 200));
    await Future<void>.delayed(Duration.zero);

    expect(events.whereType<GrpcBidiHeaders>().single.status, 200);
    expect(events.whereType<GrpcBidiData>().single.data, [4, 5]);
    expect(
      events.whereType<GrpcBidiTrailers>().single.trailers.single.value,
      '0',
    );
    expect(events.whereType<GrpcBidiComplete>().single.durationMs, 12);

    await transport.closeSend();
    expect(outbound.last.kind, 'close');
    await sub.cancel();
    await inbound.close();
  });

  test('passes an explicit transport into the bidi request document', () async {
    final documents = <String>[];
    final inbound = StreamController<proto.ApiStreamEvent>();
    final transport = HtkGrpcBidiTransport(
      start: (messages) {
        messages.listen((message) => documents.add(message.document));
        return inbound.stream;
      },
      transport: GrpcTransport.h3,
    );
    final sub = transport
        .open(url: 'https://api.example/demo.Pinger/Chat', metadata: const {})
        .listen((_) {});
    await Future<void>.delayed(Duration.zero);
    expect(documents.single, contains('"http_version":"h3"'));
    await sub.cancel();
    await inbound.close();
  });

  testWidgets('bidi dialog sends messages and renders responses', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1400, 1000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final schema = ProtoSchema.parse(_source);
    ProtoSchemaStore.instance.apply(schema, 'Ping', sourceName: 'test.proto');
    addTearDown(ProtoSchemaStore.instance.clear);

    final inbound = StreamController<proto.ApiStreamEvent>();
    final outbound = <proto.ApiStreamClientMessage>[];
    Stream<proto.ApiStreamEvent> start(
      Stream<proto.ApiStreamClientMessage> messages,
    ) {
      messages.listen(outbound.add);
      return inbound.stream;
    }

    final framed = GrpcFrameCodec().encode(
      encodeMessage(schema, 'Ping', {'text': 'pong'}),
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
              child: GrpcBidiDialog(
                bidiSend: start,
                initialUrl: 'https://api.example/demo.Pinger/Chat',
                onClose: () {},
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    await tester.tap(
      find.byKey(const ValueKey('grpc-bidi-compression-deflate')),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('grpc-bidi-transport-h3')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('grpc-bidi-send')));
    await tester.pump();
    expect(outbound.first.kind, 'open');
    expect(
      (jsonDecode(outbound.first.document) as Map)['settings']['http_version'],
      'h3',
    );
    final openHeaders = {
      for (final header
          in (jsonDecode(outbound.first.document) as Map)['headers'])
        header['name'] as String: header['value'] as String,
    };
    expect(openHeaders['grpc-encoding'], 'deflate');
    expect(openHeaders['grpc-timeout'], '60S');
    expect(openHeaders['grpc-accept-encoding'], contains('gzip'));
    expect(outbound.any((message) => message.kind == 'data'), isTrue);

    await tester.tap(find.byKey(const ValueKey('grpc-bidi-close-send')));
    await tester.pump();
    expect(outbound.last.kind, 'close');

    inbound.add(_event('headers', status: 200));
    inbound.add(_event('data', data: framed));
    inbound.add(_event('complete', status: 200));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('grpc-bidi-message-0')), findsOneWidget);
    expect(find.textContaining('pong'), findsOneWidget);

    await inbound.close();
    await tester.pump();
  });

  testWidgets('bidi dialog shows the gRPC status and message', (tester) async {
    tester.view.physicalSize = const Size(1400, 1000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final schema = ProtoSchema.parse(_source);
    ProtoSchemaStore.instance.apply(schema, 'Ping', sourceName: 'test.proto');
    addTearDown(ProtoSchemaStore.instance.clear);

    final inbound = StreamController<proto.ApiStreamEvent>();
    final outbound = <proto.ApiStreamClientMessage>[];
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
              child: GrpcBidiDialog(
                bidiSend: (messages) {
                  messages.listen(outbound.add);
                  return inbound.stream;
                },
                initialUrl: 'https://api.example/demo.Pinger/Chat',
                onClose: () {},
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('grpc-bidi-send')));
    await tester.pump();

    inbound.add(_event('headers', status: 200));
    inbound.add(
      _event(
        'trailers',
        trailers: {'grpc-status': '13', 'grpc-message': 'server%20down'},
      ),
    );
    inbound.add(_event('complete', status: 200));
    await tester.pump();
    await tester.pump();

    expect(find.text('HTTP 200'), findsOneWidget);
    expect(find.text('gRPC 13'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('grpc-bidi-grpc-message')),
      findsOneWidget,
    );
    expect(find.textContaining('server down'), findsOneWidget);

    await inbound.close();
    await tester.pump();
  });
}
