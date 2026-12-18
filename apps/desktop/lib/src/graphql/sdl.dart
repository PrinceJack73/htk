/// GraphQL SDL (schema definition language) parser.
///
/// Supports type system definitions and extensions for objects, interfaces,
/// inputs, enums, scalars, unions and schema roots, including descriptions,
/// field arguments, default values, non-null/list wrappers and directives
/// (directives are parsed and skipped; `@deprecated` is retained on fields).
/// Malformed documents throw [GraphqlSchemaException] with a clear message.
library;

import 'schema.dart';

GraphqlSchema parseGraphqlSdl(String source) {
  final parser = _SdlParser(source);
  return parser.parse();
}

enum _SdlTokenKind { name, punctuator, string, number, eof }

class _SdlToken {
  const _SdlToken(this.kind, this.value, this.start, this.end);

  final _SdlTokenKind kind;
  final String value;
  final int start;
  final int end;

  bool isPunct(String value) =>
      kind == _SdlTokenKind.punctuator && this.value == value;

  bool isName(String value) =>
      kind == _SdlTokenKind.name && this.value == value;
}

class _SdlTokenizer {
  _SdlTokenizer(this.source);

  final String source;
  int offset = 0;

  List<_SdlToken> tokenize() {
    final tokens = <_SdlToken>[];
    while (true) {
      _skipIgnored();
      if (offset >= source.length) {
        tokens.add(_SdlToken(_SdlTokenKind.eof, '', offset, offset));
        return tokens;
      }
      if (tokens.length >= 200000) {
        _fail('The schema document is too large to parse.');
      }
      tokens.add(_next());
    }
  }

  Never _fail(String message) {
    throw GraphqlSchemaException('$message (${_location(offset)}).');
  }

  String _location(int at) {
    var line = 1;
    var column = 1;
    for (var index = 0; index < at && index < source.length; index++) {
      if (source.codeUnitAt(index) == 0x0a) {
        line++;
        column = 1;
      } else {
        column++;
      }
    }
    return 'line $line, column $column';
  }

  void _skipIgnored() {
    while (offset < source.length) {
      final char = source.codeUnitAt(offset);
      if (char == 0x20 ||
          char == 0x09 ||
          char == 0x0a ||
          char == 0x0d ||
          char == 0x2c ||
          char == 0xfeff) {
        offset++;
        continue;
      }
      if (char == 0x23) {
        while (offset < source.length &&
            source.codeUnitAt(offset) != 0x0a &&
            source.codeUnitAt(offset) != 0x0d) {
          offset++;
        }
        continue;
      }
      return;
    }
  }

  _SdlToken _next() {
    final start = offset;
    final char = source[offset];
    if (char == '"') return _readString(start);
    if (_isNameStart(source.codeUnitAt(offset))) return _readName(start);
    if (_isNumberStart(char)) return _readNumber(start);
    if (r'!$&():=@[]{|}'.contains(char)) {
      offset++;
      return _SdlToken(_SdlTokenKind.punctuator, char, start, offset);
    }
    _fail("Unexpected character '$char' in the schema");
  }

  _SdlToken _readName(int start) {
    offset++;
    while (offset < source.length &&
        _isNameContinue(source.codeUnitAt(offset))) {
      offset++;
    }
    return _SdlToken(
      _SdlTokenKind.name,
      source.substring(start, offset),
      start,
      offset,
    );
  }

  _SdlToken _readNumber(int start) {
    final pattern = RegExp(
      r'-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?',
    );
    final match = pattern.matchAsPrefix(source, offset);
    if (match == null) {
      _fail('Invalid number in the schema');
    }
    offset = match.end;
    return _SdlToken(
      _SdlTokenKind.number,
      source.substring(start, offset),
      start,
      offset,
    );
  }

