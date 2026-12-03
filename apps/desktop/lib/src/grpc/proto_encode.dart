/// Schema-aware protobuf message encoding and gRPC frame handling.
///
/// The gRPC composer accepts JSON-like Dart values (maps, lists, numbers,
/// booleans and strings) and needs to turn them into protobuf wire bytes using
/// the user's imported [ProtoSchema]. This library resolves nested messages,
/// enums, maps, repeated/optional/oneof fields and every scalar type, and
/// reports bad input as [ProtoEncodeException] instead of emitting partial or
/// silently-truncated messages.
///
/// The companion [decodeMessage] helper (defined in `proto_json.dart`) reverses
/// the process for previews and tests.
///
/// Well-known types are handled in their conventional proto-JSON forms:
/// Timestamp and Duration accept strings or `{seconds, nanos}` objects, Any
/// accepts `{type_url, value}` with a base64 payload (or `@type` plus inline
/// fields when the target type is in the schema), Empty accepts `{}` or null,
/// FieldMask accepts a comma-separated string or list, wrappers accept the
/// scalar directly, and Struct/Value/ListValue accept plain JSON values.
///
/// Limitations: packed encoding is always used for packable repeated scalars
/// (valid protobuf, even if a proto2 file said `packed = false`), `uint64`
/// values above Dart's signed 64-bit range cannot be represented, and the
/// frame codec records the gRPC compressed flag but does not itself compress
/// or decompress payloads.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'proto_schema.dart';

export 'proto_json.dart' show ProtoDecodeException, decodeMessage;

class ProtoEncodeException implements Exception {
  const ProtoEncodeException(this.message);

  final String message;

  @override
  String toString() => message;
}

class GrpcFrameException implements Exception {
  const GrpcFrameException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Encode [value] as [messageName] using [schema].
///
/// [value] should be a `Map<String, dynamic>` for a normal message, or one of
/// the friendly well-known-type shapes described in the library docs. A null
/// root encodes an empty message.
Uint8List encodeMessage(
  ProtoSchema schema,
  String messageName,
  Object? value, {
  int maxDepth = 64,
}) {
  final message = schema.message(messageName);
  if (message == null) {
    throw ProtoEncodeException('Unknown message "$messageName".');
  }
  return _Encoder(schema, maxDepth).encodeRoot(message, value);
}

class _Encoder {
  _Encoder(this.schema, this.maxDepth);

  final ProtoSchema schema;
  final int maxDepth;
  final Map<String, Map<String, ProtoField>> _fieldsByName = {};

  Uint8List encodeRoot(ProtoMessage message, Object? value) =>
      _encodeMessage(message, value, 0, message.fullName);

  Uint8List _encodeMessage(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (depth > maxDepth) {
      throw ProtoEncodeException(
        'Message "$path" exceeds the maximum nesting depth of $maxDepth.',
      );
    }
    final wellKnown = _encodeWellKnown(message, value, depth, path);
    if (wellKnown != null) return wellKnown;
    return _encodeRegular(message, value, depth, path);
  }

  Uint8List _encodeRegular(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (value == null) return Uint8List(0);
    if (value is! Map) {
      throw ProtoEncodeException(
        'Message "$path" (${message.fullName}) expects a JSON object but got '
        '${_describe(value)}.',
      );
    }
    final fields = _fields(message);
    final out = _Output();
    for (final entry in value.entries) {
      final key = entry.key;
      if (key is! String) {
        throw ProtoEncodeException(
          'Message "$path" field names must be strings, got ${_describe(key)}.',
        );
      }
      final field = fields[key];
      if (field == null) {
        throw ProtoEncodeException(
          'Unknown field "$key" in message "${message.fullName}". '
          'Known fields: ${_knownFieldNames(message)}.',
        );
      }
      if (entry.value == null) continue;
      _encodeField(
        out,
        message,
        field,
        entry.value,
        depth,
        '$path.${field.name}',
      );
    }
    return out.takeBytes();
  }

  Map<String, ProtoField> _fields(ProtoMessage message) {
    return _fieldsByName.putIfAbsent(message.fullName, () {
      final fields = <String, ProtoField>{};
      for (final field in message.fieldsByNumber.values) {
        fields[field.name] = field;
        fields.putIfAbsent(_camelCase(field.name), () => field);
      }
      return fields;
    });
  }

