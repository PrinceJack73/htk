import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/api/api_workspace.dart';
import '../src/share/team_bundle.dart';

enum _BundleTab { export, import }

/// Local encrypted-file export/import for API collections.
///
/// This dialog intentionally has no cloud or network path: a bundle is a file
/// the user moves wherever they like. The controller owns crypto and merge
/// behaviour, so the dialog only validates input and renders status.
class TeamBundleDialog extends StatefulWidget {
  const TeamBundleDialog({
    super.key,
    required this.controller,
    required this.onClose,
  });

  final ApiWorkspaceController controller;
  final VoidCallback onClose;

  @override
  State<TeamBundleDialog> createState() => _TeamBundleDialogState();
}

class _TeamBundleDialogState extends State<TeamBundleDialog> {
  _BundleTab _tab = _BundleTab.export;

  final TextEditingController _exportPassphrase = TextEditingController();
  final TextEditingController _exportConfirm = TextEditingController();
  final TextEditingController _importSource = TextEditingController();
  final TextEditingController _importPassphrase = TextEditingController();

  bool _exportAll = true;
  bool _exportBusy = false;
  String? _exportStatus;
  String? _exportError;

  bool _previewBusy = false;
  bool _importBusy = false;
  TeamBundlePayload? _preview;
  String? _previewError;
  TeamBundleImportSummary? _summary;
  String? _importError;

  @override
  void dispose() {
    _exportPassphrase.dispose();
    _exportConfirm.dispose();
    _importSource.dispose();
    _importPassphrase.dispose();
    super.dispose();
  }

  Future<void> _export() async {
    final passphrase = _exportPassphrase.text;
    if (passphrase.isEmpty) {
      setState(() => _exportError = 'Enter a passphrase.');
      return;
    }
    if (passphrase != _exportConfirm.text) {
      setState(() => _exportError = 'The passphrases do not match.');
      return;
    }
    final selected = widget.controller.selectedCollection;
    if (!_exportAll && selected == null) {
      setState(() => _exportError = 'Select a collection to export.');
      return;
    }

    setState(() {
      _exportBusy = true;
      _exportError = null;
      _exportStatus = null;
    });
    try {
      final path = await widget.controller.exportTeamBundle(
        passphrase: passphrase,
        collectionId: _exportAll ? null : selected?.id,
      );
      if (!mounted) return;
      _exportPassphrase.clear();
      _exportConfirm.clear();
      setState(() {
        _exportBusy = false;
        _exportStatus = 'Exported to $path';
      });
    } on TeamBundleException catch (error) {
      if (!mounted) return;
      setState(() {
        _exportBusy = false;
        _exportError = error.message;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _exportBusy = false;
        _exportError = _describe(error);
      });
    }
  }

  Future<void> _previewImport() async {
    if (_importPassphrase.text.isEmpty) {
      setState(() {
        _previewError = 'Enter the bundle passphrase.';
        _preview = null;
        _summary = null;
      });
      return;
    }
    setState(() {
      _previewBusy = true;
      _previewError = null;
      _preview = null;
      _summary = null;
      _importError = null;
    });
    try {
      final payload = await widget.controller.previewTeamBundle(
        source: _importSource.text,
        passphrase: _importPassphrase.text,
      );
      if (!mounted) return;
      setState(() {
        _previewBusy = false;
        _preview = payload;
      });
    } on TeamBundleException catch (error) {
      if (!mounted) return;
      setState(() {
        _previewBusy = false;
        _previewError = error.message;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _previewBusy = false;
        _previewError = _describe(error);
      });
    }
  }

  Future<void> _import() async {
    final payload = _preview;
    if (payload == null) return;
    setState(() {
      _importBusy = true;
      _importError = null;
      _summary = null;
    });
    try {
      final summary = await widget.controller.importTeamBundle(payload);
      if (!mounted) return;
      _importPassphrase.clear();
      setState(() {
        _importBusy = false;
        _preview = null;
        _summary = summary;
      });
    } on TeamBundleException catch (error) {
      if (!mounted) return;
      setState(() {
        _importBusy = false;
        _importError = error.message;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _importBusy = false;
        _importError = _describe(error);
      });
    }
  }