  _SdlToken _readString(int start) {
    if (source.startsWith('"""', offset)) {
      offset += 3;
      final buffer = StringBuffer();
      while (offset < source.length) {
        if (source.startsWith(r'\"""', offset)) {
          buffer.write('"""');
          offset += 4;
          continue;
        }
        if (source.startsWith('"""', offset)) {
          offset += 3;
          final raw = buffer.toString();
          return _SdlToken(
            _SdlTokenKind.string,
            _blockStringValue(raw),
            start,
            offset,
          );
        }
        buffer.write(source[offset]);
        offset++;
      }
      _fail('Unterminated block string in the schema');
    }

    offset++;
    final buffer = StringBuffer();
    while (offset < source.length) {
      final char = source[offset];
      if (char == '"') {
        offset++;
        return _SdlToken(
          _SdlTokenKind.string,
          buffer.toString(),
          start,
          offset,
        );
      }
      if (char == '\\') {
        offset++;
        if (offset >= source.length) {
          _fail('Unterminated escape sequence in the schema');
        }
        final escape = source[offset];
        offset++;
        switch (escape) {
          case '"':
            buffer.write('"');
          case '\\':
            buffer.write('\\');
          case '/':
            buffer.write('/');
          case 'b':
            buffer.write('\b');
          case 'f':
            buffer.write('\f');
          case 'n':
            buffer.write('\n');
          case 'r':
            buffer.write('\r');
          case 't':
            buffer.write('\t');
          case 'u':
            if (offset + 4 > source.length) {
              _fail('Invalid unicode escape in the schema');
            }
            final hex = source.substring(offset, offset + 4);
            final code = int.tryParse(hex, radix: 16);
            if (code == null) {
              _fail("Invalid unicode escape '\\u$hex' in the schema");
            }
            offset += 4;
            buffer.writeCharCode(code);
          default:
            _fail("Invalid escape sequence '\\$escape' in the schema");
        }
        continue;
      }
      final unit = source.codeUnitAt(offset);
      if (unit == 0x0a || unit == 0x0d) {
        _fail('Unterminated string in the schema');
      }
      if (unit < 0x20 && unit != 0x09) {
        _fail('Invalid control character in string in the schema');
      }
      buffer.write(char);
      offset++;
    }
    _fail('Unterminated string in the schema');
  }

  String _blockStringValue(String raw) {
    final normalized = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    final lines = normalized.split('\n');
    int? commonIndent;
    for (var index = 1; index < lines.length; index++) {
      final line = lines[index];
      if (line.trim().isEmpty) continue;
      var indent = 0;
      while (indent < line.length &&
          (line[indent] == ' ' || line[indent] == '\t')) {
        indent++;
      }
      if (commonIndent == null || indent < commonIndent) {
        commonIndent = indent;
      }
    }
    final unindented = <String>[
      lines.first,
      for (var index = 1; index < lines.length; index++)
        if (commonIndent != null && commonIndent > 0)
          lines[index].length >= commonIndent
              ? lines[index].substring(commonIndent)
              : ''
        else
          lines[index],
    ];
    while (unindented.isNotEmpty && unindented.first.trim().isEmpty) {
      unindented.removeAt(0);
    }
    while (unindented.isNotEmpty && unindented.last.trim().isEmpty) {
      unindented.removeLast();
    }
    return unindented.join('\n');
  }

  bool _isNameStart(int char) =>
      (char >= 0x41 && char <= 0x5a) ||
      (char >= 0x61 && char <= 0x7a) ||
      char == 0x5f;

  bool _isNameContinue(int char) =>
      _isNameStart(char) || (char >= 0x30 && char <= 0x39);

  bool _isNumberStart(String char) =>
      char == '-' || (char.codeUnitAt(0) >= 0x30 && char.codeUnitAt(0) <= 0x39);
}

class _SdlTypeBuilder {
  _SdlTypeBuilder({required this.name, required this.kind});

  final String name;
  final String kind;
  String description = '';
  final List<GraphqlField> fields = [];
  final List<GraphqlInputValue> inputValues = [];
  final List<String> enumValues = [];
  final List<String> interfaces = [];
  final List<String> possibleTypes = [];

  GraphqlType build() => GraphqlType(
    name: name,
    kind: kind,
    fields: List.unmodifiable(fields),
    inputFields: [for (final value in inputValues) value.name],
    inputFieldValues: List.unmodifiable(inputValues),
    enumValues: List.unmodifiable(enumValues),
    description: description,
    interfaces: List.unmodifiable(interfaces),
    possibleTypes: List.unmodifiable(possibleTypes),
  );
}

class _DirectiveSummary {
  bool deprecated = false;
  String deprecationReason = '';
  bool hasAny = false;
}

class _SdlParser {
  _SdlParser(String source) : source = source {
    _tokens = _SdlTokenizer(source).tokenize();
  }

  final String source;
  late final List<_SdlToken> _tokens;
  int _index = 0;

