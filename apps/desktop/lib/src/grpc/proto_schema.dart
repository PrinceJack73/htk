/// Minimal .proto parser and schema-aware protobuf wire decoder.
///
/// Supports proto2/proto3 messages, nested messages, enums, repeated/optional
/// fields, maps, oneof fields and scalar types. Services/RPCs are parsed only
/// enough to skip them; live gRPC reflection is a separate streaming feature.
library;

import 'dart:convert';
import 'dart:typed_data';

class ProtoSchemaException implements Exception {
  const ProtoSchemaException(this.message);

  final String message;

  @override
  String toString() => message;
}

class ProtoSchema {
  ProtoSchema({
    required this.package,
    required this.messages,
    required this.enums,
  });

  factory ProtoSchema.parse(String source) {
    final tokens = _tokenize(source);
    if (tokens.isEmpty) {
      throw const ProtoSchemaException('The .proto file is empty.');
    }
    final parsed = _ProtoParser(tokens).parse();
    // `.proto` files routinely reference the well-known types without
    // shipping their definitions; user-defined types still win by name.
    return ProtoSchema.withWellKnownTypes(
      package: parsed.package,
      messages: parsed.messages,
      enums: parsed.enums,
    );
  }

  /// Build a schema from descriptors or other generated sources while keeping
  /// the built-in `google.protobuf` types available for resolution.
  factory ProtoSchema.withWellKnownTypes({
    required String package,
    required Map<String, ProtoMessage> messages,
    required Map<String, ProtoEnum> enums,
  }) => ProtoSchema(
    package: package,
    messages: {..._wellKnownMessages(), ...messages},
    enums: {..._wellKnownEnums(), ...enums},
  );

  final String package;
  final Map<String, ProtoMessage> messages;
  final Map<String, ProtoEnum> enums;

  static const String wellKnownPrefix = 'google.protobuf.';

  /// Messages declared by the schema itself, excluding built-in well-known
  /// types that are always merged in for resolution.
  Iterable<ProtoMessage> get userMessages => messages.values.where(
    (message) => !message.fullName.startsWith(wellKnownPrefix),
  );

  Iterable<ProtoEnum> get userEnums => enums.values.where(
    (value) => !value.fullName.startsWith(wellKnownPrefix),
  );

  ProtoMessage? message(String name) {
    final clean = name.startsWith('.') ? name.substring(1) : name;
    return messages[clean] ??
        messages[package.isEmpty ? clean : '$package.$clean'] ??
        messages.values.where((message) => message.name == clean).firstOrNull;
  }

  ProtoMessage? resolveMessage(String type, {String? from}) {
    final clean = type.startsWith('.') ? type.substring(1) : type;
    final direct =
        messages[clean] ??
        (package.isEmpty ? null : messages['$package.$clean']);
    if (direct != null) return direct;
    if (from != null && from.isNotEmpty) {
      var scope = from;
      while (scope.contains('.')) {
        scope = scope.substring(0, scope.lastIndexOf('.'));
        final candidate = messages['$scope.$clean'];
        if (candidate != null) return candidate;
      }
    }
    return messages.values
        .where((message) => message.name == clean)
        .firstOrNull;
  }

  ProtoEnum? resolveEnum(String type, {String? from}) {
    final clean = type.startsWith('.') ? type.substring(1) : type;
    final direct =
        enums[clean] ?? (package.isEmpty ? null : enums['$package.$clean']);
    if (direct != null) return direct;
    if (from != null && from.isNotEmpty) {
      var scope = from;
      while (scope.contains('.')) {
        scope = scope.substring(0, scope.lastIndexOf('.'));
        final candidate = enums['$scope.$clean'];
        if (candidate != null) return candidate;
      }
    }
    return enums.values.where((value) => value.name == clean).firstOrNull;
  }

