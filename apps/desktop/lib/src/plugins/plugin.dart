/// A user-authored JavaScript hook, stored locally under `~/.htk/plugins.json`.
///
/// The `exchange` hook is run manually against a selected capture. The `view`
/// hook is run manually and its returned string is rendered as a read-only
/// local preview. The `export` hook is run manually and its returned text is
/// previewed and saved to a local file only after an explicit Save. The
/// `request` and `response` hooks are opt-in per API request: they are only
/// executed when the request document explicitly selects that plugin.
library;

/// Manual exchange inspection hook.
const String exchangeHookId = 'exchange';

/// Manual custom-view hook; the returned string is shown as a local preview.
const String viewHookId = 'view';

/// Manual file-export hook; the returned text is previewed and can be saved.
const String exportHookId = 'export';

/// API request transform hook, selected per request.
const String requestHookId = 'request';

/// API response transform hook, selected per request.
const String responseHookId = 'response';

/// Hook ids understood by the runner. An unknown id is preserved in storage but
/// cannot be selected in the manual runner, exporter or per-request transform
/// UI.
const Set<String> knownHookIds = {
  exchangeHookId,
  viewHookId,
  exportHookId,
  requestHookId,
  responseHookId,
};

/// A plugin is plain data so it can be round-tripped through JSON without a
/// daemon and edited by hand if necessary.
class Plugin {
  const Plugin({
    required this.id,
    required this.name,
    this.description = '',
    this.enabled = true,
    this.source = '',
    this.hooks = const [exchangeHookId],
  });

  /// Stable local identity. Generated once when the plugin is created and
  /// never derived from the (editable) name.
  final String id;
  final String name;
  final String description;
  final bool enabled;

  /// JavaScript evaluated inside the sandboxed runner page.
  final String source;

  /// Hook ids this plugin declares, e.g. `['exchange']`, `['view']`,
  /// `['export']` or `['request', 'response']`.
  final List<String> hooks;

  bool supports(String hook) => hooks.contains(hook);

  Plugin copyWith({
    String? id,
    String? name,
    String? description,
    bool? enabled,
    String? source,
    List<String>? hooks,
  }) => Plugin(
    id: id ?? this.id,
    name: name ?? this.name,
    description: description ?? this.description,
    enabled: enabled ?? this.enabled,
    source: source ?? this.source,
    hooks: hooks ?? this.hooks,
  );

  Map<String, Object?> toJson() => {
    'id': id,
    'name': name,
    'description': description,
    'enabled': enabled,
    'source': source,
    'hooks': hooks,
  };

  /// Tolerant parse: a hand-edited file may omit fields or contain the wrong
  /// type. An entry without a usable id is skipped by [PluginStore.load].
  static Plugin? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final id = _string(raw['id']).trim();
    if (id.isEmpty) return null;
    final name = _string(raw['name']).trim();
    final hooks = <String>[];
    final seen = <String>{};
    final rawHooks = raw['hooks'];
    if (rawHooks is List) {
      for (final item in rawHooks) {
        final hook = _string(item).trim().toLowerCase();
        if (hook.isEmpty || !seen.add(hook)) continue;
        hooks.add(hook);
      }
    }
    return Plugin(
      id: id,
      name: name.isEmpty ? id : name,
      description: _string(raw['description']),
      enabled: raw['enabled'] is bool ? raw['enabled'] as bool : true,
      source: _string(raw['source']),
      hooks: hooks.isEmpty ? const [exchangeHookId] : hooks,
    );
  }

  static String _string(Object? value) => value is String ? value : '';
}

/// Normalise a free-form hooks field (`exchange, request`) into unique,
/// lower-case ids.
List<String> parsePluginHooks(String input) {
  final hooks = <String>[];
  final seen = <String>{};
  for (final part in input.split(RegExp(r'[\s,]+'))) {
    final hook = part.trim().toLowerCase();
    if (hook.isEmpty || !seen.add(hook)) continue;
    hooks.add(hook);
  }
  return hooks;
}

/// Generate a readable, local-only id for a new plugin.
String newPluginId(String name, {DateTime? now}) {
  final slug = name
      .trim()
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9]+'), '-')
      .replaceAll(RegExp('-{2,}'), '-')
      .replaceAll(RegExp(r'^[-]+|[-]+$'), '');
  final stamp = (now ?? DateTime.now()).microsecondsSinceEpoch.toRadixString(
    36,
  );
  return '${slug.isEmpty ? 'plugin' : slug}-$stamp';
}

/// Null when the plugin can be saved; otherwise a user-facing message.
String? validatePlugin(Plugin plugin) {
  if (plugin.id.trim().isEmpty) return 'Plugin id must not be empty.';
  if (plugin.name.trim().isEmpty) return 'Name is required.';
  if (plugin.hooks.isEmpty) return 'Add at least one hook id.';
  if (plugin.hooks.any((hook) => !knownHookIds.contains(hook))) {
    return 'Unknown hook. Available hooks: exchange, view, export, request, '
        'response.';
  }
  return null;
}
