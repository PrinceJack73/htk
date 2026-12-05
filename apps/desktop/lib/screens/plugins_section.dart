/// Embedded Settings section for local JavaScript plugins.
///
/// Deliberately a page section, not a dialog: the app already has one long
/// Settings page and this avoids adding another modal surface. Plugins are
/// plain local data (`~/.htk/plugins.json`); running them is the separate
/// Run-plugin dialog.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/plugins/plugin.dart';
import '../src/plugins/plugin_store.dart';

class PluginsSection extends StatefulWidget {
  const PluginsSection({
    super.key,
    required this.store,
    this.sandboxLabel,
    this.sandboxDetail,
  });

  final PluginStore store;

  /// Active runner description shown above the list. null in widget tests
  /// that do not exercise sandbox selection.
  final String? sandboxLabel;
  final String? sandboxDetail;

  @override
  State<PluginsSection> createState() => _PluginsSectionState();
}

class _PluginsSectionState extends State<PluginsSection> {
  final _name = TextEditingController();
  final _description = TextEditingController();
  final _hooks = TextEditingController();
  final _source = TextEditingController();

  List<Plugin> _plugins = const [];
  bool _loading = true;
  bool _busy = false;
  bool _formOpen = false;
  bool _enabled = true;
  String? _editingId;
  String? _error;
  String? _status;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    for (final controller in [_name, _description, _hooks, _source]) {
      controller.dispose();
    }
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final plugins = await widget.store.load();
      if (!mounted) return;
      setState(() {
        _plugins = plugins;
        _loading = false;
      });
    } on Object catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = 'Could not read ${widget.store.path}: $error';
      });
    }
  }

  void _startAdd() {
    setState(() {
      _formOpen = true;
      _editingId = null;
      _enabled = true;
      _name.clear();
      _description.clear();
      _hooks.text = exchangeHookId;
      _source.clear();
      _error = null;
      _status = null;
    });
  }

  void _startEdit(Plugin plugin) {
    setState(() {
      _formOpen = true;
      _editingId = plugin.id;
      _enabled = plugin.enabled;
      _name.text = plugin.name;
      _description.text = plugin.description;
      _hooks.text = plugin.hooks.join(', ');
      _source.text = plugin.source;
      _error = null;
      _status = null;
    });
  }

  void _cancelForm() {
    setState(() {
      _formOpen = false;
      _editingId = null;
      _error = null;
    });
  }

  Future<void> _commitForm() async {
    final hooks = parsePluginHooks(_hooks.text);
    final plugin = Plugin(
      id: _editingId ?? newPluginId(_name.text),
      name: _name.text.trim(),
      description: _description.text.trim(),
      enabled: _enabled,
      source: _source.text,
      hooks: hooks,
    );
    final problem = validatePlugin(plugin);
    if (problem != null) {
      setState(() {
        _error = problem;
        _status = null;
      });
      return;
    }
    final next = [
      for (final existing in _plugins)
        if (existing.id != plugin.id) existing,
      plugin,
    ]..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
    if (await _persist(next, 'Saved ${plugin.name}.')) {
      if (!mounted) return;
      setState(() {
        _formOpen = false;
        _editingId = null;
      });
    }
  }

  Future<void> _toggle(Plugin plugin, bool enabled) async {
    final next = [
      for (final existing in _plugins)
        if (existing.id == plugin.id)
          existing.copyWith(enabled: enabled)
        else
          existing,
    ];
    await _persist(next, '${plugin.name} ${enabled ? 'enabled' : 'disabled'}.');
  }

  Future<void> _delete(Plugin plugin) async {
    final next = [
      for (final existing in _plugins)
        if (existing.id != plugin.id) existing,
    ];
    await _persist(next, 'Deleted ${plugin.name}.');
  }

  Future<bool> _persist(List<Plugin> next, String status) async {
    setState(() {
      _busy = true;
      _error = null;
      _status = null;
    });
    try {
      await widget.store.save(next);
      if (!mounted) return false;
      setState(() {
        _plugins = next;
        _busy = false;
        _status = status;
      });
      return true;
    } on Object catch (error) {
      if (!mounted) return false;
      setState(() {
        _busy = false;
        _error = 'Could not save ${widget.store.path}: $error';
      });
      return false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Column(
      key: const ValueKey('plugins-section'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Text(
              'Plugins',
              style: HtkType.title.copyWith(color: c.textPrimary),
            ),
            const Spacer(),
            if (_loading)
              Text(
                'Loading…',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              key: const ValueKey('plugins-add'),
              label: 'Add plugin',
              icon: HtkIcon.edit,
              kind: HtkButtonKind.outline,
              onPressed: _busy ? null : _startAdd,
            ),
          ],
        ),
        const SizedBox(height: 4),
        Text(
          'Local JavaScript hooks. The exchange, view and export hooks run '
          'manually from the selected exchange or command palette; request and '
          'response hooks must be enabled explicitly in each API request\'s '
          'Settings tab. Settings live in ${widget.store.path}.',
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
        if (widget.sandboxLabel != null) ...[
          const SizedBox(height: 4),
          Text(
            'Hook sandbox: ${widget.sandboxLabel!}'
            '${widget.sandboxDetail == null ? '' : ' — ${widget.sandboxDetail}'}',
            key: const ValueKey('plugins-sandbox'),
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
        ],
        if (_status != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            _status!,
            key: const ValueKey('plugins-status'),
            style: HtkType.numeric.copyWith(color: c.signal),
          ),
        ],
        if (_error != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            _error!,
            key: const ValueKey('plugins-error'),
            style: HtkType.numeric.copyWith(color: c.danger),
          ),
        ],
        if (_formOpen) ...[const SizedBox(height: HtkSpace.x2), _buildForm(c)],
        const SizedBox(height: HtkSpace.x2),
        const Hairline(),
        if (!_loading && _plugins.isEmpty) ...[
          const SizedBox(height: HtkSpace.x3),
          Text(
            'No plugins yet. Add one to try a manual exchange, view or export '
            'hook, or opt in to request/response transforms per API request.',
            key: const ValueKey('plugins-empty'),
            style: HtkType.body.copyWith(color: c.textTertiary),
          ),
        ],
        for (final plugin in _plugins) ...[
          _PluginRow(
            key: ValueKey('plugin-row-${plugin.id}'),
            plugin: plugin,
            busy: _busy,
            onToggle: (enabled) => unawaited(_toggle(plugin, enabled)),
            onEdit: () => _startEdit(plugin),
            onDelete: () => unawaited(_delete(plugin)),
          ),
          const Hairline(),
        ],
      ],
    );
  }

  Widget _buildForm(HtkPalette c) {
    return Container(
      key: const ValueKey('plugin-form'),
      padding: const EdgeInsets.all(HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            _editingId == null ? 'New plugin' : 'Edit plugin',
            style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: HtkSpace.x2),
          _FormField(
            key: const ValueKey('plugin-form-name-field'),
            inputKey: const ValueKey('plugin-form-name'),
            label: 'Name',
            controller: _name,
            hint: 'Used only in this list and the run picker',
          ),
          _FormField(
            key: const ValueKey('plugin-form-description-field'),
            inputKey: const ValueKey('plugin-form-description'),
            label: 'Description',
            controller: _description,
            hint: 'Optional notes about what the hook does',
          ),
          _FormField(
            key: const ValueKey('plugin-form-hooks-field'),
            inputKey: const ValueKey('plugin-form-hooks'),
            label: 'Hooks',
            controller: _hooks,
            hint:
                'Comma or space separated: exchange, view, export, request, '
                'response',
          ),
          _ToggleRow(
            key: const ValueKey('plugin-form-enabled'),
            label: 'Enabled',
            hint: 'Disabled plugins stay in the list but cannot run',
            value: _enabled,
            onChanged: (value) => setState(() => _enabled = value),
          ),
          const SizedBox(height: HtkSpace.x2),
          Text('Source', style: HtkType.label.copyWith(color: c.textTertiary)),
          const SizedBox(height: 4),
          Text(
            'Define async function hook(input) { ... } or assign '
            'window.hook = async (input) => ... . Exchange hooks return a '
            'string or JSON value; view hooks return a string shown as a '
            'local-only preview; export hooks return text (Markdown, JSON, '
            'CSV, …) that is previewed and saved only on explicit Save. '
            'Request/response hooks must return a JSON object. Exchange/view/'
            'export input is redacted; API transforms receive real request/'
            'response data. The active sandbox is shown above; the WebView '
            'fallback is best-effort rather than a hard security boundary.',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          const SizedBox(height: HtkSpace.x1),
          Container(
            constraints: const BoxConstraints(minHeight: 150),
            padding: const EdgeInsets.all(HtkSpace.x2),
            decoration: BoxDecoration(
              color: c.canvas,
              border: Border.all(color: c.hairline),
              borderRadius: const BorderRadius.all(HtkRadius.control),
            ),
            child: HtkTextField(
              key: const ValueKey('plugin-form-source'),
              controller: _source,
              maxLines: 8,
              placeholder:
                  'async function hook(input) {\n'
                  '  return input.exchange.response.status;\n'
                  '}',
              style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              padding: EdgeInsets.zero,
              minHeight: 130,
            ),
          ),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              HtkButton(
                key: const ValueKey('plugin-form-save'),
                label: _busy ? 'Saving…' : 'Save plugin',
                kind: HtkButtonKind.signal,
                onPressed: _busy ? null : () => unawaited(_commitForm()),
              ),
              const SizedBox(width: HtkSpace.x2),
              HtkButton(
                key: const ValueKey('plugin-form-cancel'),
                label: 'Cancel',
                kind: HtkButtonKind.quiet,
                onPressed: _busy ? null : _cancelForm,
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _PluginRow extends StatelessWidget {
  const _PluginRow({
    super.key,
    required this.plugin,
    required this.busy,
    required this.onToggle,
    required this.onEdit,
    required this.onDelete,
  });

  final Plugin plugin;
  final bool busy;
  final ValueChanged<bool> onToggle;
  final VoidCallback onEdit;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          HtkToggle(
            key: ValueKey('plugin-toggle-${plugin.id}'),
            value: plugin.enabled,
            semanticLabel: '${plugin.name} enabled',
            onChanged: busy ? null : onToggle,
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  plugin.name,
                  style: HtkType.bodyMedium.copyWith(
                    color: plugin.enabled ? c.textPrimary : c.textTertiary,
                  ),
                ),
                if (plugin.description.isNotEmpty) ...[
                  const SizedBox(height: 2),
                  Text(
                    plugin.description,
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ],
                const SizedBox(height: 3),
                Text(
                  'hooks: ${plugin.hooks.join(', ')}',
                  style: HtkType.numeric.copyWith(
                    color: plugin.enabled ? c.signal : c.textTertiary,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            key: ValueKey('plugin-edit-${plugin.id}'),
            label: 'Edit',
            icon: HtkIcon.edit,
            onPressed: busy ? null : onEdit,
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            key: ValueKey('plugin-delete-${plugin.id}'),
            label: 'Delete',
            icon: HtkIcon.trash,
            kind: HtkButtonKind.danger,
            onPressed: busy ? null : onDelete,
          ),
        ],
      ),
    );
  }
}

class _FormField extends StatelessWidget {
  const _FormField({
    super.key,
    required this.inputKey,
    required this.label,
    required this.controller,
    required this.hint,
  });

  final Key inputKey;
  final String label;
  final TextEditingController controller;
  final String hint;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 110,
            child: Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  HtkLabel(label),
                  Text(
                    hint,
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
          ),
          Expanded(
            child: Container(
              constraints: const BoxConstraints(minHeight: 30),
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              decoration: BoxDecoration(
                color: c.canvas,
                border: Border.all(color: c.hairline),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: HtkTextField(
                key: inputKey,
                controller: controller,
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                padding: EdgeInsets.zero,
                minHeight: 24,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _ToggleRow extends StatelessWidget {
  const _ToggleRow({
    super.key,
    required this.label,
    required this.hint,
    required this.value,
    required this.onChanged,
  });

  final String label;
  final String hint;
  final bool value;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x1),
      child: Row(
        children: [
          SizedBox(
            width: 110,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                HtkLabel(label),
                Text(
                  hint,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          HtkToggle(value: value, onChanged: onChanged, semanticLabel: label),
        ],
      ),
    );
  }
}
