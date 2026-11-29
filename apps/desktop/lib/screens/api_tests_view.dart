/// Declarative assertion editor and result list for the API testing client.
///
/// Standalone and controlled: the host owns the assertion list and passes the
/// results from a completed run. Design-system primitives only — no Material,
/// no page imports and no new packages.
library;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../design/tooltip.dart';
import '../src/api/api_models.dart';
import '../src/api/api_runner.dart';
import '../src/api/assertions.dart';

/// Editable list of [ApiAssertion]s with pass/fail results.
class ApiTestsView extends StatelessWidget {
  const ApiTestsView({
    super.key,
    required this.assertions,
    required this.onChanged,
    this.results,
    this.enabled = true,
    this.extractions = const [],
    this.onExtractionsChanged,
    this.extractionResults,
  });

  final List<ApiAssertion> assertions;
  final ValueChanged<List<ApiAssertion>> onChanged;

  /// Latest run results, matched to assertions by [ApiTestResult.assertionId].
  final List<ApiTestResult>? results;

  /// False while a request is running or when the host is busy: every editor
  /// and action is read-only/disabled.
  final bool enabled;

  /// Chained-variable rules shown below the assertions.
  final List<ApiExtraction> extractions;

  /// Null hides the Extract section (older hosts/tests).
  final ValueChanged<List<ApiExtraction>>? onExtractionsChanged;

  /// Latest extraction results for the selected request's last send.
  final List<ApiExtractionResult>? extractionResults;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final results = this.results;
    final passed = results?.where((result) => result.passed).length ?? 0;
    final failed = results?.where((result) => result.failed).length ?? 0;
    final hasResults = results != null && results.isNotEmpty;
    final resultById = {
      for (final result in results ?? const <ApiTestResult>[])
        if (result.assertionId.isNotEmpty) result.assertionId: result,
    };
    final extractionErrors = apiExtractionErrors(extractions);
    final extractionResultByName = {
      for (final result in extractionResults ?? const <ApiExtractionResult>[])
        result.name: result,
    };
    final onExtractionsChanged = this.onExtractionsChanged;
    final extractPassed =
        extractionResults?.where((result) => !result.failed).length ?? 0;
    final extractFailed =
        extractionResults?.where((result) => result.failed).length ?? 0;
    final hasExtractResults =
        extractionResults != null && extractionResults!.isNotEmpty;

