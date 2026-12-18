/// Small GraphQL document parser for response validation.
///
/// This is deliberately not a full GraphQL implementation. It extracts just
/// enough of an operation to walk a response: the operation type and name,
/// fields (with aliases), nested selection sets, inline fragments and named
/// fragments. Arguments, variables, directives, comments and string literals
/// are skipped safely.
///
/// The request can pass an `operationName` to select one operation from a
/// multi-operation document. Without one, documents with more than one
/// operation cannot be validated deterministically. Those documents (and any
/// syntax the parser does not understand) return an `error` reason and callers
/// should fall back to envelope validation.
library;

import 'dart:math' as math;

enum GraphqlOperationType { query, mutation, subscription }

String graphqlOperationTypeName(GraphqlOperationType type) => switch (type) {
  GraphqlOperationType.query => 'query',
  GraphqlOperationType.mutation => 'mutation',
  GraphqlOperationType.subscription => 'subscription',
};

class GraphqlOperation {
  const GraphqlOperation({
    required this.type,
    required this.name,
    required this.selections,
  });

  final GraphqlOperationType type;

  /// Explicit operation name, or null for query shorthand / anonymous ops.
  final String? name;
  final List<GraphqlSelectionNode> selections;
}

class GraphqlFragment {
  const GraphqlFragment({
    required this.name,
    required this.typeCondition,
    required this.selections,
  });

  final String name;
  final String typeCondition;
  final List<GraphqlSelectionNode> selections;
}

/// One node in a selection set.
sealed class GraphqlSelectionNode {
  const GraphqlSelectionNode();
}

class GraphqlFieldSelection extends GraphqlSelectionNode {
  const GraphqlFieldSelection({
    required this.name,
    required this.alias,
    required this.selections,
    this.argumentNames = const [],
  });

  /// Schema field name.
  final String name;

  /// Response key override (`alias: name`), or null.
  final String? alias;
  final List<GraphqlSelectionNode> selections;

  /// Top-level argument names supplied on the field.
  final List<String> argumentNames;

  /// Key used in the JSON response.
  String get responseKey => alias ?? name;
}

class GraphqlFragmentSpread extends GraphqlSelectionNode {
  const GraphqlFragmentSpread(this.name);

  final String name;
}

class GraphqlInlineFragment extends GraphqlSelectionNode {
  const GraphqlInlineFragment({
    required this.typeCondition,
    required this.selections,
  });

  /// Type condition from `... on Type`, or null for `... { ... }`.
  final String? typeCondition;
  final List<GraphqlSelectionNode> selections;
}

class GraphqlSelectionDocument {
  const GraphqlSelectionDocument({
    this.operation,
    this.fragments = const {},
    this.error,
  });

  final GraphqlOperation? operation;
  final Map<String, GraphqlFragment> fragments;

  /// Why the document cannot be used for deep validation, or null on success.
  final String? error;

  bool get canValidate => operation != null && error == null;
}

