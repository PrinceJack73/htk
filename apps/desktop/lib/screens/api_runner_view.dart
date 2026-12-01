/// Collection runner controls and progress, shown in the API sidebar.
///
/// The page keeps the builder/tree intact; this view only reads and drives
/// [ApiWorkspaceController]'s in-memory run state.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/api/api_models.dart';
import '../src/api/api_runner.dart';
import '../src/api/api_workspace.dart';

class ApiRunnerView extends StatefulWidget {
  const ApiRunnerView({super.key, required this.controller});

  final ApiWorkspaceController controller;

  @override
  State<ApiRunnerView> createState() => _ApiRunnerViewState();
}

class _ApiRunnerViewState extends State<ApiRunnerView> {
  late final TextEditingController _dataPath = TextEditingController(
    text: widget.controller.runDataPath,
  );
  late final TextEditingController _iterations = TextEditingController(
    text: '${widget.controller.runIterations}',
  );
  bool _targetOpen = false;

  @override
  void didUpdateWidget(ApiRunnerView oldWidget) {
    super.didUpdateWidget(oldWidget);
    _syncField(_dataPath, widget.controller.runDataPath);
    _syncField(_iterations, '${widget.controller.runIterations}');
  }

  static void _syncField(TextEditingController controller, String value) {
    if (controller.text != value) controller.text = value;
  }