  final Map<String, _SdlTypeBuilder> _types = {};
  final Map<String, String> _roots = {};
  bool _schemaDeclared = false;

  _SdlToken get _peek => _tokens[_index];

  _SdlToken _advance() => _tokens[_index++];

  bool _acceptName(String name) {
    if (_peek.isName(name)) {
      _index++;
      return true;
    }
    return false;
  }

  bool _acceptPunct(String punct) {
    if (_peek.isPunct(punct)) {
      _index++;
      return true;
    }
    return false;
  }

  Never _fail(String message) {
    final token = _peek;
    final at = token.start;
    var line = 1;
    var column = 1;
    for (var index = 0; index < at && index < source.length; index++) {
      if (source.codeUnitAt(index) == 0x0a) {
        line++;
        column = 1;
      } else {
        column++;
      }
    }
    final near = token.kind == _SdlTokenKind.eof
        ? 'end of schema'
        : "'${token.value}'";
    throw GraphqlSchemaException(
      '$message near $near at line $line, column $column.',
    );
  }

  String _expectName([String? expected]) {
    final token = _peek;
    if (token.kind != _SdlTokenKind.name ||
        (expected != null && token.value != expected)) {
      _fail(
        expected == null
            ? 'Expected a name in the schema'
            : "Expected '$expected' in the schema",
      );
    }
    _index++;
    return token.value;
  }

  void _expectPunct(String punct) {
    if (!_acceptPunct(punct)) {
      _fail("Expected '$punct' in the schema");
    }
  }

  GraphqlSchema parse() {
    if (_peek.kind == _SdlTokenKind.eof) {
      _fail('The GraphQL schema document is empty');
    }
    var parsedAny = false;
    while (_peek.kind != _SdlTokenKind.eof) {
      var description = '';
      if (_peek.kind == _SdlTokenKind.string) {
        description = _advance().value;
        if (_peek.kind == _SdlTokenKind.eof) {
          _fail('Expected a definition after the description');
        }
      }
      final extend = _acceptName('extend');
      if (_peek.kind != _SdlTokenKind.name) {
        _fail(
          extend
              ? 'Expected a type, schema or directive after extend'
              : 'Expected a schema definition',
        );
      }
      final keyword = _peek.value;
      switch (keyword) {
        case 'schema':
          _advance();
          _parseSchemaDefinition(extend: extend);
        case 'type':
          _advance();
          _parseObjectLike(
            kind: 'OBJECT',
            extend: extend,
            description: description,
          );
        case 'interface':
          _advance();
          _parseObjectLike(
            kind: 'INTERFACE',
            extend: extend,
            description: description,
          );
        case 'input':
          _advance();
          _parseInputObject(extend: extend, description: description);
        case 'enum':
          _advance();
          _parseEnum(extend: extend, description: description);
        case 'scalar':
          _advance();
          _parseScalar(extend: extend, description: description);
        case 'union':
          _advance();
          _parseUnion(extend: extend, description: description);
        case 'directive':
          if (extend) _fail('Directive definitions cannot be extended');
          _advance();
          _parseDirectiveDefinition();
        default:
          _fail("Unexpected '$keyword' in the schema");
      }
      parsedAny = true;
    }
    if (!parsedAny || _types.isEmpty) {
      _fail('The GraphQL schema document does not define any types');
    }

    // Interfaces expose their implementing object/interface types.
    for (final candidate in _types.values) {
      for (final interfaceName in candidate.interfaces) {
        final interface = _types[interfaceName];
        if (interface != null &&
            interface.kind == 'INTERFACE' &&
            !interface.possibleTypes.contains(candidate.name)) {
          interface.possibleTypes.add(candidate.name);
        }
      }
    }

    String defaultRoot(String operation, String conventional) {
      if (_schemaDeclared) return _roots[operation] ?? '';
      return _types.containsKey(conventional) ? conventional : '';
    }

    final types = <String, GraphqlType>{
      for (final entry in _types.entries) entry.key: entry.value.build(),
    };
    return GraphqlSchema(
      queryType: defaultRoot('query', 'Query'),
      mutationType: defaultRoot('mutation', 'Mutation'),
      subscriptionType: defaultRoot('subscription', 'Subscription'),
      types: types,
    );
  }