    return Container(
      key: const ValueKey('api-tests-view'),
      color: c.canvas,
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(HtkSpace.x3),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Wrap(
                    spacing: HtkSpace.x2,
                    runSpacing: HtkSpace.x1,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      HtkLabel('Assertions', color: c.textSecondary),
                      _SummaryChip(
                        passed: passed,
                        failed: failed,
                        hasResults: hasResults,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('api-tests-add'),
                  label: 'Add assertion',
                  kind: HtkButtonKind.outline,
                  tooltip: enabled
                      ? 'Add a declarative response check'
                      : 'Tests are read-only while a request is in flight',
                  onPressed: enabled ? () => _add() : null,
                ),
              ],
            ),
            const SizedBox(height: HtkSpace.x2),
            if (assertions.isEmpty)
              _EmptyTests(enabled: enabled, onAdd: () => _add())
            else
              for (var index = 0; index < assertions.length; index++) ...[
                if (index > 0) const SizedBox(height: HtkSpace.x2),
                _AssertionRow(
                  key: ValueKey(assertions[index].id),
                  index: index,
                  assertion: assertions[index],
                  result: assertions[index].enabled
                      ? resultById[assertions[index].id]
                      : null,
                  enabled: enabled,
                  onChanged: (next) {
                    final copy = [...assertions];
                    copy[index] = next;
                    onChanged(copy);
                  },
                  onRemove: () {
                    final copy = [...assertions]..removeAt(index);
                    onChanged(copy);
                  },
                ),
              ],
            if (onExtractionsChanged != null) ...[
              const SizedBox(height: HtkSpace.x5),
              const Hairline(),
              const SizedBox(height: HtkSpace.x3),
              Row(
                children: [
                  Expanded(
                    child: Wrap(
                      spacing: HtkSpace.x2,
                      runSpacing: HtkSpace.x1,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        HtkLabel('Extract', color: c.textSecondary),
                        _SummaryChip(
                          passed: extractPassed,
                          failed: extractFailed,
                          hasResults: hasExtractResults,
                          keyValue: 'api-extract-summary',
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  HtkButton(
                    key: const ValueKey('api-extract-add'),
                    label: 'Add extraction',
                    kind: HtkButtonKind.outline,
                    tooltip: enabled
                        ? 'Read a value from the response for later requests'
                        : 'Extractions are read-only while a request is in flight',
                    onPressed: enabled
                        ? () => onExtractionsChanged([
                            ...extractions,
                            ApiExtraction(),
                          ])
                        : null,
                  ),
                ],
              ),
              const SizedBox(height: HtkSpace.x1),
              Text(
                'After a successful send each value becomes {{name}} for '
                'later requests in the same runner iteration. Values are never '
                'written back to the collection.',
                style: HtkType.body.copyWith(
                  color: c.textTertiary,
                  fontSize: 11,
                ),
              ),
              const SizedBox(height: HtkSpace.x2),
              if (extractions.isEmpty)
                _EmptyExtract(
                  enabled: enabled,
                  onAdd: () => onExtractionsChanged([ApiExtraction()]),
                )
              else
                for (var index = 0; index < extractions.length; index++) ...[
                  if (index > 0) const SizedBox(height: HtkSpace.x2),
                  _ExtractionRow(
                    key: ValueKey('api-extract-row-${extractions[index].id}'),
                    index: index,
                    extraction: extractions[index],
                    error: extractionErrors[index],
                    result:
                        extractionResultByName[extractions[index].trimmedName],
                    enabled: enabled,
                    canMoveUp: index > 0,
                    canMoveDown: index < extractions.length - 1,
                    onChanged: (next) {
                      final copy = [...extractions];
                      copy[index] = next;
                      onExtractionsChanged(copy);
                    },
                    onRemove: () {
                      final copy = [...extractions]..removeAt(index);
                      onExtractionsChanged(copy);
                    },
                    onMoveUp: index == 0
                        ? null
                        : () {
                            final copy = [...extractions];
                            final row = copy.removeAt(index);
                            copy.insert(index - 1, row);
                            onExtractionsChanged(copy);
                          },
                    onMoveDown: index >= extractions.length - 1
                        ? null
                        : () {
                            final copy = [...extractions];
                            final row = copy.removeAt(index);
                            copy.insert(index + 1, row);
                            onExtractionsChanged(copy);
                          },
                  ),
                ],
            ],
          ],
        ),
      ),
    );
  }

  void _add() {
    if (!enabled) return;
    onChanged([...assertions, ApiAssertion()]);
  }
}

class _SummaryChip extends StatelessWidget {
  const _SummaryChip({
    required this.passed,
    required this.failed,
    required this.hasResults,
    this.keyValue = 'api-tests-summary',
  });

  final int passed;
  final int failed;
  final bool hasResults;
  final String keyValue;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = !hasResults
        ? c.textTertiary
        : failed > 0
        ? c.danger
        : c.signal;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
      decoration: BoxDecoration(
        color: color.withValues(alpha: hasResults ? 0.10 : 0),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(
          color: hasResults ? color.withValues(alpha: 0.28) : c.hairline,
        ),
      ),
      child: Text(
        '$passed passed / $failed failed',
        key: ValueKey(keyValue),
        style: HtkType.numeric.copyWith(color: color),
      ),
    );
  }
}

class _EmptyTests extends StatelessWidget {
  const _EmptyTests({required this.enabled, required this.onAdd});

