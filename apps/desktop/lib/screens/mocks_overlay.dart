import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../src/rules/mock_model.dart';

/// Manage captured-response mocks and re-apply them to the proxy rules.
class MocksOverlay extends StatelessWidget {
  const MocksOverlay({
    super.key,
    required this.mocks,
    required this.busy,
    required this.onToggle,
    required this.onDelete,
    required this.onApply,
    required this.onClose,
    this.error,
    this.status,
  });

  final List<MockEntry> mocks;
  final bool busy;
  final ValueChanged<MockEntry> onToggle;
  final ValueChanged<MockEntry> onDelete;
  final VoidCallback onApply;
  final VoidCallback onClose;
  final String? error;
  final String? status;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = mocks.where((mock) => mock.enabled).length;
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: onClose,
            child: const ColoredBox(color: Color(0x8C000000)),
          ),
        ),
        Center(
          child: Container(
            width: 720,
            constraints: const BoxConstraints(maxHeight: 640),
            padding: const EdgeInsets.all(HtkSpace.x5),
            decoration: BoxDecoration(
              color: c.overlay,
              borderRadius: const BorderRadius.all(HtkRadius.panel),
              border: Border.all(color: c.hairline),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    HtkGlyph(HtkIcon.rules, size: 18, color: c.signal),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      'Mocks',
                      style: HtkType.title.copyWith(color: c.textPrimary),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      '$enabled of ${mocks.length} enabled',
                      style: HtkType.label.copyWith(color: c.textTertiary),
                    ),
                    const Spacer(),
                    HtkButton(
                      key: const ValueKey('mocks-apply'),
                      label: busy ? 'Applying…' : 'Apply to proxy',
                      icon: HtkIcon.play,
                      kind: HtkButtonKind.signal,
                      onPressed: busy ? null : onApply,
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    RailButton(
                      key: const ValueKey('mocks-close'),
                      icon: HtkIcon.close,
                      tooltip: 'Close mocks',
                      onTap: onClose,
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'Mocks replace matching responses locally. Captures and '
                  'hand-written rules are preserved; only rules with the '
                  '"mock:" id are regenerated.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                if (error != null) ...[
                  const SizedBox(height: HtkSpace.x2),
                  Text(error!, style: HtkType.body.copyWith(color: c.danger)),
                ] else if (status != null) ...[
                  const SizedBox(height: HtkSpace.x2),
                  Text(status!, style: HtkType.body.copyWith(color: c.signal)),
                ],
                const SizedBox(height: HtkSpace.x3),
                const Hairline(),
                const SizedBox(height: HtkSpace.x2),
                if (mocks.isEmpty)
                  Padding(
                    padding: const EdgeInsets.all(HtkSpace.x4),
                    child: Text(
                      'No mocks yet. Select a captured request and choose '
                      '"Mock response" in Overview.',
                      style: HtkType.body.copyWith(color: c.textTertiary),
                    ),
                  )
                else
                  Flexible(
                    child: ListView.builder(
                      shrinkWrap: true,
                      itemCount: mocks.length,
                      itemBuilder: (context, index) => _MockRow(
                        mock: mocks[index],
                        onToggle: () => onToggle(mocks[index]),
                        onDelete: () => onDelete(mocks[index]),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

class _MockRow extends StatelessWidget {
  const _MockRow({
    required this.mock,
    required this.onToggle,
    required this.onDelete,
  });

  final MockEntry mock;
  final VoidCallback onToggle;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Row(
        children: [
          HtkCheckbox(
            value: mock.enabled,
            semanticLabel: 'Enable ${mock.name}',
            onChanged: (_) => onToggle(),
          ),
          const SizedBox(width: HtkSpace.x1),
          MethodPill(mock.method),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  mock.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.bodyMedium.copyWith(
                    color: mock.enabled ? c.textPrimary : c.textTertiary,
                  ),
                ),
                Text(
                  '${mock.host}${mock.path}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.dataStyle.copyWith(
                    color: c.textTertiary,
                    fontSize: 11,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          if (mock.delayMs > 0) ...[
            Text(
              '${mock.delayMs} ms',
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
            const SizedBox(width: HtkSpace.x2),
          ],
          StatusCode(mock.status),
          const SizedBox(width: HtkSpace.x1),
          RailButton(
            icon: HtkIcon.trash,
            tooltip: 'Delete ${mock.name}',
            onTap: onDelete,
          ),
        ],
      ),
    );
  }
}