  String _knownFieldNames(ProtoMessage message) {
    final names = [
      for (final field in message.fieldsByNumber.values) field.name,
    ]..sort();
    return names.join(', ');
  }

  void _encodeField(
    _Output out,
    ProtoMessage parent,
    ProtoField field,
    Object? value,
    int depth,
    String path,
  ) {
    if (field.type == 'map') {
      _encodeMap(out, parent, field, value, depth, path);
      return;
    }
    final messageType = schema.resolveMessage(
      field.type,
      from: parent.fullName,
    );
    final enumType = schema.resolveEnum(field.type, from: parent.fullName);
    if (messageType != null) {
      if (field.repeated) {
        final list = _asList(value, path);
        for (var index = 0; index < list.length; index++) {
          _writeBytesField(
            out,
            field.number,
            _encodeMessage(
              messageType,
              list[index],
              depth + 1,
              '$path[$index]',
            ),
          );
        }
      } else {
        _writeBytesField(
          out,
          field.number,
          _encodeMessage(messageType, value, depth + 1, path),
        );
      }
      return;
    }
    if (enumType != null) {
      if (field.repeated) {
        final list = _asList(value, path);
        final payload = _Output();
        for (var index = 0; index < list.length; index++) {
          payload.varint(_enumNumber(enumType, list[index], '$path[$index]'));
        }
        _writeBytesField(out, field.number, payload.takeBytes());
      } else {
        _writeVarintField(
          out,
          field.number,
          _enumNumber(enumType, value, path),
        );
      }
      return;
    }
    if (field.repeated) {
      final list = _asList(value, path);
      if (_isPackable(field.type)) {
        final payload = _Output();
        for (var index = 0; index < list.length; index++) {
          _writeScalarPayload(
            payload,
            field.type,
            list[index],
            '$path[$index]',
          );
        }
        _writeBytesField(out, field.number, payload.takeBytes());
      } else {
        for (var index = 0; index < list.length; index++) {
          _writeScalarField(
            out,
            field.number,
            field.type,
            list[index],
            '$path[$index]',
          );
        }
      }
      return;
    }
    _writeScalarField(out, field.number, field.type, value, path);
  }

  void _encodeMap(
    _Output out,
    ProtoMessage parent,
    ProtoField field,
    Object? value,
    int depth,
    String path,
  ) {
    if (value is! Map) {
      throw ProtoEncodeException(
        'Field "$path" (map<${field.mapKey}, ${field.mapValue}>) expects a '
        'JSON object but got ${_describe(value)}.',
      );
    }
    final messageType = schema.resolveMessage(
      field.mapValue,
      from: parent.fullName,
    );
    final enumType = schema.resolveEnum(field.mapValue, from: parent.fullName);
    for (final entry in value.entries) {
      final keyPath = '$path[${entry.key}]';
      final key = _mapKey(field.mapKey, entry.key, keyPath);
      if (entry.value == null) {
        throw ProtoEncodeException(
          'Map field "$path" has a null value for key "${entry.key}"; '
          'omit the entry or provide a value.',
        );
      }
      final entryOut = _Output();
      _writeScalarField(entryOut, 1, field.mapKey, key, '$keyPath.key');
      if (messageType != null) {
        _writeBytesField(
          entryOut,
          2,
          _encodeMessage(messageType, entry.value, depth + 1, keyPath),
        );
      } else if (enumType != null) {
        _writeVarintField(
          entryOut,
          2,
          _enumNumber(enumType, entry.value, keyPath),
        );
      } else {
        _writeScalarField(entryOut, 2, field.mapValue, entry.value, keyPath);
      }
      _writeBytesField(out, field.number, entryOut.takeBytes());
    }
  }

  Object? _mapKey(String type, Object? key, String path) {
    switch (type) {
      case 'string':
        if (key is String) return key;
        if (key is num || key is bool) return '$key';
        throw ProtoEncodeException(
          'Map field "$path" expects string keys but got ${_describe(key)}.',
        );
      case 'bool':
        if (key is bool) return key;
        if (key is String) {
          if (key == 'true') return true;
          if (key == 'false') return false;
        }
        throw ProtoEncodeException(
          'Map field "$path" expects boolean keys but got ${_describe(key)}.',
        );
      default:
        if (key is int) return key;
        if (key is String) {
          final parsed = int.tryParse(key);
          if (parsed != null) return parsed;
        }
        throw ProtoEncodeException(
          'Map field "$path" expects $type keys but got ${_describe(key)}.',
        );
    }
  }

