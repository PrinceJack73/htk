import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';

/// Side-by-side-in-text comparison of two responses.
class ResponseDiffDialog extends StatefulWidget {
  const ResponseDiffDialog({
    super.key,
    required this.diff,
    required this.onClose,
  });

  final String diff;
  final VoidCallback onClose;

  @override
  State<ResponseDiffDialog> createState() => _ResponseDiffDialogState();
}

class _ResponseDiffDialogState extends State<ResponseDiffDialog> {
  bool _copied = false;
  Timer? _timer;

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: widget.diff));
    if (!mounted) return;
    _timer?.cancel();
    setState(() => _copied = true);
    _timer = Timer(const Duration(milliseconds: 1600), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 960 ? size.width - 48 : 880.0;
    final height = size.height < 860 ? size.height - 56 : 720.0;
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: widget.onClose,
            child: ColoredBox(color: c.canvas.withValues(alpha: 0.78)),
          ),
        ),
        Center(
          child: SizedBox(
            width: width,
            height: height,
            child: Container(
              padding: const EdgeInsets.all(HtkSpace.x5),
              decoration: BoxDecoration(
                color: c.overlay,
                borderRadius: const BorderRadius.all(HtkRadius.panel),
                border: Border.all(color: c.hairline),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      HtkGlyph(HtkIcon.rules, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'Compare responses',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Text(
                        '- previous   + current',
                        style: HtkType.numeric.copyWith(color: c.textTertiary),
                      ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('response-diff-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close response diff',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'The nearest earlier request with the same method, host '
                    'and path is used as the baseline.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Expanded(
                    child: Container(
                      decoration: BoxDecoration(
                        color: c.canvas,
                        borderRadius: const BorderRadius.all(HtkRadius.panel),
                        border: Border.all(color: c.hairline),
                      ),
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(HtkSpace.x3),
                        child: HtkSelectableText(
                          widget.diff,
                          key: const ValueKey('response-diff-preview'),
                          style: HtkType.dataStyle.copyWith(
                            color: c.textPrimary,
                            fontSize: 11.5,
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Row(
                    children: [
                      HtkButton(
                        key: const ValueKey('response-diff-copy'),
                        label: _copied ? 'Copied' : 'Copy diff',
                        icon: HtkIcon.copy,
                        kind: HtkButtonKind.outline,
                        onPressed: _copy,
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Text(
                        _copied ? 'Copied to the clipboard.' : 'Nothing is uploaded; the comparison stays local.',
                        style: HtkType.body.copyWith(
                          color: _copied ? c.signal : c.textTertiary,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }
}
