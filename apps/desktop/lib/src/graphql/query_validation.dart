/// Offline GraphQL query validation for the request editor.
///
/// Parses the request document (selecting an operation when an operation name
/// is supplied), reports document syntax errors and, when a schema is
/// available, walks the selected operation's fields and arguments against the
/// schema's root and return types. Fragments and inline fragments are followed
/// with a compatibility check; variables are not evaluated and custom scalars
/// are accepted. Traversal is bounded in depth, visits and findings.
library;

import 'operations.dart';
import 'schema.dart';
import 'selection.dart';

class GraphqlQueryFinding {
  const GraphqlQueryFinding({
    required this.code,
    required this.message,
    this.isError = true,
  });

  final String code;
  final String message;
  final bool isError;

  @override
  String toString() => message;
}

class GraphqlQueryValidation {
  const GraphqlQueryValidation({this.findings = const []});

  final List<GraphqlQueryFinding> findings;

  bool get hasErrors => findings.any((finding) => finding.isError);

  bool get isValid => !hasErrors;

  GraphqlQueryFinding? get firstError {
    for (final finding in findings) {
      if (finding.isError) return finding;
    }
    return null;
  }
}

GraphqlQueryValidation validateGraphqlQuery({
  required String query,
  String? operationName,
  GraphqlSchema? schema,
}) {
  final findings = <GraphqlQueryFinding>[];
  if (query.trim().isEmpty) {
    findings.add(
      const GraphqlQueryFinding(
        code: 'empty_query',
        message: 'The GraphQL query is empty.',
      ),
    );
    return GraphqlQueryValidation(findings: List.unmodifiable(findings));
  }

  final requested = operationName?.trim() ?? '';
  final document = parseGraphqlSelection(
    query,
    operationName: requested.isEmpty ? null : requested,
  );
  if (document.error != null) {
    final operations = parseGraphqlOperations(query);
    final message = document.error!;
    final code = switch (true) {
      _ when operations.length > 1 && requested.isEmpty =>
        'multiple_operations',
      _
          when requested.isNotEmpty &&
              operations.isNotEmpty &&
              !operations.any((operation) => operation.name == requested) =>
        'unknown_operation',
      _ when message.contains('does not contain an operation') =>
        'missing_operation',
      _ => 'syntax_error',
    };
    findings.add(GraphqlQueryFinding(code: code, message: message));
    return GraphqlQueryValidation(findings: List.unmodifiable(findings));
  }

  if (schema != null) {
    _SchemaQueryValidator(
      schema,
      findings,
    ).validate(document.operation!, document.fragments);
  }
  return GraphqlQueryValidation(findings: List.unmodifiable(findings));
}

class _SchemaQueryValidator {
  _SchemaQueryValidator(this.schema, this.findings);

  final GraphqlSchema schema;
  final List<GraphqlQueryFinding> findings;

  static const int maxDepth = 32;
  static const int maxFieldVisits = 2000;
  static const int maxFindings = 100;
  static const Set<String> _builtInScalars = {
    'String',
    'Int',
    'Float',
    'Boolean',
    'ID',
  };

  final Map<String, Map<String, GraphqlField>> _fieldMaps = {};
  final Set<String> _activeFragments = {};
  int _fieldVisits = 0;
  bool _truncated = false;

  void validate(
    GraphqlOperation operation,
    Map<String, GraphqlFragment> fragments,
  ) {
    final rootName = schema.rootTypeName(operation.type);
    if (rootName.isEmpty) {
      _add(
        'missing_root_type',
        'The schema does not define a '
            '${graphqlOperationTypeName(operation.type)} root type.',
      );
      return;
    }
    final root = schema.types[rootName];
    if (root == null) {
      _add(
        'missing_root_type',
        "The schema does not describe root type '$rootName'.",
      );
      return;
    }
    if (root.kind != 'OBJECT') {
      _add('invalid_root_type', "Root type '$rootName' is not an object type.");
      return;
    }
    _walkSelections(root, operation.selections, fragments, 0);
  }

