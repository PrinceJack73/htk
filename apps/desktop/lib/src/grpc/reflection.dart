/// gRPC server reflection client and descriptor-to-schema conversion.
///
/// Reflection is a bidirectional stream whose messages are small protobuf
/// envelopes around `FileDescriptorProto` bytes. This client keeps those
/// messages as raw wire data so no generated reflection/descriptor classes are
/// needed, then hands the descriptors to the same [ProtoSchema] used by `.proto`
/// import.
library;

import 'dart:async';
import 'dart:typed_data';

import 'package:grpc/grpc.dart';

import 'proto_schema.dart';
import 'proto_wire.dart';

class GrpcReflectionException implements Exception {
  const GrpcReflectionException(this.message);

  final String message;

  @override
  String toString() => message;
}

class GrpcMethodInfo {
  const GrpcMethodInfo({
    required this.name,
    required this.inputType,
    required this.outputType,
    this.clientStreaming = false,
    this.serverStreaming = false,
  });

  final String name;
  final String inputType;
  final String outputType;
  final bool clientStreaming;
  final bool serverStreaming;

  String get streamingLabel => switch ((clientStreaming, serverStreaming)) {
    (_, true) => 'stream',
    (true, false) => 'client stream',
    _ => 'unary',
  };
}

class GrpcServiceInfo {
  const GrpcServiceInfo({required this.name, required this.methods});

  final String name;
  final List<GrpcMethodInfo> methods;
}

class GrpcReflectionResult {
  const GrpcReflectionResult({
    required this.schema,
    required this.services,
    required this.target,
    required this.descriptorFiles,
  });

  final ProtoSchema schema;
  final List<GrpcServiceInfo> services;
  final String target;
  final List<String> descriptorFiles;

  int get methodCount =>
      services.fold(0, (total, service) => total + service.methods.length);
}

class GrpcTarget {
  const GrpcTarget({
    required this.host,
    required this.port,
    required this.secure,
  });

  final String host;
  final int port;
  final bool secure;

  String get label => host.contains(':') ? '[$host]:$port' : '$host:$port';

  static GrpcTarget parse(String input, {required bool secure}) {
    var text = input.trim();
    if (text.isEmpty) {
      throw const GrpcReflectionException('Enter a gRPC target.');
    }
    if (text.contains('://')) {
      final uri = Uri.tryParse(text);
      if (uri == null || uri.host.isEmpty) {
        throw GrpcReflectionException('Invalid gRPC target "$input".');
      }
      final schemeSecure = uri.scheme == 'https' || uri.scheme == 'grpcs';
      final port = uri.hasPort ? uri.port : (schemeSecure ? 443 : 80);
      return GrpcTarget(host: uri.host, port: port, secure: schemeSecure);
    }
    text = text.replaceAll(RegExp(r'/+$'), '');
    if (text.isEmpty) {
      throw const GrpcReflectionException('Enter a gRPC target.');
    }
    if (text.startsWith('[')) {
      final close = text.indexOf(']');
      if (close <= 1) {
        throw GrpcReflectionException('Invalid gRPC target "$input".');
      }
      final host = text.substring(1, close);
      final rest = text.substring(close + 1);
      final port = rest.startsWith(':')
          ? _parsePort(rest.substring(1), input)
          : (secure ? 443 : 80);
      return GrpcTarget(host: host, port: port, secure: secure);
    }
    final firstColon = text.indexOf(':');
    final lastColon = text.lastIndexOf(':');
    if (firstColon > 0 && firstColon == lastColon) {
      return GrpcTarget(
        host: text.substring(0, firstColon),
        port: _parsePort(text.substring(firstColon + 1), input),
        secure: secure,
      );
    }
    if (lastColon > 0) {
      throw GrpcReflectionException(
        'Use [ipv6-address]:port for an IPv6 target.',
      );
    }
    return GrpcTarget(host: text, port: secure ? 443 : 80, secure: secure);
  }

  static int _parsePort(String value, String input) {
    final port = int.tryParse(value);
    if (port == null || port <= 0 || port > 65535) {
      throw GrpcReflectionException('Invalid port in gRPC target "$input".');
    }
    return port;
  }
}