  void _parseSchemaDefinition({required bool extend}) {
    final directives = _parseDirectives();
    if (!_peek.isPunct('{')) {
      if (extend && directives.hasAny) {
        _schemaDeclared = true;
        return;
      }
      _fail("Expected '{' to open the schema definition");
    }
    _expectPunct('{');
    var count = 0;
    while (!_peek.isPunct('}')) {
      if (_peek.kind == _SdlTokenKind.eof) {
        _fail("Expected '}' to close the schema definition");
      }
      final operation = _expectName();
      if (!const {'query', 'mutation', 'subscription'}.contains(operation)) {
        _fail(
          "Schema root operation must be query, mutation or subscription, "
          "not '$operation'",
        );
      }
      _expectPunct(':');
      final typeName = _expectName();
      _parseDirectives();
      _roots[operation] = typeName;
      count++;
    }
    _expectPunct('}');
    if (count == 0) {
      _fail('A schema definition must define at least one root operation');
    }
    _schemaDeclared = true;
  }

  void _parseObjectLike({
    required String kind,
    required bool extend,
    required String description,
  }) {
    final name = _expectName();
    final interfaces = <String>[];
    if (_peek.isName('implements')) {
      _advance();
      _acceptPunct('&');
      while (true) {
        if (_peek.kind != _SdlTokenKind.name) {
          _fail("Expected an interface name after 'implements'");
        }
        final interfaceName = _expectName();
        if (interfaces.contains(interfaceName)) {
          _fail("Type '$name' implements '$interfaceName' more than once");
        }
        interfaces.add(interfaceName);
        if (_acceptPunct('&')) {
          if (_peek.kind != _SdlTokenKind.name) {
            _fail("Expected an interface name after '&'");
          }
          continue;
        }
        // Legacy comma-separated interfaces are indistinguishable after comma
        // skipping, so another bare name continues the list.
        if (_peek.kind == _SdlTokenKind.name &&
            !const {'implements'}.contains(_peek.value)) {
          continue;
        }
        break;
      }
    }
    final directives = _parseDirectives();
    final hasFields = _peek.isPunct('{');
    if (!hasFields && !extend) {
      _fail("Expected '{' to open the fields of '$name'");
    }
    if (!hasFields && interfaces.isEmpty && !directives.hasAny) {
      _fail("Expected fields or directives in the extension of '$name'");
    }

    final builder = _requireBuilder(
      name: name,
      kind: kind,
      extend: extend,
      description: description,
    );
    for (final interfaceName in interfaces) {
      if (!builder.interfaces.contains(interfaceName)) {
        builder.interfaces.add(interfaceName);
      }
    }

    if (!hasFields) return;
    _expectPunct('{');
    if (_peek.isPunct('}') && !extend) {
      _fail("Type '$name' must define at least one field");
    }
    while (!_peek.isPunct('}')) {
      if (_peek.kind == _SdlTokenKind.eof) {
        _fail("Expected '}' to close the fields of '$name'");
      }
      var fieldDescription = '';
      if (_peek.kind == _SdlTokenKind.string) {
        fieldDescription = _advance().value;
      }
      final fieldName = _expectName();
      final args = _peek.isPunct('(')
          ? _parseArguments()
          : const <GraphqlInputValue>[];
      _expectPunct(':');
      final type = _parseTypeRef();
      final fieldDirectives = _parseDirectives();
      if (builder.fields.any((field) => field.name == fieldName)) {
        _fail("Type '$name' already defines field '$fieldName'");
      }
      builder.fields.add(
        GraphqlField(
          name: fieldName,
          type: type,
          parent: name,
          args: [for (final arg in args) arg.name],
          argValues: List.unmodifiable(args),
          description: fieldDescription,
          isDeprecated: fieldDirectives.deprecated,
          deprecationReason: fieldDirectives.deprecationReason,
        ),
      );
    }
    _expectPunct('}');
  }

