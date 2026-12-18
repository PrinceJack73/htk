/// Local, synchronous validation for GraphQL HTTP response envelopes.
///
/// Envelope checks cover HTTP status, JSON syntax, the presence of
/// `data`/`errors`, and the shape of an error array. When a schema and a
/// parseable single-operation query are available, the response `data` value is
/// additionally walked recursively against the operation selection: fields,
/// aliases, nested objects/lists, nullability, scalar shapes, enums and
/// fragments. See `recursive_validation.dart` for its documented limits.
///
/// If the query cannot be parsed deterministically (for example a
/// multi-operation document without a selected `operationName`), a warning
/// notes that deep validation was skipped, and the old light root-shape
/// heuristic is used instead.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'findings.dart';
import 'recursive_validation.dart';
import 'schema.dart';
import 'selection.dart';

export 'findings.dart';

class GraphqlResponseValidation {
  const GraphqlResponseValidation({required this.findings});

  final List<GraphqlResponseFinding> findings;

  bool get hasFindings => findings.isNotEmpty;

  GraphqlResponseSeverity get severity {
    if (findings.any(
      (finding) => finding.severity == GraphqlResponseSeverity.error,
    )) {
      return GraphqlResponseSeverity.error;
    }
    if (findings.any(
      (finding) => finding.severity == GraphqlResponseSeverity.warning,
    )) {
      return GraphqlResponseSeverity.warning;
    }
    return GraphqlResponseSeverity.pass;
  }

  String get label => switch (severity) {
    GraphqlResponseSeverity.pass => 'Pass',
    GraphqlResponseSeverity.warning => 'Warning',
    GraphqlResponseSeverity.error => 'Fail',
  };

  String get summary {
    final errors = findings
        .where((finding) => finding.severity == GraphqlResponseSeverity.error)
        .length;
    final warnings = findings
        .where((finding) => finding.severity == GraphqlResponseSeverity.warning)
        .length;
    if (errors > 0) {
      return errors == 1 ? '1 issue found.' : '$errors issues found.';
    }
    if (warnings > 0) {
      return warnings == 1 ? '1 warning.' : '$warnings warnings.';
    }
    return 'Response envelope is valid.';
  }
}

/// Validates one GraphQL response. Never performs network or file access.
GraphqlResponseValidation validateGraphqlResponse({
  required int status,
  required Uint8List body,
  GraphqlSchema? schema,
  String? query,
  String? operationName,
}) {
  final findings = <GraphqlResponseFinding>[];

  if (status < 200 || status >= 300) {
    findings.add(
      GraphqlResponseFinding(
        code: 'http_status',
        severity: GraphqlResponseSeverity.error,
        message: 'HTTP $status is not a successful status.',
      ),
    );
  }

  Object? decoded;
  try {
    decoded = jsonDecode(utf8.decode(body));
  } on FormatException {
    findings.add(
      const GraphqlResponseFinding(
        code: 'invalid_json',
        severity: GraphqlResponseSeverity.error,
        message: 'The response body is not valid JSON.',
      ),
    );
    return GraphqlResponseValidation(findings: findings);
  }

  if (decoded is! Map) {
    findings.add(
      const GraphqlResponseFinding(
        code: 'not_object',
        severity: GraphqlResponseSeverity.error,
        message: 'A GraphQL response must be a JSON object.',
      ),
    );
    return GraphqlResponseValidation(findings: findings);
  }

  final map = decoded;
  final hasData = map.containsKey('data');
  final hasErrors = map.containsKey('errors');
  final data = map['data'];
  final rawErrors = map['errors'];

  if (!hasData && !hasErrors) {
    findings.add(
      const GraphqlResponseFinding(
        code: 'missing_data_and_errors',
        severity: GraphqlResponseSeverity.error,
        message: 'The response contains neither data nor errors.',
      ),
    );
  }

  final errors = rawErrors is List ? rawErrors : const <Object?>[];
  if (hasErrors && rawErrors is! List) {
    findings.add(
      const GraphqlResponseFinding(
        code: 'invalid_errors',
        severity: GraphqlResponseSeverity.error,
        message: 'The errors field is not an array.',
      ),
    );
  }
  if (errors.isNotEmpty) {
    final details = [for (final error in errors) _describeError(error)];
    if (data != null) {
      findings.add(
        GraphqlResponseFinding(
          code: 'partial_success',
          severity: GraphqlResponseSeverity.warning,
          message:
              'GraphQL returned data with ${_count(errors.length, 'error')}.',
          details: details,
        ),
      );
    } else if (hasData) {
      findings.add(
        GraphqlResponseFinding(
          code: 'null_data_with_errors',
          severity: GraphqlResponseSeverity.error,
          message:
              'GraphQL returned null data with '
              '${_count(errors.length, 'error')}.',
          details: details,
        ),
      );
    } else {
      findings.add(
        GraphqlResponseFinding(
          code: 'graphql_errors',
          severity: GraphqlResponseSeverity.error,
          message: 'GraphQL returned ${_count(errors.length, 'error')}.',
          details: details,
        ),
      );
    }
  } else if (hasData && data == null) {
    findings.add(
      const GraphqlResponseFinding(
        code: 'null_data',
        severity: GraphqlResponseSeverity.error,
        message: 'GraphQL returned null data without errors.',
      ),
    );
  }

  if (hasData && data != null && schema != null) {
    final document = parseGraphqlSelection(
      query ?? '',
      operationName: operationName,
    );
    if (document.canValidate) {
      final deep = validateGraphqlResponseData(
        schema: schema,
        operation: document.operation!,
        fragments: document.fragments,
        data: data,
      );
      findings.addAll(deep.findings);
    } else {
      findings.add(
        GraphqlResponseFinding(
          code: 'deep_validation_skipped',
          severity: GraphqlResponseSeverity.warning,
          message:
              'Deep validation skipped: '
              '${document.error ?? 'the query could not be parsed.'}',
        ),
      );
      final warning = _rootShapeWarning(data, schema, query);
      if (warning != null) findings.add(warning);
    }
  }

  return GraphqlResponseValidation(findings: findings);
}