  /// Decode [bytes] as [messageName] into an indented, selectable transcript.
  String decodeToString(
    Uint8List bytes,
    String messageName, {
    int maxDepth = 24,
    int maxFields = 1000,
  }) {
    final root = message(messageName);
    if (root == null) {
      throw ProtoSchemaException('Unknown message "$messageName".');
    }
    final out = StringBuffer();
    var fieldCount = 0;
    _decodeMessage(
      this,
      root,
      bytes,
      out,
      depth: 0,
      indent: '',
      maxDepth: maxDepth,
      maxFields: maxFields,
      fieldCounter: () => fieldCount++,
      fieldLimit: maxFields,
    );
    return out.toString();
  }

  static void _decodeMessage(
    ProtoSchema schema,
    ProtoMessage message,
    Uint8List bytes,
    StringBuffer out, {
    required int depth,
    required String indent,
    required int maxDepth,
    required int maxFields,
    required int Function() fieldCounter,
    required int fieldLimit,
  }) {
    if (depth > maxDepth) {
      out.writeln('$indent… depth limit');
      return;
    }
    final reader = _WireReader(bytes);
    while (!reader.done) {
      if (fieldCounter() >= fieldLimit) {
        out.writeln('$indent… field limit');
        return;
      }
      final key = reader.readVarint();
      if (key == null) break;
      final number = key >> 3;
      final wire = key & 7;
      final field = message.fieldsByNumber[number];
      if (field == null) {
        final value = _readUnknown(reader, wire);
        if (value == null) break;
        out.writeln('$indent[unknown $number] $value');
        continue;
      }
      final type = field.type;
      final isMessage = schema.resolveMessage(type, from: message.fullName);
      final isEnum = schema.resolveEnum(type, from: message.fullName);
      if (wire == 2 && field.type == 'map') {
        final length = reader.readVarint();
        if (length == null || length < 0 || length > reader.remaining) break;
        final entryBytes = reader.readBytes(length);
        if (entryBytes == null) break;
        final entry = _readMapEntry(
          schema,
          field,
          entryBytes,
          message.fullName,
          depth,
          maxDepth,
          fieldCounter,
          fieldLimit,
        );
        out.writeln('$indent${field.name}{${entry.$1}}: ${entry.$2}');
        continue;
      }
      if (wire == 2 &&
          field.repeated &&
          (isEnum != null || _isPackable(type))) {
        final length = reader.readVarint();
        if (length == null || length < 0 || length > reader.remaining) break;
        final chunk = reader.readBytes(length);
        if (chunk == null) break;
        final packed = _WireReader(chunk);
        final scalarWire = _wireForScalar(type);
        for (var i = 0; !packed.done; i++) {
          final raw = _readScalarText(type, packed, scalarWire);
          if (raw == null) break;
          final value = _enumName(isEnum, raw) ?? raw;
          out.writeln('$indent${field.name}[$i]: $value');
        }
        continue;
      }
      final value = _readValue(
        schema,
        reader,
        wire,
        field,
        isMessage,
        isEnum,
        depth,
        indent,
        maxDepth,
        fieldCounter,
        fieldLimit,
      );
      if (value == null) break;
      if (field.repeated) {
        out.writeln('$indent${field.name}[]: $value');
      } else {
        out.writeln('$indent${field.name}: $value');
      }
    }
  }

  static String? _readValue(
    ProtoSchema schema,
    _WireReader reader,
    int wire,
    ProtoField field,
    ProtoMessage? message,
    ProtoEnum? enumType,
    int depth,
    String indent,
    int maxDepth,
    int Function() fieldCounter,
    int fieldLimit,
  ) {
    if (wire == 2 && message != null) {
      final length = reader.readVarint();
      if (length == null || length < 0 || length > reader.remaining) {
        return null;
      }
      final nested = reader.readBytes(length);
      if (nested == null) return null;
      final out = StringBuffer();
      _decodeMessage(
        schema,
        message,
        nested,
        out,
        depth: depth + 1,
        indent: '$indent  ',
        maxDepth: maxDepth,
        maxFields: fieldLimit,
        fieldCounter: fieldCounter,
        fieldLimit: fieldLimit,
      );
      return '\n$out';
    }
    if (wire == 2) {
      final length = reader.readVarint();
      if (length == null || length < 0 || length > reader.remaining) {
        return null;
      }
      final raw = reader.readBytes(length);
      if (raw == null) return null;
      if (field.type == 'string') {
        final text = utf8.decode(raw, allowMalformed: true);
        return '"${text.replaceAll('"', '\\"')}"';
      }
      if (field.type == 'bytes') {
        return _bytesPreview(raw);
      }
      return _bytesPreview(raw);
    }
    final raw = _readScalarText(field.type, reader, wire);
    if (raw == null) return null;
    return _enumName(enumType, raw) ?? raw;
  }