  void _parseInputObject({required bool extend, required String description}) {
    final name = _expectName();
    final directives = _parseDirectives();
    final hasFields = _peek.isPunct('{');
    if (!hasFields && !extend) {
      _fail("Expected '{' to open the input fields of '$name'");
    }
    if (!hasFields && !directives.hasAny) {
      _fail("Expected fields or directives in the extension of '$name'");
    }
    final builder = _requireBuilder(
      name: name,
      kind: 'INPUT_OBJECT',
      extend: extend,
      description: description,
    );
    if (!hasFields) return;
    _expectPunct('{');
    if (_peek.isPunct('}') && !extend) {
      _fail("Input type '$name' must define at least one field");
    }
    while (!_peek.isPunct('}')) {
      if (_peek.kind == _SdlTokenKind.eof) {
        _fail("Expected '}' to close the input fields of '$name'");
      }
      var fieldDescription = '';
      if (_peek.kind == _SdlTokenKind.string) {
        fieldDescription = _advance().value;
      }
      final fieldName = _expectName();
      _expectPunct(':');
      final type = _parseTypeRef();
      var defaultValue = '';
      if (_acceptPunct('=')) {
        defaultValue = _parseValueRaw();
      }
      _parseDirectives();
      if (builder.inputValues.any((field) => field.name == fieldName)) {
        _fail("Input type '$name' already defines field '$fieldName'");
      }
      builder.inputValues.add(
        GraphqlInputValue(
          name: fieldName,
          type: type,
          defaultValue: defaultValue,
          description: fieldDescription,
        ),
      );
    }
    _expectPunct('}');
  }

  void _parseEnum({required bool extend, required String description}) {
    final name = _expectName();
    final directives = _parseDirectives();
    final hasValues = _peek.isPunct('{');
    if (!hasValues && (!extend || !directives.hasAny)) {
      _fail("Expected '{' to open the values of enum '$name'");
    }
    final builder = _requireBuilder(
      name: name,
      kind: 'ENUM',
      extend: extend,
      description: description,
    );
    if (!hasValues) return;
    _expectPunct('{');
    if (_peek.isPunct('}') && !extend) {
      _fail("Enum '$name' must define at least one value");
    }
    var count = 0;
    while (!_peek.isPunct('}')) {
      if (_peek.kind == _SdlTokenKind.eof) {
        _fail("Expected '}' to close the values of enum '$name'");
      }
      if (_peek.kind == _SdlTokenKind.string) {
        _advance(); // enum value description
      }
      final value = _expectName();
      _parseDirectives();
      if (builder.enumValues.contains(value)) {
        _fail("Enum '$name' already defines value '$value'");
      }
      builder.enumValues.add(value);
      count++;
    }
    _expectPunct('}');
    if (count == 0) {
      _fail("Expected at least one value in the extension of enum '$name'");
    }
  }

  void _parseScalar({required bool extend, required String description}) {
    final name = _expectName();
    _parseDirectives();
    _requireBuilder(
      name: name,
      kind: 'SCALAR',
      extend: extend,
      description: description,
    );
  }

  void _parseUnion({required bool extend, required String description}) {
    final name = _expectName();
    final directives = _parseDirectives();
    final builder = _requireBuilder(
      name: name,
      kind: 'UNION',
      extend: extend,
      description: description,
    );
    if (!_acceptPunct('=')) {
      if (!extend) {
        _fail("Expected '=' followed by union members for '$name'");
      }
      if (!directives.hasAny) {
        _fail(
          "Expected members or directives in the extension of union '$name'",
        );
      }
      return;
    }
    _acceptPunct('|');
    if (_peek.kind != _SdlTokenKind.name) {
      _fail("Expected a union member name for '$name'");
    }
    final members = <String>[];
    while (_peek.kind == _SdlTokenKind.name) {
      members.add(_expectName());
      if (!_acceptPunct('|')) break;
      if (_peek.kind != _SdlTokenKind.name) {
        _fail("Expected a union member name after '|'");
      }
    }
    if (members.isEmpty) {
      _fail("Union '$name' must define at least one member");
    }
    for (final member in members) {
      if (builder.possibleTypes.contains(member)) {
        _fail("Union '$name' already includes member '$member'");
      }
      builder.possibleTypes.add(member);
    }
  }

  void _parseDirectiveDefinition() {
    _expectPunct('@');
    _expectName();
    if (_peek.isPunct('(')) _skipBalanced('(', ')');
    _acceptName('repeatable');
    _expectName('on');
    _expectName();
    while (_acceptPunct('|')) {
      _expectName();
    }
  }

