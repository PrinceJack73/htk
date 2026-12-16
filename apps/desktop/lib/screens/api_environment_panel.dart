/// Environment and globals manager for the API page.
///
/// A design-system overlay (no Material dialogs) listing environments on the
/// left and editing the selected environment (or workspace globals) on the
/// right. Secret values are written to the injected secret store on Save and
/// are never shown again: the field shows the `••••` mask until replaced.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../design/tooltip.dart';
import '../src/api/api_models.dart';
import '../src/api/api_variables.dart';
import '../src/api/api_workspace.dart';
import '../src/platform/platform_labels.dart';

class ApiEnvironmentPanel extends StatefulWidget {
  const ApiEnvironmentPanel({
    super.key,
    required this.controller,
    required this.onClose,
  });

  final ApiWorkspaceController controller;
  final VoidCallback onClose;

  @override
  State<ApiEnvironmentPanel> createState() => _ApiEnvironmentPanelState();
}

class _ApiEnvironmentPanelState extends State<ApiEnvironmentPanel> {
  final TextEditingController _name = TextEditingController();
  final TextEditingController _importSource = TextEditingController();
  final Map<String, _VariableControllers> _variableControllers = {};

  ApiEnvironment? _selected;
  bool _globalsDraft = false;
  String? _deleteLabel;
  VoidCallback? _deleteAction;
  List<ApiVariable> _draftVariables = [];
  ApiGlobals _draftGlobals = ApiGlobals();
  bool _importBusy = false;
  String? _error;
  String? _status;

  ApiWorkspaceController get _controller => widget.controller;

  @override
  void initState() {
    super.initState();
    final active = _controller.activeEnvironment;
    final list = _controller.environments;
    if (active != null) {
      _select(active);
    } else if (list.isNotEmpty) {
      _select(list.first);
    } else {
      _selectGlobals();
    }
  }

  @override
  void dispose() {
    _name.dispose();
    _importSource.dispose();
    for (final controllers in _variableControllers.values) {
      controllers.dispose();
    }
    super.dispose();
  }

  void _select(ApiEnvironment? environment) {
    _selected = environment;
    _globalsDraft = false;
    _name.text = environment?.name ?? '';
    _draftVariables = [
      for (final variable in environment?.variables ?? const <ApiVariable>[])
        variable.copy(),
    ];
    _draftGlobals = _controller.globals.copy();
    _syncControllers(_draftVariables);
    setState(() {});
  }

  void _selectGlobals() {
    _globalsDraft = true;
    _selected = null;
    _draftGlobals = _controller.globals.copy();
    _syncControllers(_draftGlobals.variables);
    setState(() {});
  }

  void _syncControllers(List<ApiVariable> variables) {
    final ids = {for (final variable in variables) variable.id};
    for (final id in _variableControllers.keys.toList()) {
      if (!ids.contains(id)) _variableControllers.remove(id)?.dispose();
    }
    for (final variable in variables) {
      final controllers = _variableControllers.putIfAbsent(
        variable.id,
        () => _VariableControllers(variable.key, variable.value),
      );
      if (controllers.name.text != variable.key) {
        controllers.name.text = variable.key;
      }
      final shown = variable.secret && variable.value.isEmpty
          ? ''
          : variable.value;
      if (controllers.value.text != shown) controllers.value.text = shown;
    }
  }

  void _updateVariable(
    int index, {
    String? key,
    String? value,
    bool? secret,
    bool? enabled,
    bool globals = false,
  }) {
    final row = globals
        ? _draftGlobals.variables[index]
        : _draftVariables[index];
    if (key != null) row.key = key;
    if (value != null) row.value = value;
    if (secret != null) row.secret = secret;
    if (enabled != null) row.enabled = enabled;
    setState(() {});
  }

  void _addVariable({bool globals = false}) {
    final row = ApiVariable(key: '', value: '');
    if (globals) {
      _draftGlobals.variables = [..._draftGlobals.variables, row];
    } else {
      _draftVariables = [..._draftVariables, row];
    }
    _syncControllers(globals ? _draftGlobals.variables : _draftVariables);
    setState(() {});
  }

