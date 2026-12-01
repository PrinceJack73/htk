/// Variable resolution for the API client.
///
/// Precedence is request → environment → collection → globals, i.e. later
/// scopes are applied first and earlier scopes overwrite them. A missing
/// variable is left as literal `{{name}}` and reported in [unresolved] instead
/// of silently becoming an empty string. `\{{name}}` is an escaped literal.
library;

import 'api_models.dart';

/// Masked display for stored secret values.
const String apiSecretMask = '••••';

final RegExp apiVariablePattern = RegExp(r'(\\)?\{\{\s*([^{}]+?)\s*\}\}');

/// Max recursive substitutions for a value that references other variables.
const int apiVariableMaxDepth = 5;

/// Scope that defined a variable, from highest to lowest precedence.
enum ApiVariableSource { request, environment, collection, globals }

/// Display-only resolution of one `{{name}}` for the builder.
///
/// Built by [apiPreviewVariables] without reading the Keychain or touching a
/// request document: secrets are reported as [secret] with a masked value so
/// the UI can show their scope without revealing them. This is the same
/// precedence the send path uses (request → environment → collection →
/// globals) and the same recursive depth guard.
class ApiVariablePreview {
  const ApiVariablePreview({
    required this.name,
    this.value,
    this.source,
    this.secret = false,
    this.environmentName,
  });

  /// Trimmed name exactly as it appears between the braces.
  final String name;

  /// Resolved value, or null when no scope defines [name]. Secret values are
  /// already masked here.
  final String? value;

  /// Scope that defines [name], or null when it is undefined.
  final ApiVariableSource? source;

  /// True when the defining variable is a stored secret.
  final bool secret;

  /// Active environment name, used by [scopeLabel].
  final String? environmentName;

  bool get defined => source != null;

  /// Value shown in the hover preview; secrets never reveal the real value.
  String get displayValue => secret ? apiSecretMask : (value ?? '');

  /// Compact scope label for the hover tooltip.
  String get scopeLabel => switch (source) {
    ApiVariableSource.request => 'Request',
    ApiVariableSource.environment =>
      (environmentName == null || environmentName!.trim().isEmpty)
          ? 'Environment'
          : 'Environment “${environmentName!.trim()}”',
    ApiVariableSource.collection => 'Collection',
    ApiVariableSource.globals => 'Globals',
    null => 'Undefined',
  };
}

class _ApiPreviewDefinition {
  const _ApiPreviewDefinition({
    required this.value,
    required this.source,
    required this.secret,
  });

  final String value;
  final ApiVariableSource source;
  final bool secret;
}

/// Preview every variable visible to one request, without revealing secrets.
///
/// Disabled rows and blank names are ignored, mirroring the send-time scope.
/// Values that reference other variables are expanded with the same depth
/// guard as [ApiVariableScope.resolve]; a reference to a secret becomes
/// [apiSecretMask], and a cycle leaves the inner name literal.
Map<String, ApiVariablePreview> apiPreviewVariables({
  required ApiRequest request,
  ApiCollection? collection,
  ApiEnvironment? environment,
  ApiGlobals? globals,
}) {
  final definitions = <String, _ApiPreviewDefinition>{};

  void addApiVariables(
    Iterable<ApiVariable> variables,
    ApiVariableSource source,
  ) {
    for (final variable in variables) {
      if (!variable.enabled || variable.key.trim().isEmpty) continue;
      final key = variable.key.trim();
      definitions[key] = _ApiPreviewDefinition(
        value: variable.value,
        source: source,
        secret: variable.secret,
      );
    }
  }

  // Lowest precedence first; each later scope overwrites, like the send path.
  if (globals != null) {
    addApiVariables(globals.variables, ApiVariableSource.globals);
  }
  if (collection != null) {
    for (final variable in collection.variables) {
      if (!variable.enabled || variable.key.trim().isEmpty) continue;
      definitions[variable.key.trim()] = _ApiPreviewDefinition(
        value: variable.value,
        source: ApiVariableSource.collection,
        secret: false,
      );
    }
  }
  if (environment != null) {
    addApiVariables(environment.variables, ApiVariableSource.environment);
  }
  addApiVariables(request.variables, ApiVariableSource.request);

  final previews = <String, ApiVariablePreview>{};
  for (final entry in definitions.entries) {
    final definition = entry.value;
    final value = definition.secret
        ? apiSecretMask
        : _previewResolve(definition.value, definitions, 1, {entry.key});
    previews[entry.key] = ApiVariablePreview(
      name: entry.key,
      value: value,
      source: definition.source,
      secret: definition.secret,
      environmentName: definition.source == ApiVariableSource.environment
          ? environment?.name
          : null,
    );
  }
  return previews;
}

String _previewResolve(
  String input,
  Map<String, _ApiPreviewDefinition> definitions,
  int depth,
  Set<String> visiting,
) {
  if (!input.contains('{{')) return input;
  if (depth > apiVariableMaxDepth) return input;
  return input.replaceAllMapped(apiVariablePattern, (match) {
    final name = match.group(2)!.trim();
    if (match.group(1) != null) return '{{$name}}';
    final definition = definitions[name];
    if (definition == null) return '{{$name}}';
    if (definition.secret) return apiSecretMask;
    if (visiting.contains(name)) return '{{$name}}';
    return _previewResolve(definition.value, definitions, depth + 1, {
      ...visiting,
      name,
    });
  });
}