  static (String, String) _readMapEntry(
    ProtoSchema schema,
    ProtoField field,
    Uint8List bytes,
    String scope,
    int depth,
    int maxDepth,
    int Function() fieldCounter,
    int fieldLimit,
  ) {
    var key = '';
    var value = '';
    final reader = _WireReader(bytes);
    while (!reader.done) {
      final tag = reader.readVarint();
      if (tag == null) break;
      final number = tag >> 3;
      final wire = tag & 7;
      if (number == 1) {
        final raw = _readScalarText(field.mapKey, reader, wire);
        if (raw == null) break;
        key =
            _enumName(schema.resolveEnum(field.mapKey, from: scope), raw) ??
            raw;
      } else if (number == 2) {
        if (wire == 2) {
          final message = schema.resolveMessage(field.mapValue, from: scope);
          final enumType = schema.resolveEnum(field.mapValue, from: scope);
          final formatted = _readValue(
            schema,
            reader,
            wire,
            ProtoField(name: 'value', number: 2, type: field.mapValue),
            message,
            enumType,
            depth + 1,
            '',
            maxDepth,
            fieldCounter,
            fieldLimit,
          );
          if (formatted == null) break;
          value = formatted.replaceFirst('\n', ' ');
        } else {
          final raw = _readScalarText(field.mapValue, reader, wire);
          if (raw == null) break;
          value =
              _enumName(schema.resolveEnum(field.mapValue, from: scope), raw) ??
              raw;
        }
      } else {
        if (_readUnknown(reader, wire) == null) break;
      }
    }
    return (key, value);
  }

  static String? _enumName(ProtoEnum? enumType, String value) {
    if (enumType == null) return null;
    final number = int.tryParse(value);
    if (number == null) return null;
    for (final entry in enumType.values.entries) {
      if (entry.value == number) return entry.key;
    }
    return null;
  }

  /// Format a scalar field, using [type] where the wire type is ambiguous.
  static String? _readScalarText(String type, _WireReader reader, int wire) {
    switch (wire) {
      case 0:
        final value = reader.readVarint();
        if (value == null) return null;
        return _formatVarint(type, value);
      case 1:
        final bytes = reader.readBytes(8);
        return bytes == null ? null : _formatFixed64(type, bytes);
      case 5:
        final bytes = reader.readBytes(4);
        return bytes == null ? null : _formatFixed32(type, bytes);
      case 2:
        final length = reader.readVarint();
        if (length == null || length < 0 || length > reader.remaining) {
          return null;
        }
        final bytes = reader.readBytes(length);
        if (bytes == null) return null;
        if (type == 'bytes') return _bytesPreview(bytes);
        final text = utf8.decode(bytes, allowMalformed: true);
        return '"${text.replaceAll('"', '\\"')}"';
    }
    return null;
  }

  static String _formatVarint(String type, int value) {
    switch (type) {
      case 'bool':
        return value == 0 ? 'false' : 'true';
      case 'sint32':
      case 'sint64':
        return '${(value >> 1) ^ -(value & 1)}';
      case 'int32':
        final low = value & 0xffffffff;
        return '${low >= 0x80000000 ? low - 0x100000000 : low}';
      case 'uint32':
        return '${value & 0xffffffff}';
      default:
        return '$value';
    }
  }

  static String _formatFixed32(String type, Uint8List bytes) {
    final data = ByteData.sublistView(bytes);
    switch (type) {
      case 'float':
        return '${data.getFloat32(0, Endian.little)}';
      case 'sfixed32':
        return '${data.getInt32(0, Endian.little)}';
      default:
        return '${data.getUint32(0, Endian.little)}';
    }
  }