  void _writeScalarField(
    _Output out,
    int number,
    String type,
    Object? value,
    String path,
  ) {
    out.tag(number, _wireType(type));
    _writeScalarPayload(out, type, value, path);
  }

  void _writeScalarPayload(
    _Output out,
    String type,
    Object? value,
    String path,
  ) {
    switch (type) {
      case 'double':
        out.fixed64(_doubleBits(_doubleValue(value, type, path)));
        return;
      case 'float':
        out.fixed32(_floatBits(_doubleValue(value, type, path)));
        return;
      case 'fixed32':
      case 'sfixed32':
        out.fixed32(_integerValue(type, value, path));
        return;
      case 'fixed64':
      case 'sfixed64':
        out.fixed64(_integerValue(type, value, path));
        return;
      case 'int32':
      case 'int64':
      case 'uint32':
      case 'uint64':
      case 'sint32':
      case 'sint64':
      case 'bool':
        out.varint(_integerValue(type, value, path));
        return;
      case 'string':
        final encoded = utf8.encode(_stringValue(value, path));
        out.varint(encoded.length);
        out.bytes(encoded);
        return;
      case 'bytes':
        final encoded = _bytesValue(value, path);
        out.varint(encoded.length);
        out.bytes(encoded);
        return;
      default:
        throw ProtoEncodeException(
          'Field "$path" has unsupported scalar type "$type".',
        );
    }
  }

  int _integerValue(String type, Object? value, String path) {
    if (type == 'bool') {
      if (value is bool) return value ? 1 : 0;
      throw ProtoEncodeException(
        'Field "$path" expects bool but got ${_describe(value)}.',
      );
    }
    final number = _intValue(value, type, path);
    switch (type) {
      case 'int32':
      case 'sfixed32':
        _checkRange(number, _int32Min, _int32Max, type, path);
        return number;
      case 'sint32':
        _checkRange(number, _int32Min, _int32Max, type, path);
        return _zigzag32(number);
      case 'uint32':
      case 'fixed32':
        _checkRange(number, 0, _uint32Max, type, path);
        return number;
      case 'sint64':
        return _zigzag64(number);
      case 'uint64':
      case 'fixed64':
        if (number < 0) {
          throw ProtoEncodeException(
            'Field "$path" expects $type in the range 0..'
            '$_maxInt64, got $number.',
          );
        }
        return number;
      default:
        // int64 is already a Dart 64-bit signed integer.
        return number;
    }
  }

  int _enumNumber(ProtoEnum enumType, Object? value, String path) {
    if (value is String) {
      final number = enumType.values[value];
      if (number == null) {
        throw ProtoEncodeException(
          'Field "$path" has unknown ${enumType.name} value "$value". '
          'Known values: ${enumType.values.keys.join(', ')}.',
        );
      }
      return number;
    }
    final number = _intValue(value, enumType.name, path);
    _checkRange(number, _int32Min, _int32Max, enumType.name, path);
    return number;
  }

  static const int _int32Min = -0x80000000;
  static const int _int32Max = 0x7fffffff;
  static const int _uint32Max = 0xffffffff;
  static const int _maxInt64 = 0x7fffffffffffffff;

  void _checkRange(int value, int min, int max, String type, String path) {
    if (value < min || value > max) {
      throw ProtoEncodeException(
        'Field "$path" expects $type in the range $min..$max, got $value.',
      );
    }
  }

