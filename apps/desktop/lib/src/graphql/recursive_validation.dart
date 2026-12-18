/// Recursive, query-aware validation of a GraphQL response `data` value.
///
/// The validator walks the parsed operation selection against the response and
/// the fetched schema. It checks unknown fields, missing fields, non-null
/// fields and list items, list/object shapes, scalar shapes, enum membership,
/// aliases and matching inline/named fragments.
///
/// Limits are intentional:
///  * Interfaces and unions are not resolved to concrete object types. Their
///    values are shape-checked as objects, but fields selected through an
///    abstract type condition are not validated.
///  * Custom scalar values are treated as `any`; only String, ID, Int, Float
///    and Boolean are checked.
///  * Arguments and directives are ignored (including `@skip`/`@include`), and
///    variables are not evaluated. Fragments guarded by directives are always
///    walked.
///  * Multi-operation documents are supported after the caller selects an
///    operation with `parseGraphqlSelection(..., operationName: ...)`; the
///    response validator passes the request's operationName through.
///
/// Response size is bounded with depth, field-visit and finding caps. Hitting
/// a cap adds a warning instead of silently returning a partial result.
library;

import 'findings.dart';
import 'schema.dart';
import 'selection.dart';

class GraphqlDeepValidation {
  const GraphqlDeepValidation({
    required this.findings,
    required this.truncated,
  });

  final List<GraphqlResponseFinding> findings;
  final bool truncated;
}

/// Validates [data] against [operation], using [schema] for field lookups.
///
/// [data] is expected to be the decoded `data` member of the response. Paths
/// in findings start at `data`.
GraphqlDeepValidation validateGraphqlResponseData({
  required GraphqlSchema schema,
  required GraphqlOperation operation,
  required Object? data,
  Map<String, GraphqlFragment> fragments = const {},
  int maxDepth = 32,
  int maxFieldVisits = 2000,
  int maxFindings = 100,
}) {
  final validator = _DeepValidator(
    schema: schema,
    fragments: fragments,
    maxDepth: maxDepth,
    maxFieldVisits: maxFieldVisits,
    maxFindings: maxFindings,
  );
  validator.run(operation, data);
  return GraphqlDeepValidation(
    findings: List.unmodifiable(validator.findings),
    truncated: validator.truncated,
  );
}

class _FieldGroup {
  _FieldGroup(this.name, this.responseKey, this.selections);

  final String name;
  final String responseKey;
  final List<GraphqlSelectionNode> selections;
}

class _DeepValidator {
  _DeepValidator({
    required this.schema,
    required this.fragments,
    required this.maxDepth,
    required this.maxFieldVisits,
    required this.maxFindings,
  });

  final GraphqlSchema schema;
  final Map<String, GraphqlFragment> fragments;
  final int maxDepth;
  final int maxFieldVisits;
  final int maxFindings;

  final Map<String, Map<String, GraphqlField>> _fieldMaps = {};
  final List<GraphqlResponseFinding> findings = [];
  bool truncated = false;
  int _fieldVisits = 0;

  void run(GraphqlOperation operation, Object? data) {
    final rootName = switch (operation.type) {
      GraphqlOperationType.query => schema.queryType,
      GraphqlOperationType.mutation => schema.mutationType,
      GraphqlOperationType.subscription => schema.subscriptionType,
    };
    if (rootName.isEmpty) {
      _skipped(
        'the schema does not declare a '
        '${graphqlOperationTypeName(operation.type)} root type.',
      );
      return;
    }
    final root = schema.types[rootName];
    if (root == null) {
      _skipped("the schema does not describe root type '$rootName'.");
      return;
    }
    if (root.kind != 'OBJECT') {
      _skipped("root type '$rootName' is not an object type.");
      return;
    }
    if (data is! Map) {
      _add(
        GraphqlResponseFinding(
          code: 'object_shape',
          severity: GraphqlResponseSeverity.error,
          message:
              'Expected an object for the ${graphqlOperationTypeName(operation.type)} '
              'root ($rootName), got ${_jsonKind(data)}.',
          path: 'data',
        ),
      );
      return;
    }
    _validateObject(data, root, operation.selections, 'data', 0);
  }

  void _validateObject(
    Map<Object?, Object?> value,
    GraphqlType type,
    List<GraphqlSelectionNode> selections,
    String path,
    int depth,
  ) {
    if (_stop()) return;
    if (depth > maxDepth) {
      _truncate('the depth limit ($maxDepth)');
      return;
    }
    final groups = _collectFields(type, selections);
    for (final group in groups.values) {
      if (_stop()) return;
      _fieldVisits++;
      if (_fieldVisits > maxFieldVisits) {
        _truncate('the field limit ($maxFieldVisits)');
        return;
      }
      final field = _fieldMap(type)[group.name];
      final responsePath = '$path.${group.responseKey}';
      if (field == null) {
        _add(
          GraphqlResponseFinding(
            code: 'unknown_field',
            severity: GraphqlResponseSeverity.error,
            message:
                "Field '${group.name}' is not defined on type "
                "'${type.name}'.",
            path: responsePath,
          ),
        );
        continue;
      }
      final typeRef = _parseTypeRef(field.type);
      if (typeRef == null) continue;
      if (!value.containsKey(group.responseKey)) {
        _add(
          GraphqlResponseFinding(
            code: 'missing_field',
            severity: typeRef.nonNull
                ? GraphqlResponseSeverity.error
                : GraphqlResponseSeverity.warning,
            message:
                "Field '${group.name}' (${typeRef.describe()}) is missing "
                'from the response.',
            path: responsePath,
          ),
        );
        continue;
      }
      _validateValue(
        value[group.responseKey],
        typeRef,
        group.selections,
        responsePath,
        depth + 1,
      );
    }
  }

