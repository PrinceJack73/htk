import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/ui/code_snippets.dart';

/// Pick a language/test format and copy a snippet for the captured request.
class CodeSnippetDialog extends StatefulWidget {
  const CodeSnippetDialog({
    super.key,
    required this.request,
    required this.onClose,
  });

  final SnippetRequest request;
  final VoidCallback onClose;

  @override
  State<CodeSnippetDialog> createState() => _CodeSnippetDialogState();
}

class _CodeSnippetDialogState extends State<CodeSnippetDialog> {
  SnippetFormat _format = SnippetFormat.curl;
  bool _copied = false;
  Timer? _copiedTimer;

  @override
  void dispose() {
    _copiedTimer?.cancel();
    super.dispose();
  }

  String get _snippet => buildSnippet(_format, widget.request);

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: _snippet));
    if (!mounted) return;
    _copiedTimer?.cancel();
    setState(() => _copied = true);
    _copiedTimer = Timer(const Duration(milliseconds: 1600), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 940 ? size.width - 48 : 860.0;
    final height = size.height < 820 ? size.height - 56 : 680.0;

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
                      HtkGlyph(HtkIcon.copy, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'Copy as code',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Text(
                        'captured values, including the request body',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('snippet-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close code snippets',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'These snippets are for local use and are not redacted. '
                    'Use Share report when sending a request to someone else.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x2),
                  Expanded(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        SizedBox(
                          width: 220,
                          child: ListView(
                            padding: EdgeInsets.zero,
                            children: [
                              const _GroupLabel('CODE'),
                              for (final format in SnippetFormat.values)
                                if (!format.isTest)
                                  _FormatRow(
                                    key: ValueKey(
                                      'snippet-format-${format.name}',
                                    ),
                                    label: format.label,
                                    selected: _format == format,
                                    onTap: () =>
                                        setState(() => _format = format),
                                  ),
                              const SizedBox(height: HtkSpace.x3),
                              const _GroupLabel('TESTS'),
                              for (final format in SnippetFormat.values)
                                if (format.isTest)
                                  _FormatRow(
                                    key: ValueKey(
                                      'snippet-format-${format.name}',
                                    ),
                                    label: format.label,
                                    selected: _format == format,
                                    onTap: () =>
                                        setState(() => _format = format),
                                  ),
                            ],
                          ),
                        ),
                        const SizedBox(width: HtkSpace.x3),
                        Expanded(
                          child: Container(
                            decoration: BoxDecoration(
                              color: c.canvas,
                              borderRadius: const BorderRadius.all(
                                HtkRadius.panel,
                              ),
                              border: Border.all(color: c.hairline),
                            ),
                            child: SingleChildScrollView(
                              padding: const EdgeInsets.all(HtkSpace.x3),
                              child: HtkSelectableText(
                                _snippet,
                                key: const ValueKey('snippet-preview'),
                                style: HtkType.dataStyle.copyWith(
                                  color: c.textPrimary,
                                  fontSize: 11.5,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Row(
                    children: [
                      HtkButton(
                        key: const ValueKey('snippet-copy'),
                        label: _copied ? 'Copied' : 'Copy ${_format.label}',
                        icon: HtkIcon.copy,
                        kind: HtkButtonKind.signal,
                        onPressed: _copy,
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Expanded(
                        child: Text(
                          _copied
                              ? 'Copied to the clipboard.'
                              : 'Tip: Copy as test turns the capture into a '
                                    'regression test.',
                          style: HtkType.body.copyWith(
                            color: _copied ? c.signal : c.textTertiary,
                          ),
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

class _GroupLabel extends StatelessWidget {
  const _GroupLabel(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.fromLTRB(6, 4, 6, 6),
      child: Text(text, style: HtkType.label.copyWith(color: c.textTertiary)),
    );
  }
}

class _FormatRow extends StatelessWidget {
  const _FormatRow({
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
    return Semantics(
      button: true,
      selected: selected,
      label: label,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Container(
          margin: const EdgeInsets.symmetric(vertical: 1),
          padding: const EdgeInsets.symmetric(
            horizontal: HtkSpace.x2,
            vertical: 7,
          ),
          decoration: BoxDecoration(
            color: selected ? c.signalDim : null,
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Text(
            label,
            style: HtkType.body.copyWith(
              color: selected ? c.signal : c.textSecondary,
            ),
          ),
        ),
      ),
    );
  }
}
