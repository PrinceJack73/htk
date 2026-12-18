/// GraphQL request workspace: operations editor, variables, and a collapsible
/// schema explorer side panel.
///
/// Design-system primitives only: no Material widgets and no new packages.
library;

import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../src/graphql/operations.dart';
import '../src/graphql/query_validation.dart';
import '../src/graphql/schema.dart';
import '../src/graphql/selection.dart';
import 'graphql_schema_explorer.dart';

class GraphqlQueryWorkspace extends StatefulWidget {
  const GraphqlQueryWorkspace({
    super.key,
    required this.queryEditor,
    required this.variablesEditor,
    required this.persistedQueryEditor,
    required this.queryText,
    required this.variablesText,
    required this.persistedQueryId,
    required this.selectedOperation,
    required this.onSelectOperation,
    required this.onReplaceQuery,
    required this.schema,
    required this.schemaLoading,
    required this.schemaError,
    required this.onRefreshSchema,
    this.initialSchemaPanelOpen = true,
  });

  final Widget queryEditor;
  final Widget variablesEditor;
  final Widget? persistedQueryEditor;
  final String queryText;
  final String variablesText;
  final String persistedQueryId;
  final String selectedOperation;
  final ValueChanged<String> onSelectOperation;
  final ValueChanged<String> onReplaceQuery;
  final GraphqlSchema? schema;
  final bool schemaLoading;
  final String? schemaError;
  final VoidCallback onRefreshSchema;
  final bool initialSchemaPanelOpen;

  @override
  State<GraphqlQueryWorkspace> createState() => _GraphqlQueryWorkspaceState();
}

class _GraphqlQueryWorkspaceState extends State<GraphqlQueryWorkspace> {
  late bool _schemaOpen = widget.initialSchemaPanelOpen;
  bool _operationMenuOpen = false;

  bool _invalidJson(String text) {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return false;
    try {
      jsonDecode(trimmed);
      return false;
    } on FormatException {
      return true;
    }
  }

  String _opName(GraphqlOperationInfo op) {
    final Object? name = op.name;
    return name is String ? name : '';
  }

  String _opLabel(GraphqlOperationInfo op) {
    final name = _opName(op);
    final label = op.label.trim();
    if (label.isNotEmpty) return label;
    final type = graphqlOperationTypeName(op.type);
    return name.isEmpty ? '$type (anonymous)' : '$type $name';
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return LayoutBuilder(
      builder: (context, constraints) {
        final width = constraints.maxWidth.isFinite ? constraints.maxWidth : 800.0;
        if (!constraints.hasBoundedHeight) {
          return SizedBox(height: 620, child: _buildLayout(c, width));
        }
        return _buildLayout(c, width);
      },
    );
  }