class GrpcReflectionClient {
  const GrpcReflectionClient._();

  static const List<String> _paths = [
    '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo',
    '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo',
  ];

  static Future<GrpcReflectionResult> fetch({
    required String target,
    bool secure = true,
    Map<String, String> metadata = const {},
    Duration timeout = const Duration(seconds: 10),
  }) async {
    final endpoint = GrpcTarget.parse(target, secure: secure);
    final channel = ClientChannel(
      endpoint.host,
      port: endpoint.port,
      options: ChannelOptions(
        credentials: endpoint.secure
            ? const ChannelCredentials.secure()
            : const ChannelCredentials.insecure(),
        connectTimeout: timeout,
        connectionTimeout: timeout,
      ),
    );
    try {
      final (path, listResponse) = await _pickService(
        channel,
        metadata,
        timeout,
      );
      final services = parseServiceListResponse(listResponse);
      if (services.isEmpty) {
        throw const GrpcReflectionException(
          'The server returned no reflection services.',
        );
      }

      final descriptors = <Uint8List>[];
      final seen = <String>{};
      for (final service in services) {
        try {
          final response = await _request(
            channel,
            path,
            buildFileContainingSymbolRequest(service),
            metadata,
            timeout,
          );
          for (final file in parseFileDescriptorResponse(response)) {
            final name = _descriptorName(file);
            if (seen.add(name.isEmpty ? '${descriptors.length}' : name)) {
              descriptors.add(file);
            }
          }
        } on GrpcError catch (error) {
          throw _describe(error);
        }
      }
      if (descriptors.isEmpty) {
        throw const GrpcReflectionException(
          'Reflection returned no file descriptors.',
        );
      }
      final bundle = parseFileDescriptors(descriptors);
      return GrpcReflectionResult(
        schema: bundle.schema,
        services: bundle.services,
        target: endpoint.label,
        descriptorFiles: [for (final file in descriptors) _descriptorName(file)]
            .where((name) => name.isNotEmpty)
            .toList(),
      );
    } finally {
      await channel.shutdown();
    }
  }

  static Future<(String, Uint8List)> _pickService(
    ClientChannel channel,
    Map<String, String> metadata,
    Duration timeout,
  ) async {
    Object? lastError;
    for (final path in _paths) {
      try {
        final response = await _request(
          channel,
          path,
          buildListServicesRequest(),
          metadata,
          timeout,
        );
        return (path, response);
      } on GrpcError catch (error) {
        lastError = error;
        if (error.code == StatusCode.unimplemented) continue;
        throw _describe(error);
      }
    }
    throw GrpcReflectionException(
      lastError == null
          ? 'Server reflection is not available.'
          : 'Server reflection is not available (UNIMPLEMENTED).',
    );
  }

  static Future<Uint8List> _request(
    ClientChannel channel,
    String path,
    Uint8List request,
    Map<String, String> metadata,
    Duration timeout,
  ) async {
    final method = ClientMethod<List<int>, List<int>>(
      path,
      (value) => value,
      (value) => value,
    );
    final call = channel.createCall(
      method,
      Stream<List<int>>.value(request),
      CallOptions(timeout: timeout, metadata: metadata),
    );
    try {
      final response = await call.response.first.timeout(
        timeout + const Duration(seconds: 2),
      );
      return Uint8List.fromList(response);
    } on TimeoutException {
      throw const GrpcReflectionException(
        'Reflection timed out before the server replied.',
      );
    } finally {
      await call.cancel();
    }
  }

  static GrpcReflectionException _describe(GrpcError error) {
    final message = error.message?.trim();
    switch (error.code) {
      case StatusCode.unimplemented:
        return const GrpcReflectionException(
          'Server does not expose gRPC reflection (UNIMPLEMENTED).',
        );
      case StatusCode.unavailable:
        return GrpcReflectionException(
          'Could not connect to the gRPC server'
          '${message == null || message.isEmpty ? '.' : ': $message'}',
        );
      case StatusCode.deadlineExceeded:
        return const GrpcReflectionException(
          'The gRPC server did not answer before the deadline.',
        );
      case StatusCode.unauthenticated:
      case StatusCode.permissionDenied:
        return GrpcReflectionException(
          'The server rejected reflection authentication'
          '${message == null || message.isEmpty ? '.' : ': $message'}',
        );
      default:
        return GrpcReflectionException(
          'Reflection failed (${error.code})'
          '${message == null || message.isEmpty ? '.' : ': $message'}',
        );
    }
  }
}

