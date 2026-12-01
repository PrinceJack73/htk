import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/auth/jwt.dart';

/// Decoded JWT header/payload with expiry and claim summary.
class JwtDetailsDialog extends StatefulWidget {
  const JwtDetailsDialog({
    super.key,
    required this.token,
    required this.onClose,
  });

  final JwtToken token;
  final VoidCallback onClose;

  @override
  State<JwtDetailsDialog> createState() => _JwtDetailsDialogState();
}

class _JwtDetailsDialogState extends State<JwtDetailsDialog> {
  bool _payload = true;
  bool _copied = false;
  Timer? _timer;

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _copy() async {
    await Clipboard.setData(
      ClipboardData(
        text: _payload
            ? widget.token.prettyPayload()
            : widget.token.prettyHeader(),
      ),
    );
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
    final now = DateTime.now();
    final validity = widget.token.validityAt(now);
    final validityColor = switch (validity) {
      JwtValidity.valid => c.signal,
      JwtValidity.noExpiry => c.info,
      JwtValidity.notYetValid => c.warn,
      JwtValidity.expired => c.danger,
    };
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 940 ? size.width - 48 : 840.0;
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
                      HtkGlyph(HtkIcon.certificate, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'JWT',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 7,
                          vertical: 3,
                        ),
                        decoration: BoxDecoration(
                          color: validityColor.withValues(alpha: 0.12),
                          borderRadius: const BorderRadius.all(HtkRadius.pill),
                          border: Border.all(
                            color: validityColor.withValues(alpha: 0.35),
                          ),
                        ),
                        child: Text(
                          widget.token.expiryLabel(now),
                          key: const ValueKey('jwt-expiry'),
                          style: HtkType.pill.copyWith(color: validityColor),
                        ),
                      ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('jwt-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close JWT',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Wrap(
                    spacing: HtkSpace.x4,
                    runSpacing: 4,
                    children: [
                      _fact(c, 'alg', widget.token.algorithm ?? '—'),
                      _fact(c, 'typ', widget.token.type ?? '—'),
                      if (widget.token.issuer != null)
                        _fact(c, 'iss', widget.token.issuer!),
                      if (widget.token.subject != null)
                        _fact(c, 'sub', widget.token.subject!),
                      if (widget.token.audience.isNotEmpty)
                        _fact(c, 'aud', widget.token.audience.join(', ')),
                      if (widget.token.scopes.isNotEmpty)
                        _fact(c, 'scope', widget.token.scopes.join(' ')),
                      if (widget.token.tokenId != null)
                        _fact(c, 'jti', widget.token.tokenId!),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Row(
                    children: [
                      HtkTab(
                        label: 'Header',
                        selected: !_payload,
                        onTap: () => setState(() => _payload = false),
                      ),
                      const SizedBox(width: HtkSpace.x4),
                      HtkTab(
                        label: 'Payload',
                        selected: _payload,
                        onTap: () => setState(() => _payload = true),
                      ),
                      const Spacer(),
                      HtkButton(
                        key: const ValueKey('jwt-copy'),
                        label: _copied
                            ? 'Copied'
                            : 'Copy ${_payload ? 'payload' : 'header'}',
                        icon: HtkIcon.copy,
                        kind: HtkButtonKind.outline,
                        onPressed: _copy,
                      ),
                    ],
                  ),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x2),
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
                          _payload
                              ? widget.token.prettyPayload()
                              : widget.token.prettyHeader(),
                          key: const ValueKey('jwt-claims'),
                          style: HtkType.dataStyle.copyWith(
                            color: c.textPrimary,
                            fontSize: 12,
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    'Decoded locally; signatures are not verified. Treat '
                    'claims as untrusted data.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _fact(HtkPalette c, String name, String value) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text('$name ', style: HtkType.label.copyWith(color: c.textTertiary)),
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 260),
          child: Text(
            value,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: HtkType.dataStyle.copyWith(
              color: c.textPrimary,
              fontSize: 11,
            ),
          ),
        ),
      ],
    );
  }
}