  Uint8List? _encodeWellKnown(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    switch (message.fullName) {
      case 'google.protobuf.Timestamp':
        return _encodeTimestamp(message, value, depth, path);
      case 'google.protobuf.Duration':
        return _encodeDuration(message, value, depth, path);
      case 'google.protobuf.Any':
        return _encodeAny(message, value, depth, path);
      case 'google.protobuf.Empty':
        return _encodeEmpty(value, path);
      case 'google.protobuf.FieldMask':
        return _encodeFieldMask(message, value, depth, path);
      case 'google.protobuf.Struct':
        return _encodeStruct(message, value, depth, path);
      case 'google.protobuf.Value':
        return _encodeValue(message, value, depth, path);
      case 'google.protobuf.ListValue':
        return _encodeListValue(message, value, depth, path);
      case 'google.protobuf.DoubleValue':
      case 'google.protobuf.FloatValue':
      case 'google.protobuf.Int64Value':
      case 'google.protobuf.UInt64Value':
      case 'google.protobuf.Int32Value':
      case 'google.protobuf.UInt32Value':
      case 'google.protobuf.BoolValue':
      case 'google.protobuf.StringValue':
      case 'google.protobuf.BytesValue':
        return _encodeWrapper(message, value, path);
      default:
        return null;
    }
  }

  Uint8List _encodeTimestamp(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (value == null) return Uint8List(0);
    if (value is Map) return _encodeRegular(message, value, depth, path);
    if (value is! String) {
      throw ProtoEncodeException(
        'Field "$path" (google.protobuf.Timestamp) expects an ISO-8601 string '
        'or an object with seconds/nanos, got ${_describe(value)}.',
      );
    }
    final date = DateTime.tryParse(value);
    if (date == null) {
      throw ProtoEncodeException(
        'Field "$path" contains an invalid ISO-8601 timestamp "$value".',
      );
    }
    final fraction = RegExp(r'\.(\d+)').firstMatch(value)?.group(1);
    if (fraction != null && fraction.length > 9) {
      throw ProtoEncodeException(
        'Field "$path" has more than 9 fractional-second digits.',
      );
    }
    final micros = date.microsecondsSinceEpoch;
    var seconds = micros ~/ 1000000;
    if (micros.remainder(1000000) < 0) seconds -= 1;
    final nanos = fraction == null ? 0 : int.parse(fraction.padRight(9, '0'));
    final out = _Output();
    _writeVarintFieldIfNotZero(out, 1, seconds);
    _writeVarintFieldIfNotZero(out, 2, nanos);
    return out.takeBytes();
  }

  Uint8List _encodeDuration(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (value == null) return Uint8List(0);
    if (value is Map) return _encodeRegular(message, value, depth, path);
    int seconds;
    int nanos;
    if (value is num) {
      final negative = value < 0;
      final magnitude = value.abs();
      seconds = magnitude.floor();
      nanos = ((magnitude - seconds) * 1000000000).round();
      if (nanos >= 1000000000) {
        seconds += 1;
        nanos -= 1000000000;
      }
      if (negative) {
        seconds = -seconds;
        nanos = -nanos;
      }
    } else if (value is String) {
      final match = RegExp(r'^(-)?(\d+)(?:\.(\d{1,9}))?s$')
          .firstMatch(value.trim());
      if (match == null) {
        throw ProtoEncodeException(
          'Field "$path" contains an invalid Duration "$value". '
          'Expected a value such as "1.5s".',
        );
      }
      final parsedSeconds = int.tryParse(match.group(2)!);
      if (parsedSeconds == null) {
        throw ProtoEncodeException(
          'Field "$path" has a Duration that is too large.',
        );
      }
      seconds = parsedSeconds;
      nanos = match.group(3) == null
          ? 0
          : int.parse(match.group(3)!.padRight(9, '0'));
      if (match.group(1) != null) {
        seconds = -seconds;
        nanos = -nanos;
      }
      if (nanos.abs() > 999999999) {
        throw ProtoEncodeException(
          'Field "$path" has a Duration fraction outside the allowed range.',
        );
      }
    } else {
      throw ProtoEncodeException(
        'Field "$path" (google.protobuf.Duration) expects a string such as '
        '"1.5s", a number of seconds, or an object with seconds/nanos, got '
        '${_describe(value)}.',
      );
    }
    final out = _Output();
    _writeVarintFieldIfNotZero(out, 1, seconds);
    _writeVarintFieldIfNotZero(out, 2, nanos);
    return out.takeBytes();
  }

