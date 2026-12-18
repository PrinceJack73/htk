/// Token-based scanner for GraphQL operations in a request document.
///
/// It reports operation types and names without evaluating arguments, variable
/// definitions, directives, fragments or string literals. Malformed input
/// never throws: callers receive an empty list and can report a parse error
/// through [parseGraphqlSelection] or query validation.
library;

import 'selection.dart';

class GraphqlOperationInfo {
  const GraphqlOperationInfo({
    required this.type,
    required this.name,
    required this.index,
  });

  final GraphqlOperationType type;
  final String? name;

  /// Zero-based position of the operation in the document.
  final int index;

  String get label =>
      '${graphqlOperationTypeName(type)} ${name ?? '(anonymous)'}';
}

/// Lists operations in document order, including shorthand query blocks.
List<GraphqlOperationInfo> parseGraphqlOperations(String source) {
  if (source.trim().isEmpty) return const [];
  try {
    return _OperationScanner(source).parse();
  } on Object {
    return const [];
  }
}

enum _OpTokenKind { name, punctuator, spread, string, number, eof }

class _OpToken {
  const _OpToken(this.kind, this.value);

  final _OpTokenKind kind;
  final String value;

  bool isPunct(String value) =>
      kind == _OpTokenKind.punctuator && this.value == value;

  bool isName(String value) => kind == _OpTokenKind.name && this.value == value;
}

class _OpSyntaxError implements Exception {
  const _OpSyntaxError(this.message);

  final String message;

  @override
  String toString() => message;
}

const int _maxOperationTokens = 200000;

class _OpTokenizer {
  _OpTokenizer(this.source);

  final String source;
  int offset = 0;

  List<_OpToken> tokenize() {
    final tokens = <_OpToken>[];
    while (true) {
      _skipIgnored();
      if (offset >= source.length) {
        tokens.add(const _OpToken(_OpTokenKind.eof, ''));
        return tokens;
      }
      if (tokens.length >= _maxOperationTokens) {
        throw const _OpSyntaxError('The document is too large to scan.');
      }
      tokens.add(_next());
    }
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

  _OpToken _next() {
    final char = source[offset];
    if (char == '.') {
      if (source.startsWith('...', offset)) {
        offset += 3;
        return const _OpToken(_OpTokenKind.spread, '...');
      }
      offset++;
      return const _OpToken(_OpTokenKind.punctuator, '.');
    }
    if (char == '"') return _readString();
    if (_isNameStart(source.codeUnitAt(offset))) return _readName();
    if (_isNumberStart(char)) return _readNumber();
    if (r'!{}()[]:=@$&|'.contains(char)) {
      offset++;
      return _OpToken(_OpTokenKind.punctuator, char);
    }
    throw _OpSyntaxError("Unexpected character '$char' in the document.");
  }

  _OpToken _readName() {
    final start = offset;
    offset++;
    while (offset < source.length &&
        _isNameContinue(source.codeUnitAt(offset))) {
      offset++;
    }
    return _OpToken(_OpTokenKind.name, source.substring(start, offset));
  }

  _OpToken _readString() {
    final block = source.startsWith('"""', offset);
    offset += block ? 3 : 1;
    while (offset < source.length) {
      if (block) {
        if (source.startsWith('"""', offset)) {
          offset += 3;
          return const _OpToken(_OpTokenKind.string, '');
        }
        offset++;
        continue;
      }
      final char = source[offset];
      if (char == '\\') {
        offset += offset + 1 < source.length ? 2 : 1;
        continue;
      }
      if (char == '"') {
        offset++;
        return const _OpToken(_OpTokenKind.string, '');
      }
      if (char == '\n' || char == '\r') break;
      offset++;
    }
    throw const _OpSyntaxError('The document contains an unterminated string.');
  }

  _OpToken _readNumber() {
    final start = offset;
    offset++;
    while (offset < source.length &&
        '0123456789.eE+-'.contains(source[offset])) {
      offset++;
    }
    return _OpToken(_OpTokenKind.number, source.substring(start, offset));
  }

  bool _isNameStart(int char) =>
      (char >= 0x41 && char <= 0x5a) ||
      (char >= 0x61 && char <= 0x7a) ||
      char == 0x5f;

  bool _isNameContinue(int char) =>
      _isNameStart(char) || (char >= 0x30 && char <= 0x39);

  bool _isNumberStart(String char) =>
      '0123456789-'.contains(char) ||
      (char == '.' && offset + 1 < source.length);
}

class _OperationScanner {
  _OperationScanner(String source) : tokens = _OpTokenizer(source).tokenize();

  final List<_OpToken> tokens;
  int index = 0;

  _OpToken get _peek => tokens[index];

  List<GraphqlOperationInfo> parse() {
    final operations = <GraphqlOperationInfo>[];
    while (_peek.kind != _OpTokenKind.eof) {
      final token = _peek;
      if (token.isName('fragment')) {
        _skipFragmentDefinition();
        continue;
      }
      if (token.isPunct('{')) {
        _skipBalanced('{', '}');
        operations.add(
          GraphqlOperationInfo(
            type: GraphqlOperationType.query,
            name: null,
            index: operations.length,
          ),
        );
        continue;
      }
      if (token.kind == _OpTokenKind.name &&
          const {'query', 'mutation', 'subscription'}.contains(token.value)) {
        final type = switch (token.value) {
          'mutation' => GraphqlOperationType.mutation,
          'subscription' => GraphqlOperationType.subscription,
          _ => GraphqlOperationType.query,
        };
        index++;
        String? name;
        if (_peek.kind == _OpTokenKind.name) {
          name = _peek.value;
          index++;
        }
        if (_peek.isPunct('(')) _skipBalanced('(', ')');
        _skipDirectives();
        if (!_peek.isPunct('{')) {
          throw const _OpSyntaxError(
            'An operation is missing its selection set.',
          );
        }
        _skipBalanced('{', '}');
        operations.add(
          GraphqlOperationInfo(
            type: type,
            name: name,
            index: operations.length,
          ),
        );
        continue;
      }
      throw const _OpSyntaxError('Unsupported GraphQL document syntax.');
    }
    return operations;
  }

  void _skipFragmentDefinition() {
    index++; // fragment
    _expectName();
    if (!_peek.isName('on')) {
      throw const _OpSyntaxError("A fragment is missing 'on'.");
    }
    index++;
    _expectName();
    _skipDirectives();
    if (!_peek.isPunct('{')) {
      throw const _OpSyntaxError('A fragment is missing its selection set.');
    }
    _skipBalanced('{', '}');
  }

  void _skipDirectives() {
    while (_peek.isPunct('@')) {
      index++;
      _expectName();
      if (_peek.isPunct('(')) _skipBalanced('(', ')');
    }
  }

  void _expectName() {
    if (_peek.kind != _OpTokenKind.name) {
      throw const _OpSyntaxError('Expected a name.');
    }
    index++;
  }

  void _skipBalanced(String open, String close) {
    if (!_peek.isPunct(open)) {
      throw _OpSyntaxError("Expected '$open'.");
    }
    var depth = 0;
    while (depth >= 0) {
      final token = _peek;
      if (token.kind == _OpTokenKind.eof) {
        throw _OpSyntaxError("The document ends before '$open' is closed.");
      }
      if (token.isPunct(open)) depth++;
      if (token.isPunct(close)) depth--;
      index++;
      if (depth == 0) return;
    }
  }
}