  List<GraphqlInputValue> _parseArguments() {
    _expectPunct('(');
    final args = <GraphqlInputValue>[];
    while (!_peek.isPunct(')')) {
      if (_peek.kind == _SdlTokenKind.eof) {
        _fail("Expected ')' to close the argument list");
      }
      var description = '';
      if (_peek.kind == _SdlTokenKind.string) {
        description = _advance().value;
      }
      final name = _expectName();
      _expectPunct(':');
      final type = _parseTypeRef();
      var defaultValue = '';
      if (_acceptPunct('=')) {
        defaultValue = _parseValueRaw();
      }
      _parseDirectives();
      if (args.any((arg) => arg.name == name)) {
        _fail("Argument '$name' is declared more than once");
      }
      args.add(
        GraphqlInputValue(
          name: name,
          type: type,
          defaultValue: defaultValue,
          description: description,
        ),
      );
    }
    _expectPunct(')');
    return args;
  }

  String _parseTypeRef() {
    String type;
    if (_acceptPunct('[')) {
      final inner = _parseTypeRef();
      _expectPunct(']');
      type = '[$inner]';
    } else {
      type = _expectName();
    }
    if (_acceptPunct('!')) type = '$type!';
    return type;
  }

  String _parseValueRaw() {
    final startToken = _peek;
    if (startToken.kind == _SdlTokenKind.eof) {
      _fail('Expected a default value');
    }
    _skipValue();
    final last = _tokens[_index - 1];
    return source.substring(startToken.start, last.end).trim();
  }

  void _skipValue() {
    final token = _peek;
    if (token.kind == _SdlTokenKind.string ||
        token.kind == _SdlTokenKind.number ||
        token.kind == _SdlTokenKind.name) {
      _index++;
      return;
    }
    if (token.isPunct('[')) {
      _index++;
      while (!_peek.isPunct(']')) {
        if (_peek.kind == _SdlTokenKind.eof) {
          _fail("Expected ']' to close the list value");
        }
        _skipValue();
      }
      _index++;
      return;
    }
    if (token.isPunct('{')) {
      _index++;
      while (!_peek.isPunct('}')) {
        if (_peek.kind == _SdlTokenKind.eof) {
          _fail("Expected '}' to close the object value");
        }
        _expectName();
        _expectPunct(':');
        _skipValue();
      }
      _index++;
      return;
    }
    _fail('Expected a constant value in the schema');
  }

  _DirectiveSummary _parseDirectives() {
    final summary = _DirectiveSummary();
    while (_peek.isPunct('@')) {
      summary.hasAny = true;
      _index++;
      final name = _expectName();
      String? reason;
      if (_peek.isPunct('(')) {
        _index++;
        while (!_peek.isPunct(')')) {
          if (_peek.kind == _SdlTokenKind.eof) {
            _fail("Expected ')' to close directive arguments");
          }
          final argName = _expectName();
          _expectPunct(':');
          String? stringValue;
          if (_peek.kind == _SdlTokenKind.string) {
            stringValue = _peek.value;
          }
          _skipValue();
          if (argName == 'reason' && stringValue != null) {
            reason = stringValue;
          }
        }
        _expectPunct(')');
      }
      if (name == 'deprecated' && !summary.deprecated) {
        summary.deprecated = true;
        summary.deprecationReason = reason != null && reason.isNotEmpty
            ? reason
            : 'No longer supported';
      }
    }
    return summary;
  }

  void _skipBalanced(String open, String close) {
    if (!_acceptPunct(open)) {
      _fail("Expected '$open' in the schema");
    }
    var depth = 1;
    while (depth > 0) {
      if (_peek.kind == _SdlTokenKind.eof) {
        _fail("Expected '$close' to close '$open' in the schema");
      }
      if (_peek.isPunct(open)) depth++;
      if (_peek.isPunct(close)) depth--;
      _index++;
    }
  }

  _SdlTypeBuilder _requireBuilder({
    required String name,
    required String kind,
    required bool extend,
    required String description,
  }) {
    final existing = _types[name];
    if (extend) {
      if (existing == null) {
        _fail("Cannot extend unknown type '$name'");
      }
      if (existing.kind != kind) {
        _fail("Cannot extend '$name' as a different type kind");
      }
      if (description.isNotEmpty && existing.description.isEmpty) {
        existing.description = description;
      }
      return existing;
    }
    if (existing != null) {
      _fail("Type '$name' is defined more than once");
    }
    final builder = _SdlTypeBuilder(name: name, kind: kind)
      ..description = description;
    _types[name] = builder;
    return builder;
  }
}
