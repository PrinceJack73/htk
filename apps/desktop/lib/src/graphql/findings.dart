/// Shared response-validation finding model.
///
/// Kept separate from the envelope validator so the recursive validator can
/// produce findings without importing the envelope validation entry point.
library;

enum GraphqlResponseSeverity { pass, warning, error }

class GraphqlResponseFinding {
  const GraphqlResponseFinding({
    required this.code,
    required this.severity,
    required this.message,
    this.details = const [],
    this.path = '',
  });

  /// Stable identifier for tests and UI keys, e.g. `graphql_errors`.
  final String code;
  final GraphqlResponseSeverity severity;
  final String message;

  /// Optional per-error detail lines (messages and paths).
  final List<String> details;

  /// Optional response path for deep findings, e.g. `data.user.items[2].id`.
  final String path;
}