  void _removeVariable(int index, {bool globals = false}) {
    final list = globals ? _draftGlobals.variables : _draftVariables;
    final removed = list[index];
    _variableControllers.remove(removed.id)?.dispose();
    final next = [...list]..removeAt(index);
    if (globals) {
      _draftGlobals.variables = next;
    } else {
      _draftVariables = next;
    }
    setState(() {});
  }

  Future<void> _save() async {
    setState(() {
      _error = null;
      _status = null;
    });
    if (_globalsDraft) {
      final saved = await _controller.saveGlobals(_draftGlobals);
      if (!mounted) return;
      setState(() {
        _status = saved ? 'Globals saved' : 'Could not save globals';
        _draftGlobals = _controller.globals.copy();
        _syncControllers(_draftGlobals.variables);
      });
      return;
    }
    final selected = _selected;
    if (selected == null) return;
    final name = _name.text.trim();
    if (name.isEmpty) {
      setState(() => _error = 'Environment name must not be empty.');
      return;
    }
    selected
      ..name = name
      ..variables = _draftVariables;
    final saved = await _controller.saveEnvironment(selected);
    if (!mounted) return;
    setState(() {
      _status = saved ? 'Environment saved' : 'Could not save environment';
      _selected = _controller.environments.firstWhere(
        (environment) => environment.id == selected.id,
        orElse: () => selected,
      );
      _draftVariables = [
        for (final variable in _selected?.variables ?? const <ApiVariable>[])
          variable.copy(),
      ];
      _syncControllers(_draftVariables);
    });
  }

  Future<void> _deleteEnvironment(ApiEnvironment environment) async {
    await _controller.deleteEnvironment(environment);
    if (!mounted) return;
    final list = _controller.environments;
    _select(list.isEmpty ? null : list.first);
  }

  void _askDelete(String label, VoidCallback action) {
    setState(() {
      _deleteLabel = label;
      _deleteAction = action;
    });
  }

  void _closeDelete() {
    setState(() {
      _deleteLabel = null;
      _deleteAction = null;
    });
  }

  void _confirmDelete() {
    final action = _deleteAction;
    _closeDelete();
    action?.call();
  }

  Future<void> _clearGlobals() async {
    await _controller.saveGlobals(ApiGlobals());
    if (!mounted) return;
    setState(() {
      _draftGlobals = _controller.globals.copy();
      _syncControllers(_draftGlobals.variables);
    });
  }

  Future<void> _import() async {
    setState(() {
      _importBusy = true;
      _error = null;
      _status = null;
    });
    try {
      final environment = await _controller.importPostmanEnvironment(
        _importSource.text,
      );
      if (!mounted) return;
      _select(environment);
      setState(() {
        _importBusy = false;
        _status = 'Imported "${environment.name}"';
        _importSource.clear();
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _importBusy = false;
        _error = _describe(error);
      });
    }
  }

  Future<void> _export() async {
    final selected = _selected;
    if (selected == null) return;
    try {
      final path = await _controller.exportPostmanEnvironment(selected);
      if (!mounted) return;
      setState(() => _status = 'Exported to $path');
    } catch (error) {
      if (!mounted) return;
      setState(() => _error = _describe(error));
    }
  }