  @override
  void dispose() {
    _dataPath.dispose();
    _iterations.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    final run = controller.run;
    final targetFolder = collection
        ?.findItem(controller.runTargetFolderId ?? '')
        ?.asFolder;
    final targetLabel = collection == null
        ? 'No collection selected'
        : targetFolder == null
        ? collection.name
        : '${collection.name} / ${targetFolder.name}';
    final canRun =
        controller.connected &&
        collection != null &&
        !controller.running &&
        controller.runDataError == null;

    return Column(
      key: const ValueKey('api-runner'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x2,
            HtkSpace.x2,
            HtkSpace.x2,
            HtkSpace.x1,
          ),
          child: Row(
            children: [
              const Expanded(child: HtkLabel('Collection runner')),
              if (controller.running)
                Text(
                  'running',
                  key: const ValueKey('api-runner-running'),
                  style: HtkType.numeric.copyWith(color: c.warn),
                ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
          child: _targetSelector(c, controller, collection, targetLabel),
        ),
        if (_targetOpen && collection != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x2,
              HtkSpace.x1,
              HtkSpace.x2,
              0,
            ),
            child: Container(
              key: const ValueKey('api-runner-target-menu'),
              padding: const EdgeInsets.all(2),
              decoration: BoxDecoration(
                color: c.overlay,
                border: Border.all(color: c.borderStrong),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 180),
                child: SingleChildScrollView(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      _TargetOption(
                        key: const ValueKey('api-runner-target-collection'),
                        label: collection.name,
                        selected: controller.runTargetFolderId == null,
                        onTap: () {
                          controller.selectRunTarget(null);
                          setState(() => _targetOpen = false);
                        },
                      ),
                      for (final folder in _folders(collection))
                        _TargetOption(
                          key: ValueKey(
                            'api-runner-target-folder-${folder.id}',
                          ),
                          label: folder.name,
                          selected: controller.runTargetFolderId == folder.id,
                          onTap: () {
                            controller.selectRunTarget(folder.id);
                            setState(() => _targetOpen = false);
                          },
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x2,
            HtkSpace.x1,
            HtkSpace.x2,
            0,
          ),
          child: Row(
            children: [
              SizedBox(
                width: 58,
                child: _field(
                  c,
                  key: const ValueKey('api-runner-iterations'),
                  controller: _iterations,
                  placeholder: '1',
                  onChanged: (value) {
                    final parsed = int.tryParse(value.trim());
                    if (parsed != null) controller.setRunIterations(parsed);
                  },
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  controller.runDataPreview == null
                      ? 'iterations'
                      : 'from data file',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.body.copyWith(
                    color: c.textTertiary,
                    fontSize: 11,
                  ),
                ),
              ),
              HtkToggle(
                key: const ValueKey('api-runner-stop-on-failure'),
                value: controller.runStopOnFailure,
                semanticLabel: 'Stop on failure',
                onChanged: controller.setRunStopOnFailure,
              ),
              const SizedBox(width: 2),
              SizedBox(
                width: 58,
                child: Text(
                  'stop on failure',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.body.copyWith(
                    color: c.textTertiary,
                    fontSize: 9,
                    height: 1.1,
                  ),
                ),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x2,
            HtkSpace.x1,
            HtkSpace.x2,
            0,
          ),
          child: _field(
            c,
            key: const ValueKey('api-runner-data-path'),
            controller: _dataPath,
            placeholder: 'data file: .csv or .json',
            onChanged: controller.setRunDataPath,
          ),
        ),
        if (controller.runDataError != null)
          _RunnerNotice(
            key: const ValueKey('api-runner-data-error'),
            color: c.danger,
            text: controller.runDataError!,
          )
        else if (controller.runDataPreview != null)
          _RunnerNotice(
            key: const ValueKey('api-runner-data-summary'),
            color: c.signal,
            text:
                '${controller.runDataPreview!.format.toUpperCase()} · '
                '${controller.runDataPreview!.summary}',
          ),
        if (controller.runError != null)
          _RunnerNotice(
            key: const ValueKey('api-runner-error'),
            color: c.danger,
            text: controller.runError!,
          ),
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x2,
            HtkSpace.x1,
            HtkSpace.x2,
            HtkSpace.x1,
          ),
          child: Row(
            children: [
              Expanded(
                child: HtkButton(
                  key: const ValueKey('api-runner-run'),
                  label: controller.running ? 'Running…' : 'Run',
                  icon: HtkIcon.play,
                  kind: HtkButtonKind.signal,
                  onPressed: canRun
                      ? () => unawaited(controller.startRun())
                      : null,
                ),
              ),
              const SizedBox(width: 4),
              HtkButton(
                key: const ValueKey('api-runner-stop'),
                label: 'Stop',
                onPressed: controller.running ? controller.stopRun : null,
              ),
            ],
          ),
        ),
        if (run != null) _buildProgress(c, run),
        const Hairline(),
        Expanded(
          child: run == null || run.rows.isEmpty
              ? _RunnerEmpty(connected: controller.connected)
              : ListView(
                  key: const ValueKey('api-runner-rows'),
                  padding: const EdgeInsets.symmetric(vertical: HtkSpace.x1),
                  children: [
                    for (var index = 0; index < run.rows.length; index++)
                      _RunRow(run: run, row: run.rows[index], index: index),
                  ],
                ),
        ),
      ],
    );
  }

  Widget _targetSelector(
    HtkPalette c,
    ApiWorkspaceController controller,
    ApiCollection? collection,
    String label,
  ) {
    return GestureDetector(
      key: const ValueKey('api-runner-target'),
      behavior: HitTestBehavior.opaque,
      onTap: collection == null
          ? null
          : () => setState(() => _targetOpen = !_targetOpen),
      child: Container(
        height: 26,
        padding: const EdgeInsets.symmetric(horizontal: 6),
        decoration: BoxDecoration(
          color: c.canvas,
          border: Border.all(color: _targetOpen ? c.borderStrong : c.hairline),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        child: Row(
          children: [
            HtkGlyph(HtkIcon.folder, size: 11, color: c.textTertiary),
            const SizedBox(width: 5),
            Expanded(
              child: Text(
                label,
                key: const ValueKey('api-runner-target-label'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.bodyMedium.copyWith(
                  color: collection == null ? c.textTertiary : c.textPrimary,
                ),
              ),
            ),
            HtkGlyph(HtkIcon.chevronRight, size: 10, color: c.textTertiary),
          ],
        ),
      ),
    );
  }

  Widget _buildProgress(HtkPalette c, ApiCollectionRun run) {
    final total = run.expectedRows == 0 ? 1 : run.expectedRows;
    final value = run.completed / total;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x2,
        HtkSpace.x1,
        HtkSpace.x2,
        HtkSpace.x1,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  run.summary,
                  key: const ValueKey('api-runner-summary'),
                  style: HtkType.numeric.copyWith(
                    color: run.failed > 0 ? c.danger : c.signal,
                  ),
                ),
              ),
              Text(
                '${run.completed}/$total',
                key: const ValueKey('api-runner-progress'),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ),
          const SizedBox(height: 3),
          Container(
            height: 3,
            decoration: BoxDecoration(
              color: c.hairline,
              borderRadius: const BorderRadius.all(HtkRadius.pill),
            ),
            alignment: Alignment.centerLeft,
            child: FractionallySizedBox(
              widthFactor: value.clamp(0, 1).toDouble(),
              child: Container(
                decoration: BoxDecoration(
                  color: run.failed > 0 ? c.danger : c.signal,
                  borderRadius: const BorderRadius.all(HtkRadius.pill),
                ),
              ),
            ),
          ),
          if (run.stopped)
            Padding(
              padding: const EdgeInsets.only(top: 3),
              child: Text(
                'Stopped after the in-flight request.',
                key: const ValueKey('api-runner-stopped'),
                style: HtkType.body.copyWith(color: c.warn, fontSize: 10),
              ),
            ),
          const SizedBox(height: 3),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                run.reportPath ?? run.reportError ?? 'Report pending',
                key: const ValueKey('api-runner-report'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.body.copyWith(
                  color: run.reportError != null ? c.danger : c.textTertiary,
                  fontSize: 10,
                ),
              ),
              const SizedBox(height: 3),
              Align(
                alignment: Alignment.centerRight,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    RailButton(
                      key: const ValueKey('api-runner-export'),
                      icon: HtkIcon.download,
                      tooltip: 'Export JSON report',
                      onTap: run.rows.isEmpty || controllerRunning()
                          ? null
                          : () =>
                                unawaited(widget.controller.exportRunReport()),
                    ),
                    RailButton(
                      key: const ValueKey('api-runner-export-junit'),
                      icon: HtkIcon.rules,
                      tooltip: 'Export JUnit XML',
                      onTap: run.rows.isEmpty || controllerRunning()
                          ? null
                          : () => unawaited(
                              widget.controller.exportRunReport(
                                format: ApiRunReportFormat.junit,
                              ),
                            ),
                    ),
                    RailButton(
                      key: const ValueKey('api-runner-export-sarif'),
                      icon: HtkIcon.certificate,
                      tooltip: 'Export SARIF',
                      onTap: run.rows.isEmpty || controllerRunning()
                          ? null
                          : () => unawaited(
                              widget.controller.exportRunReport(
                                format: ApiRunReportFormat.sarif,
                              ),
                            ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  bool controllerRunning() => widget.controller.running;

  static List<ApiFolder> _folders(ApiCollection collection) {
    final folders = <ApiFolder>[];
    void walk(List<ApiItem> items) {
      for (final item in items) {
        if (item is ApiFolder) {
          folders.add(item);
          walk(item.items);
        }
      }
    }

    walk(collection.items);
    return folders;
  }

  static Widget _field(
    HtkPalette c, {
    required Key key,
    required TextEditingController controller,
    required String placeholder,
    required ValueChanged<String> onChanged,
  }) {
    return Container(
      height: 26,
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      padding: const EdgeInsets.symmetric(horizontal: 5),
      child: HtkTextField(
        key: key,
        controller: controller,
        placeholder: placeholder,
        minHeight: 24,
        padding: const EdgeInsets.symmetric(vertical: 2),
        style: HtkType.bodyMedium,
        onChanged: onChanged,
      ),
    );
  }
}

class _TargetOption extends StatelessWidget {
  const _TargetOption({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        height: 24,
        padding: const EdgeInsets.symmetric(horizontal: 5),
        alignment: Alignment.centerLeft,
        decoration: BoxDecoration(
          color: selected ? c.signalDim : const Color(0x00000000),
          borderRadius: const BorderRadius.all(HtkRadius.pill),
        ),
        child: Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: HtkType.body.copyWith(
            color: selected ? c.signal : c.textPrimary,
          ),
        ),
      ),
    );
  }
}

class _RunRow extends StatelessWidget {
  const _RunRow({required this.run, required this.row, required this.index});

  final ApiCollectionRun run;
  final ApiRunRow row;
  final int index;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = !row.done
        ? c.textTertiary
        : row.failed
        ? c.danger
        : c.signal;
    return Container(
      key: ValueKey('api-runner-row-$index'),
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2, vertical: 5),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Text(
                '#${row.iteration}',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
              const SizedBox(width: 5),
              MethodPill(row.method),
              const SizedBox(width: 5),
              Expanded(
                child: Text(
                  row.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                ),
              ),
              const SizedBox(width: 4),
              Text(
                !row.done
                    ? '…'
                    : row.status == 0
                    ? 'ERR'
                    : '${row.status}',
                key: ValueKey('api-runner-row-status-$index'),
                style: HtkType.numeric.copyWith(color: color),
              ),
            ],
          ),
          const SizedBox(height: 2),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Wrap(
                  spacing: 6,
                  runSpacing: 1,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(
                      row.done ? '${row.durationMs} ms' : 'running',
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                    if (row.totalAssertions > 0)
                      Text(
                        row.assertionSummary,
                        key: ValueKey('api-runner-row-assertions-$index'),
                        style: HtkType.numeric.copyWith(
                          color: row.failedAssertions > 0
                              ? c.danger
                              : c.textSecondary,
                        ),
                      ),
                    if (row.totalExtractions > 0)
                      Text(
                        '${row.extracted.length}/${row.totalExtractions} '
                        'extracted',
                        key: ValueKey('api-runner-row-extracted-$index'),
                        style: HtkType.numeric.copyWith(
                          color: row.missingVariables.isEmpty
                              ? c.textSecondary
                              : c.danger,
                        ),
                      ),
                  ],
                ),
              ),
              if (row.done) ...[
                const SizedBox(width: 4),
                _RunnerTag(
                  key: ValueKey('api-runner-row-result-$index'),
                  label: row.failed ? 'FAIL' : 'PASS',
                  color: color,
                ),
              ],
            ],
          ),
          if (row.error.isNotEmpty)
            Text(
              row.error,
              key: ValueKey('api-runner-row-error-$index'),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: HtkType.body.copyWith(color: c.danger, fontSize: 10),
            ),
          if (row.missingVariables.isNotEmpty)
            Text(
              'missing: ${row.missingVariables.join(', ')}',
              key: ValueKey('api-runner-row-missing-$index'),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: HtkType.body.copyWith(color: c.danger, fontSize: 10),
            )
          else if (row.extracted.isNotEmpty)
            Text(
              [
                for (final entry in row.extracted.entries)
                  '{{${entry.key}}} = ${entry.value}',
              ].join('  '),
              key: ValueKey('api-runner-row-values-$index'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.dataStyle.copyWith(color: c.textSecondary),
            ),
        ],
      ),
    );
  }
}

class _RunnerTag extends StatelessWidget {
  const _RunnerTag({super.key, required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.28)),
      ),
      child: Text(label, style: HtkType.pill.copyWith(color: color)),
    );
  }
}

class _RunnerNotice extends StatelessWidget {
  const _RunnerNotice({super.key, required this.color, required this.text});

  final Color color;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.fromLTRB(
        HtkSpace.x2,
        HtkSpace.x1,
        HtkSpace.x2,
        0,
      ),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Text(
        text,
        maxLines: 3,
        overflow: TextOverflow.ellipsis,
        style: HtkType.body.copyWith(color: color, fontSize: 10),
      ),
    );
  }
}

class _RunnerEmpty extends StatelessWidget {
  const _RunnerEmpty({required this.connected});

  final bool connected;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Text(
            connected ? 'No run yet' : 'Runner is offline',
            key: const ValueKey('api-runner-empty'),
            textAlign: TextAlign.center,
            style: HtkType.title.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: HtkSpace.x1),
          Text(
            connected
                ? 'Choose a target, iterations and an optional data file, then '
                      'Run. Requests execute in saved order.'
                : 'Connect to the daemon to run collections.',
            textAlign: TextAlign.center,
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
        ],
      ),
    );
  }
}