  void _validateValue(
    Object? value,
    _TypeRef type,
    List<GraphqlSelectionNode> selections,
    String path,
    int depth,
  ) {
    if (_stop()) return;
    if (depth > maxDepth) {
      _truncate('the depth limit ($maxDepth)');
      return;
    }
    if (type.nonNull && value == null) {
      _add(
        GraphqlResponseFinding(
          code: 'null_value',
          severity: GraphqlResponseSeverity.error,
          message:
              'Value at $path is null, but its type is ${type.describe()} '
              '(non-null).',
          path: path,
        ),
      );
      return;
    }
    if (value == null) return;

    if (type.isList) {
      if (value is! List) {
        _add(
          GraphqlResponseFinding(
            code: 'list_shape',
            severity: GraphqlResponseSeverity.error,
            message:
                'Expected a list at $path (${type.describe()}), got '
                '${_jsonKind(value)}.',
            path: path,
          ),
        );
        return;
      }
      final itemType = type.item!;
      for (var index = 0; index < value.length; index++) {
        if (_stop()) return;
        _fieldVisits++;
        if (_fieldVisits > maxFieldVisits) {
          _truncate('the field limit ($maxFieldVisits)');
          return;
        }
        final item = value[index];
        final itemPath = '$path[$index]';
        if (item == null) {
          if (itemType.nonNull) {
            _add(
              GraphqlResponseFinding(
                code: 'null_list_item',
                severity: GraphqlResponseSeverity.error,
                message:
                    'List item at $itemPath is null, but its type is '
                    '${itemType.describe()} (non-null).',
                path: itemPath,
              ),
            );
          }
          continue;
        }
        _validateValue(item, itemType, selections, itemPath, depth + 1);
      }
      return;
    }

    final named = schema.types[type.name];
    // Unknown types (including custom scalars missing from a partial schema)
    // are treated as any rather than guessed at.
    if (named == null) return;

    switch (named.kind) {
      case 'SCALAR':
        _checkScalar(value, type, named.name, path);
      case 'ENUM':
        _checkEnum(value, named, path);
      case 'OBJECT':
        if (value is! Map) {
          _add(
            GraphqlResponseFinding(
              code: 'object_shape',
              severity: GraphqlResponseSeverity.error,
              message:
                  'Expected an object at $path (${type.describe()}), got '
                  '${_jsonKind(value)}.',
              path: path,
            ),
          );
          return;
        }
        _validateObject(value, named, selections, path, depth);
      case 'INTERFACE' || 'UNION':
        if (value is! Map) {
          _add(
            GraphqlResponseFinding(
              code: 'object_shape',
              severity: GraphqlResponseSeverity.error,
              message:
                  'Expected an object at $path (${type.describe()}), got '
                  '${_jsonKind(value)}.',
              path: path,
            ),
          );
        }
      // Abstract type fields are not resolved; see the library doc comment.
      default:
        return;
    }
  }

  void _checkScalar(Object? value, _TypeRef type, String scalar, String path) {
    final valid = switch (scalar) {
      'String' || 'ID' => value is String,
      'Int' || 'Float' => value is num,
      'Boolean' => value is bool,
      _ => true,
    };
    if (valid) return;
    _add(
      GraphqlResponseFinding(
        code: 'scalar_shape',
        severity: GraphqlResponseSeverity.error,
        message:
            'Expected $scalar (${_scalarKind(scalar)}) at $path '
            '(${type.describe()}), got ${_jsonKind(value)}.',
        path: path,
      ),
    );
  }

  void _checkEnum(Object? value, GraphqlType enumType, String path) {
    if (value is String && enumType.enumValues.contains(value)) return;
    final allowed = enumType.enumValues.isEmpty
        ? 'no known values'
        : enumType.enumValues.join(', ');
    final actual = value is String ? "'$value'" : _jsonKind(value);
    _add(
      GraphqlResponseFinding(
        code: 'enum_value',
        severity: GraphqlResponseSeverity.error,
        message:
            'Expected a value of enum ${enumType.name} at $path '
            '($allowed), got $actual.',
        path: path,
      ),
    );
  }

