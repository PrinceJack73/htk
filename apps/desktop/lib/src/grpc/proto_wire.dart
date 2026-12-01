/// Small protobuf wire reader/writer used by the gRPC reflection client.
///
/// Reflection and descriptor messages are consumed as raw bytes so the desktop
/// app does not need generated code for `grpc.reflection` or
/// `google.protobuf.FileDescriptorProto`. The main schema decoder reuses the
/// same wire rules in `proto_schema.dart`.
library;

import 'dart:convert';
import 'dart:typed_data';

class ProtoWireException implements Exception {
  const ProtoWireException(this.message);

  final String message;

  @override
  String toString() => message;
}

class ProtoWireField {
  const ProtoWireField({
    required this.number,
    required this.wireType,
    this.varint,
    this.bytes,
  });

  final int number;
  final int wireType;

  /// Set for wire type 0.
  final int? varint;

  /// Set for wire types 1, 2 and 5 (fixed-width or length-delimited).
  final Uint8List? bytes;

  String get string {
    final value = bytes;
    if (value == null) return '';
    return utf8.decode(value, allowMalformed: true);
  }
}

class ProtoWireMessage {
  ProtoWireMessage(this.fields);

  factory ProtoWireMessage.parse(Uint8List bytes) {
    final fields = <ProtoWireField>[];
    final reader = ProtoWireReader(bytes);
    while (!reader.done) {
      final tag = reader.readVarint();
      if (tag == null) {
        throw const ProtoWireException('Truncated protobuf field tag.');
      }
      final number = tag >> 3;
      final wireType = tag & 7;
      switch (wireType) {
        case 0:
          final value = reader.readVarint();
          if (value == null) {
            throw const ProtoWireException('Truncated varint field.');
          }
          fields.add(
            ProtoWireField(number: number, wireType: 0, varint: value),
          );
          break;
        case 1:
          final value = reader.readBytes(8);
          if (value == null) {
            throw const ProtoWireException('Truncated 64-bit field.');
          }
          fields.add(ProtoWireField(number: number, wireType: 1, bytes: value));
          break;
        case 2:
          final length = reader.readVarint();
          if (length == null || length < 0) {
            throw const ProtoWireException('Invalid length-delimited field.');
          }
          final value = reader.readBytes(length);
          if (value == null) {
            throw const ProtoWireException('Truncated length-delimited field.');
          }
          fields.add(ProtoWireField(number: number, wireType: 2, bytes: value));
          break;
        case 5:
          final value = reader.readBytes(4);
          if (value == null) {
            throw const ProtoWireException('Truncated 32-bit field.');
          }
          fields.add(ProtoWireField(number: number, wireType: 5, bytes: value));
          break;
        default:
          throw ProtoWireException('Unsupported protobuf wire type $wireType.');
      }
    }
    return ProtoWireMessage(fields);
  }

  final List<ProtoWireField> fields;

  Iterable<ProtoWireField> named(int number) =>
      fields.where((field) => field.number == number);

  ProtoWireField? first(int number) {
    for (final field in fields) {
      if (field.number == number) return field;
    }
    return null;
  }

  int? intValue(int number) => first(number)?.varint;

  String string(int number) {
    final field = first(number);
    return field == null ? '' : field.string;
  }

  Uint8List? bytes(int number) => first(number)?.bytes;

  List<Uint8List> bytesList(int number) => [
    for (final field in named(number))
      if (field.bytes != null) field.bytes!,
  ];

  List<ProtoWireMessage> messages(int number) => [
    for (final field in named(number))
      if (field.bytes != null) ProtoWireMessage.parse(field.bytes!),
  ];
}

class ProtoWireReader {
  ProtoWireReader(this.bytes);

  final Uint8List bytes;
  int offset = 0;

  bool get done => offset >= bytes.length;
  int get remaining => bytes.length - offset;

  int? readVarint() {
    var value = 0;
    var shift = 0;
    while (offset < bytes.length && shift < 64) {
      final byte = bytes[offset++];
      value |= (byte & 0x7f) << shift;
      if (byte & 0x80 == 0) return value;
      shift += 7;
    }
    return null;
  }

  Uint8List? readBytes(int length) {
    if (length < 0 || offset + length > bytes.length) return null;
    final value = Uint8List.sublistView(bytes, offset, offset + length);
    offset += length;
    return value;
  }
}

class ProtoWireWriter {
  final BytesBuilder _out = BytesBuilder();

  void varintField(int number, int value) {
    _varint((number << 3) | 0);
    _varint(value);
  }

  void stringField(int number, String value) =>
      bytesField(number, utf8.encode(value));

  void bytesField(int number, List<int> value) {
    _varint((number << 3) | 2);
    _varint(value.length);
    _out.add(value);
  }

  void messageField(int number, ProtoWireWriter value) =>
      bytesField(number, value.takeBytes());

  Uint8List takeBytes() => _out.takeBytes();

  void _varint(int value) {
    var current = value;
    while (current >= 0x80) {
      _out.addByte((current & 0x7f) | 0x80);
      current >>= 7;
    }
    _out.addByte(current);
  }
}