  static String _formatFixed64(String type, Uint8List bytes) {
    final data = ByteData.sublistView(bytes);
    switch (type) {
      case 'double':
        return '${data.getFloat64(0, Endian.little)}';
      case 'sfixed64':
        return '${data.getInt64(0, Endian.little)}';
      default:
        return '${data.getUint64(0, Endian.little)}';
    }
  }

  static String? _readUnknown(_WireReader reader, int wire) {
    if (wire == 0) return reader.readVarint()?.toString();
    if (wire == 1) {
      final bytes = reader.readBytes(8);
      return bytes == null ? null : _hex(bytes);
    }
    if (wire == 2) {
      final length = reader.readVarint();
      if (length == null || length < 0 || length > reader.remaining) {
        return null;
      }
      final bytes = reader.readBytes(length);
      return bytes == null ? null : _bytesPreview(bytes);
    }
    if (wire == 5) {
      final bytes = reader.readBytes(4);
      return bytes == null ? null : _hex(bytes);
    }
    return null;
  }

  static int _wireForScalar(String type) => switch (type) {
    'fixed32' || 'sfixed32' || 'float' => 5,
    'fixed64' || 'sfixed64' || 'double' => 1,
    _ => 0,
  };

  static bool _isPackable(String type) => const {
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
}

class ProtoMessage {
  ProtoMessage({
    required this.fullName,
    required this.name,
    this.parent = '',
  });

  final String fullName;
  final String name;

  /// Enclosing message full name, or empty for a top-level message.
  final String parent;
  final Map<int, ProtoField> fieldsByNumber = {};

  void addField(ProtoField field) {
    fieldsByNumber[field.number] = field;
  }
}

class ProtoField {
  const ProtoField({
    required this.name,
    required this.number,
    required this.type,
    this.repeated = false,
    this.optional = false,
    this.mapKey = '',
    this.mapValue = '',
  });

  final String name;
  final int number;
  final String type;
  final bool repeated;
  final bool optional;
  final String mapKey;
  final String mapValue;
}

class ProtoEnum {
  ProtoEnum({required this.fullName, required this.name});

  final String fullName;
  final String name;
  final Map<String, int> values = {};
}

class _ProtoParser {
  _ProtoParser(this.tokens);

  final List<String> tokens;
  int index = 0;
  String package = '';
  final messages = <String, ProtoMessage>{};
  final enums = <String, ProtoEnum>{};

  ProtoSchema parse() {
    while (!_done) {
      final token = _peek();
      if (token == 'package') {
        _next();
        package = _next();
        _skipUntil(';');
      } else if (token == 'message') {
        _next();
        _parseMessage(package);
      } else if (token == 'enum') {
        _next();
        _parseEnum(package);
      } else if (token == 'service' || token == 'extend') {
        _skipBlock();
      } else {
        _next();
      }
    }
    if (messages.isEmpty) {
      throw const ProtoSchemaException('No messages found in the .proto file.');
    }
    return ProtoSchema(package: package, messages: messages, enums: enums);
  }

  void _parseMessage(String scope, {String parent = ''}) {
    final name = _next();
    if (name.isEmpty) return;
    final full = scope.isEmpty ? name : '$scope.$name';
    final message = ProtoMessage(fullName: full, name: name, parent: parent);
    messages[full] = message;
    _expect('{');
    while (!_done && _peek() != '}') {
      final token = _peek();
      if (token == 'message') {
        _next();
        _parseMessage(full, parent: full);
      } else if (token == 'enum') {
        _next();
        _parseEnum(full);
      } else if (token == 'oneof') {
        _next();
        _skipUntil('{');
        _parseFields(message, full);
      } else if (token == 'reserved' ||
          token == 'option' ||
          token == 'extensions' ||
          token == 'extend') {
        _skipStatement();
      } else if (token == ';') {
        _next();
      } else {
        _parseField(message, full);
      }
    }
    _expect('}');
  }