  final bool enabled;
  final VoidCallback onAdd;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      key: const ValueKey('api-tests-empty'),
      padding: const EdgeInsets.all(HtkSpace.x5),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: c.hairline),
      ),
      child: Column(
        children: [
          Text(
            'No assertions yet',
            key: const ValueKey('api-tests-empty-title'),
            style: HtkType.title.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: HtkSpace.x1),
          Text(
            'Add status, response-time, header, body or content-type checks. '
            'They run after each send and never change the request.',
            textAlign: TextAlign.center,
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
          const SizedBox(height: HtkSpace.x3),
          HtkButton(
            key: const ValueKey('api-tests-empty-add'),
            label: 'Add assertion',
            icon: HtkIcon.send,
            kind: HtkButtonKind.signal,
            tooltip: 'Add a declarative response check',
            onPressed: enabled ? onAdd : null,
          ),
        ],
      ),
    );
  }
}

class _EmptyExtract extends StatelessWidget {
  const _EmptyExtract({required this.enabled, required this.onAdd});

  final bool enabled;
  final VoidCallback onAdd;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      key: const ValueKey('api-extract-empty'),
      padding: const EdgeInsets.all(HtkSpace.x4),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: c.hairline),
      ),
      child: Column(
        children: [
          Text(
            'No extracted variables',
            key: const ValueKey('api-extract-empty-title'),
            style: HtkType.title.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: HtkSpace.x1),
          Text(
            'Read an ID from one response and use {{id}} in the next request. '
            'Values live only for the current runner iteration.',
            textAlign: TextAlign.center,
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
          const SizedBox(height: HtkSpace.x3),
          HtkButton(
            key: const ValueKey('api-extract-empty-add'),
            label: 'Add extraction',
            icon: HtkIcon.chevronRight,
            kind: HtkButtonKind.signal,
            onPressed: enabled ? onAdd : null,
          ),
        ],
      ),
    );
  }
}

class _ExtractionRow extends StatefulWidget {
  const _ExtractionRow({
    super.key,
    required this.index,
    required this.extraction,
    required this.error,
    required this.result,
    required this.enabled,
    required this.canMoveUp,
    required this.canMoveDown,
    required this.onChanged,
    required this.onRemove,
    required this.onMoveUp,
    required this.onMoveDown,
  });

  final int index;
  final ApiExtraction extraction;
  final String? error;
  final ApiExtractionResult? result;
  final bool enabled;
  final bool canMoveUp;
  final bool canMoveDown;
  final ValueChanged<ApiExtraction> onChanged;
  final VoidCallback onRemove;
  final VoidCallback? onMoveUp;
  final VoidCallback? onMoveDown;

  @override
  State<_ExtractionRow> createState() => _ExtractionRowState();
}

class _ExtractionRowState extends State<_ExtractionRow> {
  late final TextEditingController _name = TextEditingController(
    text: widget.extraction.name,
  );
  late final TextEditingController _path = TextEditingController(
    text: widget.extraction.path,
  );