  Uint8List _encodeAny(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (value == null) return Uint8List(0);
    var typeUrl = '';
    Uint8List? payload;
    if (value is Map) {
      final rawType = value['type_url'] ?? value['@type'];
      typeUrl = rawType is String ? rawType : '';
      final rawValue = value['value'];
      if (rawValue is Map) {
        final target = _resolveAnyType(typeUrl, path);
        payload = _encodeMessage(target, rawValue, depth + 1, path);
      } else if (rawValue != null) {
        payload = _bytesValue(rawValue, '$path.value');
      } else if (typeUrl.isNotEmpty) {
        final target = _resolveAnyType(typeUrl, path);
        final fields = Map<String, dynamic>.from(value)
          ..remove('type_url')
          ..remove('@type');
        payload = _encodeMessage(target, fields, depth + 1, path);
      }
    } else if (value is String || value is List) {
      payload = _bytesValue(value, path);
    } else {
      throw ProtoEncodeException(
        'Field "$path" (google.protobuf.Any) expects an object with '
        'type_url/value, a base64 string, or raw bytes, got '
        '${_describe(value)}.',
      );
    }
    final out = _Output();
    if (typeUrl.isNotEmpty) _writeBytesField(out, 1, utf8.encode(typeUrl));
    if (payload != null && payload.isNotEmpty) {
      _writeBytesField(out, 2, payload);
    }
    return out.takeBytes();
  }

  ProtoMessage _resolveAnyType(String typeUrl, String path) {
    final typeName = typeUrl.split('/').last;
    final target = schema.message(typeName);
    if (target == null) {
      throw ProtoEncodeException(
        'Field "$path" references google.protobuf.Any type "$typeName", '
        'which is not in the schema. Provide "value" as base64 bytes instead.',
      );
    }
    return target;
  }

  Uint8List _encodeEmpty(Object? value, String path) {
    if (value == null) return Uint8List(0);
    if (value is Map && value.isEmpty) return Uint8List(0);
    throw ProtoEncodeException(
      'Field "$path" (google.protobuf.Empty) expects null or an empty object.',
    );
  }

  Uint8List _encodeFieldMask(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (value == null) return Uint8List(0);
    if (value is Map) return _encodeRegular(message, value, depth, path);
    final List<String> paths;
    if (value is String) {
      paths = [
        for (final part in value.split(','))
          if (part.trim().isNotEmpty) part.trim(),
      ];
    } else if (value is List) {
      paths = [
        for (var index = 0; index < value.length; index++)
          _stringValue(value[index], '$path[$index]'),
      ];
    } else {
      throw ProtoEncodeException(
        'Field "$path" (google.protobuf.FieldMask) expects a comma-separated '
        'string, a list of strings, or an object with paths, got '
        '${_describe(value)}.',
      );
    }
    final out = _Output();
    for (final entry in paths) {
      _writeBytesField(out, 1, utf8.encode(entry));
    }
    return out.takeBytes();
  }

  Uint8List _encodeStruct(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (value == null) return Uint8List(0);
    if (value is! Map) {
      throw ProtoEncodeException(
        'Field "$path" (google.protobuf.Struct) expects a JSON object but got '
        '${_describe(value)}.',
      );
    }
    final valueMessage = schema.message('google.protobuf.Value');
    if (valueMessage == null) {
      throw const ProtoEncodeException(
        'google.protobuf.Value is not available in this schema.',
      );
    }
    final out = _Output();
    for (final entry in value.entries) {
      final key = entry.key is String ? entry.key as String : '${entry.key}';
      final entryOut = _Output();
      _writeBytesField(entryOut, 1, utf8.encode(key));
      _writeBytesField(
        entryOut,
        2,
        _encodeValue(valueMessage, entry.value, depth + 1, '$path.$key'),
      );
      _writeBytesField(out, 1, entryOut.takeBytes());
    }
    return out.takeBytes();
  }