  void _parseFields(ProtoMessage message, String scope) {
    while (!_done && _peek() != '}') {
      if (_peek() == ';' || _peek() == 'option' || _peek() == 'reserved') {
        _skipStatement();
        continue;
      }
      if (_peek() == 'oneof') {
        _next();
        _skipUntil('{');
        _parseFields(message, scope);
        continue;
      }
      _parseField(message, scope);
    }
    _expect('}');
  }

  void _parseField(ProtoMessage message, String scope) {
    var repeated = false;
    var optional = false;
    var token = _next();
    if (token == 'repeated') {
      repeated = true;
      token = _next();
    } else if (token == 'optional' || token == 'required') {
      optional = true;
      token = _next();
    }
    if (token == 'map') {
      _expect('<');
      final key = _next();
      _expect(',');
      final value = _next();
      _expect('>');
      final name = _next();
      _expect('=');
      final number = int.tryParse(_next()) ?? 0;
      _skipUntil(';');
      if (number > 0 && name.isNotEmpty) {
        message.addField(
          ProtoField(
            name: name,
            number: number,
            type: 'map',
            repeated: true,
            mapKey: key,
            mapValue: value,
          ),
        );
      }
      return;
    }
    final type = token;
    final name = _next();
    _expect('=');
    final number = int.tryParse(_next()) ?? 0;
    _skipUntil(';');
    if (number > 0 && name.isNotEmpty) {
      message.addField(
        ProtoField(
          name: name,
          number: number,
          type: type,
          repeated: repeated,
          optional: optional,
        ),
      );
    }
  }

  void _parseEnum(String scope) {
    final name = _next();
    if (name.isEmpty) return;
    final full = scope.isEmpty ? name : '$scope.$name';
    final value = ProtoEnum(fullName: full, name: name);
    enums[full] = value;
    _expect('{');
    while (!_done && _peek() != '}') {
      if (_peek() == 'option' || _peek() == 'reserved') {
        _skipStatement();
        continue;
      }
      final key = _next();
      if (_peek() == '=') {
        _next();
        final number = int.tryParse(_next());
        if (number != null) value.values[key] = number;
      }
      _skipUntil(';');
    }
    _expect('}');
  }

  void _skipBlock() {
    _skipUntil('{');
    var depth = 0;
    while (!_done) {
      final token = _next();
      if (token == '{') depth++;
      if (token == '}') {
        depth--;
        if (depth <= 0) return;
      }
    }
  }

  void _skipStatement() {
    _skipUntil(';');
  }

  void _skipUntil(String stop) {
    while (!_done) {
      final token = _next();
      if (token == stop) return;
      if (token == '{') {
        var depth = 1;
        while (!_done && depth > 0) {
          final next = _next();
          if (next == '{') depth++;
          if (next == '}') depth--;
        }
        if (stop == ';') return;
      }
    }
  }

  void _expect(String token) {
    if (_peek() == token) {
      _next();
    }
  }

  String _peek() => _done ? '' : tokens[index];

  String _next() {
    if (_done) return '';
    return tokens[index++];
  }

  bool get _done => index >= tokens.length;
}

class _WireReader {
  _WireReader(this.bytes);

  final Uint8List bytes;
  int offset = 0;