  Map<String, _FieldGroup> _collectFields(
    GraphqlType type,
    List<GraphqlSelectionNode> selections,
  ) {
    final groups = <String, _FieldGroup>{};
    final visited = <String>{};

    void addAll(List<GraphqlSelectionNode> nodes) {
      for (final node in nodes) {
        switch (node) {
          case GraphqlFieldSelection(
            :final name,
            :final responseKey,
            :final selections,
          ):
            final existing = groups[responseKey];
            if (existing == null) {
              groups[responseKey] = _FieldGroup(name, responseKey, [
                ...selections,
              ]);
            } else {
              existing.selections.addAll(selections);
            }
          case GraphqlInlineFragment(:final typeCondition, :final selections):
            if (_conditionApplies(typeCondition, type)) addAll(selections);
          case GraphqlFragmentSpread(:final name):
            if (!visited.add(name)) continue;
            final fragment = fragments[name];
            if (fragment == null) continue;
            if (_conditionApplies(fragment.typeCondition, type)) {
              addAll(fragment.selections);
            }
        }
      }
    }

    addAll(selections);
    return groups;
  }

  bool _conditionApplies(String? condition, GraphqlType type) {
    if (condition == null || condition.isEmpty) return true;
    if (condition == type.name) return true;
    final conditionType = schema.types[condition];
    if (conditionType == null) return true;
    // Interfaces and unions cannot be resolved without possibleTypes, so skip
    // their conditional fragments rather than reporting false unknown fields.
    return false;
  }

  void _skipped(String reason) {
    _add(
      GraphqlResponseFinding(
        code: 'deep_validation_skipped',
        severity: GraphqlResponseSeverity.warning,
        message: 'Deep validation skipped: $reason',
      ),
    );
  }

  void _add(GraphqlResponseFinding finding) {
    if (truncated) return;
    if (findings.length >= maxFindings) {
      _truncate('the finding limit ($maxFindings)');
      return;
    }
    findings.add(finding);
  }

  void _truncate(String reason) {
    if (truncated) return;
    truncated = true;
    findings.add(
      GraphqlResponseFinding(
        code: 'deep_validation_truncated',
        severity: GraphqlResponseSeverity.warning,
        message:
            'Deep validation stopped at $reason. Findings may be incomplete.',
      ),
    );
  }

  bool _stop() => truncated;

  Map<String, GraphqlField> _fieldMap(GraphqlType type) {
    final cached = _fieldMaps[type.name];
    if (cached != null) return cached;
    if (type.fields.isEmpty) {
      _fieldMaps[type.name] = const {};
      return const {};
    }
    final map = <String, GraphqlField>{
      for (final field in type.fields) field.name: field,
    };
    _fieldMaps[type.name] = map;
    return map;
  }
}

String _scalarKind(String scalar) => switch (scalar) {
  'String' || 'ID' => 'string',
  'Int' || 'Float' => 'number',
  'Boolean' => 'boolean',
  _ => 'scalar',
};

String _jsonKind(Object? value) => switch (value) {
  null => 'null',
  Map() => 'an object',
  List() => 'a list',
  String() => 'a string',
  num() => 'a number',
  bool() => 'a boolean',
  _ => '${value.runtimeType}',
};

// ---------------------------------------------------------------------------
// Type references
// ---------------------------------------------------------------------------

class _TypeRef {
  const _TypeRef.named(this.name) : item = null, nonNull = false;

  const _TypeRef.list(this.item) : name = null, nonNull = false;

  const _TypeRef._nonNull(this.name, this.item) : nonNull = true;

  final String? name;
  final _TypeRef? item;
  final bool nonNull;

  bool get isList => item != null;

  _TypeRef asNonNull() => _TypeRef._nonNull(name, item);

  String describe() {
    final base = isList ? '[${item!.describe()}]' : name!;
    return nonNull ? '$base!' : base;
  }
}

_TypeRef? _parseTypeRef(String source) {
  final trimmed = source.trim();
  if (trimmed.isEmpty) return null;
  final parser = _TypeRefParser(trimmed);
  try {
    final type = parser.parse();
    return parser.atEnd ? type : null;
  } on FormatException {
    return null;
  }
}

class _TypeRefParser {
  _TypeRefParser(this.source);

  final String source;
  int index = 0;

  bool get atEnd => index >= source.length;

  _TypeRef parse() {
    _TypeRef type;
    if (_peek() == '[') {
      index++;
      final item = parse();
      if (_peek() != ']') throw const FormatException('Missing ]');
      index++;
      type = _TypeRef.list(item);
    } else {
      final start = index;
      while (!atEnd && _isNameChar(source[index])) {
        index++;
      }
      if (start == index) throw const FormatException('Missing type name');
      type = _TypeRef.named(source.substring(start, index));
    }
    if (_peek() == '!') {
      index++;
      type = type.asNonNull();
    }
    return type;
  }

  String? _peek() => atEnd ? null : source[index];

  bool _isNameChar(String char) => RegExp(r'[A-Za-z0-9_]').hasMatch(char);
}