  Uint8List _encodeValue(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (depth > maxDepth) {
      throw ProtoEncodeException(
        'Message "$path" exceeds the maximum nesting depth of $maxDepth.',
      );
    }
    final out = _Output();
    if (value == null) {
      _writeVarintField(out, 1, 0);
    } else if (value is bool) {
      _writeVarintField(out, 4, value ? 1 : 0);
    } else if (value is num) {
      _writeScalarField(out, 2, 'double', value, path);
    } else if (value is String) {
      _writeBytesField(out, 3, utf8.encode(value));
    } else if (value is List) {
      final listMessage = schema.message('google.protobuf.ListValue');
      if (listMessage == null) {
        throw const ProtoEncodeException(
          'google.protobuf.ListValue is not available in this schema.',
        );
      }
      _writeBytesField(
        out,
        6,
        _encodeListValue(listMessage, value, depth + 1, path),
      );
    } else if (value is Map) {
      final structMessage = schema.message('google.protobuf.Struct');
      if (structMessage == null) {
        throw const ProtoEncodeException(
          'google.protobuf.Struct is not available in this schema.',
        );
      }
      _writeBytesField(
        out,
        5,
        _encodeStruct(structMessage, value, depth + 1, path),
      );
    } else {
      throw ProtoEncodeException(
        'Field "$path" cannot be represented as google.protobuf.Value: '
        '${_describe(value)}.',
      );
    }
    return out.takeBytes();
  }

  Uint8List _encodeListValue(
    ProtoMessage message,
    Object? value,
    int depth,
    String path,
  ) {
    if (value == null) return Uint8List(0);
    if (value is! List) {
      throw ProtoEncodeException(
        'Field "$path" (google.protobuf.ListValue) expects a JSON list but got '
        '${_describe(value)}.',
      );
    }
    final valueMessage = schema.message('google.protobuf.Value');
    if (valueMessage == null) {
      throw const ProtoEncodeException(
        'google.protobuf.Value is not available in this schema.',
      );
    }
    final out = _Output();
    for (var index = 0; index < value.length; index++) {
      _writeBytesField(
        out,
        1,
        _encodeValue(valueMessage, value[index], depth + 1, '$path[$index]'),
      );
    }
    return out.takeBytes();
  }

  Uint8List _encodeWrapper(ProtoMessage message, Object? value, String path) {
    if (value == null) return Uint8List(0);
    final inner = value is Map && value.containsKey('value')
        ? value['value']
        : value;
    if (inner == null) return Uint8List(0);
    final field = message.fieldsByNumber[1];
    if (field == null) {
      throw ProtoEncodeException(
        'Wrapper type "${message.fullName}" has no value field.',
      );
    }
    final out = _Output();
    _writeScalarField(out, 1, field.type, inner, '$path.value');
    return out.takeBytes();
  }

  void _writeVarintField(_Output out, int number, int value) {
    out.tag(number, 0);
    out.varint(value);
  }

  void _writeVarintFieldIfNotZero(_Output out, int number, int value) {
    if (value != 0) _writeVarintField(out, number, value);
  }

  void _writeBytesField(_Output out, int number, List<int> value) {
    out.tag(number, 2);
    out.varint(value.length);
    out.bytes(value);
  }

  List<dynamic> _asList(Object? value, String path) {
    if (value is List) return value;
    throw ProtoEncodeException(
      'Field "$path" expects a list but got ${_describe(value)}.',
    );
  }

  String _stringValue(Object? value, String path) {
    if (value is String) return value;
    throw ProtoEncodeException(
      'Field "$path" expects a string but got ${_describe(value)}.',
    );
  }

  Uint8List _bytesValue(Object? value, String path) {
    if (value is String) {
      try {
        return base64.decode(base64.normalize(value));
      } on FormatException catch (error) {
        throw ProtoEncodeException(
          'Field "$path" expects base64 bytes: ${error.message}.',
        );
      }
    }
    if (value is List) {
      final bytes = Uint8List(value.length);
      for (var index = 0; index < value.length; index++) {
        final byte = value[index];
        if (byte is! int || byte < 0 || byte > 255) {
          throw ProtoEncodeException(
            'Field "$path" expects bytes in the range 0..255 at index $index.',
          );
        }
        bytes[index] = byte;
      }
      return bytes;
    }
    throw ProtoEncodeException(
      'Field "$path" expects a base64 string or a list of bytes but got '
      '${_describe(value)}.',
    );
  }

  int _intValue(Object? value, String type, String path) {
    if (value is int) return value;
    if (value is double &&
        value.isFinite &&
        value == value.truncateToDouble()) {
      return value.toInt();
    }
    throw ProtoEncodeException(
      'Field "$path" expects $type but got ${_describe(value)}.',
    );
  }

