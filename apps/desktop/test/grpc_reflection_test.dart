import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:grpc/grpc.dart';
import 'package:htk_desktop/src/grpc/reflection.dart';
import 'package:htk_desktop/src/grpc/proto_wire.dart';

ProtoWireWriter _field({
  required String name,
  required int number,
  required int type,
  String typeName = '',
  int label = 1,
  bool optional = false,
}) {
  final writer = ProtoWireWriter()
    ..stringField(1, name)
    ..varintField(3, number)
    ..varintField(4, label)
    ..varintField(5, type);
  if (typeName.isNotEmpty) writer.stringField(6, typeName);
  if (optional) writer.varintField(17, 1);
  return writer;
}

ProtoWireWriter _message(
  String name, {
  List<ProtoWireWriter> fields = const [],
  List<ProtoWireWriter> nested = const [],
  List<ProtoWireWriter> enums = const [],
  bool mapEntry = false,
}) {
  final writer = ProtoWireWriter()..stringField(1, name);
  for (final field in fields) {
    writer.messageField(2, field);
  }
  for (final message in nested) {
    writer.messageField(3, message);
  }
  for (final value in enums) {
    writer.messageField(4, value);
  }
  if (mapEntry) {
    writer.messageField(7, ProtoWireWriter()..varintField(7, 1));
  }
  return writer;
}

ProtoWireWriter _enum(String name, List<(String, int)> values) {
  final writer = ProtoWireWriter()..stringField(1, name);
  for (final (valueName, number) in values) {
    writer.messageField(
      2,
      ProtoWireWriter()
        ..stringField(1, valueName)
        ..varintField(2, number),
    );
  }
  return writer;
}

ProtoWireWriter _method(
  String name, {
  required String input,
  required String output,
  bool clientStreaming = false,
  bool serverStreaming = false,
}) {
  final writer = ProtoWireWriter()
    ..stringField(1, name)
    ..stringField(2, input)
    ..stringField(3, output);
  if (clientStreaming) writer.varintField(5, 1);
  if (serverStreaming) writer.varintField(6, 1);
  return writer;
}

ProtoWireWriter _service(String name, List<ProtoWireWriter> methods) {
  final writer = ProtoWireWriter()..stringField(1, name);
  for (final method in methods) {
    writer.messageField(2, method);
  }
  return writer;
}

ProtoWireWriter _file({
  required String name,
  required String package,
  List<ProtoWireWriter> messages = const [],
  List<ProtoWireWriter> enums = const [],
  List<ProtoWireWriter> services = const [],
}) {
  final writer = ProtoWireWriter()
    ..stringField(1, name)
    ..stringField(2, package)
    ..stringField(12, 'proto3');
  for (final message in messages) {
    writer.messageField(4, message);
  }
  for (final value in enums) {
    writer.messageField(5, value);
  }
  for (final service in services) {
    writer.messageField(6, service);
  }
  return writer;
}

void _varint(int value, BytesBuilder out) {
  var current = value;
  while (current >= 0x80) {
    out.addByte((current & 0x7f) | 0x80);
    current >>= 7;
  }
  out.addByte(current);
}

void _tag(int field, int wire, BytesBuilder out) =>
    _varint((field << 3) | wire, out);

void _scalar(int field, int value, BytesBuilder out) {
  _tag(field, 0, out);
  _varint(value, out);
}

void _string(int field, String value, BytesBuilder out) {
  final bytes = utf8.encode(value);
  _tag(field, 2, out);
  _varint(bytes.length, out);
  out.add(bytes);
}

class _FakeReflectionService extends Service {
  _FakeReflectionService(this.descriptor, this.serviceName) {
    $addMethod(
      ServiceMethod<List<int>, List<int>>(
        'ServerReflectionInfo',
        (call, requests) => _respond(requests),
        true,
        true,
        (value) => value,
        (value) => value,
      ),
    );
  }

  final Uint8List descriptor;
  final String serviceName;

  @override
  String get $name => 'grpc.reflection.v1alpha.ServerReflection';