class ApiVariableScope {
  ApiVariableScope({
    Map<String, String>? values,
    Set<String>? unresolved,
    Set<String>? secretNames,
  }) : values = values ?? {},
       unresolved = unresolved ?? {},
       secretNames = secretNames ?? {};

  /// Flattened, final variable values. Secret values are present only while a
  /// send is being prepared.
  final Map<String, String> values;

  /// Names referenced but not defined anywhere in scope.
  final Set<String> unresolved;

  /// Names that came from a secret variable (used to redact history/UI).
  final Set<String> secretNames;

  bool get hasUnresolved => unresolved.isNotEmpty;

  /// Human-readable warning lines for the UI.
  List<String> get warnings => [
    for (final name in unresolved.toList()..sort())
      'Variable {{$name}} is not defined; it was sent literally.',
  ];

  String resolve(String input) => _resolve(input, 0, {});

  String _resolve(String input, int depth, Set<String> visiting) {
    if (!input.contains('{{')) return input;
    if (depth > apiVariableMaxDepth) return input;
    return input.replaceAllMapped(apiVariablePattern, (match) {
      final escaped = match.group(1) != null;
      final name = match.group(2)!.trim();
      if (escaped) return '{{$name}}';
      final value = values[name];
      if (value == null) {
        unresolved.add(name);
        return '{{$name}}';
      }
      if (!value.contains('{{')) return value;
      if (visiting.contains(name)) {
        unresolved.add(name);
        return '{{$name}}';
      }
      return _resolve(value, depth + 1, {...visiting, name});
    });
  }

  /// Resolve a list of name/value holders into a plain map. Disabled rows and
  /// blank names are skipped; values are resolved recursively.
  static Map<String, String> collect(
    Iterable<ApiVariable> variables, {
    String Function(String)? resolve,
    void Function(String name, String value)? onSecret,
  }) {
    final values = <String, String>{};
    for (final variable in variables) {
      if (!variable.enabled || variable.key.trim().isEmpty) continue;
      final value = resolve == null ? variable.value : resolve(variable.value);
      values[variable.key.trim()] = value;
      if (variable.secret) onSecret?.call(variable.key.trim(), value);
    }
    return values;
  }
}

/// Build the variable scope for one request from the four levels. Secrets are
/// supplied already resolved (the controller reads them from the Keychain at
/// send time); everything else comes from the in-memory documents.
///
/// [runVariables] sits between the environment and the request scope: data-file
/// iteration values override environment/collection/globals, extracted values
/// override iteration values for later requests, and request variables still
/// win over both.
ApiVariableScope apiBuildVariableScope({
  required ApiRequest request,
  ApiCollection? collection,
  ApiEnvironment? environment,
  ApiGlobals? globals,
  Map<String, String> runVariables = const {},
  Map<String, String> resolvedSecrets = const {},
  Set<String> secretNames = const {},
}) {
  final scope = ApiVariableScope(secretNames: {...secretNames});
  void addVariables(Iterable<ApiVariable> variables) {
    for (final variable in variables) {
      if (!variable.enabled || variable.key.trim().isEmpty) continue;
      final key = variable.key.trim();
      if (variable.secret) {
        final secret = resolvedSecrets[key];
        if (secret == null || secret.isEmpty) continue;
        scope.values[key] = secret;
        scope.secretNames.add(key);
      } else {
        scope.values[key] = variable.value;
      }
    }
  }

  void addKeyValues(Iterable<ApiKeyValue> variables) {
    for (final variable in variables) {
      if (!variable.enabled || variable.key.trim().isEmpty) continue;
      scope.values[variable.key.trim()] = variable.value;
    }
  }

  // Lowest precedence first; each later list overwrites.
  if (globals != null) addVariables(globals.variables);
  if (collection != null) addKeyValues(collection.variables);
  if (environment != null) addVariables(environment.variables);
  for (final entry in runVariables.entries) {
    final key = entry.key.trim();
    if (key.isEmpty) continue;
    scope.values[key] = entry.value;
  }
  addVariables(request.variables);
  return scope;
}

/// Collect the secret variable names in precedence order (later wins) for one
/// request. Used to read exactly the Keychain values a send needs.
List<({String accountKey, ApiVariable variable})> apiSecretVariables({
  required ApiRequest request,
  ApiCollection? collection,
  ApiEnvironment? environment,
  ApiGlobals? globals,
}) {
  final result = <({String accountKey, ApiVariable variable})>[];
  if (globals != null) {
    for (final variable in globals.variables) {
      if (variable.secret && variable.enabled && variable.key.isNotEmpty) {
        result.add((accountKey: variable.key.trim(), variable: variable));
      }
    }
  }
  if (environment != null) {
    for (final variable in environment.variables) {
      if (variable.secret && variable.enabled && variable.key.isNotEmpty) {
        result.add((accountKey: variable.key.trim(), variable: variable));
      }
    }
  }
  for (final variable in request.variables) {
    if (variable.secret && variable.enabled && variable.key.isNotEmpty) {
      result.add((accountKey: variable.key.trim(), variable: variable));
    }
  }
  return result;
}
