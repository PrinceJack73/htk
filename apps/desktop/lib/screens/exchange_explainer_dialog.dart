import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../data/capture_sample.dart';
import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/ai/ai_assist_client.dart';
import '../src/ai/ai_assist_settings.dart';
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
    this.aiStore,
    this.aiClient = const AiAssistClient(),
  });

  final CapturedExchange exchange;
  final VoidCallback onClose;

  /// Optional provider configuration. Null hides the model-assist section.
  final AiAssistSettingsStore? aiStore;
  final AiAssistClient aiClient;

  @override
  State<ExchangeExplainerDialog> createState() =>
      _ExchangeExplainerDialogState();
}

class _ExchangeExplainerDialogState extends State<ExchangeExplainerDialog> {
  Timer? _timer;
  bool _copied = false;
  bool _aiLoading = false;
  bool _aiBusy = false;
  bool _aiPreview = false;
  AiAssistSettings? _aiSettings;
  String? _aiKey;
  String? _aiHost;
  String? _aiResponse;
  String? _aiError;
  Timer? _aiTimer;
  bool _aiCopied = false;

  @override
  void dispose() {
    _timer?.cancel();
    _aiTimer?.cancel();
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

  Future<void> _copyAiResponse() async {
    final text = _aiResponse;
    if (text == null) return;
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    _aiTimer?.cancel();
    setState(() => _aiCopied = true);
    _aiTimer = Timer(const Duration(milliseconds: 1600), () {
      if (mounted) setState(() => _aiCopied = false);
    });
  }

  Future<void> _prepareAi(ExchangeExplanation explanation) async {
    final store = widget.aiStore;
    if (store == null || _aiLoading) return;
    setState(() {
      _aiLoading = true;
      _aiError = null;
      _aiResponse = null;
      _aiPreview = false;
    });
    try {
      final settings = await store.load();
      final key = await store.readKey();
      if (!mounted) return;
      if (!settings.enabled) {
        setState(() {
          _aiLoading = false;
          _aiError = 'Enable AI assist in Settings before asking the model.';
        });
        return;
      }
      if (key == null || key.trim().isEmpty) {
        setState(() {
          _aiLoading = false;
          _aiError = 'Save an API key in Settings before asking the model.';
        });
        return;
      }
      setState(() {
        _aiLoading = false;
        _aiSettings = settings;
        _aiKey = key;
        _aiHost = Uri.tryParse(aiAssistEndpoint(settings.baseUrl))?.host;
        _aiPreview = true;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _aiLoading = false;
        _aiError = 'Could not load AI settings: $error';
      });
    }
  }

  Future<void> _sendAi(ExchangeExplanation explanation) async {
    final settings = _aiSettings;
    final key = _aiKey;
    if (settings == null || key == null || _aiBusy) return;
    setState(() {
      _aiBusy = true;
      _aiError = null;
      _aiResponse = null;
    });
    try {
      final response = await widget.aiClient.complete(
        settings: settings,
        apiKey: key,
        prompt: buildAiAssistPrompt(explanation),
      );
      if (!mounted) return;
      setState(() {
        _aiBusy = false;
        _aiPreview = false;
        _aiResponse = response;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _aiBusy = false;
        _aiError = error.toString();
      });
    }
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
                        if (widget.aiStore != null) ...[
                          const SizedBox(height: HtkSpace.x3),
                          _buildAiSection(c, explanation),
                        ],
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

  Widget _buildAiSection(HtkPalette c, ExchangeExplanation explanation) {
    final host =
        _aiHost ??
        Uri.tryParse(_aiSettings?.baseUrl ?? '')?.host ??
        'the model provider';
    final model = _aiSettings?.model ?? '';
    return _Section(
      title: 'Optional model assist',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            'The local explanation stays on this Mac unless you send it. Only '
            'the redacted text above is sent; request/response bodies and '
            'header values are never included.',
            style: HtkType.body.copyWith(color: c.textTertiary),
          ),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              HtkButton(
                key: const ValueKey('explain-ai-ask'),
                label: _aiLoading ? 'Loading…' : 'Ask model',
                icon: HtkIcon.send,
                kind: HtkButtonKind.outline,
                onPressed: _aiLoading || _aiBusy
                    ? null
                    : () => unawaited(_prepareAi(explanation)),
              ),
              if (_aiCopied) ...[
                const SizedBox(width: HtkSpace.x2),
                Text('Copied', style: HtkType.label.copyWith(color: c.signal)),
              ],
            ],
          ),
          if (_aiError != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              _aiError!,
              key: const ValueKey('explain-ai-error'),
              style: HtkType.body.copyWith(color: c.danger),
            ),
          ],
          if (_aiPreview) ...[
            const SizedBox(height: HtkSpace.x2),
            Container(
              key: const ValueKey('explain-ai-preview'),
              padding: const EdgeInsets.all(HtkSpace.x2),
              decoration: BoxDecoration(
                color: c.raised,
                borderRadius: const BorderRadius.all(HtkRadius.control),
                border: Border.all(color: c.warn.withValues(alpha: 0.45)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(
                    'Send to $host${model.isEmpty ? '' : ' · $model'}',
                    style: HtkType.bodyMedium.copyWith(color: c.warn),
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 220),
                    child: SingleChildScrollView(
                      child: HtkSelectableText(
                        buildAiAssistPrompt(explanation),
                        key: const ValueKey('explain-ai-prompt'),
                        style: HtkType.dataStyle.copyWith(
                          color: c.textSecondary,
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Row(
                    children: [
                      HtkButton(
                        key: const ValueKey('explain-ai-send'),
                        label: _aiBusy ? 'Sending…' : 'Send to model',
                        icon: HtkIcon.send,
                        kind: HtkButtonKind.signal,
                        onPressed: _aiBusy
                            ? null
                            : () => unawaited(_sendAi(explanation)),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      HtkButton(
                        key: const ValueKey('explain-ai-cancel'),
                        label: 'Cancel',
                        onPressed: _aiBusy
                            ? null
                            : () => setState(() => _aiPreview = false),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
          if (_aiResponse != null) ...[
            const SizedBox(height: HtkSpace.x2),
            Container(
              key: const ValueKey('explain-ai-response'),
              padding: const EdgeInsets.all(HtkSpace.x2),
              decoration: BoxDecoration(
                color: c.raised,
                borderRadius: const BorderRadius.all(HtkRadius.control),
                border: Border.all(color: c.signal.withValues(alpha: 0.45)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Text(
                        'Model reply · $host',
                        style: HtkType.bodyMedium.copyWith(color: c.signal),
                      ),
                      const Spacer(),
                      HtkButton(
                        key: const ValueKey('explain-ai-copy'),
                        label: 'Copy reply',
                        icon: HtkIcon.copy,
                        onPressed: () => unawaited(_copyAiResponse()),
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  HtkSelectableText(
                    _aiResponse!,
                    key: const ValueKey('explain-ai-response-text'),
                    style: HtkType.body.copyWith(color: c.textPrimary),
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    'Provider output can be wrong. Verify against the captured '
                    'exchange before acting.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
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
