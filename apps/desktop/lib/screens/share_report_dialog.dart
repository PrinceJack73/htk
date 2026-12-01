import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/share/share_report.dart';

/// Preview and export a redacted request report.
///
/// The preview is the source of truth: the same string is copied or written
/// to disk, so the user always sees exactly what leaves the machine.
class ShareReportDialog extends StatefulWidget {
  const ShareReportDialog({
    super.key,
    required this.report,
    required this.onClose,
    required this.onSave,
  });

  final ShareReport report;
  final VoidCallback onClose;
  final Future<String?> Function(ShareReportFormat format) onSave;

  @override
  State<ShareReportDialog> createState() => _ShareReportDialogState();
}

class _ShareReportDialogState extends State<ShareReportDialog> {
  ShareReportFormat _format = ShareReportFormat.markdown;
  bool _copied = false;
  bool _saving = false;
  String? _savedPath;
  String? _error;
  Timer? _copiedTimer;

  @override
  void dispose() {
    _copiedTimer?.cancel();
    super.dispose();
  }

  String get _preview => widget.report.textFor(_format);

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: _preview));
    if (!mounted) return;
    _copiedTimer?.cancel();
    setState(() {
      _copied = true;
      _error = null;
    });
    _copiedTimer = Timer(const Duration(milliseconds: 1600), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  Future<void> _save() async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _savedPath = null;
      _error = null;
    });
    try {
      final path = await widget.onSave(_format);
      if (!mounted) return;
      setState(() => _savedPath = path);
    } catch (error) {
      if (!mounted) return;
      setState(() => _error = 'Could not save report: $error');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 900 ? size.width - 48 : 820.0;
    final height = size.height < 860 ? size.height - 56 : 760.0;
    final redactions = widget.report.redactions;
    final badgeColor = redactions == 0 ? c.signal : c.warn;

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
                        'Share request',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 7,
                          vertical: 3,
                        ),
                        decoration: BoxDecoration(
                          color: badgeColor.withValues(alpha: 0.12),
                          borderRadius: const BorderRadius.all(HtkRadius.pill),
                          border: Border.all(
                            color: badgeColor.withValues(alpha: 0.35),
                          ),
                        ),
                        child: Text(
                          redactions == 0
                              ? 'no secrets detected'
                              : '$redactions value${redactions == 1 ? '' : 's'} '
                                    'redacted',
                          style: HtkType.pill.copyWith(color: badgeColor),
                        ),
                      ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('share-report-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close share report',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Review the preview before sharing. Credential-shaped '
                    'headers, query values and body fields are replaced with '
                    '"$redactedValue".',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Row(
                    children: [
                      for (final format in ShareReportFormat.values) ...[
                        HtkTab(
                          key: ValueKey('share-report-format-${format.name}'),
                          label: format.label,
                          selected: _format == format,
                          onTap: () => setState(() => _format = format),
                        ),
                        const SizedBox(width: HtkSpace.x4),
                      ],
                      const Spacer(),
                      Text(
                        widget.report.fileName(_format),
                        style: HtkType.numeric.copyWith(color: c.textTertiary),
                      ),
                    ],
                  ),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x2),
                  Expanded(
                    child: Container(
                      width: double.infinity,
                      decoration: BoxDecoration(
                        color: c.canvas,
                        borderRadius: const BorderRadius.all(HtkRadius.panel),
                        border: Border.all(color: c.hairline),
                      ),
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(HtkSpace.x3),
                        child: HtkSelectableText(
                          _preview,
                          key: const ValueKey('share-report-preview'),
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
                        key: const ValueKey('share-report-copy'),
                        label: _copied ? 'Copied' : 'Copy ${_format.label}',
                        icon: HtkIcon.copy,
                        kind: HtkButtonKind.outline,
                        onPressed: _copy,
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      HtkButton(
                        key: const ValueKey('share-report-save'),
                        label: _saving
                            ? 'Saving…'
                            : 'Save .${_format.extension}',
                        icon: HtkIcon.download,
                        kind: HtkButtonKind.signal,
                        onPressed: _saving ? null : _save,
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Expanded(
                        child: Text(
                          _error ??
                              (_savedPath == null
                                  ? 'Nothing is uploaded; the file stays local.'
                                  : 'Saved $_savedPath'),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.body.copyWith(
                            color: _error == null
                                ? (_savedPath == null
                                      ? c.textTertiary
                                      : c.signal)
                                : c.danger,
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