Uint8List buildListServicesRequest({String host = ''}) {
  final writer = ProtoWireWriter();
  if (host.isNotEmpty) writer.stringField(1, host);
  writer.stringField(7, '');
  return writer.takeBytes();
}

Uint8List buildFileContainingSymbolRequest(String symbol, {String host = ''}) {
  final writer = ProtoWireWriter();
  if (host.isNotEmpty) writer.stringField(1, host);
  writer.stringField(4, symbol);
  return writer.takeBytes();
}

List<String> parseServiceListResponse(Uint8List response) {
  final message = ProtoWireMessage.parse(response);
  _throwServerError(message);
  final list = message.first(6);
  if (list?.bytes == null) return const [];
  final services = ProtoWireMessage.parse(list!.bytes!);
  return [
    for (final service in services.messages(1))
      if (service.string(1).isNotEmpty) service.string(1),
  ];
}

List<Uint8List> parseFileDescriptorResponse(Uint8List response) {
  final message = ProtoWireMessage.parse(response);
  _throwServerError(message);
  final files = message.first(4);
  if (files?.bytes == null) return const [];
  return ProtoWireMessage.parse(files!.bytes!).bytesList(1);
}

class GrpcDescriptorBundle {
  const GrpcDescriptorBundle({required this.schema, required this.services});

  final ProtoSchema schema;
  final List<GrpcServiceInfo> services;
}

/// Convert serialized `FileDescriptorProto` messages into one linked schema.
GrpcDescriptorBundle parseFileDescriptors(List<Uint8List> descriptors) {
  final messages = <String, _MessageInfo>{};
  final enums = <String, ProtoEnum>{};
  final services = <GrpcServiceInfo>[];
  final packages = <String>{};

  void addEnum(ProtoWireMessage source, String scope) {
    final name = source.string(1);
    if (name.isEmpty) return;
    final fullName = scope.isEmpty ? name : '$scope.$name';
    final value = ProtoEnum(fullName: fullName, name: name);
    for (final entry in source.messages(2)) {
      final entryName = entry.string(1);
      if (entryName.isEmpty) continue;
      value.values[entryName] = _int32(entry.intValue(2) ?? 0);
    }
    enums[fullName] = value;
  }

  void addMessage(ProtoWireMessage source, String scope, {String parent = ''}) {
    final name = source.string(1);
    if (name.isEmpty) return;
    final fullName = scope.isEmpty ? name : '$scope.$name';
    final info = _MessageInfo(
      fullName: fullName,
      name: name,
      parent: parent,
      mapEntry: _isMapEntry(source),
      fields: [for (final field in source.messages(2)) _parseField(field)],
    );
    messages[fullName] = info;
    for (final nested in source.messages(3)) {
      addMessage(nested, fullName, parent: fullName);
    }
    for (final nestedEnum in source.messages(4)) {
      addEnum(nestedEnum, fullName);
    }
  }

  for (final descriptor in descriptors) {
    final file = ProtoWireMessage.parse(descriptor);
    final package = file.string(2);
    if (package.isNotEmpty) packages.add(package);
    for (final message in file.messages(4)) {
      addMessage(message, package);
    }
    for (final enumValue in file.messages(5)) {
      addEnum(enumValue, package);
    }
    for (final service in file.messages(6)) {
      final serviceName = service.string(1);
      if (serviceName.isEmpty) continue;
      services.add(
        GrpcServiceInfo(
          name: package.isEmpty ? serviceName : '$package.$serviceName',
          methods: [
            for (final method in service.messages(2))
              if (method.string(1).isNotEmpty)
                GrpcMethodInfo(
                  name: method.string(1),
                  inputType: _cleanType(method.string(2)),
                  outputType: _cleanType(method.string(3)),
                  clientStreaming: (method.intValue(5) ?? 0) != 0,
                  serverStreaming: (method.intValue(6) ?? 0) != 0,
                ),
          ],
        ),
      );
    }
  }

  final schemaMessages = <String, ProtoMessage>{};
  for (final info in messages.values) {
    if (info.mapEntry) continue;
    final message = ProtoMessage(
      fullName: info.fullName,
      name: info.name,
      parent: info.parent,
    );
    for (final field in info.fields) {
      if (field.number <= 0 || field.name.isEmpty) continue;
      final mapEntry = field.repeated && field.type == 11
          ? messages[_cleanType(field.typeName)]
          : null;
      if (mapEntry != null && mapEntry.mapEntry) {
        final key = mapEntry.fields
            .where((entry) => entry.number == 1)
            .firstOrNull;
        final value = mapEntry.fields
            .where((entry) => entry.number == 2)
            .firstOrNull;
        message.addField(
          ProtoField(
            name: field.name,
            number: field.number,
            type: 'map',
            repeated: true,
            mapKey: key == null ? 'string' : _fieldTypeName(key),
            mapValue: value == null ? 'string' : _fieldTypeName(value),
          ),
        );
        continue;
      }
      message.addField(
        ProtoField(
          name: field.name,
          number: field.number,
          type: _fieldTypeName(field),
          repeated: field.repeated,
          optional: field.optional,
        ),
      );
    }
    schemaMessages[info.fullName] = message;
  }

  return GrpcDescriptorBundle(
    schema: ProtoSchema.withWellKnownTypes(
      package: packages.length == 1 ? packages.single : '',
      messages: schemaMessages,
      enums: enums,
    ),
    services: services,
  );
}

