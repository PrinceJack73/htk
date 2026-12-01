import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../data/capture_sample.dart';
import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/ui/exchange_explainer.dart';

/// Local-only explanation of the selected exchange.
///
/// Mirrors the other HTK overlays rather than using Material dialogs, and shows
/// the privacy boundary inline so it is clear that no request is made.
class ExchangeExplainerDialog extends StatefulWidget {
  const ExchangeExplainerDialog({
    super.key,
    required this.exchange,
    required this.onClose,
  });

  final CapturedExchange exchange;
  final VoidCallback onClose;

  @override
  State<ExchangeExplainerDialog> createState() =>
      _ExchangeExplainerDialogState();
}

class _ExchangeExplainerDialogState extends State<ExchangeExplainerDialog> {
  Timer? _timer;
  bool _copied = false;

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _copy(ExchangeExplanation explanation) async {
    await Clipboard.setData(ClipboardData(text: explanation.toPlainText()));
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
    final explanation = explainExchange(widget.exchange);
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 940 ? size.width - 48 : 840.0;
    final height = size.height < 820 ? size.height - 56 : 680.0;
    return Stack(
      key: const ValueKey('explain-dialog'),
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
                      HtkGlyph(HtkIcon.search, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Expanded(
                        child: Row(
                          children: [
                            Flexible(
                              child: Text(
                                'Explain exchange',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: HtkType.title.copyWith(
                                  color: c.textPrimary,
                                ),
                              ),
                            ),
                            const SizedBox(width: HtkSpace.x3),
                            Container(
                              key: const ValueKey('explain-local-badge'),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 7,
                                vertical: 3,
                              ),
                              decoration: BoxDecoration(
                                color: c.signal.withValues(alpha: 0.12),
                                borderRadius: const BorderRadius.all(
                                  HtkRadius.pill,
                                ),
                                border: Border.all(
                                  color: c.signal.withValues(alpha: 0.35),
                                ),
                              ),
                              child: Text(
                                'local · no network',
                                style: HtkType.pill.copyWith(color: c.signal),
                              ),
                            ),
                          ],
                        ),
                      ),
                      if (_copied) ...[
                        Text(
                          'Copied',
                          style: HtkType.label.copyWith(color: c.signal),
                        ),
                        const SizedBox(width: HtkSpace.x2),
                      ],
                      HtkButton(
                        key: const ValueKey('explain-copy'),
                        label: 'Copy',
                        icon: HtkIcon.copy,
                        tooltip: 'Copy explanation',
                        onPressed: () => unawaited(_copy(explanation)),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      RailButton(
                        key: const ValueKey('explain-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close explanation',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    'A deterministic summary of the captured exchange. '
                    'Authorization and cookie values are never included.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Expanded(
                    child: ListView(
                      children: [
                        Text(
                          explanation.headline,
                          key: const ValueKey('explain-headline'),
                          style: HtkType.title.copyWith(color: c.textPrimary),
                        ),
                        const SizedBox(height: HtkSpace.x1),
                        HtkSelectableText(
                          explanation.summary,
                          key: const ValueKey('explain-summary'),
                          style: HtkType.bodyMedium.copyWith(
                            color: c.textSecondary,
                          ),
                        ),
                        const SizedBox(height: HtkSpace.x3),
                        _Section(
                          title: 'Likely cause',
                          child: Container(
                            key: const ValueKey('explain-cause'),
                            padding: const EdgeInsets.all(HtkSpace.x2),
                            decoration: BoxDecoration(
                              color: c.raised,
                              borderRadius: const BorderRadius.all(
                                HtkRadius.control,
                              ),
                              border: Border.all(color: c.hairline),
                            ),
                            child: HtkSelectableText(
                              explanation.likelyCause,
                              style: HtkType.body.copyWith(
                                color: c.textPrimary,
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(height: HtkSpace.x3),
                        _Section(
                          title: 'Evidence',
                          child: Column(
                            key: const ValueKey('explain-evidence'),
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              for (
                                var i = 0;
                                i < explanation.evidence.length;
                                i++
                              ) ...[
                                if (i > 0) const Hairline(),
                                Padding(
                                  padding: const EdgeInsets.symmetric(
                                    vertical: 5,
                                  ),
                                  child: Row(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      SizedBox(
                                        width: 130,
                                        child: Text(
                                          explanation.evidence[i].label,
                                          style: HtkType.label.copyWith(
                                            color: c.textTertiary,
                                          ),
                                        ),
                                      ),
                                      const SizedBox(width: HtkSpace.x2),
                                      Expanded(
                                        child: HtkSelectableText(
                                          explanation.evidence[i].value,
                                          style: HtkType.dataStyle.copyWith(
                                            color: c.textPrimary,
                                          ),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ),
                        const SizedBox(height: HtkSpace.x3),
                        _Section(
                          title: 'Next checks',
                          child: Column(
                            key: const ValueKey('explain-next'),
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              for (
                                var i = 0;
                                i < explanation.nextSteps.length;
                                i++
                              )
                                Padding(
                                  padding: const EdgeInsets.only(
                                    bottom: HtkSpace.x1,
                                  ),
                                  child: Row(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        '${i + 1}.',
                                        style: HtkType.numeric.copyWith(
                                          color: c.signal,
                                        ),
                                      ),
                                      const SizedBox(width: HtkSpace.x2),
                                      Expanded(
                                        child: HtkSelectableText(
                                          explanation.nextSteps[i],
                                          style: HtkType.body.copyWith(
                                            color: c.textSecondary,
                                          ),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                            ],
                          ),
                        ),
                        const SizedBox(height: HtkSpace.x3),
                        Text(
                          'Generated locally from the captured status, headers, '
                          'timing and diagnosis rules. This is not an audit or '
                          'a security verdict.',
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      ],
                    ),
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

class _Section extends StatelessWidget {
  const _Section({required this.title, required this.child});

  final String title;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        HtkLabel(title),
        const SizedBox(height: HtkSpace.x1),
        child,
      ],
    );
  }
}