  @override
  void didUpdateWidget(_ExtractionRow oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_name.text != widget.extraction.name) {
      _name.text = widget.extraction.name;
    }
    if (_path.text != widget.extraction.path) {
      _path.text = widget.extraction.path;
    }
  }

  @override
  void dispose() {
    _name.dispose();
    _path.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final extraction = widget.extraction;
    final result = widget.result;
    final border = widget.error != null
        ? c.danger.withValues(alpha: 0.48)
        : result == null
        ? c.hairline
        : result.failed
        ? c.danger.withValues(alpha: 0.42)
        : c.signal.withValues(alpha: 0.36);
    final pathVisible = extraction.source != ApiExtractionSource.status;
    return Container(
      key: ValueKey('api-extract-row-${widget.index}'),
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Text(
                'EXTRACT ${widget.index + 1}',
                style: HtkType.pill.copyWith(color: c.textTertiary),
              ),
              const Spacer(),
              _ExtractAction(
                key: ValueKey('api-extract-up-${widget.index}'),
                icon: HtkIcon.chevronRight,
                rotate: -1.5707963267948966,
                tooltip: 'Move up',
                onTap: widget.enabled ? widget.onMoveUp : null,
              ),
              _ExtractAction(
                key: ValueKey('api-extract-down-${widget.index}'),
                icon: HtkIcon.chevronRight,
                rotate: 1.5707963267948966,
                tooltip: 'Move down',
                onTap: widget.enabled ? widget.onMoveDown : null,
              ),
              _IconAction(
                key: ValueKey('api-extract-remove-${widget.index}'),
                icon: HtkIcon.close,
                tooltip: 'Remove extraction',
                onTap: widget.enabled ? widget.onRemove : null,
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          Wrap(
            spacing: HtkSpace.x2,
            runSpacing: HtkSpace.x1,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              _LabeledField(
                fieldKey: ValueKey('api-extract-name-${widget.index}'),
                label: 'Name',
                width: 180,
                placeholder: 'token',
                controller: _name,
                readOnly: !widget.enabled,
                onChanged: (value) =>
                    widget.onChanged(extraction.copy(name: value)),
              ),
              _SelectField<ApiExtractionSource>(
                key: ValueKey('api-extract-source-${widget.index}'),
                label: 'From',
                width: 142,
                value: extraction.source,
                options: ApiExtractionSource.values,
                optionLabel: (value) => value.label,
                optionKey: (value) => value.name,
                optionKeyPrefix: 'api-extract-option-${widget.index}',
                enabled: widget.enabled,
                tooltip: 'Choose where the value comes from',
                onChanged: (value) => widget.onChanged(
                  extraction.copy(
                    source: value,
                    path: value == ApiExtractionSource.status
                        ? ''
                        : extraction.path,
                  ),
                ),
              ),
              if (pathVisible)
                _LabeledField(
                  fieldKey: ValueKey('api-extract-path-${widget.index}'),
                  label: extraction.source == ApiExtractionSource.header
                      ? 'Header'
                      : 'JSON path',
                  width: 210,
                  placeholder: extraction.source == ApiExtractionSource.header
                      ? 'X-Request-Id'
                      : r'$.id',
                  controller: _path,
                  readOnly: !widget.enabled,
                  onChanged: (value) =>
                      widget.onChanged(extraction.copy(path: value)),
                ),
            ],
          ),
          if (widget.error != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              widget.error!,
              key: ValueKey('api-extract-error-${widget.index}'),
              style: HtkType.body.copyWith(color: c.danger, fontSize: 11),
            ),
          ],
          if (result != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _ResultTag(passed: !result.failed),
                const SizedBox(width: HtkSpace.x1),
                Expanded(
                  child: Text(
                    result.found && result.error.isEmpty
                        ? '{{${result.name}}} = ${result.value}'
                        : result.error,
                    key: ValueKey('api-extract-result-${widget.index}'),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(
                      color: result.failed ? c.danger : c.textSecondary,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _ExtractAction extends StatefulWidget {
  const _ExtractAction({
    super.key,
    required this.icon,
    required this.rotate,
    required this.tooltip,
    required this.onTap,
  });

  final HtkIcon icon;
  final double rotate;
  final String tooltip;
  final VoidCallback? onTap;

  @override
  State<_ExtractAction> createState() => _ExtractActionState();
}

class _ExtractActionState extends State<_ExtractAction> {
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onTap != null;
    final button = GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: widget.onTap,
      child: SizedBox(
        width: 24,
        height: 24,
        child: Center(
          child: Transform.rotate(
            angle: widget.rotate,
            child: HtkGlyph(
              widget.icon,
              size: 11,
              color: enabled ? c.textSecondary : c.textTertiary,
            ),
          ),
        ),
      ),
    );
    return Semantics(
      label: widget.tooltip,
      button: true,
      enabled: enabled,
      child: Focus(
        canRequestFocus: enabled,
        skipTraversal: !enabled,
        onFocusChange: (value) => setState(() => _focused = value),
        onKeyEvent: (node, event) => htkActivateOnKey(event, widget.onTap),
        child: HtkFocusRing(visible: _focused, child: button),
      ),
    );
  }
}

class _AssertionRow extends StatefulWidget {
  const _AssertionRow({
    super.key,
    required this.index,
    required this.assertion,
    required this.result,
    required this.enabled,
    required this.onChanged,
    required this.onRemove,
  });

  final int index;
  final ApiAssertion assertion;
  final ApiTestResult? result;
  final bool enabled;
  final ValueChanged<ApiAssertion> onChanged;
  final VoidCallback onRemove;

  @override
  State<_AssertionRow> createState() => _AssertionRowState();
}

class _AssertionRowState extends State<_AssertionRow> {
  late final TextEditingController _name = TextEditingController(
    text: widget.assertion.name,
  );
  late final TextEditingController _target = TextEditingController(
    text: widget.assertion.target,
  );
  late final TextEditingController _expected = TextEditingController(
    text: widget.assertion.expected,
  );

  @override
  void didUpdateWidget(_AssertionRow oldWidget) {
    super.didUpdateWidget(oldWidget);
    _sync(_name, widget.assertion.name);
    _sync(_target, widget.assertion.target);
    _sync(_expected, widget.assertion.expected);
  }

  static void _sync(TextEditingController controller, String value) {
    if (controller.text != value) controller.text = value;
  }

  @override
  void dispose() {
    _name.dispose();
    _target.dispose();
    _expected.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final assertion = widget.assertion;
    final result = widget.result;
    final border = result == null
        ? c.hairline
        : result.passed
        ? c.signal.withValues(alpha: 0.38)
        : c.danger.withValues(alpha: 0.48);
    final targetLabel = _targetLabel(assertion);
    final expectedLabel = _expectedLabel(assertion);

    return Container(
      key: ValueKey('api-tests-row-${widget.index}'),
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              HtkToggle(
                key: ValueKey('api-tests-enabled-${widget.index}'),
                value: assertion.enabled,
                onChanged: widget.enabled
                    ? (value) =>
                          widget.onChanged(assertion.copy(enabled: value))
                    : null,
                semanticLabel: 'Enable ${assertion.displayName}',
                tooltip: 'Include this assertion in the next run',
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: HtkTextField(
                  key: ValueKey('api-tests-name-${widget.index}'),
                  controller: _name,
                  placeholder: describeApiAssertion(assertion),
                  readOnly: !widget.enabled,
                  style: HtkType.bodyMedium,
                  onChanged: (value) =>
                      widget.onChanged(assertion.copy(name: value)),
                ),
              ),
              const SizedBox(width: HtkSpace.x1),
              _IconAction(
                key: ValueKey('api-tests-remove-${widget.index}'),
                icon: HtkIcon.close,
                tooltip: 'Remove assertion',
                onTap: widget.enabled ? widget.onRemove : null,
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          Wrap(
            spacing: HtkSpace.x2,
            runSpacing: HtkSpace.x1,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              _SelectField<ApiAssertionType>(
                key: ValueKey('api-tests-type-${widget.index}'),
                label: 'Type',
                width: 138,
                value: assertion.type,
                options: ApiAssertionType.values,
                optionLabel: (value) => value.label,
                optionKey: (value) => value.name,
                optionKeyPrefix: 'api-tests-option-${widget.index}',
                enabled: widget.enabled,
                tooltip: 'Choose what the assertion inspects',
                onChanged: (value) => _changeType(value),
              ),
              _SelectField<ApiAssertionOperator>(
                key: ValueKey('api-tests-operator-${widget.index}'),
                label: 'Check',
                width: 176,
                value: assertion.operator,
                options: assertion.type.operators,
                optionLabel: (value) => value.label,
                optionKey: (value) => value.name,
                optionKeyPrefix: 'api-tests-option-${widget.index}',
                enabled: widget.enabled,
                tooltip: 'Choose how the actual value is compared',
                onChanged: (value) => _changeOperator(value),
              ),
              if (targetLabel != null)
                _LabeledField(
                  fieldKey: ValueKey('api-tests-target-${widget.index}'),
                  label: targetLabel,
                  width: targetLabel == 'JSON path' ? 200 : 168,
                  placeholder: _targetPlaceholder(assertion),
                  controller: _target,
                  readOnly: !widget.enabled,
                  onChanged: (value) =>
                      widget.onChanged(assertion.copy(target: value)),
                ),
              if (expectedLabel != null)
                _LabeledField(
                  fieldKey: ValueKey('api-tests-expected-${widget.index}'),
                  label: expectedLabel,
                  width:
                      assertion.type == ApiAssertionType.body &&
                          assertion.operator == ApiAssertionOperator.equalsJson
                      ? 240
                      : 170,
                  placeholder: _expectedPlaceholder(assertion),
                  controller: _expected,
                  readOnly: !widget.enabled,
                  onChanged: (value) =>
                      widget.onChanged(assertion.copy(expected: value)),
                ),
            ],
          ),
          if (result != null) ...[
            const SizedBox(height: HtkSpace.x2),
            _ResultLine(result: result, index: widget.index),
          ],
        ],
      ),
    );
  }

  void _changeType(ApiAssertionType type) {
    final operator = type.operators.first;
    final target = _targetLabelFor(type, operator) == null
        ? ''
        : widget.assertion.target;
    final expected = _expectedLabelFor(type, operator) == null
        ? ''
        : widget.assertion.expected;
    widget.onChanged(
      widget.assertion.copy(
        type: type,
        operator: operator,
        target: target,
        expected: expected,
      ),
    );
  }

  void _changeOperator(ApiAssertionOperator operator) {
    widget.onChanged(widget.assertion.copy(operator: operator));
  }

  static String? _targetLabel(ApiAssertion assertion) =>
      _targetLabelFor(assertion.type, assertion.operator);

  static String? _targetLabelFor(
    ApiAssertionType type,
    ApiAssertionOperator operator,
  ) => switch (type) {
    ApiAssertionType.status =>
      operator == ApiAssertionOperator.inRange ? 'Range / class' : null,
    ApiAssertionType.header => 'Header name',
    ApiAssertionType.body => switch (operator) {
      ApiAssertionOperator.jsonPathExists ||
      ApiAssertionOperator.jsonPathEquals ||
      ApiAssertionOperator.jsonPathContains => 'JSON path',
      _ => null,
    },
    _ => null,
  };

  static String? _expectedLabel(ApiAssertion assertion) =>
      _expectedLabelFor(assertion.type, assertion.operator);

  static String? _expectedLabelFor(
    ApiAssertionType type,
    ApiAssertionOperator operator,
  ) => switch (type) {
    ApiAssertionType.status => switch (operator) {
      ApiAssertionOperator.equals => 'Status code',
      ApiAssertionOperator.oneOf => 'Codes',
      _ => null,
    },
    ApiAssertionType.duration => 'Milliseconds',
    ApiAssertionType.header =>
      operator == ApiAssertionOperator.exists ? null : 'Value',
    ApiAssertionType.body => switch (operator) {
      ApiAssertionOperator.contains => 'Text',
      ApiAssertionOperator.equalsJson => 'Expected JSON',
      ApiAssertionOperator.jsonPathEquals ||
      ApiAssertionOperator.jsonPathContains => 'Value',
      _ => null,
    },
    ApiAssertionType.contentType => 'Substring',
  };

  static String _targetPlaceholder(ApiAssertion assertion) =>
      switch (assertion.type) {
        ApiAssertionType.status => '2xx or 200-299',
        ApiAssertionType.header => 'Content-Type',
        _ => r'$.items[0].id',
      };

  static String _expectedPlaceholder(ApiAssertion assertion) =>
      switch (assertion.type) {
        ApiAssertionType.status =>
          assertion.operator == ApiAssertionOperator.oneOf
              ? '200, 201, 204'
              : '200',
        ApiAssertionType.duration => '500',
        ApiAssertionType.header => 'application/json',
        ApiAssertionType.body => switch (assertion.operator) {
          ApiAssertionOperator.contains => 'success',
          ApiAssertionOperator.equalsJson => '{"ok":true}',
          _ => '1 or "value"',
        },
        ApiAssertionType.contentType => 'application/json',
      };
}

class _ResultLine extends StatelessWidget {
  const _ResultLine({required this.result, required this.index});

  final ApiTestResult result;
  final int index;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = result.passed ? c.signal : c.danger;
    final description = result.description.trim().isEmpty
        ? result.name
        : result.description;
    final hasDetail = result.expected.isNotEmpty || result.actual.isNotEmpty;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _ResultTag(passed: result.passed),
        const SizedBox(width: HtkSpace.x2),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                description,
                key: ValueKey('api-tests-result-$index'),
                style: HtkType.bodyMedium.copyWith(
                  color: result.passed ? c.textPrimary : color,
                ),
              ),
              if (hasDetail) ...[
                const SizedBox(height: 1),
                Text(
                  'expected ${result.expected.isEmpty ? '—' : result.expected}'
                  ' · actual ${result.actual.isEmpty ? '—' : result.actual}',
                  key: ValueKey('api-tests-detail-$index'),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }
}

class _ResultTag extends StatelessWidget {
  const _ResultTag({required this.passed});

  final bool passed;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = passed ? c.signal : c.danger;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.28)),
      ),
      child: Text(
        passed ? 'PASS' : 'FAIL',
        key: ValueKey('api-tests-${passed ? 'pass' : 'fail'}'),
        style: HtkType.pill.copyWith(color: color),
      ),
    );
  }
}

