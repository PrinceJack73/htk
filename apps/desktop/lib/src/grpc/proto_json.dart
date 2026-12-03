/// Schema-aware decoding of protobuf wire bytes into JSON-like Dart values.
///
/// This is the decode half of the gRPC composer's message codec. It mirrors
/// the encoder in `proto_encode.dart` but deliberately lives in a separate
/// library so the composer can preview responses (and decode frames) without
/// pulling in the encoder. The existing transcript decoder in
/// `proto_schema.dart` is untouched.
///
/// Decoded messages use the field names declared in the schema (usually
/// `snake_case`). Enum values are emitted as their declared names when known,
/// unknown numeric enum values stay numeric, bytes become standard base64
/// strings, and map keys are stringified so the result is JSON-encodable.
///
/// Well-known types are unpacked into their conventional proto-JSON shapes:
/// Timestamp/Duration become strings, wrappers become their scalar value,
/// FieldMask becomes a comma-separated string, and Struct/Value/ListValue
/// become plain maps, lists and scalars. Any remains
/// `{type_url, value: <base64>}` because unpacking it would require knowing
/// which type the peer intended.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'proto_schema.dart';

class ProtoDecodeException implements Exception {
  const ProtoDecodeException(this.message);

  final String message;

  @override
  String toString() => message;
}

const Object _notWellKnown = Object();

/// Decode [bytes] as [messageName] into JSON-like Dart values.
///
/// Message values become `Map<String, dynamic>`, repeated fields become
/// `List<dynamic>`, bytes become base64 strings and 64-bit integers stay as
/// Dart `int`s. For a well-known wrapper message the result may be a scalar
/// rather than a map (see the library docs).
Object? decodeMessage(
  ProtoSchema schema,
  String messageName,
  Uint8List bytes, {
  int maxDepth = 64,
}) {
  final root = schema.message(messageName);
  if (root == null) {
    throw ProtoDecodeException('Unknown message "$messageName".');
  }
  return _Decoder(schema, maxDepth).decode(root, bytes, 0, messageName);
}

class _Decoder {
  _Decoder(this.schema, this.maxDepth);

  final ProtoSchema schema;
  final int maxDepth;

  Object? decode(
    ProtoMessage message,
    Uint8List bytes,
    int depth,
    String path,
  ) {
    if (depth > maxDepth) {
      throw ProtoDecodeException(
        'Message "$path" exceeds the maximum nesting depth of $maxDepth.',
      );
    }
    final reader = _Reader(bytes);
    final values = <String, dynamic>{};
    while (!reader.done) {
      final tag = reader.readVarint();
      if (tag == null) {
        throw ProtoDecodeException(
          'Truncated field tag while decoding "$path".',
        );
      }
      final number = tag >> 3;
      final wire = tag & 7;
      if (number <= 0) {
        throw ProtoDecodeException(
          'Invalid field number $number while decoding "$path".',
        );
      }
      final field = message.fieldsByNumber[number];
      if (field == null) {
        _skip(reader, wire, path);
        continue;
      }
      _readField(values, reader, message, field, wire, depth, path);
    }
    final wellKnown = _decodeWellKnown(message, values);
    return identical(wellKnown, _notWellKnown) ? values : wellKnown;
  }

  void _readField(
    Map<String, dynamic> values,
    _Reader reader,
    ProtoMessage parent,
    ProtoField field,
    int wire,
    int depth,
    String path,
  ) {
    final fieldPath = '$path.${field.name}';
    if (field.type == 'map') {
      _readMap(values, reader, parent, field, wire, depth, fieldPath);
      return;
    }
    final messageType = schema.resolveMessage(
      field.type,
      from: parent.fullName,
    );
    final enumType = schema.resolveEnum(field.type, from: parent.fullName);
    if (field.repeated) {
      final list = values.putIfAbsent(field.name, () => <dynamic>[]);
      if (list is! List<dynamic>) {
        throw ProtoDecodeException(
          'Field "$fieldPath" was decoded twice with different shapes.',
        );
      }
      if (messageType != null) {
        _expectWire(wire, 2, fieldPath);
        list.add(
          decode(
            messageType,
            _readLengthDelimited(reader, fieldPath),
            depth + 1,
            '$fieldPath[${list.length}]',
          ),
        );
        return;
      }
      if ((enumType != null || _isPackable(field.type)) && wire == 2) {
        final packed = _Reader(_readLengthDelimited(reader, fieldPath));
        while (!packed.done) {
          list.add(
            _readValue(
              packed,
              field.type,
              _wireType(field.type),
              enumType,
              fieldPath,
            ),
          );
        }
        return;
      }
      list.add(_readValue(reader, field.type, wire, enumType, fieldPath));
      return;
    }
    if (messageType != null) {
      _expectWire(wire, 2, fieldPath);
      values[field.name] = decode(
        messageType,
        _readLengthDelimited(reader, fieldPath),
        depth + 1,
        fieldPath,
      );
      return;
    }
    values[field.name] = _readValue(
      reader,
      field.type,
      wire,
      enumType,
      fieldPath,
    );
  }

