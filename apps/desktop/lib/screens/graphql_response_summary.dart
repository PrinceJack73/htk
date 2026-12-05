/// Compact GraphQL response validation summary shown above the body viewer.
///
/// Design-system primitives only: no Material widgets and no new packages.
library;

import 'dart:math' as math;

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/graphql/response_validation.dart';

class GraphqlResponseSummary extends StatefulWidget {
  const GraphqlResponseSummary({super.key, required this.validation});

  final GraphqlResponseValidation validation;

  @override
  State<GraphqlResponseSummary> createState() => _GraphqlResponseSummaryState();
}

class _GraphqlResponseSummaryState extends State<GraphqlResponseSummary> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final validation = widget.validation;
    final color = switch (validation.severity) {
      GraphqlResponseSeverity.pass => c.signal,
      GraphqlResponseSeverity.warning => c.warn,
      GraphqlResponseSeverity.error => c.danger,
    };
    final canExpand = validation.hasFindings;
    return Container(
      key: const ValueKey('api-graphql-response-summary'),
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Semantics(
            button: canExpand,
            label: canExpand
                ? (_expanded
                      ? 'Hide GraphQL findings'
                      : 'Show GraphQL findings')
                : null,
            child: GestureDetector(
              key: const ValueKey('api-graphql-response-toggle'),
              behavior: HitTestBehavior.opaque,
              onTap: canExpand
                  ? () => setState(() => _expanded = !_expanded)
                  : null,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: HtkSpace.x3,
                  vertical: HtkSpace.x1,
                ),
                child: Row(
                  children: [
                    Text(
                      'GraphQL response',
                      style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: color.withValues(alpha: 0.12),
                        border: Border.all(
                          color: color.withValues(alpha: 0.32),
                        ),
                        borderRadius: const BorderRadius.all(HtkRadius.pill),
                      ),
                      child: Text(
                        validation.label,
                        key: const ValueKey('api-graphql-response-label'),
                        style: HtkType.pill.copyWith(color: color),
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    Expanded(
                      child: Text(
                        validation.summary,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: HtkType.body.copyWith(
                          color: c.textSecondary,
                          fontSize: 12,
                        ),
                      ),
                    ),
                    if (canExpand) ...[
                      const SizedBox(width: HtkSpace.x1),
                      Transform.rotate(
                        angle: _expanded ? math.pi / 2 : 0,
                        child: HtkGlyph(
                          HtkIcon.chevronRight,
                          size: 12,
                          color: c.textTertiary,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
          if (canExpand && _expanded) ...[
            const Hairline(),
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 180),
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(
                  HtkSpace.x3,
                  HtkSpace.x1,
                  HtkSpace.x3,
                  HtkSpace.x2,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (final finding in validation.findings)
                      _FindingRow(finding: finding),
                  ],
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _FindingRow extends StatelessWidget {
  const _FindingRow({required this.finding});

  final GraphqlResponseFinding finding;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = switch (finding.severity) {
      GraphqlResponseSeverity.pass => c.signal,
      GraphqlResponseSeverity.warning => c.warn,
      GraphqlResponseSeverity.error => c.danger,
    };
    return Padding(
      key: ValueKey('api-graphql-finding-${finding.code}'),
      padding: const EdgeInsets.only(bottom: HtkSpace.x1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 5),
            child: Container(
              width: 5,
              height: 5,
              decoration: BoxDecoration(color: color, shape: BoxShape.circle),
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  finding.message,
                  style: HtkType.body.copyWith(
                    color: c.textPrimary,
                    fontSize: 12,
                  ),
                ),
                if (finding.path.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: HtkSelectableText(
                      finding.path,
                      style: HtkType.dataStyle.copyWith(
                        color: c.textTertiary,
                        fontSize: 11,
                      ),
                    ),
                  ),
                for (final detail in finding.details)
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: HtkSelectableText(
                      detail,
                      style: HtkType.dataStyle.copyWith(
                        color: c.textSecondary,
                        fontSize: 11,
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