class _LabeledField extends StatelessWidget {
  const _LabeledField({
    this.fieldKey,
    required this.label,
    required this.width,
    required this.placeholder,
    required this.controller,
    required this.readOnly,
    required this.onChanged,
  });

  final Key? fieldKey;
  final String label;
  final double width;
  final String placeholder;
  final TextEditingController controller;
  final bool readOnly;
  final ValueChanged<String> onChanged;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      width: width,
      height: 28,
      padding: const EdgeInsets.fromLTRB(7, 0, 3, 0),
      decoration: BoxDecoration(
        color: c.canvas,
        borderRadius: const BorderRadius.all(HtkRadius.control),
        border: Border.all(color: c.hairline),
      ),
      child: Row(
        children: [
          Text(
            label.toUpperCase(),
            style: HtkType.pill.copyWith(color: c.textTertiary),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: HtkTextField(
              key: fieldKey,
              controller: controller,
              placeholder: placeholder,
              readOnly: readOnly,
              minHeight: 26,
              padding: const EdgeInsets.symmetric(vertical: 2),
              onChanged: onChanged,
            ),
          ),
        ],
      ),
    );
  }
}

class _SelectField<T> extends StatefulWidget {
  const _SelectField({
    super.key,
    required this.label,
    required this.width,
    required this.value,
    required this.options,
    required this.optionLabel,
    required this.optionKey,
    required this.optionKeyPrefix,
    required this.enabled,
    required this.onChanged,
    this.tooltip,
  });