  static String _describe(Object error) {
    final text = error.toString();
    if (text.startsWith('Exception: ')) return text.substring(11);
    if (text.startsWith('TeamBundleException: ')) return text.substring(21);
    return text;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 880 ? size.width - 48 : 760.0;
    final height = size.height < 820 ? size.height - 56 : 720.0;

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
              key: const ValueKey('api-team-bundle-dialog'),
              padding: const EdgeInsets.all(HtkSpace.x4),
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
                        'Team bundle',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('api-team-bundle-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close team bundle',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'A local encrypted file, not cloud sync. Move it to a '
                    'teammate however you like; secret variable values are '
                    'already absent from collection storage.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Row(
                    children: [
                      HtkTab(
                        key: const ValueKey('api-team-bundle-tab-export'),
                        label: 'Export',
                        selected: _tab == _BundleTab.export,
                        onTap: () => setState(() => _tab = _BundleTab.export),
                      ),
                      const SizedBox(width: HtkSpace.x4),
                      HtkTab(
                        key: const ValueKey('api-team-bundle-tab-import'),
                        label: 'Import',
                        selected: _tab == _BundleTab.import,
                        onTap: () => setState(() => _tab = _BundleTab.import),
                      ),
                      const Spacer(),
                      Text(
                        _tab == _BundleTab.export
                            ? '${widget.controller.collections.length} '
                                  'collection'
                                  '${widget.controller.collections.length == 1 ? '' : 's'} '
                                  'available'
                            : 'Paste an envelope or a file path',
                        style: HtkType.numeric.copyWith(color: c.textTertiary),
                      ),
                    ],
                  ),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x3),
                  Expanded(
                    child: SingleChildScrollView(
                      child: _tab == _BundleTab.export
                          ? _buildExport(c)
                          : _buildImport(c),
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

  Widget _buildExport(HtkPalette c) {
    final controller = widget.controller;
    final selected = controller.selectedCollection;
    final requests = controller.collections.fold<int>(
      0,
      (total, collection) => total + collection.requests.length,
    );
    final selectedRequests = selected?.requests.length ?? 0;
    final scopeCount = _exportAll
        ? controller.collections.length
        : (selected == null ? 0 : 1);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const HtkLabel('Collections'),
        const SizedBox(height: HtkSpace.x1),
        Row(
          children: [
            HtkTab(
              key: const ValueKey('api-team-bundle-scope-all'),
              label: 'All collections',
              count: controller.collections.length,
              selected: _exportAll,
              onTap: () => setState(() => _exportAll = true),
            ),
            const SizedBox(width: HtkSpace.x4),
            HtkTab(
              key: const ValueKey('api-team-bundle-scope-selected'),
              label: selected == null ? 'Selected collection' : selected.name,
              selected: !_exportAll,
              onTap: selected == null
                  ? null
                  : () => setState(() => _exportAll = false),
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x1),
        Text(
          '$scopeCount collection${scopeCount == 1 ? '' : 's'} · '
          '${_exportAll ? requests : selectedRequests} request'
          '${(_exportAll ? requests : selectedRequests) == 1 ? '' : 's'}',
          key: const ValueKey('api-team-bundle-export-count'),
          style: HtkType.body.copyWith(color: c.textSecondary),
        ),
        const SizedBox(height: HtkSpace.x3),
        const HtkLabel('Passphrase'),
        const SizedBox(height: HtkSpace.x1),
        _fieldBox(
          c,
          HtkTextField(
            key: const ValueKey('api-team-bundle-export-passphrase'),
            controller: _exportPassphrase,
            placeholder: 'Choose a passphrase for this file',
            obscureText: true,
            onChanged: (_) => setState(() => _exportError = null),
          ),
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('Confirm passphrase'),
        const SizedBox(height: HtkSpace.x1),
        _fieldBox(
          c,
          HtkTextField(
            key: const ValueKey('api-team-bundle-export-confirm'),
            controller: _exportConfirm,
            placeholder: 'Type it again',
            obscureText: true,
            onChanged: (_) => setState(() => _exportError = null),
          ),
        ),
        const SizedBox(height: HtkSpace.x4),
        Row(
          children: [
            HtkButton(
              key: const ValueKey('api-team-bundle-export-action'),
              label: _exportBusy ? 'Encrypting…' : 'Export to Downloads',
              icon: HtkIcon.download,
              kind: HtkButtonKind.signal,
              onPressed: _exportBusy ? null : () => unawaited(_export()),
            ),
            const SizedBox(width: HtkSpace.x3),
            Expanded(
              child: Text(
                _exportError ??
                    _exportStatus ??
                    'The file is written to the configured Downloads folder.',
                key: const ValueKey('api-team-bundle-export-status'),
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                style: HtkType.body.copyWith(
                  color: _exportError != null
                      ? c.danger
                      : (_exportStatus != null ? c.signal : c.textTertiary),
                ),
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildImport(HtkPalette c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const HtkLabel('Encrypted bundle or path'),
        const SizedBox(height: HtkSpace.x1),
        _fieldBox(
          c,
          HtkTextField(
            key: const ValueKey('api-team-bundle-import-source'),
            controller: _importSource,
            placeholder:
                'Paste {"format":"htk.team-bundle.encrypted", …} or '
                '/Users/me/Downloads/htk-team-bundle-….htkb',
            maxLines: 6,
            minHeight: 120,
            style: HtkType.dataStyle.copyWith(color: c.textPrimary),
            onChanged: (_) => setState(() {
              _preview = null;
              _previewError = null;
              _summary = null;
            }),
          ),
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('Passphrase'),
        const SizedBox(height: HtkSpace.x1),
        _fieldBox(
          c,
          HtkTextField(
            key: const ValueKey('api-team-bundle-import-passphrase'),
            controller: _importPassphrase,
            placeholder: 'Passphrase used when the bundle was exported',
            obscureText: true,
            onChanged: (_) => setState(() {
              _preview = null;
              _previewError = null;
              _summary = null;
            }),
          ),
        ),
        const SizedBox(height: HtkSpace.x3),
        Row(
          children: [
            HtkButton(
              key: const ValueKey('api-team-bundle-preview-action'),
              label: _previewBusy ? 'Decrypting…' : 'Decrypt & preview',
              icon: HtkIcon.certificate,
              kind: HtkButtonKind.outline,
              onPressed: _previewBusy || _importBusy
                  ? null
                  : () => unawaited(_previewImport()),
            ),
            const SizedBox(width: HtkSpace.x1),
            HtkButton(
              key: const ValueKey('api-team-bundle-import-action'),
              label: _importBusy ? 'Importing…' : 'Import',
              icon: HtkIcon.chevronRight,
              kind: HtkButtonKind.signal,
              onPressed: _preview == null || _previewBusy || _importBusy
                  ? null
                  : () => unawaited(_import()),
            ),
          ],
        ),
        if (_previewError != null) ...[
          const SizedBox(height: HtkSpace.x2),
          Text(
            _previewError!,
            key: const ValueKey('api-team-bundle-preview-error'),
            style: HtkType.body.copyWith(color: c.danger),
          ),
        ],
        if (_preview != null) ...[
          const SizedBox(height: HtkSpace.x3),
          Container(
            key: const ValueKey('api-team-bundle-preview'),
            padding: const EdgeInsets.all(HtkSpace.x3),
            decoration: BoxDecoration(
              color: c.canvas,
              borderRadius: const BorderRadius.all(HtkRadius.panel),
              border: Border.all(color: c.hairline),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  '${_preview!.collectionCount} collection'
                  '${_preview!.collectionCount == 1 ? '' : 's'} · '
                  'created ${_preview!.createdAt.toLocal()} · '
                  'HTK ${_preview!.appVersion}',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x2),
                for (final name in _preview!.collectionNames)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 2),
                    child: Text(
                      '• $name',
                      style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                    ),
                  ),
              ],
            ),
          ),
        ],
        if (_importError != null) ...[
          const SizedBox(height: HtkSpace.x2),
          Text(
            _importError!,
            key: const ValueKey('api-team-bundle-import-error'),
            style: HtkType.body.copyWith(color: c.danger),
          ),
        ],
        if (_summary != null) ...[
          const SizedBox(height: HtkSpace.x3),
          Text(
            'Added ${_summary!.added} collection'
            '${_summary!.added == 1 ? '' : 's'}'
            '${_summary!.renamed == 0 ? '' : '; renamed ${_summary!.renamed} on id collision'}'
            '.',
            key: const ValueKey('api-team-bundle-import-summary'),
            style: HtkType.bodyMedium.copyWith(color: c.signal),
          ),
          for (final warning in _summary!.warnings)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                warning,
                key: const ValueKey('api-team-bundle-import-warning'),
                style: HtkType.body.copyWith(color: c.warn),
              ),
            ),
        ],
      ],
    );
  }

  Widget _fieldBox(HtkPalette c, Widget child) {
    return Container(
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
      child: child,
    );
  }
}