  void _walkSelections(
    GraphqlType parent,
    List<GraphqlSelectionNode> selections,
    Map<String, GraphqlFragment> fragments,
    int depth,
  ) {
    if (_truncated) return;
    if (depth > maxDepth) {
      _truncate('the depth limit ($maxDepth)');
      return;
    }
    for (final node in selections) {
      if (_truncated) return;
      switch (node) {
        case GraphqlFieldSelection(
          :final name,
          :final selections,
          :final argumentNames,
        ):
          _validateField(
            parent,
            name,
            selections,
            argumentNames,
            fragments,
            depth,
          );
        case GraphqlInlineFragment(:final typeCondition, :final selections):
          _validateInlineFragment(
            parent,
            typeCondition,
            selections,
            fragments,
            depth,
          );
        case GraphqlFragmentSpread(:final name):
          _validateFragmentSpread(parent, name, fragments, depth);
      }
    }
  }

  void _validateField(
    GraphqlType parent,
    String fieldName,
    List<GraphqlSelectionNode> selections,
    List<String> argumentNames,
    Map<String, GraphqlFragment> fragments,
    int depth,
  ) {
    _fieldVisits++;
    if (_fieldVisits > maxFieldVisits) {
      _truncate('the field limit ($maxFieldVisits)');
      return;
    }
    if (fieldName == '__typename' || fieldName.startsWith('__')) {
      return;
    }
    final field = _fieldMap(parent)[fieldName];
    if (field == null) {
      _add(
        'unknown_field',
        "Unknown field '$fieldName' on type '${parent.name}'.",
      );
      return;
    }
    final knownArgs = field.effectiveArgNames.toSet();
    final seenArgs = <String>{};
    for (final argName in argumentNames) {
      if (!seenArgs.add(argName)) continue;
      if (!knownArgs.contains(argName)) {
        _add(
          'unknown_argument',
          "Unknown argument '$argName' on field "
              "'${parent.name}.$fieldName'.",
        );
      }
    }

    final ref = _parseTypeRef(field.type);
    if (ref == null) return;
    final named = ref.namedName;
    final namedType = schema.types[named];
    if (namedType == null) {
      if (_builtInScalars.contains(named) && selections.isNotEmpty) {
        _add(
          'unexpected_selection',
          "Field '$fieldName' of type '$named' must not have a selection "
              "since '$named' has no subfields.",
        );
      }
      // Unknown named types (often custom scalars in a partial schema) are
      // accepted rather than guessed at.
      return;
    }
    switch (namedType.kind) {
      case 'OBJECT' || 'INTERFACE' || 'UNION':
        if (selections.isEmpty) {
          _add(
            'missing_selection',
            "Field '$fieldName' of type '$named' must have a selection of "
                'subfields.',
          );
          return;
        }
        _walkSelections(namedType, selections, fragments, depth + 1);
      case 'SCALAR' || 'ENUM' || 'INPUT_OBJECT':
        if (selections.isNotEmpty) {
          _add(
            'unexpected_selection',
            "Field '$fieldName' of type '$named' must not have a selection "
                "since '$named' has no subfields.",
          );
        }
      default:
        return;
    }
  }

  void _validateInlineFragment(
    GraphqlType parent,
    String? typeCondition,
    List<GraphqlSelectionNode> selections,
    Map<String, GraphqlFragment> fragments,
    int depth,
  ) {
    if (typeCondition == null || typeCondition.isEmpty) {
      _walkSelections(parent, selections, fragments, depth + 1);
      return;
    }
    final conditionType = schema.types[typeCondition];
    if (conditionType == null) {
      _add(
        'unknown_type',
        "Unknown type '$typeCondition' in fragment type condition.",
      );
      return;
    }
    if (!_conditionCanApply(parent, conditionType)) {
      _add(
        'fragment_type_mismatch',
        "Fragment on type '$typeCondition' cannot be spread within type "
            "'${parent.name}'.",
      );
    }
    _walkSelections(conditionType, selections, fragments, depth + 1);
  }

  void _validateFragmentSpread(
    GraphqlType parent,
    String fragmentName,
    Map<String, GraphqlFragment> fragments,
    int depth,
  ) {
    final fragment = fragments[fragmentName];
    if (fragment == null) {
      _add(
        'unknown_fragment',
        "The query references unknown fragment '$fragmentName'.",
      );
      return;
    }
    if (!_activeFragments.add(fragmentName)) return;
    try {
      final conditionType = schema.types[fragment.typeCondition];
      if (conditionType == null) {
        _add(
          'unknown_type',
          "Fragment '$fragmentName' has unknown type condition "
              "'${fragment.typeCondition}'.",
        );
        return;
      }
      if (!_conditionCanApply(parent, conditionType)) {
        _add(
          'fragment_type_mismatch',
          "Fragment '$fragmentName' on type '${fragment.typeCondition}' "
              "cannot be spread within type '${parent.name}'.",
        );
      }
      _walkSelections(conditionType, fragment.selections, fragments, depth + 1);
    } finally {
      _activeFragments.remove(fragmentName);
    }
  }