  double _doubleValue(Object? value, String type, String path) {
    if (value is num) return value.toDouble();
    if (value is String) {
      switch (value.toLowerCase()) {
        case 'nan':
          return double.nan;
        case 'infinity':
        case 'inf':
          return double.infinity;
        case '-infinity':
        case '-inf':
          return double.negativeInfinity;
      }
    }
    throw ProtoEncodeException(
      'Field "$path" expects $type but got ${_describe(value)}.',
    );
  }
}

class _Output {
  final BytesBuilder _out = BytesBuilder(copy: false);

  void tag(int number, int wire) => varint((number << 3) | wire);

  void varint(int value) {
    var current = value;
    while (current < 0 || current >= 0x80) {
      _out.addByte((current & 0x7f) | 0x80);
      current = current >>> 7;
    }
    _out.addByte(current);
  }

  void fixed32(int value) {
    _out
      ..addByte(value & 0xff)
      ..addByte((value >> 8) & 0xff)
      ..addByte((value >> 16) & 0xff)
      ..addByte((value >> 24) & 0xff);
  }

  void fixed64(int value) {
    _out
      ..addByte(value & 0xff)
      ..addByte((value >> 8) & 0xff)
      ..addByte((value >> 16) & 0xff)
      ..addByte((value >> 24) & 0xff)
      ..addByte((value >> 32) & 0xff)
      ..addByte((value >> 40) & 0xff)
      ..addByte((value >> 48) & 0xff)
      ..addByte((value >> 56) & 0xff);
  }

  void bytes(List<int> value) => _out.add(value);

  Uint8List takeBytes() => _out.takeBytes();
}

/// A single gRPC length-prefixed message.
class GrpcFrame {
  const GrpcFrame({required this.message, required this.compressed});

  final Uint8List message;

  /// Whether the gRPC compressed flag was set. The codec records the flag but
  /// does not decompress the payload.
  final bool compressed;

  int get length => message.length;

  int get frameLength => message.length + GrpcFrameCodec.headerLength;
}

/// Adds and removes the five-byte gRPC frame header.
///
/// The header is a one-byte compressed flag (0 or 1) followed by the message
/// length as a big-endian unsigned 32-bit integer. [GrpcFrameCodec] is
/// stateless for [encode]/[decode], but also carries a buffer so chunks from a
/// streaming response can be fed to [addChunk] and split into complete frames
/// as they arrive.
class GrpcFrameCodec {
  GrpcFrameCodec({this.maxMessageSize = 64 * 1024 * 1024});

  static const int headerLength = 5;

  /// Largest message accepted while decoding. Defaults to 64 MiB.
  final int maxMessageSize;

  Uint8List _buffer = Uint8List(0);
  int _offset = 0;

  /// Whether [addChunk] is holding a partial header or payload.
  bool get hasPartialFrame => _buffer.length > _offset;

  /// Number of buffered bytes that do not yet form a complete frame.
  int get pendingBytes => _buffer.length - _offset;

  /// Wrap [message] in a gRPC frame header.
  Uint8List encode(Uint8List message, {bool compressed = false}) {
    if (message.length > maxMessageSize) {
      throw GrpcFrameException(
        'Message is ${message.length} bytes, larger than the '
        '$maxMessageSize-byte limit.',
      );
    }
    final frame = Uint8List(headerLength + message.length);
    frame[0] = compressed ? 1 : 0;
    ByteData.sublistView(
      frame,
      1,
      headerLength,
    ).setUint32(0, message.length, Endian.big);
    frame.setRange(headerLength, frame.length, message);
    return frame;
  }

  /// Alias for [encode] using the "frame" terminology.
  Uint8List encodeFrame(Uint8List message, {bool compressed = false}) =>
      encode(message, compressed: compressed);

  /// Wrap every message in [messages].
  List<Uint8List> encodeAll(
    Iterable<Uint8List> messages, {
    bool compressed = false,
  }) => [
    for (final message in messages) encode(message, compressed: compressed),
  ];