  bool get done => offset >= bytes.length;
  int get remaining => bytes.length - offset;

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

Map<String, ProtoMessage> _wellKnownMessages() {
  ProtoMessage message(String name) =>
      ProtoMessage(fullName: 'google.protobuf.$name', name: name);
  void field(
    ProtoMessage target,
    String name,
    int number,
    String type, {
    bool repeated = false,
  }) {
    target.addField(
      ProtoField(name: name, number: number, type: type, repeated: repeated),
    );
  }

  final timestamp = message('Timestamp');
  field(timestamp, 'seconds', 1, 'int64');
  field(timestamp, 'nanos', 2, 'int32');

  final duration = message('Duration');
  field(duration, 'seconds', 1, 'int64');
  field(duration, 'nanos', 2, 'int32');

  final any = message('Any');
  field(any, 'type_url', 1, 'string');
  field(any, 'value', 2, 'bytes');

  final empty = message('Empty');

  final fieldMask = message('FieldMask');
  field(fieldMask, 'paths', 1, 'string', repeated: true);

  final struct = message('Struct');
  struct.addField(
    const ProtoField(
      name: 'fields',
      number: 1,
      type: 'map',
      repeated: true,
      mapKey: 'string',
      mapValue: 'Value',
    ),
  );

  final value = message('Value');
  field(value, 'null_value', 1, 'NullValue');
  field(value, 'number_value', 2, 'double');
  field(value, 'string_value', 3, 'string');
  field(value, 'bool_value', 4, 'bool');
  field(value, 'struct_value', 5, 'Struct');
  field(value, 'list_value', 6, 'ListValue');

  final listValue = message('ListValue');
  field(listValue, 'values', 1, 'Value', repeated: true);

  final wrappers = <String, String>{
    'DoubleValue': 'double',
    'FloatValue': 'float',
    'Int64Value': 'int64',
    'UInt64Value': 'uint64',
    'Int32Value': 'int32',
    'UInt32Value': 'uint32',
    'BoolValue': 'bool',
    'StringValue': 'string',
    'BytesValue': 'bytes',
  };
  final messages = <String, ProtoMessage>{
    for (final entry in {
      'Timestamp': timestamp,
      'Duration': duration,
      'Any': any,
      'Empty': empty,
      'FieldMask': fieldMask,
      'Struct': struct,
      'Value': value,
      'ListValue': listValue,
    }.entries)
      entry.value.fullName: entry.value,
  };
  for (final entry in wrappers.entries) {
    final wrapper = message(entry.key);
    field(wrapper, 'value', 1, entry.value);
    messages[wrapper.fullName] = wrapper;
  }
  return messages;
}

Map<String, ProtoEnum> _wellKnownEnums() {
  final nullValue = ProtoEnum(
    fullName: 'google.protobuf.NullValue',
    name: 'NullValue',
  )..values['NULL_VALUE'] = 0;
  return {nullValue.fullName: nullValue};
}

List<String> _tokenize(String source) {
  final tokens = <String>[];
  var i = 0;
  while (i < source.length) {
    final char = source[i];
    if (char.trim().isEmpty) {
      i++;
      continue;
    }
    if (source.startsWith('//', i)) {
      final end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith('/*', i)) {
      final end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char == '"' || char == "'") {
      final quote = char;
      final start = i++;
      while (i < source.length) {
        if (source[i] == '\\') {
          i += 2;
          continue;
        }
        if (source[i] == quote) {
          i++;
          break;
        }
        i++;
      }
      tokens.add(source.substring(start, i));
      continue;
    }
    if (RegExp(r'[A-Za-z_]').hasMatch(char) ||
        (char == '.' &&
            i + 1 < source.length &&
            RegExp(r'[A-Za-z_]').hasMatch(source[i + 1]))) {
      final start = i++;
      while (i < source.length &&
          RegExp(r'[A-Za-z0-9_.]').hasMatch(source[i])) {
        i++;
      }
      tokens.add(source.substring(start, i));
      continue;
    }
    if (RegExp(r'[0-9]').hasMatch(char)) {
      final start = i++;
      while (i < source.length &&
          RegExp(r'[0-9a-fA-FxX]').hasMatch(source[i])) {
        i++;
      }
      tokens.add(source.substring(start, i));
      continue;
    }
    if ('{}[]<>;=(),'.contains(char)) {
      tokens.add(char);
      i++;
      continue;
    }
    i++;
  }
  return tokens;
}

String _bytesPreview(Uint8List bytes) {
  if (bytes.isEmpty) return '""';
  final text = utf8.decode(bytes, allowMalformed: true);
  if (!text.contains('\uFFFD') &&
      text.codeUnits.every(
        (code) => code >= 0x20 || code == 9 || code == 10 || code == 13,
      )) {
    return '"${text.replaceAll('"', '\\"')}"';
  }
  return _hex(bytes);
}

String _hex(Uint8List bytes) => bytes
    .take(64)
    .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
    .join(' ');