  void _readMap(
    Map<String, dynamic> values,
    _Reader reader,
    ProtoMessage parent,
    ProtoField field,
    int wire,
    int depth,
    String fieldPath,
  ) {
    _expectWire(wire, 2, fieldPath);
    final entry = _Reader(_readLengthDelimited(reader, fieldPath));
    Object? key;
    Object? value;
    while (!entry.done) {
      final tag = entry.readVarint();
      if (tag == null) {
        throw ProtoDecodeException(
          'Truncated map entry tag while decoding "$fieldPath".',
        );
      }
      final number = tag >> 3;
      final entryWire = tag & 7;
      if (number == 1) {
        key = _readValue(entry, field.mapKey, entryWire, null, fieldPath);
      } else if (number == 2) {
        final messageType = schema.resolveMessage(
          field.mapValue,
          from: parent.fullName,
        );
        final enumType = schema.resolveEnum(
          field.mapValue,
          from: parent.fullName,
        );
        if (messageType != null) {
          _expectWire(entryWire, 2, fieldPath);
          value = decode(
            messageType,
            _readLengthDelimited(entry, fieldPath),
            depth + 1,
            fieldPath,
          );
        } else {
          value = _readValue(
            entry,
            field.mapValue,
            entryWire,
            enumType,
            fieldPath,
          );
        }
      } else {
        _skip(entry, entryWire, fieldPath);
      }
    }
    final resolvedKey = key ?? _defaultValue(field.mapKey, parent.fullName);
    final resolvedValue =
        value ?? _defaultValue(field.mapValue, parent.fullName);
    final map = values.putIfAbsent(field.name, () => <String, dynamic>{});
    if (map is! Map<String, dynamic>) {
      throw ProtoDecodeException(
        'Field "$fieldPath" was decoded twice with different shapes.',
      );
    }
    map[_stringKey(resolvedKey)] = resolvedValue;
  }

