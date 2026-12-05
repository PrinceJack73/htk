import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/api/api_workspace.dart';
import '../src/share/team_bundle.dart';
import '../src/share/team_share_client.dart';
import '../src/share/team_share_settings.dart';

enum _BundleTab { export, import }

/// Builds a relay client for one operation. Tests can inject a fake client.
typedef TeamShareClientFactory = TeamShareClient Function(
  String relayUrl,
  String? token,
);

/// Writes the link to the clipboard. Tests can capture it without a platform
/// clipboard mock.
typedef TeamShareClipboardWriter = Future<void> Function(String text);

/// Encrypted-file and relay export/import for API collections.
///
/// Local files remain the primary path. Relay upload only happens when the
/// user presses **Upload & copy link**, and the passphrase is only ever used
/// locally for encryption/decryption.
class TeamBundleDialog extends StatefulWidget {
  const TeamBundleDialog({
    super.key,
    required this.controller,
    required this.onClose,
    this.shareSettingsStore,
    this.shareClientFactory,
    this.copyToClipboard,
  });

  final ApiWorkspaceController controller;
  final VoidCallback onClose;

  /// Injectable relay settings. Defaults to `~/.htk/team_share.json` plus the
  /// controller's SecretStore.
  final TeamShareSettingsStore? shareSettingsStore;

  /// Injectable client factory; defaults to a real [TeamShareClient].
  final TeamShareClientFactory? shareClientFactory;

  /// Injectable clipboard writer; defaults to the platform clipboard.
  final TeamShareClipboardWriter? copyToClipboard;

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

  bool _uploadBusy = false;
  String? _uploadStatus;
  String? _uploadError;
  String? _shareLink;
  DateTime? _shareExpiry;

  bool _shareLoading = true;
  String? _shareConfigError;
  TeamShareSettings _shareSettings = TeamShareSettings.defaults;
  String? _shareToken;
  late final TeamShareSettingsStore _shareStore;

  bool _previewBusy = false;
  bool _importBusy = false;
  TeamBundlePayload? _preview;
  String? _previewError;
  String? _importDownloadStatus;
  TeamBundleImportSummary? _summary;
  String? _importError;

  @override
  void initState() {
    super.initState();
    _shareStore =
        widget.shareSettingsStore ??
        TeamShareSettingsStore(secrets: widget.controller.secretStore);
    unawaited(_loadShareSettings());
  }

  @override
  void dispose() {
    _exportPassphrase.dispose();
    _exportConfirm.dispose();
    _importSource.dispose();
    _importPassphrase.dispose();
    super.dispose();
  }

  Future<void> _loadShareSettings() async {
    try {
      final settings = await _shareStore.load();
      final token = await _shareStore.readToken();
      if (!mounted) return;
      setState(() {
        _shareSettings = settings;
        _shareToken = token;
        _shareLoading = false;
        _shareConfigError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _shareLoading = false;
        _shareConfigError = 'Could not load relay settings: $error';
      });
    }
  }

  bool _checkExportInput() {
    final passphrase = _exportPassphrase.text;
    if (passphrase.isEmpty) {
      setState(() => _exportError = 'Enter a passphrase.');
      return false;
    }
    if (passphrase != _exportConfirm.text) {
      setState(() => _exportError = 'The passphrases do not match.');
      return false;
    }
    if (!_exportAll && widget.controller.selectedCollection == null) {
      setState(() => _exportError = 'Select a collection to export.');
      return false;
    }
    return true;
  }