/// Parses [source] into the selected operation and its fragments.
///
/// Without [operationName], a document must declare exactly one operation.
/// When [operationName] is non-empty its matching named operation is selected;
/// a missing name is returned as a document error.
///
/// Never throws for malformed input; inspect [GraphqlSelectionDocument.error].
GraphqlSelectionDocument parseGraphqlSelection(
  String source, {
  String? operationName,
}) {
  try {
    final parser = _DocumentParser(source);
    return parser.parseDocument(operationName: operationName);
  } on _ParseError catch (error) {
    return GraphqlSelectionDocument(error: error.message);
  }
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

enum _TokenKind { name, punctuator, spread, string, number, eof }

class _Token {
  const _Token(this.kind, this.value);

  final _TokenKind kind;
  final String value;

  bool isPunct(String value) =>
      kind == _TokenKind.punctuator && this.value == value;

  bool isName(String value) => kind == _TokenKind.name && this.value == value;
}

const int _maxTokens = 100000;
const int _maxSelectionNodes = 10000;
const int _maxSelectionDepth = 64;

class _Tokenizer {
  _Tokenizer(this.source);

  final String source;
  int _offset = 0;

  List<_Token> tokenize() {
    final tokens = <_Token>[];
    while (true) {
      _skipIgnored();
      if (_offset >= source.length) {
        tokens.add(const _Token(_TokenKind.eof, ''));
        return tokens;
      }
      if (tokens.length >= _maxTokens) {
        throw const _ParseError(
          'The query is too large to validate deeply (token limit).',
        );
      }
      tokens.add(_next());
    }
  }

  void _skipIgnored() {
    while (_offset < source.length) {
      final char = source.codeUnitAt(_offset);
      // Space, tab, newline, carriage return, comma (ignored in GraphQL) and
      // the byte-order mark.
      if (char == 0x20 ||
          char == 0x09 ||
          char == 0x0a ||
          char == 0x0d ||
          char == 0x2c ||
          char == 0xfeff) {
        _offset++;
        continue;
      }
      if (char == 0x23) {
        // Comment: run to the end of the line.
        while (_offset < source.length &&
            source.codeUnitAt(_offset) != 0x0a &&
            source.codeUnitAt(_offset) != 0x0d) {
          _offset++;
        }
        continue;
      }
      return;
    }
  }

  _Token _next() {
    final char = source[_offset];
    if (char == '.') {
      if (source.startsWith('...', _offset)) {
        _offset += 3;
        return const _Token(_TokenKind.spread, '...');
      }
      _offset++;
      return const _Token(_TokenKind.punctuator, '.');
    }
    if (char == '"') return _readString();
    if (_isNameStart(source.codeUnitAt(_offset))) return _readName();
    if (_isNumberStart(char)) return _readNumber();
    if (r'!{}()[]:=@$&|'.contains(char)) {
      _offset++;
      return _Token(_TokenKind.punctuator, char);
    }
    // Unknown punctuation is still consumed so the parser can report a clear
    // error rather than loop forever.
    _offset++;
    return _Token(_TokenKind.punctuator, char);
  }

  _Token _readName() {
    final start = _offset;
    _offset++;
    while (_offset < source.length &&
        _isNameContinue(source.codeUnitAt(_offset))) {
      _offset++;
    }
    return _Token(_TokenKind.name, source.substring(start, _offset));
  }

  _Token _readString() {
    final block = source.startsWith('"""', _offset);
    _offset += block ? 3 : 1;
    while (_offset < source.length) {
      if (block) {
        if (source.startsWith('"""', _offset)) {
          _offset += 3;
          return const _Token(_TokenKind.string, '');
        }
        _offset++;
        continue;
      }
      final char = source[_offset];
      if (char == '\\') {
        _offset += math.min(2, source.length - _offset);
        continue;
      }
      if (char == '"') {
        _offset++;
        return const _Token(_TokenKind.string, '');
      }
      if (char == '\n' || char == '\r') break;
      _offset++;
    }
    throw const _ParseError('The query contains an unterminated string.');
  }

  _Token _readNumber() {
    final start = _offset;
    _offset++;
    while (_offset < source.length &&
        '0123456789.eE+-'.contains(source[_offset])) {
      _offset++;
    }
    return _Token(_TokenKind.number, source.substring(start, _offset));
  }

  bool _isNameStart(int char) =>
      (char >= 0x41 && char <= 0x5a) ||
      (char >= 0x61 && char <= 0x7a) ||
      char == 0x5f;

  bool _isNameContinue(int char) =>
      _isNameStart(char) || (char >= 0x30 && char <= 0x39);

  bool _isNumberStart(String char) =>
      '0123456789-'.contains(char) ||
      (char == '.' && _offset + 1 < source.length);
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

class _ParseError implements Exception {
  const _ParseError(this.message);

  final String message;
}

class _DocumentParser {
  _DocumentParser(String source) : _tokens = _Tokenizer(source).tokenize();

  final List<_Token> _tokens;
  int _index = 0;
  int _selectionNodes = 0;

  GraphqlSelectionDocument parseDocument({String? operationName}) {
    final operations = <GraphqlOperation>[];
    final fragments = <String, GraphqlFragment>{};

    while (_peek().kind != _TokenKind.eof) {
      final token = _peek();
      if (token.isName('fragment')) {
        final fragment = _parseFragmentDefinition();
        if (fragments.containsKey(fragment.name)) {
          throw _ParseError(
            "The query declares fragment '${fragment.name}' more than once.",
          );
        }
        fragments[fragment.name] = fragment;
      } else if (token.isPunct('{')) {
        operations.add(
          GraphqlOperation(
            type: GraphqlOperationType.query,
            name: null,
            selections: _parseSelectionSet(0),
          ),
        );
      } else if (token.kind == _TokenKind.name &&
          const {'query', 'mutation', 'subscription'}.contains(token.value)) {
        operations.add(_parseOperation());
      } else {
        throw _ParseError(
          'Unsupported GraphQL document syntax near '
          "'${_tokenLabel(token)}'. Only operations and fragments can be "
          'validated.',
        );
      }
    }

    if (operations.isEmpty) {
      return const GraphqlSelectionDocument(
        error: 'The query does not contain an operation.',
      );
    }

    final requested = operationName?.trim() ?? '';
    GraphqlOperation selected;
    if (requested.isNotEmpty) {
      final match = operations
          .where((operation) => operation.name == requested)
          .toList();
      if (match.isEmpty) {
        final names = operations
            .map((operation) => operation.name ?? '(anonymous)')
            .join(', ');
        return GraphqlSelectionDocument(
          fragments: Map.unmodifiable(fragments),
          error:
              "The document has no operation named '$requested' (available "
              'operations: $names); check the operationName.',
        );
      }
      selected = match.first;
    } else {
      if (operations.length > 1) {
        final names = operations
            .map((operation) => operation.name ?? '(anonymous)')
            .join(', ');
        return GraphqlSelectionDocument(
          fragments: Map.unmodifiable(fragments),
          error:
              'The document declares ${operations.length} operations ($names); '
              'an operationName is required to choose one.',
        );
      }
      selected = operations.single;
    }

    _validateFragmentReferences(selected, fragments);

    return GraphqlSelectionDocument(
      operation: selected,
      fragments: Map.unmodifiable(fragments),
    );
  }

  GraphqlOperation _parseOperation() {
    final keyword = _expectName();
    final type = switch (keyword) {
      'mutation' => GraphqlOperationType.mutation,
      'subscription' => GraphqlOperationType.subscription,
      _ => GraphqlOperationType.query,
    };
    String? name;
    if (_peek().kind == _TokenKind.name) {
      name = _expectName();
    }
    if (_peek().isPunct('(')) _skipBalanced('(', ')');
    _skipDirectives();
    return GraphqlOperation(
      type: type,
      name: name,
      selections: _parseSelectionSet(0),
    );
  }

  GraphqlFragment _parseFragmentDefinition() {
    _expectName('fragment');
    final name = _expectName();
    _expectName('on');
    final typeCondition = _expectName();
    _skipDirectives();
    return GraphqlFragment(
      name: name,
      typeCondition: typeCondition,
      selections: _parseSelectionSet(0),
    );
  }

  List<GraphqlSelectionNode> _parseSelectionSet(int depth) {
    if (depth > _maxSelectionDepth) {
      throw const _ParseError(
        'The query nests selections too deeply to validate.',
      );
    }
    _expectPunct('{');
    final nodes = <GraphqlSelectionNode>[];
    while (!_peek().isPunct('}')) {
      if (_peek().kind == _TokenKind.eof) {
        throw const _ParseError(
          'The query ends before its selection set is closed.',
        );
      }
      nodes.add(_parseSelection(depth));
      _selectionNodes++;
      if (_selectionNodes > _maxSelectionNodes) {
        throw const _ParseError(
          'The query selects too many fields to validate deeply.',
        );
      }
    }
    _expectPunct('}');
    return List.unmodifiable(nodes);
  }

  GraphqlSelectionNode _parseSelection(int depth) {
    if (_peek().kind == _TokenKind.spread) {
      _index++;
      if (_peek().isName('on')) {
        _index++;
        final condition = _expectName();
        _skipDirectives();
        return GraphqlInlineFragment(
          typeCondition: condition,
          selections: _parseSelectionSet(depth + 1),
        );
      }
      if (_peek().kind == _TokenKind.name) {
        final name = _expectName();
        _skipDirectives();
        return GraphqlFragmentSpread(name);
      }
      _skipDirectives();
      return GraphqlInlineFragment(
        typeCondition: null,
        selections: _parseSelectionSet(depth + 1),
      );
    }

    final first = _expectName();
    String? alias;
    String name = first;
    if (_peek().isPunct(':')) {
      _index++;
      alias = first;
      name = _expectName();
    }
    if (_peek().isPunct('(')) {
      final argumentNames = _parseArgumentNames();
      _skipDirectives();
      final selections = _peek().isPunct('{')
          ? _parseSelectionSet(depth + 1)
          : const <GraphqlSelectionNode>[];
      return GraphqlFieldSelection(
        name: name,
        alias: alias,
        selections: selections,
        argumentNames: argumentNames,
      );
    }
    _skipDirectives();
    final selections = _peek().isPunct('{')
        ? _parseSelectionSet(depth + 1)
        : const <GraphqlSelectionNode>[];
    return GraphqlFieldSelection(
      name: name,
      alias: alias,
      selections: selections,
    );
  }

  List<String> _parseArgumentNames() {
    _expectPunct('(');
    final names = <String>[];
    while (!_peek().isPunct(')')) {
      if (_peek().kind == _TokenKind.eof) {
        throw const _ParseError("The query ends before '(' is closed.");
      }
      names.add(_expectName());
      _expectPunct(':');
      _skipValue();
    }
    _expectPunct(')');
    return List.unmodifiable(names);
  }

  void _skipValue() {
    final token = _peek();
    if (token.kind == _TokenKind.eof) {
      throw const _ParseError('The query ends before its argument value.');
    }
    if (token.isPunct(r'$')) {
      _index++;
      _expectName();
      return;
    }
    if (token.isPunct('[')) {
      _skipBalanced('[', ']');
      return;
    }
    if (token.isPunct('{')) {
      _skipBalanced('{', '}');
      return;
    }
    if (token.kind == _TokenKind.name ||
        token.kind == _TokenKind.number ||
        token.kind == _TokenKind.string) {
      _index++;
      return;
    }
    throw _ParseError(
      "Expected an argument value in the query near '${_tokenLabel(token)}'.",
    );
  }

  void _skipDirectives() {
    while (_peek().isPunct('@')) {
      _index++;
      _expectName();
      if (_peek().isPunct('(')) _skipBalanced('(', ')');
    }
  }

  void _skipBalanced(String open, String close) {
    _expectPunct(open);
    var depth = 1;
    while (depth > 0) {
      final token = _peek();
      if (token.kind == _TokenKind.eof) {
        throw _ParseError("The query ends before '$open' is closed.");
      }
      if (token.isPunct(open)) depth++;
      if (token.isPunct(close)) depth--;
      _index++;
    }
  }

  void _validateFragmentReferences(
    GraphqlOperation operation,
    Map<String, GraphqlFragment> fragments,
  ) {
    final visited = <String>{};

    void visit(List<GraphqlSelectionNode> nodes) {
      for (final node in nodes) {
        switch (node) {
          case GraphqlFieldSelection(:final selections):
            visit(selections);
          case GraphqlInlineFragment(:final selections):
            visit(selections);
          case GraphqlFragmentSpread(:final name):
            final fragment = fragments[name];
            if (fragment == null) {
              throw _ParseError(
                "The query references unknown fragment '$name'.",
              );
            }
            if (visited.add(name)) visit(fragment.selections);
        }
      }
    }

    visit(operation.selections);
    for (final fragment in fragments.values) {
      if (visited.add(fragment.name)) visit(fragment.selections);
    }
  }

  _Token _peek() => _tokens[_index];

  void _expectPunct(String value) {
    if (!_peek().isPunct(value)) {
      throw _ParseError(
        "Expected '$value' in the query near '${_tokenLabel(_peek())}'.",
      );
    }
    _index++;
  }

  String _expectName([String? expected]) {
    final token = _peek();
    if (token.kind != _TokenKind.name ||
        (expected != null && token.value != expected)) {
      final wanted = expected ?? 'a name';
      throw _ParseError(
        'Expected $wanted in the query near \'${_tokenLabel(token)}\'.',
      );
    }
    _index++;
    return token.value;
  }

  String _tokenLabel(_Token token) => switch (token.kind) {
    _TokenKind.eof => 'end of query',
    _TokenKind.string => 'a string',
    _TokenKind.number => token.value,
    _TokenKind.spread => '...',
    _ => token.value,
  };
}
