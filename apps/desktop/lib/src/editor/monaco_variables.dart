/// Variables passed to the Monaco page for `{{name}}` decorations and hover.
///
/// The WebView owns hit-testing and live decoration ranges; Dart only sends
/// this bounded payload (never real secret values) whenever the variable
/// preview changes. See `assets/monaco/index.html` for the receiving side.
library;

/// One display-only variable for Monaco.
class MonacoVariable {
  const MonacoVariable({
    required this.name,
    required this.value,
    required this.scope,
    this.secret = false,
    this.undefined = false,
  });

  final String name;

  /// Resolved value. Secrets are already masked by the caller.
  final String value;

  /// Human-readable scope, e.g. `Environment “Local”`.
  final String scope;

  final bool secret;
  final bool undefined;

  Map<String, Object?> toJson() => {
    'name': name,
    'value': value,
    'scope': scope,
    'secret': secret,
    'undefined': undefined,
  };

  @override
  bool operator ==(Object other) =>
      other is MonacoVariable &&
      other.name == name &&
      other.value == value &&
      other.scope == scope &&
      other.secret == secret &&
      other.undefined == undefined;

  @override
  int get hashCode => Object.hash(name, value, scope, secret, undefined);
}

/// Stable JSON-ready payload for `window.setVariables` in the Monaco page.
///
/// Sorted by name so an unchanged variable set always encodes identically
/// (the Flutter side uses that to avoid redundant bridge calls).
List<Map<String, Object?>> buildMonacoVariablePayload(
  Iterable<MonacoVariable> variables,
) {
  final sorted = [...variables]..sort((a, b) => a.name.compareTo(b.name));
  return [for (final variable in sorted) variable.toJson()];
}