  final String label;
  final double width;
  final T value;
  final List<T> options;
  final String Function(T value) optionLabel;
  final String Function(T value) optionKey;
  final String optionKeyPrefix;
  final bool enabled;
  final ValueChanged<T> onChanged;
  final String? tooltip;

  @override
  State<_SelectField<T>> createState() => _SelectFieldState<T>();
}

class _SelectFieldState<T> extends State<_SelectField<T>> {
  bool _open = false;
  bool _focused = false;

  void _toggle() {
    if (!widget.enabled) return;
    setState(() => _open = !_open);
  }

  void _select(T value) {
    if (!widget.enabled) return;
    setState(() => _open = false);
    if (value != widget.value) widget.onChanged(value);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final trigger = MouseRegion(
      cursor: widget.enabled
          ? SystemMouseCursors.click
          : SystemMouseCursors.basic,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: _toggle,
        child: Container(
          width: widget.width,
          height: 28,
          padding: const EdgeInsets.symmetric(horizontal: 7),
          decoration: BoxDecoration(
            color: c.canvas,
            borderRadius: const BorderRadius.all(HtkRadius.control),
            border: Border.all(color: _open ? c.borderStrong : c.hairline),
          ),
          child: Row(
            children: [
              Text(
                widget.label.toUpperCase(),
                style: HtkType.pill.copyWith(color: c.textTertiary),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  widget.optionLabel(widget.value),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.bodyMedium.copyWith(
                    color: widget.enabled ? c.textPrimary : c.textTertiary,
                  ),
                ),
              ),
              Text(
                '▾',
                style: HtkType.dataStyle.copyWith(color: c.textTertiary),
              ),
            ],
          ),
        ),
      ),
    );
    final focusable = Focus(
      canRequestFocus: widget.enabled,
      skipTraversal: !widget.enabled,
      onFocusChange: (value) => setState(() => _focused = value),
      onKeyEvent: (node, event) {
        if (event is KeyDownEvent &&
            event.logicalKey == LogicalKeyboardKey.escape &&
            _open) {
          setState(() => _open = false);
          return KeyEventResult.handled;
        }
        return htkActivateOnKey(event, widget.enabled ? _toggle : null);
      },
      child: HtkFocusRing(visible: _focused, child: trigger),
    );
    final field = Semantics(
      label: '${widget.label}: ${widget.optionLabel(widget.value)}',
      button: true,
      enabled: widget.enabled,
      child: focusable,
    );
    final control = widget.tooltip == null
        ? field
        : HtkTooltip(message: widget.tooltip!, focused: _focused, child: field);

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        control,
        if (_open) ...[
          const SizedBox(height: 2),
          Container(
            width: widget.width,
            padding: const EdgeInsets.all(2),
            decoration: BoxDecoration(
              color: c.overlay,
              borderRadius: const BorderRadius.all(HtkRadius.control),
              border: Border.all(color: c.borderStrong),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                for (final option in widget.options)
                  _MenuOption(
                    key: ValueKey(
                      '${widget.optionKeyPrefix}-'
                      '${widget.optionKey(option)}',
                    ),
                    label: widget.optionLabel(option),
                    selected: option == widget.value,
                    onTap: () => _select(option),
                  ),
              ],
            ),
          ),
        ],
      ],
    );
  }
}