  Widget _buildLayout(HtkPalette c, double width) {
    final wide = width >= 560;
    final left = _buildLeft(c);
    final explorer = _buildExplorerPanel(c);
    if (wide) {
      final panelWidth = (width * 0.32).clamp(210.0, 250.0);
      return Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(child: left),
          if (_schemaOpen) ...[
            Container(width: 1, color: c.hairline),
            SizedBox(width: panelWidth, child: explorer),
          ],
        ],
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(flex: _schemaOpen ? 5 : 1, child: left),
        if (_schemaOpen) ...[
          const Hairline(),
          Expanded(flex: 4, child: explorer),
        ],
      ],
    );
  }

  Widget _buildLeft(HtkPalette c) {
    final parsed = parseGraphqlOperations(widget.queryText);
    final validation = validateGraphqlQuery(
      query: widget.queryText,
      operationName: widget.selectedOperation.isEmpty
          ? null
          : widget.selectedOperation,
      schema: widget.schema,
    );
    final findings = validation.findings;
    final variablesInvalid = _invalidJson(widget.variablesText);
    final selectedIsMissing =
        widget.selectedOperation.isNotEmpty &&
        !parsed.any((op) => _opName(op) == widget.selectedOperation);

    GraphqlOperationInfo? displayed;
    if (parsed.isNotEmpty) {
      for (final op in parsed) {
        if (widget.selectedOperation.isNotEmpty &&
            _opName(op) == widget.selectedOperation) {
          displayed = op;
          break;
        }
      }
      displayed ??= parsed.firstWhere(
        (op) => _opName(op).isNotEmpty,
        orElse: () => parsed.first,
      );
    }

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x2,
        HtkSpace.x2,
        HtkSpace.x2,
        HtkSpace.x2,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const HtkLabel('OPERATIONS'),
              const Spacer(),
              HtkButton(
                key: const ValueKey('api-graphql-schema-toggle'),
                label: 'Schema',
                icon: HtkIcon.graphql,
                kind: _schemaOpen ? HtkButtonKind.outline : HtkButtonKind.quiet,
                onPressed: () => setState(() => _schemaOpen = !_schemaOpen),
              ),
            ],
          ),
          if (parsed.isNotEmpty && displayed != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Row(
              children: [
                Expanded(
                  child: _OperationPicker(
                    key: const ValueKey('api-graphql-operation-picker'),
                    label: _opLabel(displayed),
                    open: _operationMenuOpen,
                    onTap: () => setState(
                      () => _operationMenuOpen = !_operationMenuOpen,
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                Container(
                  key: const ValueKey('api-graphql-operation-type'),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 6,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: c.signalDim,
                    borderRadius: const BorderRadius.all(HtkRadius.pill),
                    border: Border.all(color: c.signal.withValues(alpha: 0.3)),
                  ),
                  child: Text(
                    graphqlOperationTypeName(displayed.type).toUpperCase(),
                    style: HtkType.pill.copyWith(color: c.signal),
                  ),
                ),
              ],
            ),
            if (_operationMenuOpen)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Container(
                  padding: const EdgeInsets.all(2),
                  decoration: BoxDecoration(
                    color: c.overlay,
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                    border: Border.all(color: c.borderStrong),
                  ),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 150),
                    child: SingleChildScrollView(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          for (var i = 0; i < parsed.length; i++)
                            _OperationOption(
                              key: ValueKey(
                                _opName(parsed[i]).isNotEmpty
                                    ? 'api-graphql-operation-option-'
                                          '${_opName(parsed[i])}'
                                    : 'api-graphql-operation-option-$i',
                              ),
                              label: _opLabel(parsed[i]),
                              selected: identical(parsed[i], displayed),
                              onTap: () {
                                final name = _opName(parsed[i]);
                                setState(() => _operationMenuOpen = false);
                                widget.onSelectOperation(name);
                              },
                            ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            if (selectedIsMissing)
              Padding(
                padding: const EdgeInsets.only(top: HtkSpace.x1),
                child: Text(
                  'Selected operation "${widget.selectedOperation}" is not '
                  'declared in this query.',
                  key: const ValueKey('api-graphql-operation-missing'),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.body.copyWith(color: c.warn, fontSize: 11),
                ),
              )
            else if (parsed.length > 1 && widget.selectedOperation.isEmpty)
              Padding(
                padding: const EdgeInsets.only(top: HtkSpace.x1),
                child: Text(
                  'Multiple operations — choose one to validate and send.',
                  key: const ValueKey('api-graphql-operation-ambiguous'),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.body.copyWith(color: c.warn, fontSize: 11),
                ),
              ),
          ],
          if (findings.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: HtkSpace.x1),
              child: Container(
                key: const ValueKey('api-graphql-query-findings'),
                padding: const EdgeInsets.symmetric(
                  horizontal: HtkSpace.x2,
                  vertical: 4,
                ),
                decoration: BoxDecoration(
                  color: c.raised,
                  borderRadius: const BorderRadius.all(HtkRadius.control),
                  border: Border.all(color: c.hairline),
                ),
                constraints: const BoxConstraints(maxHeight: 58),
                child: SingleChildScrollView(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      for (var i = 0; i < findings.length; i++)
                        Padding(
                          padding: EdgeInsets.only(
                            top: i == 0 ? 0 : 2,
                          ),
                          child: Text(
                            findings[i].message,
                            key: ValueKey('api-graphql-query-finding-$i'),
                            style: HtkType.body.copyWith(
                              color: findings[i].isError ? c.danger : c.warn,
                              fontSize: 11,
                              height: 1.3,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            )
          else if (widget.queryText.trim().isNotEmpty && validation.isValid)
            Padding(
              padding: const EdgeInsets.only(top: HtkSpace.x1),
              child: Text(
                'Query valid',
                key: const ValueKey('api-graphql-query-valid'),
                style: HtkType.body.copyWith(color: c.signal, fontSize: 11),
              ),
            ),
          const SizedBox(height: HtkSpace.x1),
          Expanded(flex: 3, child: _editorFrame(c, widget.queryEditor)),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              const HtkLabel('VARIABLES'),
              const SizedBox(width: HtkSpace.x2),
              if (variablesInvalid)
                Flexible(
                  child: Text(
                    'Invalid JSON — {} will be sent',
                    key: const ValueKey('api-graphql-variables-invalid'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.end,
                    style: HtkType.body.copyWith(color: c.warn, fontSize: 11),
                  ),
                ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          Expanded(flex: 2, child: _editorFrame(c, widget.variablesEditor)),
          if (widget.persistedQueryEditor != null) ...[
            const SizedBox(height: HtkSpace.x2),
            Row(
              children: [
                const Expanded(
                  child: HtkLabel('Persisted query ID (optional)'),
                ),
                if (widget.persistedQueryId.isNotEmpty)
                  Flexible(
                    child: Text(
                      widget.persistedQueryId,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      textAlign: TextAlign.end,
                      style: HtkType.dataStyle.copyWith(
                        color: c.textTertiary,
                        fontSize: 11,
                      ),
                    ),
                  ),
              ],
            ),
            const SizedBox(height: HtkSpace.x1),
            SizedBox(
              height: 40,
              child: _editorFrame(c, widget.persistedQueryEditor!),
            ),
          ],
        ],
      ),
    );
  }

  Widget _editorFrame(HtkPalette c, Widget child) {
    return Container(
      decoration: BoxDecoration(
        color: c.canvas,
        borderRadius: const BorderRadius.all(HtkRadius.control),
        border: Border.all(color: c.hairline),
      ),
      child: child,
    );
  }

  Widget _buildExplorerPanel(HtkPalette c) {
    final schema = widget.schema;
    final error = widget.schemaError?.trim() ?? '';
    final hasError = error.isNotEmpty;
    return Container(
      key: const ValueKey('api-graphql-schema-explorer'),
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x2,
              HtkSpace.x1,
              HtkSpace.x1,
              HtkSpace.x1,
            ),
            child: Row(
              children: [
                const HtkLabel('SCHEMA'),
                const Spacer(),
                _PanelIconButton(
                  key: const ValueKey('api-graphql-schema-refresh'),
                  icon: HtkIcon.replay,
                  label: widget.schemaLoading
                      ? 'Loading schema'
                      : 'Refresh schema',
                  loading: widget.schemaLoading,
                  onTap: widget.schemaLoading ? null : widget.onRefreshSchema,
                ),
                const SizedBox(width: 2),
                _PanelIconButton(
                  key: const ValueKey('api-graphql-schema-close'),
                  icon: HtkIcon.close,
                  label: 'Close schema explorer',
                  onTap: () => setState(() => _schemaOpen = false),
                ),
              ],
            ),
          ),
          const Hairline(),
          if (hasError)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                HtkSpace.x2,
                HtkSpace.x1,
                HtkSpace.x2,
                0,
              ),
              child: Text(
                error,
                key: const ValueKey('api-graphql-schema-error'),
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                style: HtkType.body.copyWith(color: c.danger, fontSize: 11),
              ),
            ),
          if (widget.schemaLoading)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                HtkSpace.x2,
                HtkSpace.x1,
                HtkSpace.x2,
                0,
              ),
              child: Row(
                children: [
                  const HtkSpinner(size: 12),
                  const SizedBox(width: HtkSpace.x2),
                  Expanded(
                    child: Text(
                      'Loading schema…',
                      key: const ValueKey('api-graphql-schema-loading'),
                      style: HtkType.body.copyWith(
                        color: c.textSecondary,
                        fontSize: 11,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          if (schema != null)
            Expanded(
              child: GraphqlSchemaExplorer(
                schema: schema,
                onReplaceQuery: widget.onReplaceQuery,
              ),
            )
          else if (!widget.schemaLoading)
            Expanded(
              child: Center(
                child: Padding(
                  padding: const EdgeInsets.all(HtkSpace.x3),
                  child: Text(
                    'Fetch schema or attach a schema in the Schema tab.',
                    key: const ValueKey('api-graphql-schema-empty'),
                    textAlign: TextAlign.center,
                    style: HtkType.body.copyWith(
                      color: c.textTertiary,
                      fontSize: 12,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _OperationPicker extends StatefulWidget {
  const _OperationPicker({
    super.key,
    required this.label,
    required this.open,
    required this.onTap,
  });

  final String label;
  final bool open;
  final VoidCallback onTap;

  @override
  State<_OperationPicker> createState() => _OperationPickerState();
}

class _OperationPickerState extends State<_OperationPicker> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        child: Container(
          height: HtkSize.hitTarget,
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
          decoration: BoxDecoration(
            color: _hovered ? c.raised : c.canvas,
            borderRadius: const BorderRadius.all(HtkRadius.control),
            border: Border.all(
              color: widget.open ? c.borderStrong : c.hairline,
            ),
          ),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  widget.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.bodyMedium.copyWith(
                    color: c.textPrimary,
                    fontSize: 12,
                  ),
                ),
              ),
              const SizedBox(width: 4),
              Transform.rotate(
                angle: widget.open ? -math.pi / 2 : math.pi / 2,
                child: HtkGlyph(
                  HtkIcon.chevronRight,
                  size: 11,
                  color: c.textTertiary,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _OperationOption extends StatefulWidget {
  const _OperationOption({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  State<_OperationOption> createState() => _OperationOptionState();
}

class _OperationOptionState extends State<_OperationOption> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        child: Container(
          height: 26,
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
          alignment: Alignment.centerLeft,
          decoration: BoxDecoration(
            color: widget.selected
                ? c.signalDim
                : _hovered
                ? c.raised
                : const Color(0x00000000),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Text(
            widget.label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: HtkType.body.copyWith(
              color: widget.selected ? c.signal : c.textPrimary,
              fontSize: 12,
            ),
          ),
        ),
      ),
    );
  }
}

class _PanelIconButton extends StatefulWidget {
  const _PanelIconButton({
    super.key,
    required this.icon,
    required this.label,
    required this.onTap,
    this.loading = false,
  });

  final HtkIcon icon;
  final String label;
  final VoidCallback? onTap;
  final bool loading;

  @override
  State<_PanelIconButton> createState() => _PanelIconButtonState();
}

class _PanelIconButtonState extends State<_PanelIconButton> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onTap != null;
    return Semantics(
      label: widget.label,
      button: true,
      enabled: enabled,
      child: MouseRegion(
        cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
        onEnter: (_) => setState(() => _hovered = true),
        onExit: (_) => setState(() => _hovered = false),
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: widget.onTap,
          child: Container(
            width: HtkSize.hitTarget,
            height: HtkSize.hitTarget,
            decoration: BoxDecoration(
              color: enabled && _hovered ? c.raised : const Color(0x00000000),
              borderRadius: const BorderRadius.all(HtkRadius.control),
            ),
            alignment: Alignment.center,
            child: widget.loading
                ? const HtkSpinner(size: 12)
                : HtkGlyph(
                    widget.icon,
                    size: 14,
                    color: enabled ? c.textSecondary : c.textTertiary,
                  ),
          ),
        ),
      ),
    );
  }
}