class _MessageInfo {
  const _MessageInfo({
    required this.fullName,
    required this.name,
    required this.parent,
    required this.mapEntry,
    required this.fields,
  });

  final String fullName;
  final String name;
  final String parent;
  final bool mapEntry;
  final List<_FieldInfo> fields;
}

class _FieldInfo {
  const _FieldInfo({
    required this.name,
    required this.number,
    required this.type,
    required this.typeName,
    required this.repeated,
    required this.optional,
  });

  final String name;
  final int number;
  final int type;
  final String typeName;
  final bool repeated;
  final bool optional;
}

_FieldInfo _parseField(ProtoWireMessage source) {
  final label = source.intValue(4) ?? 1;
  return _FieldInfo(
    name: source.string(1),
    number: _int32(source.intValue(3) ?? 0),
    type: source.intValue(5) ?? 0,
    typeName: _cleanType(source.string(6)),
    repeated: label == 3,
    optional: (source.intValue(17) ?? 0) != 0,
  );
}

bool _isMapEntry(ProtoWireMessage message) {
  final options = message.first(7);
  if (options?.bytes == null) return false;
  return ProtoWireMessage.parse(options!.bytes!).intValue(7) == 1;
}

String _fieldTypeName(_FieldInfo field) {
  if (field.type == 10 || field.type == 11 || field.type == 14) {
    if (field.typeName.isNotEmpty) return field.typeName;
  }
  return _scalarType(field.type);
}

String _scalarType(int type) => switch (type) {
  1 => 'double',
  2 => 'float',
  3 => 'int64',
  4 => 'uint64',
  5 => 'int32',
  6 => 'fixed64',
  7 => 'fixed32',
  8 => 'bool',
  9 => 'string',
  12 => 'bytes',
  13 => 'uint32',
  15 => 'sfixed32',
  16 => 'sfixed64',
  17 => 'sint32',
  18 => 'sint64',
  _ => 'bytes',
};

String _cleanType(String value) =>
    value.startsWith('.') ? value.substring(1) : value;

int _int32(int value) {
  final low = value & 0xffffffff;
  return low >= 0x80000000 ? low - 0x100000000 : low;
}

String _descriptorName(Uint8List descriptor) {
  try {
    return ProtoWireMessage.parse(descriptor).string(1);
  } on Object {
    return '';
  }
}

void _throwServerError(ProtoWireMessage response) {
  final field = response.first(7);
  if (field?.bytes == null) return;
  final error = ProtoWireMessage.parse(field!.bytes!);
  final message = error.string(2);
  throw GrpcReflectionException(
    'Server reflection error'
    '${message.isEmpty ? '.' : ': $message'}',
  );
}