  Object? _readValue(
    _Reader reader,
    String type,
    int wire,
    ProtoEnum? enumType,
    String path,
  ) {
    if (enumType != null) {
      _expectWire(wire, 0, path);
      final number = reader.readVarint();
      if (number == null) {
        throw ProtoDecodeException(
          'Truncated enum value while decoding "$path".',
        );
      }
      final name = _enumName(enumType, number);
      return name ?? number;
    }
    switch (type) {
      case 'double':
        _expectWire(wire, 1, path);
        final bytes = _readFixed(reader, 8, path);
        return ByteData.sublistView(bytes).getFloat64(0, Endian.little);
      case 'float':
        _expectWire(wire, 5, path);
        final bytes = _readFixed(reader, 4, path);
        return ByteData.sublistView(bytes).getFloat32(0, Endian.little);
      case 'int32':
      case 'sint32':
      case 'sfixed32':
        if (type == 'sfixed32') {
          _expectWire(wire, 5, path);
          final bytes = _readFixed(reader, 4, path);
          return ByteData.sublistView(bytes).getInt32(0, Endian.little);
        }
        _expectWire(wire, 0, path);
        final raw = _readVarint(reader, path);
        if (type == 'sint32') return _zigzag32(raw);
        return _int32(raw);
      case 'int64':
      case 'sint64':
      case 'sfixed64':
        if (type == 'sfixed64') {
          _expectWire(wire, 1, path);
          final bytes = _readFixed(reader, 8, path);
          return ByteData.sublistView(bytes).getInt64(0, Endian.little);
        }
        _expectWire(wire, 0, path);
        final raw = _readVarint(reader, path);
        if (type == 'sint64') return _zigzag64(raw);
        return raw;
      case 'uint32':
      case 'fixed32':
        if (type == 'fixed32') {
          _expectWire(wire, 5, path);
          final bytes = _readFixed(reader, 4, path);
          return ByteData.sublistView(bytes).getUint32(0, Endian.little);
        }
        _expectWire(wire, 0, path);
        return _readVarint(reader, path) & 0xffffffff;
      case 'uint64':
      case 'fixed64':
        if (type == 'fixed64') {
          _expectWire(wire, 1, path);
          final bytes = _readFixed(reader, 8, path);
          return ByteData.sublistView(bytes).getInt64(0, Endian.little);
        }
        _expectWire(wire, 0, path);
        return _readVarint(reader, path);
      case 'bool':
        _expectWire(wire, 0, path);
        return _readVarint(reader, path) != 0;
      case 'string':
        _expectWire(wire, 2, path);
        return utf8.decode(
          _readLengthDelimited(reader, path),
          allowMalformed: true,
        );
      case 'bytes':
        _expectWire(wire, 2, path);
        return base64.encode(_readLengthDelimited(reader, path));
      default:
        // Unknown scalar type: keep the payload visible rather than failing
        // the whole message. Length-delimited data is the only safe guess.
        _expectWire(wire, 2, path);
        return base64.encode(_readLengthDelimited(reader, path));
    }
  }

  Object? _decodeWellKnown(ProtoMessage message, Map<String, dynamic> values) {
    switch (message.fullName) {
      case 'google.protobuf.Timestamp':
        return _formatTimestamp(values);
      case 'google.protobuf.Duration':
        return _formatDuration(values);
      case 'google.protobuf.Any':
        return <String, dynamic>{
          if ((values['type_url'] as String?)?.isNotEmpty ?? false)
            'type_url': values['type_url'],
          'value': values['value'] ?? '',
        };
      case 'google.protobuf.Empty':
        return <String, dynamic>{};
      case 'google.protobuf.FieldMask':
        final paths = values['paths'];
        return paths is List ? paths.join(',') : '';
      case 'google.protobuf.Struct':
        final fields = values['fields'];
        return fields is Map
            ? Map<String, dynamic>.from(fields)
            : <String, dynamic>{};
      case 'google.protobuf.Value':
        if (values.containsKey('null_value')) return null;
        if (values.containsKey('number_value')) return values['number_value'];
        if (values.containsKey('string_value')) return values['string_value'];
        if (values.containsKey('bool_value')) return values['bool_value'];
        if (values.containsKey('struct_value')) return values['struct_value'];
        if (values.containsKey('list_value')) return values['list_value'];
        return null;
      case 'google.protobuf.ListValue':
        final list = values['values'];
        return list is List ? list : <dynamic>[];
      case 'google.protobuf.DoubleValue':
      case 'google.protobuf.FloatValue':
      case 'google.protobuf.Int64Value':
      case 'google.protobuf.UInt64Value':
      case 'google.protobuf.Int32Value':
      case 'google.protobuf.UInt32Value':
      case 'google.protobuf.BoolValue':
      case 'google.protobuf.StringValue':
      case 'google.protobuf.BytesValue':
        final field = message.fieldsByNumber[1];
        if (field == null) return null;
        return values['value'] ?? _defaultValue(field.type, message.fullName);
      default:
        return _notWellKnown;
    }
  }

  Object? _defaultValue(String type, String scope) {
    if (schema.resolveMessage(type, from: scope) != null) return null;
    final enumType = schema.resolveEnum(type, from: scope);
    if (enumType != null) {
      return _enumName(enumType, 0) ?? 0;
    }
    return switch (type) {
      'bool' => false,
      'string' => '',
      'bytes' => '',
      'double' || 'float' => 0.0,
      _ => 0,
    };
  }
}

class _Reader {
  _Reader(this.bytes);

  final Uint8List bytes;
  int offset = 0;

  bool get done => offset >= bytes.length;