  /// Decode exactly one complete frame.
  GrpcFrame decode(Uint8List frame) {
    if (frame.length < headerLength) {
      throw GrpcFrameException(
        'A gRPC frame needs at least $headerLength header bytes, got '
        '${frame.length}.',
      );
    }
    final flag = frame[0];
    if (flag > 1) {
      throw GrpcFrameException('Unsupported gRPC frame flag $flag.');
    }
    final length = ByteData.sublistView(
      frame,
      1,
      headerLength,
    ).getUint32(0, Endian.big);
    if (length > maxMessageSize) {
      throw GrpcFrameException(
        'gRPC frame declares $length bytes, larger than the '
        '$maxMessageSize-byte limit.',
      );
    }
    if (length != frame.length - headerLength) {
      throw GrpcFrameException(
        'gRPC frame declares $length payload bytes but contains '
        '${frame.length - headerLength}.',
      );
    }
    return GrpcFrame(
      message: Uint8List.sublistView(frame, headerLength),
      compressed: flag == 1,
    );
  }

  /// Alias for [decode].
  GrpcFrame decodeFrame(Uint8List frame) => decode(frame);

  /// Remove the header from exactly one frame and return its payload.
  Uint8List removeHeader(Uint8List frame) => decode(frame).message;

  /// Feed [chunk] and return every frame that is now complete.
  ///
  /// Partial headers and payloads are retained until the next call. Malformed
  /// headers throw [GrpcFrameException]; treat that as terminal for the stream
  /// because parsing stops at the bad header.
  List<GrpcFrame> addChunk(List<int> chunk) {
    if (chunk.isEmpty) return const [];
    final incoming = chunk is Uint8List ? chunk : Uint8List.fromList(chunk);
    final pending = _buffer.length - _offset;
    final combined = Uint8List(pending + incoming.length);
    combined.setRange(0, pending, _buffer, _offset);
    combined.setRange(pending, combined.length, incoming);
    _buffer = combined;
    _offset = 0;

    final frames = <GrpcFrame>[];
    while (_buffer.length - _offset >= headerLength) {
      final flag = _buffer[_offset];
      if (flag > 1) {
        throw GrpcFrameException('Unsupported gRPC frame flag $flag.');
      }
      final length = ByteData.sublistView(
        _buffer,
        _offset + 1,
        _offset + headerLength,
      ).getUint32(0, Endian.big);
      if (length > maxMessageSize) {
        throw GrpcFrameException(
          'gRPC frame declares $length bytes, larger than the '
          '$maxMessageSize-byte limit.',
        );
      }
      if (_buffer.length - _offset < headerLength + length) break;
      final start = _offset + headerLength;
      frames.add(
        GrpcFrame(
          message: Uint8List.fromList(
            Uint8List.sublistView(_buffer, start, start + length),
          ),
          compressed: flag == 1,
        ),
      );
      _offset = start + length;
    }
    _compact();
    return frames;
  }

  /// Convenience wrapper around [addChunk] that returns payloads only.
  List<Uint8List> addChunkMessages(List<int> chunk) => [
    for (final frame in addChunk(chunk)) frame.message,
  ];

  /// Drop any partial frame and start a new stream.
  void reset() {
    _buffer = Uint8List(0);
    _offset = 0;
  }

  void _compact() {
    if (_offset >= _buffer.length) {
      _buffer = Uint8List(0);
      _offset = 0;
    } else if (_offset > 0) {
      _buffer = Uint8List.fromList(Uint8List.sublistView(_buffer, _offset));
      _offset = 0;
    }
  }
}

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

String _camelCase(String value) {
  final parts = value.split('_');
  if (parts.length == 1) return value;
  final out = StringBuffer(parts.first);
  for (final part in parts.skip(1)) {
    if (part.isEmpty) continue;
    out.write(part[0].toUpperCase());
    out.write(part.substring(1));
  }
  return out.toString();
}

String _describe(Object? value) {
  if (value == null) return 'null';
  if (value is String) return 'a string';
  if (value is bool) return 'a bool';
  if (value is num) return 'a number';
  if (value is List) return 'a list';
  if (value is Map) return 'an object';
  if (value is Uint8List) return 'bytes';
  return value.runtimeType.toString();
}

int _doubleBits(double value) {
  final data = ByteData(8);
  data.setFloat64(0, value, Endian.little);
  return data.getInt64(0, Endian.little);
}

int _floatBits(double value) {
  final data = ByteData(4);
  data.setFloat32(0, value, Endian.little);
  return data.getInt32(0, Endian.little);
}

int _zigzag32(int value) => ((value << 1) ^ (value >> 31)) & 0xffffffff;

int _zigzag64(int value) => (value << 1) ^ (value >> 63);