class _MenuOption extends StatefulWidget {
  const _MenuOption({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  State<_MenuOption> createState() => _MenuOptionState();
}

class _MenuOptionState extends State<_MenuOption> {
  bool _hovered = false;
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final row = MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        child: Container(
          height: 26,
          padding: const EdgeInsets.symmetric(horizontal: 6),
          alignment: Alignment.centerLeft,
          decoration: BoxDecoration(
            color: widget.selected
                ? c.signalDim
                : _hovered
                ? c.raised
                : const Color(0x00000000),
            borderRadius: const BorderRadius.all(HtkRadius.pill),
          ),
          child: Text(
            widget.label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: HtkType.body.copyWith(
              color: widget.selected ? c.signal : c.textPrimary,
            ),
          ),
        ),
      ),
    );
    return Focus(
      onFocusChange: (value) => setState(() => _focused = value),
      onKeyEvent: (node, event) => htkActivateOnKey(event, widget.onTap),
      child: HtkFocusRing(visible: _focused, child: row),
    );
  }
}

class _IconAction extends StatefulWidget {
  const _IconAction({
    super.key,
    required this.icon,
    required this.tooltip,
    required this.onTap,
  });

  final HtkIcon icon;
  final String tooltip;
  final VoidCallback? onTap;

  @override
  State<_IconAction> createState() => _IconActionState();
}

class _IconActionState extends State<_IconAction> {
  bool _hovered = false;
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onTap != null;
    final button = MouseRegion(
      cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        child: Container(
          width: 28,
          height: 28,
          decoration: BoxDecoration(
            color: _hovered && enabled ? c.raised : const Color(0x00000000),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Center(
            child: HtkGlyph(
              widget.icon,
              size: 12,
              color: enabled ? c.textSecondary : c.textTertiary,
            ),
          ),
        ),
      ),
    );
    final focusable = Focus(
      canRequestFocus: enabled,
      skipTraversal: !enabled,
      onFocusChange: (value) => setState(() => _focused = value),
      onKeyEvent: (node, event) => htkActivateOnKey(event, widget.onTap),
      child: HtkFocusRing(visible: _focused, child: button),
    );
    return Semantics(
      label: widget.tooltip,
      button: true,
      enabled: enabled,
      child: HtkTooltip(
        message: widget.tooltip,
        focused: _focused,
        child: focusable,
      ),
    );
  }
}