  int? readVarint() {
    var result = 0;
    var shift = 0;
    while (offset < bytes.length && shift < 64) {
      final byte = bytes[offset++];
      result |= (byte & 0x7f) << shift;
      if (byte & 0x80 == 0) return result;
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

int _readVarint(_Reader reader, String path) {
  final value = reader.readVarint();
  if (value == null) {
    throw ProtoDecodeException('Truncated varint while decoding "$path".');
  }
  return value;
}

Uint8List _readFixed(_Reader reader, int length, String path) {
  final value = reader.readBytes(length);
  if (value == null) {
    throw ProtoDecodeException(
      'Truncated $length-byte value while decoding "$path".',
    );
  }
  return value;
}

Uint8List _readLengthDelimited(_Reader reader, String path) {
  final length = reader.readVarint();
  if (length == null || length < 0) {
    throw ProtoDecodeException('Invalid length prefix while decoding "$path".');
  }
  final value = reader.readBytes(length);
  if (value == null) {
    throw ProtoDecodeException(
      'Truncated length-delimited value while decoding "$path".',
    );
  }
  return value;
}

void _skip(_Reader reader, int wire, String path) {
  switch (wire) {
    case 0:
      _readVarint(reader, path);
      return;
    case 1:
      _readFixed(reader, 8, path);
      return;
    case 2:
      _readLengthDelimited(reader, path);
      return;
    case 5:
      _readFixed(reader, 4, path);
      return;
    default:
      throw ProtoDecodeException(
        'Unsupported protobuf wire type $wire while decoding "$path".',
      );
  }
}

void _expectWire(int actual, int expected, String path) {
  if (actual != expected) {
    throw ProtoDecodeException(
      'Unexpected wire type $actual for "$path" (expected $expected).',
    );
  }
}

String? _enumName(ProtoEnum enumType, int value) {
  for (final entry in enumType.values.entries) {
    if (entry.value == value) return entry.key;
  }
  return null;
}

String _stringKey(Object? value) => value is String ? value : '$value';

int _int32(int value) {
  final low = value & 0xffffffff;
  return low >= 0x80000000 ? low - 0x100000000 : low;
}

int _zigzag32(int value) => (value >>> 1) ^ -(value & 1);

int _zigzag64(int value) => (value >>> 1) ^ -(value & 1);

int _wireType(String type) => switch (type) {
  'double' || 'fixed64' || 'sfixed64' => 1,
  'float' || 'fixed32' || 'sfixed32' => 5,
  'string' || 'bytes' => 2,
  _ => 0,
};

bool _isPackable(String type) => const {
  'double',
  'float',
  'int32',
  'int64',
  'uint32',
  'uint64',
  'sint32',
  'sint64',
  'fixed32',
  'fixed64',
  'sfixed32',
  'sfixed64',
  'bool',
  'enum',
}.contains(type);

String _two(int value) => value.toString().padLeft(2, '0');

Object _formatTimestamp(Map<String, dynamic> values) {
  final seconds = values['seconds'] is int ? values['seconds'] as int : 0;
  final nanos = values['nanos'] is int ? values['nanos'] as int : 0;
  try {
    final date = DateTime.fromMillisecondsSinceEpoch(
      seconds * 1000,
      isUtc: true,
    );
    if (date.millisecondsSinceEpoch ~/ 1000 != seconds) return values;
    final fraction = nanos == 0
        ? ''
        : '.${nanos.toString().padLeft(9, '0').replaceFirst(RegExp(r'0+$'), '')}';
    return '${date.year.toString().padLeft(4, '0')}-${_two(date.month)}-'
        '${_two(date.day)}T${_two(date.hour)}:${_two(date.minute)}:'
        '${_two(date.second)}${fraction}Z';
  } on Object {
    return values;
  }
}

String _formatDuration(Map<String, dynamic> values) {
  final seconds = values['seconds'] is int ? values['seconds'] as int : 0;
  final nanos = values['nanos'] is int ? values['nanos'] as int : 0;
  final negative = seconds < 0 || nanos < 0;
  final fraction = nanos == 0
      ? ''
      : '.${nanos.abs().toString().padLeft(9, '0').replaceFirst(RegExp(r'0+$'), '')}';
  return '${negative ? '-' : ''}${seconds.abs()}${fraction}s';
}