  Stream<List<int>> _respond(Stream<List<int>> requests) async* {
    await for (final request in requests) {
      final message = ProtoWireMessage.parse(Uint8List.fromList(request));
      if (message.first(7) != null) {
        final list = ProtoWireWriter()
          ..messageField(1, ProtoWireWriter()..stringField(1, serviceName));
        yield (ProtoWireWriter()..messageField(6, list)).takeBytes();
        continue;
      }
      if (message.string(4).isNotEmpty) {
        final files = ProtoWireWriter()..bytesField(1, descriptor);
        yield (ProtoWireWriter()..messageField(4, files)).takeBytes();
        continue;
      }
      yield Uint8List(0);
    }
  }
}

void main() {
  test('parses services, enums and typed fields from descriptors', () {
    final ping = _message(
      'Ping',
      fields: [
        _field(name: 'text', number: 1, type: 9),
        _field(name: 'status', number: 2, type: 14, typeName: '.demo.Status'),
        _field(name: 'when', number: 3, type: 11, typeName: 'Timestamp'),
      ],
    );
    final status = _enum('Status', [
      ('STATUS_UNKNOWN', 0),
      ('STATUS_ACTIVE', 1),
    ]);
    final service = _service('Pinger', [
      _method(
        'Send',
        input: '.demo.Ping',
        output: '.demo.Ping',
        serverStreaming: true,
      ),
    ]);
    final file = _file(
      name: 'demo.proto',
      package: 'demo',
      messages: [ping],
      enums: [status],
      services: [service],
    );

    final bundle = parseFileDescriptors([file.takeBytes()]);
    final schema = bundle.schema;

    expect(schema.package, 'demo');
    expect(schema.message('demo.Ping'), isNotNull);
    expect(schema.message('demo.Ping')!.fieldsByNumber[1]!.type, 'string');
    expect(schema.message('demo.Ping')!.fieldsByNumber[2]!.type, 'demo.Status');
    expect(schema.resolveEnum('demo.Status')!.values['STATUS_ACTIVE'], 1);
    expect(schema.resolveMessage('Timestamp'), isNotNull);

    expect(bundle.services, hasLength(1));
    final method = bundle.services.single.methods.single;
    expect(bundle.services.single.name, 'demo.Pinger');
    expect(method.name, 'Send');
    expect(method.inputType, 'demo.Ping');
    expect(method.outputType, 'demo.Ping');
    expect(method.serverStreaming, isTrue);
    expect(method.streamingLabel, 'stream');
  });

  test('converts synthetic map-entry messages into map fields', () {
    final entry = _message(
      'ScoresEntry',
      mapEntry: true,
      fields: [
        _field(name: 'key', number: 1, type: 9),
        _field(name: 'value', number: 2, type: 5),
      ],
    );
    final ping = _message(
      'Ping',
      fields: [
        _field(
          name: 'scores',
          number: 1,
          type: 11,
          typeName: '.demo.Ping.ScoresEntry',
          label: 3,
        ),
      ],
      nested: [entry],
    );
    final file = _file(name: 'demo.proto', package: 'demo', messages: [ping]);

    final schema = parseFileDescriptors([file.takeBytes()]).schema;
    final field = schema.message('demo.Ping')!.fieldsByNumber[1]!;
    expect(field.type, 'map');
    expect(field.repeated, isTrue);
    expect(field.mapKey, 'string');
    expect(field.mapValue, 'int32');
    expect(schema.message('demo.Ping.ScoresEntry'), isNull);
    expect(schema.userMessages.map((message) => message.name), ['Ping']);
  });

  test('decodes a message using reflected descriptors', () {
    final ping = _message(
      'Ping',
      fields: [
        _field(name: 'text', number: 1, type: 9),
        _field(name: 'status', number: 2, type: 14, typeName: '.demo.Status'),
      ],
    );
    final status = _enum('Status', [
      ('STATUS_UNKNOWN', 0),
      ('STATUS_ACTIVE', 1),
    ]);
    final file = _file(
      name: 'demo.proto',
      package: 'demo',
      messages: [ping],
      enums: [status],
    );
    final schema = parseFileDescriptors([file.takeBytes()]).schema;

    final payload = BytesBuilder();
    _string(1, 'hello', payload);
    _scalar(2, 1, payload);

    final text = schema.decodeToString(payload.takeBytes(), 'demo.Ping');
    expect(text, contains('text: "hello"'));
    expect(text, contains('status: STATUS_ACTIVE'));
  });

  test('parses service-list and file-descriptor responses', () {
    final list = ProtoWireWriter()
      ..messageField(1, ProtoWireWriter()..stringField(1, 'demo.Pinger'));
    final listResponse = ProtoWireWriter()..messageField(6, list);
    expect(parseServiceListResponse(listResponse.takeBytes()), ['demo.Pinger']);

    final descriptor = _file(
      name: 'demo.proto',
      package: 'demo',
      messages: [_message('Ping')],
    ).takeBytes();
    final fileResponse = ProtoWireWriter()
      ..messageField(4, ProtoWireWriter()..bytesField(1, descriptor));
    expect(
      parseFileDescriptorResponse(fileResponse.takeBytes()).single,
      descriptor,
    );
  });

  test('surfaces reflection error responses', () {
    final error = ProtoWireWriter()
      ..varintField(1, 5)
      ..stringField(2, 'symbol not found');
    final response = ProtoWireWriter()..messageField(7, error);
    expect(
      () => parseServiceListResponse(response.takeBytes()),
      throwsA(
        isA<GrpcReflectionException>().having(
          (error) => error.message,
          'message',
          contains('symbol not found'),
        ),
      ),
    );
  });

  test('builds list and symbol reflection requests', () {
    final list = ProtoWireMessage.parse(buildListServicesRequest());
    expect(list.string(7), '');
    expect(list.first(7), isNotNull);

    final symbol = ProtoWireMessage.parse(
      buildFileContainingSymbolRequest('demo.Pinger'),
    );
    expect(symbol.string(4), 'demo.Pinger');
  });

  test('fetches reflection from a local gRPC server end to end', () async {
    final descriptor = _file(
      name: 'demo.proto',
      package: 'demo',
      messages: [
        _message('Ping', fields: [_field(name: 'text', number: 1, type: 9)]),
      ],
      services: [
        _service('Pinger', [
          _method('Send', input: '.demo.Ping', output: '.demo.Ping'),
        ]),
      ],
    ).takeBytes();
    final server = Server.create(
      services: [_FakeReflectionService(descriptor, 'demo.Pinger')],
    );
    await server.serve(address: InternetAddress.loopbackIPv4, port: 0);
    try {
      final result = await GrpcReflectionClient.fetch(
        target: '127.0.0.1:${server.port}',
        secure: false,
        timeout: const Duration(seconds: 5),
      );
      expect(result.services.single.name, 'demo.Pinger');
      expect(result.services.single.methods.single.name, 'Send');
      expect(result.schema.message('demo.Ping'), isNotNull);
      expect(result.descriptorFiles, ['demo.proto']);
    } finally {
      await server.shutdown();
    }
  });

  test('parses targets and rejects malformed ports', () {
    expect(() {
      final target = GrpcTarget.parse('localhost:50051', secure: false);
      expect(target.host, 'localhost');
      expect(target.port, 50051);
      expect(target.secure, isFalse);
    }, returnsNormally);
    expect(() {
      final target = GrpcTarget.parse('https://api.test:8443', secure: false);
      expect(target.host, 'api.test');
      expect(target.port, 8443);
      expect(target.secure, isTrue);
    }, returnsNormally);
    expect(
      () => GrpcTarget.parse('[::1]:50051', secure: false),
      returnsNormally,
    );
    expect(
      () => GrpcTarget.parse('localhost:notaport', secure: false),
      throwsA(isA<GrpcReflectionException>()),
    );
  });
}