  Future<void> _export() async {
    if (!_checkExportInput()) return;
    final selected = widget.controller.selectedCollection;

    setState(() {
      _exportBusy = true;
      _exportError = null;
      _exportStatus = null;
      _uploadError = null;
      _uploadStatus = null;
    });
    try {
      final path = await widget.controller.exportTeamBundle(
        passphrase: _exportPassphrase.text,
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

  Future<void> _uploadAndCopy() async {
    if (!_checkExportInput() || _uploadBusy) return;
    if (_shareLoading) {
      setState(() {
        _uploadError = 'Relay settings are still loading.';
        _uploadStatus = null;
      });
      return;
    }
    final settings = _shareSettings;
    if (!settings.enabled || settings.relayUrl.trim().isEmpty) {
      setState(() {
        _uploadError =
            'Relay sharing is off. Configure a relay in Settings → '
            'Team sharing first.';
        _uploadStatus = null;
      });
      return;
    }
    final selected = widget.controller.selectedCollection;
    setState(() {
      _uploadBusy = true;
      _uploadError = null;
      _uploadStatus = null;
      _shareLink = null;
      _shareExpiry = null;
    });
    TeamShareClient? client;
    try {
      final envelope = await widget.controller.buildTeamBundleEnvelope(
        passphrase: _exportPassphrase.text,
        collectionId: _exportAll ? null : selected?.id,
      );
      client = _shareClient(settings.relayUrl, _shareToken);
      final result = await client.upload(envelope);
      if (!mounted) return;
      setState(() {
        _uploadBusy = false;
        _shareLink = result.shareLink;
        _shareExpiry = result.expiresAt;
        _uploadStatus = 'Uploaded the bundle.';
      });
      try {
        await _writeClipboard(result.shareLink);
        if (!mounted) return;
        setState(() {
          _uploadStatus = 'Uploaded and copied the link to the clipboard.';
        });
      } catch (error) {
        if (!mounted) return;
        setState(() {
          _uploadError =
              'Uploaded, but could not copy the link: ${_describe(error)}';
        });
      }
    } on TeamBundleException catch (error) {
      if (!mounted) return;
      setState(() {
        _uploadBusy = false;
        _uploadError = error.message;
      });
    } on TeamShareException catch (error) {
      if (!mounted) return;
      setState(() {
        _uploadBusy = false;
        _uploadError = error.message;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _uploadBusy = false;
        _uploadError = _describe(error);
      });
    } finally {
      client?.close();
    }
  }

  Future<void> _copyShareLink() async {
    final link = _shareLink;
    if (link == null) return;
    try {
      await _writeClipboard(link);
      if (!mounted) return;
      setState(() {
        _uploadStatus = 'Link copied to the clipboard.';
        _uploadError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() => _uploadError = 'Could not copy the link: $error');
    }
  }

  TeamShareClient _shareClient(String relayUrl, String? token) {
    final factory = widget.shareClientFactory;
    if (factory != null) return factory(relayUrl, token);
    return TeamShareClient(relayUrl: relayUrl, bearerToken: token);
  }

  Future<void> _writeClipboard(String text) async {
    final writer = widget.copyToClipboard;
    if (writer != null) return writer(text);
    await Clipboard.setData(ClipboardData(text: text));
  }

  Future<void> _previewImport() async {
    if (_importPassphrase.text.isEmpty) {
      setState(() {
        _previewError = 'Enter the bundle passphrase.';
        _preview = null;
        _summary = null;
        _importDownloadStatus = null;
      });
      return;
    }
    final source = _importSource.text.trim();
    final link = TeamShareClient.parseShareLink(source);
    if (link == null && _looksLikeHttpUrl(source)) {
      setState(() {
        _previewBusy = false;
        _preview = null;
        _summary = null;
        _importDownloadStatus = null;
        _previewError =
            'That relay URL has no bundle id. Paste a share link ending in '
            '/s/<id>.';
      });
      return;
    }
    setState(() {
      _previewBusy = true;
      _previewError = null;
      _preview = null;
      _summary = null;
      _importError = null;
      _importDownloadStatus = null;
    });
    TeamShareClient? client;
    try {
      var document = source;
      if (link != null) {
        client = _shareClient(link.relayUrl, _tokenForLink(link));
        if (mounted) {
          setState(() {
            _importDownloadStatus = 'Downloading from ${link.relayUrl}…';
          });
        }
        document = await client.downloadByLink(source);
        if (!mounted) return;
        setState(() {
          _importDownloadStatus = 'Downloaded the encrypted bundle.';
        });
      }
      final payload = await widget.controller.previewTeamBundle(
        source: document,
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
    } on TeamShareException catch (error) {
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
    } finally {
      client?.close();
    }
  }

  /// Keep the bearer token on the configured relay only: a pasted link for a
  /// different host must never receive it.
  String? _tokenForLink(TeamShareLink link) {
    final configured = normalizeTeamRelayUrl(_shareSettings.relayUrl);
    if (configured.isEmpty) return null;
    if (configured.toLowerCase() != link.relayUrl.toLowerCase()) return null;
    return _shareToken;
  }

  static bool _looksLikeHttpUrl(String value) {
    final uri = Uri.tryParse(value);
    return uri != null &&
        (uri.scheme == 'http' || uri.scheme == 'https') &&
        uri.host.isNotEmpty;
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
                    'An encrypted file or self-hosted relay link, not cloud '
                    'sync. Passphrases never leave this Mac and secret '
                    'variable values are already absent from collection '
                    'storage.',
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
                            : 'Paste an envelope, path or relay link',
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
        Wrap(
          spacing: HtkSpace.x3,
          runSpacing: HtkSpace.x2,
          children: [
            HtkButton(
              key: const ValueKey('api-team-bundle-export-action'),
              label: _exportBusy ? 'Encrypting…' : 'Export to Downloads',
              icon: HtkIcon.download,
              kind: HtkButtonKind.signal,
              onPressed: _exportBusy || _uploadBusy
                  ? null
                  : () => unawaited(_export()),
            ),
            HtkButton(
              key: const ValueKey('api-team-bundle-upload-action'),
              label: _uploadBusy ? 'Uploading…' : 'Upload & copy link',
              icon: HtkIcon.copy,
              kind: HtkButtonKind.outline,
              onPressed: _exportBusy || _uploadBusy
                  ? null
                  : () => unawaited(_uploadAndCopy()),
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        Text(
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
        const SizedBox(height: HtkSpace.x3),
        Container(
          key: const ValueKey('api-team-bundle-share'),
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
                _shareConfigError ??
                    (_shareLoading
                        ? 'Loading relay configuration…'
                        : !_shareSettings.enabled
                        ? 'Relay sharing is off. Configure a relay in '
                              'Settings → Team sharing to upload.'
                        : _shareSettings.relayUrl.trim().isEmpty
                        ? 'No relay URL is configured. Set one in Settings → '
                              'Team sharing.'
                        : 'Uploads go to ${_shareSettings.relayUrl}. '
                              'Passphrases are never sent to the relay.'),
                key: const ValueKey('api-team-bundle-share-config'),
                style: HtkType.body.copyWith(
                  color: _shareConfigError != null ? c.danger : c.textTertiary,
                ),
              ),
              if (_shareLink != null) ...[
                const SizedBox(height: HtkSpace.x2),
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        _shareLink!,
                        key: const ValueKey('api-team-bundle-share-link'),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    HtkButton(
                      key: const ValueKey('api-team-bundle-copy-link'),
                      label: 'Copy',
                      icon: HtkIcon.copy,
                      kind: HtkButtonKind.quiet,
                      onPressed: () => unawaited(_copyShareLink()),
                    ),
                  ],
                ),
                const SizedBox(height: HtkSpace.x1),
                Text(
                  _shareExpiry == null
                      ? 'The relay did not report an expiry.'
                      : 'Expires ${_shareExpiry!.toLocal()}.',
                  key: const ValueKey('api-team-bundle-share-expiry'),
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
              if (_uploadStatus != null) ...[
                const SizedBox(height: HtkSpace.x1),
                Text(
                  _uploadStatus!,
                  key: const ValueKey('api-team-bundle-upload-status'),
                  style: HtkType.body.copyWith(color: c.signal),
                ),
              ],
              if (_uploadError != null) ...[
                const SizedBox(height: HtkSpace.x1),
                Text(
                  _uploadError!,
                  key: const ValueKey('api-team-bundle-upload-error'),
                  style: HtkType.body.copyWith(color: c.danger),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildImport(HtkPalette c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const HtkLabel('Encrypted bundle, path or relay link'),
        const SizedBox(height: HtkSpace.x1),
        _fieldBox(
          c,
          HtkTextField(
            key: const ValueKey('api-team-bundle-import-source'),
            controller: _importSource,
            placeholder:
                'Paste {"format":"htk.team-bundle.encrypted", …}, '
                '/Users/me/Downloads/htk-team-bundle-….htkb or a relay link '
                'like https://relay.example/s/abc123',
            maxLines: 6,
            minHeight: 120,
            style: HtkType.dataStyle.copyWith(color: c.textPrimary),
            onChanged: (_) => setState(() {
              _preview = null;
              _previewError = null;
              _importDownloadStatus = null;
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
              _importDownloadStatus = null;
              _summary = null;
            }),
          ),
        ),
        const SizedBox(height: HtkSpace.x3),
        Row(
          children: [
            HtkButton(
              key: const ValueKey('api-team-bundle-preview-action'),
              label: _previewBusy
                  ? 'Working…'
                  : TeamShareClient.parseShareLink(_importSource.text.trim()) !=
                        null
                  ? 'Download & preview'
                  : 'Decrypt & preview',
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
        if (_importDownloadStatus != null) ...[
          const SizedBox(height: HtkSpace.x2),
          Text(
            _importDownloadStatus!,
            key: const ValueKey('api-team-bundle-download-status'),
            style: HtkType.body.copyWith(color: c.signal),
          ),
        ],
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