GraphqlResponseFinding? _rootShapeWarning(
  Object data,
  GraphqlSchema schema,
  String? query,
) {
  final operation = _operationType(query);
  if (operation == null) return null;
  final rootName = switch (operation) {
    'mutation' => schema.mutationType,
    'subscription' => schema.subscriptionType,
    _ => schema.queryType,
  };
  if (rootName.isEmpty) return null;
  final rootKind = schema.types[rootName]?.kind;
  final expectsList = rootKind == 'LIST';
  final expectsObject = rootKind == 'OBJECT';
  if (!expectsList && !expectsObject) return null;
  if ((expectsList && data is List) || (expectsObject && data is Map)) {
    return null;
  }
  final expected = expectsList ? 'list' : 'object';
  return GraphqlResponseFinding(
    code: 'root_shape',
    severity: GraphqlResponseSeverity.warning,
    message:
        'Data is ${_jsonKind(data)}, but the $operation root '
        '($rootName) is a $expected.',
  );
}

/// Returns the operation keyword, or null for an ambiguous/unsupported query.
String? _operationType(String? query) {
  var text = query?.trim() ?? '';
  if (text.isEmpty) return null;
  while (text.startsWith('#')) {
    final newline = text.indexOf('\n');
    if (newline < 0) return null;
    text = text.substring(newline + 1).trimLeft();
  }
  if (text.startsWith('fragment')) return null;
  final operations = RegExp(
    r'^\s*(query|mutation|subscription)\b',
    multiLine: true,
  ).allMatches(text).length;
  if (operations > 1) return null;
  if (text.startsWith('{')) return 'query';
  final match = RegExp(r'^(query|mutation|subscription)\b').firstMatch(text);
  return match?.group(1) ?? 'query';
}

String _describeError(Object? raw) {
  if (raw is! Map) return '$raw';
  final message = raw['message'];
  final text = message is String && message.isNotEmpty
      ? message
      : 'Unknown GraphQL error';
  final path = raw['path'];
  if (path is List && path.isNotEmpty) {
    return '$text (path: ${path.map((part) => '$part').join('.')})';
  }
  return text;
}

String _jsonKind(Object value) => switch (value) {
  Map() => 'an object',
  List() => 'a list',
  String() => 'a string',
  num() => 'a number',
  bool() => 'a boolean',
  _ => '${value.runtimeType}',
};

String _count(int count, String noun) =>
    count == 1 ? '1 $noun' : '$count ${noun}s';