  bool _conditionCanApply(GraphqlType parent, GraphqlType condition) {
    if (parent.name == condition.name) return true;
    if (parent.kind == 'OBJECT' && condition.kind == 'OBJECT') return false;
    if (parent.kind == 'OBJECT') {
      if (parent.interfaces.contains(condition.name)) return true;
      final conditionPossible = _possibleTypesOf(condition);
      if (conditionPossible.isEmpty) return true;
      return conditionPossible.contains(parent.name);
    }
    final parentPossible = _possibleTypesOf(parent);
    if (condition.kind == 'OBJECT') {
      if (parentPossible.isEmpty) return true;
      return parentPossible.contains(condition.name);
    }
    final conditionPossible = _possibleTypesOf(condition);
    if (parentPossible.isEmpty || conditionPossible.isEmpty) return true;
    return parentPossible.any(conditionPossible.contains);
  }

  Set<String> _possibleTypesOf(GraphqlType type) {
    final possible = <String>{};
    if (type.kind == 'OBJECT') {
      possible.add(type.name);
    }
    possible.addAll(type.possibleTypes);
    for (final candidate in schema.types.values) {
      if (candidate.kind != 'OBJECT') continue;
      if (candidate.interfaces.contains(type.name)) {
        possible.add(candidate.name);
      }
    }
    return possible;
  }

  Map<String, GraphqlField> _fieldMap(GraphqlType type) {
    final cached = _fieldMaps[type.name];
    if (cached != null) return cached;
    final map = <String, GraphqlField>{
      for (final field in type.fields) field.name: field,
    };
    _fieldMaps[type.name] = map;
    return map;
  }

  void _add(String code, String message, {bool isError = true}) {
    if (_truncated) return;
    if (findings.length >= maxFindings) {
      _truncate('the finding limit ($maxFindings)');
      return;
    }
    findings.add(
      GraphqlQueryFinding(code: code, message: message, isError: isError),
    );
  }

  void _truncate(String reason) {
    if (_truncated) return;
    _truncated = true;
    findings.add(
      GraphqlQueryFinding(
        code: 'validation_truncated',
        message: 'Query validation stopped at $reason.',
        isError: false,
      ),
    );
  }
}

class _QueryTypeRef {
  const _QueryTypeRef.named(this.name) : item = null;

  const _QueryTypeRef.list(this.item) : name = null;

  final String? name;
  final _QueryTypeRef? item;

  String get namedName {
    var current = this;
    while (current.name == null && current.item != null) {
      current = current.item!;
    }
    return current.name ?? '';
  }
}

_QueryTypeRef? _parseTypeRef(String source) {
  final trimmed = source.trim();
  if (trimmed.isEmpty) return null;
  final parser = _QueryTypeRefParser(trimmed);
  try {
    final type = parser.parse();
    return parser.atEnd ? type : null;
  } on FormatException {
    return null;
  }
}

class _QueryTypeRefParser {
  _QueryTypeRefParser(this.source);

  final String source;
  int index = 0;

  bool get atEnd => index >= source.length;

  _QueryTypeRef parse() {
    _QueryTypeRef type;
    if (_peek() == '[') {
      index++;
      final item = parse();
      if (_peek() != ']') throw const FormatException('Missing ]');
      index++;
      type = _QueryTypeRef.list(item);
    } else {
      final start = index;
      while (!atEnd && _isNameChar(source[index])) {
        index++;
      }
      if (start == index) throw const FormatException('Missing type name');
      type = _QueryTypeRef.named(source.substring(start, index));
    }
    if (_peek() == '!') {
      index++;
    }
    return type;
  }

  String? _peek() => atEnd ? null : source[index];

  bool _isNameChar(String char) => RegExp(r'[A-Za-z0-9_]').hasMatch(char);
}