  static String _describe(Object error) {
    final text = error.toString();
    return text.startsWith('Exception: ') ? text.substring(11) : text;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-environment-panel'),
            width: 780,
            height: 620,
            decoration: BoxDecoration(
              color: c.surface,
              border: Border.all(color: c.borderStrong),
              borderRadius: const BorderRadius.all(HtkRadius.panel),
            ),
            child: Stack(
              children: [
                Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    _header(c),
                    const Hairline(),
                    Expanded(
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          SizedBox(width: 230, child: _list(c)),
                          const Hairline(axis: Axis.vertical),
                          Expanded(child: _editor(c)),
                        ],
                      ),
                    ),
                    if (_error != null || _status != null) const Hairline(),
                    if (_error != null)
                      _notice(c, c.danger, _error!, 'api-env-error'),
                    if (_status != null)
                      _notice(c, c.signal, _status!, 'api-env-status'),
                  ],
                ),
                if (_deleteAction != null) _deleteOverlay(c),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _deleteOverlay(HtkPalette c) {
    final clearing = (_deleteLabel ?? '').startsWith('all ');
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-env-delete-dialog'),
            width: 420,
            padding: const EdgeInsets.all(HtkSpace.x4),
            decoration: BoxDecoration(
              color: c.surface,
              border: Border.all(color: c.borderStrong),
              borderRadius: const BorderRadius.all(HtkRadius.panel),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  clearing ? 'Clear globals?' : 'Delete environment?',
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x2),
                Text(
                  'Remove ${_deleteLabel ?? 'this item'}. '
                  'This cannot be undone.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    HtkButton(
                      key: const ValueKey('api-env-delete-cancel'),
                      label: 'Cancel',
                      onPressed: _closeDelete,
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-env-delete-confirm'),
                      label: clearing ? 'Clear' : 'Delete',
                      kind: HtkButtonKind.danger,
                      onPressed: _confirmDelete,
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _header(HtkPalette c) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x3,
        HtkSpace.x2,
        HtkSpace.x2,
        HtkSpace.x2,
      ),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.globe, size: 16, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text(
            'Environments & globals',
            style: HtkType.title.copyWith(color: c.textPrimary),
          ),
          const Spacer(),
          HtkButton(
            key: const ValueKey('api-env-close'),
            label: 'Close',
            onPressed: widget.onClose,
          ),
        ],
      ),
    );
  }

  Widget _notice(HtkPalette c, Color color, String text, String key) {
    return Container(
      key: ValueKey(key),
      width: double.infinity,
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x1,
      ),
      color: color.withValues(alpha: 0.10),
      child: Text(
        text,
        style: HtkType.body.copyWith(color: color, fontSize: 12),
      ),
    );
  }

  Widget _list(HtkPalette c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.all(HtkSpace.x2),
          child: Row(
            children: [
              Expanded(
                child: HtkButton(
                  key: const ValueKey('api-env-new'),
                  label: 'New',
                  icon: HtkIcon.folder,
                  onPressed: () {
                    final name =
                        'Environment ${_controller.environments.length + 1}';
                    unawaited(
                      _controller.createEnvironment(name).then((environment) {
                        if (mounted) _select(environment);
                      }),
                    );
                  },
                ),
              ),
            ],
          ),
        ),
        const Hairline(),
        Expanded(
          child: ListView(
            key: const ValueKey('api-env-list'),
            children: [
              for (final environment in _controller.environments)
                _environmentRow(environment, c),
              _globalsRow(c),
            ],
          ),
        ),
      ],
    );
  }

  Widget _environmentRow(ApiEnvironment environment, HtkPalette c) {
    final selected = !_globalsDraft && _selected?.id == environment.id;
    final active = _controller.activeEnvironmentId == environment.id;
    return GestureDetector(
      key: ValueKey('api-env-row-${environment.id}'),
      behavior: HitTestBehavior.opaque,
      onTap: () => _select(environment),
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x2,
          vertical: HtkSpace.x1,
        ),
        color: selected ? c.signalDim : const Color(0x00000000),
        child: Row(
          children: [
            Expanded(
              child: Text(
                environment.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.bodyMedium.copyWith(
                  color: selected ? c.textPrimary : c.textSecondary,
                ),
              ),
            ),
            if (active)
              Text('active', style: HtkType.pill.copyWith(color: c.signal)),
            const SizedBox(width: 4),
            _EnvIconButton(
              key: ValueKey('api-env-delete-${environment.id}'),
              tooltip: 'Delete environment',
              color: c.danger,
              onTap: () => _askDelete(
                'the "${environment.name}" environment',
                () => unawaited(_deleteEnvironment(environment)),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _globalsRow(HtkPalette c) {
    final selected = _globalsDraft;
    return GestureDetector(
      key: const ValueKey('api-env-globals'),
      behavior: HitTestBehavior.opaque,
      onTap: _selectGlobals,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x2,
          vertical: HtkSpace.x1,
        ),
        color: selected ? c.signalDim : const Color(0x00000000),
        child: Row(
          children: [
            Expanded(
              child: Text(
                'Globals',
                style: HtkType.bodyMedium.copyWith(
                  color: selected ? c.textPrimary : c.textSecondary,
                ),
              ),
            ),
            _EnvIconButton(
              key: const ValueKey('api-env-globals-clear'),
              tooltip: 'Clear globals',
              color: c.danger,
              onTap: _controller.globals.variables.isEmpty
                  ? null
                  : () => _askDelete(
                      'all workspace globals',
                      () => unawaited(_clearGlobals()),
                    ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _editor(HtkPalette c) {
    final rows = _globalsDraft ? _draftGlobals.variables : _draftVariables;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x3,
            HtkSpace.x2,
            HtkSpace.x3,
            HtkSpace.x1,
          ),
          child: Row(
            children: [
              Expanded(
                child: _globalsDraft
                    ? Text(
                        'Workspace globals',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      )
                    : _field(
                        key: const ValueKey('api-env-name'),
                        controller: _name,
                        placeholder: 'Environment name',
                      ),
              ),
              if (!_globalsDraft) ...[
                const SizedBox(width: HtkSpace.x1),
                HtkButton(
                  key: const ValueKey('api-env-activate'),
                  label: 'Use',
                  kind: _controller.activeEnvironmentId == _selected?.id
                      ? HtkButtonKind.outline
                      : HtkButtonKind.quiet,
                  onPressed: _selected == null
                      ? null
                      : () {
                          _controller.selectEnvironment(_selected!.id);
                          setState(() {});
                        },
                ),
              ],
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
          child: Text(
            _globalsDraft
                ? 'Globals are the lowest-precedence scope: '
                      'request → environment → collection → globals.'
                : 'Secrets are written to the $credentialStoreLabel and stored as '
                      '$apiSecretMask in the environment file.',
            style: HtkType.body.copyWith(color: c.textTertiary, fontSize: 11),
          ),
        ),
        const SizedBox(height: HtkSpace.x1),
        const Hairline(),
        Expanded(
          child: ListView(
            key: const ValueKey('api-env-variables'),
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x2,
              vertical: HtkSpace.x1,
            ),
            children: [
              for (var index = 0; index < rows.length; index++)
                _variableRow(c, rows[index], index, _globalsDraft),
              if (rows.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: HtkSpace.x3),
                  child: Text(
                    'No variables yet.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ),
            ],
          ),
        ),
        const Hairline(),
        Padding(
          padding: const EdgeInsets.all(HtkSpace.x2),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  HtkButton(
                    key: const ValueKey('api-env-add-variable'),
                    label: 'Add variable',
                    onPressed: () => _addVariable(globals: _globalsDraft),
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('api-env-save'),
                    label: 'Save',
                    kind: HtkButtonKind.signal,
                    onPressed: () => unawaited(_save()),
                  ),
                  if (!_globalsDraft) ...[
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-env-delete'),
                      label: 'Delete',
                      onPressed: () {
                        final selected = _selected;
                        if (selected == null) return;
                        _askDelete(
                          'the "${selected.name}" environment',
                          () => unawaited(_deleteEnvironment(selected)),
                        );
                      },
                    ),
                  ],
                  const Spacer(),
                  if (!_globalsDraft)
                    HtkButton(
                      key: const ValueKey('api-env-export'),
                      label: 'Export',
                      onPressed: _selected == null
                          ? null
                          : () => unawaited(_export()),
                    ),
                ],
              ),
              const SizedBox(height: HtkSpace.x2),
              Text(
                'Postman environment (paste JSON or a path)',
                style: HtkType.label.copyWith(color: c.textSecondary),
              ),
              const SizedBox(height: 4),
              Row(
                children: [
                  Expanded(
                    child: _field(
                      key: const ValueKey('api-env-import-source'),
                      controller: _importSource,
                      placeholder: '{"name": "Local", "values": […] }',
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('api-env-import'),
                    label: _importBusy ? 'Importing…' : 'Import',
                    onPressed: _importBusy ? null : () => unawaited(_import()),
                  ),
                ],
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _variableRow(
    HtkPalette c,
    ApiVariable variable,
    int index,
    bool globals,
  ) {
    final controllers = _variableControllers[variable.id]!;
    final masked = variable.secret && controllers.value.text.isEmpty;
    return Container(
      key: ValueKey('api-env-variable-${variable.id}'),
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        children: [
          HtkToggle(
            key: ValueKey('api-env-enabled-${variable.id}'),
            value: variable.enabled,
            semanticLabel: variable.enabled
                ? 'Disable variable'
                : 'Enable variable',
            onChanged: (value) =>
                _updateVariable(index, enabled: value, globals: globals),
          ),
          SizedBox(
            width: 140,
            child: HtkTextField(
              key: ValueKey('api-env-key-$index'),
              controller: controllers.name,
              placeholder: 'key',
              onChanged: (value) =>
                  _updateVariable(index, key: value, globals: globals),
            ),
          ),
          const SizedBox(width: 4),
          Expanded(
            child: HtkTextField(
              key: ValueKey('api-env-value-$index'),
              controller: controllers.value,
              placeholder: masked ? apiSecretMask : 'value',
              onChanged: (value) =>
                  _updateVariable(index, value: value, globals: globals),
            ),
          ),
          const SizedBox(width: 4),
          GestureDetector(
            key: ValueKey('api-env-secret-$index'),
            behavior: HitTestBehavior.opaque,
            onTap: () {
              _updateVariable(
                index,
                secret: !variable.secret,
                globals: globals,
              );
              _syncControllers(
                globals ? _draftGlobals.variables : _draftVariables,
              );
            },
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
              decoration: BoxDecoration(
                color: variable.secret
                    ? c.warn.withValues(alpha: 0.15)
                    : const Color(0x00000000),
                border: Border.all(
                  color: variable.secret ? c.warn : c.hairline,
                ),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Text(
                variable.secret ? 'secret' : 'plain',
                style: HtkType.pill.copyWith(
                  color: variable.secret ? c.warn : c.textTertiary,
                  fontSize: 9,
                ),
              ),
            ),
          ),
          GestureDetector(
            key: ValueKey('api-env-remove-$index'),
            behavior: HitTestBehavior.opaque,
            onTap: () => _removeVariable(index, globals: globals),
            child: Padding(
              padding: const EdgeInsets.all(HtkSpace.x1),
              child: HtkGlyph(HtkIcon.close, size: 12, color: c.textTertiary),
            ),
          ),
        ],
      ),
    );
  }

  Widget _field({
    required Key key,
    required TextEditingController controller,
    required String placeholder,
  }) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: 30,
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x1),
      child: HtkTextField(
        key: key,
        controller: controller,
        placeholder: placeholder,
        minHeight: 26,
        padding: EdgeInsets.zero,
      ),
    );
  }
}

class _VariableControllers {
  _VariableControllers(String key, String value)
    : name = TextEditingController(text: key),
      value = TextEditingController(text: value.isEmpty ? '' : value);

  final TextEditingController name;
  final TextEditingController value;

  void dispose() {
    name.dispose();
    value.dispose();
  }
}

/// Compact 22 px red action used for environment/globals deletion.
class _EnvIconButton extends StatefulWidget {
  const _EnvIconButton({
    super.key,
    required this.tooltip,
    required this.onTap,
    this.color,
  });

  final String tooltip;
  final VoidCallback? onTap;
  final Color? color;

  @override
  State<_EnvIconButton> createState() => _EnvIconButtonState();
}

class _EnvIconButtonState extends State<_EnvIconButton> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Semantics(
      button: true,
      label: widget.tooltip,
      enabled: widget.onTap != null,
      child: HtkTooltip(
        message: widget.tooltip,
        child: MouseRegion(
          cursor: widget.onTap == null
              ? SystemMouseCursors.basic
              : SystemMouseCursors.click,
          onEnter: (_) => setState(() => _hovered = true),
          onExit: (_) => setState(() => _hovered = false),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.onTap,
            child: Container(
              width: 22,
              height: 22,
              decoration: BoxDecoration(
                color: _hovered && widget.onTap != null
                    ? c.raised
                    : const Color(0x00000000),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Center(
                child: HtkGlyph(
                  HtkIcon.trash,
                  size: 13,
                  color: widget.onTap == null
                      ? c.textTertiary.withValues(alpha: 0.5)
                      : widget.color ?? c.danger,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
