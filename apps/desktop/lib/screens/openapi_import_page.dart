/// OpenAPI 3 JSON or YAML import panel.
///
/// Standalone on purpose: the host mounts it on the API page and supplies
/// [OpenApiImportPage.onImport]. There is no file picker: paste JSON or YAML,
/// or type/paste a path and let [importOpenApiSource] read it.
library;

import 'dart:io';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/api/api_models.dart';
import '../src/api/openapi.dart';

/// True when [source] looks like a pasted JSON document rather than a path.
bool looksLikeOpenApiJson(String source) => source.trimLeft().startsWith('{');

/// True when [source] is pasted document text (JSON or YAML) rather than a
/// filesystem path.
bool looksLikeOpenApiDocument(String source) {
  final trimmed = source.trimLeft();
  if (trimmed.isEmpty) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('---')) return true;
  if (RegExp(r'^openapi\s*:', multiLine: true).hasMatch(trimmed)) return true;
  // Multi-line text cannot be a path; treat it as a YAML document so the
  // importer reports the real problem instead of "file not found".
  return trimmed.contains('\n');
}

/// Default import callback for hosts: paste a document or read a file path,
/// then run [importOpenApi]. Name is optional.
Future<OpenApiImportResult> importOpenApiSource(
  String source, {
  String? name,
}) async {
  final trimmed = source.trim();
  if (trimmed.isEmpty) {
    throw const FormatException(
      'Paste an OpenAPI 3 JSON or YAML document or enter a path to one.',
    );
  }
  final document = looksLikeOpenApiDocument(trimmed)
      ? trimmed
      : await File(trimmed).readAsString();
  return importOpenApi(document, name: name);
}

/// What the page asks the host to do. Return the converter result so the page
/// can show counts and warnings; the host usually delegates to
/// [importOpenApiSource].
typedef OpenApiImportCallback = Future<OpenApiImportResult> Function(
  String source,
  String name,
);

class OpenApiImportPage extends StatefulWidget {
  const OpenApiImportPage({
    super.key,
    required this.onImport,
    this.onImported,
    this.onClose,
    this.initialSource = '',
    this.initialName = '',
  });

  final OpenApiImportCallback onImport;

  /// Optional prefill from the auto-detect import flow.
  final String initialSource;
  final String initialName;

  /// Called after a successful import, e.g. to select the new collection.
  final ValueChanged<ApiCollection>? onImported;

  /// Optional close action for hosts that mount the page in a panel.
  final VoidCallback? onClose;

  @override
  State<OpenApiImportPage> createState() => _OpenApiImportPageState();
}

class _OpenApiImportPageState extends State<OpenApiImportPage> {
  static const int _maxShownWarnings = 20;

  late final TextEditingController _source;
  late final TextEditingController _name;

  bool _busy = false;
  String? _error;
  String? _status;
  OpenApiImportResult? _result;

  @override
  void initState() {
    super.initState();
    _source = TextEditingController(text: widget.initialSource);
    _name = TextEditingController(text: widget.initialName);
  }

  @override
  void dispose() {
    _source.dispose();
    _name.dispose();
    super.dispose();
  }

  Future<void> _import() async {
    final source = _source.text.trim();
    if (source.isEmpty) {
      setState(() {
        _error =
            'Paste an OpenAPI 3 JSON or YAML document or enter a path to one.';
        _status = null;
        _result = null;
      });
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
      _status = null;
      _result = null;
    });
    try {
      final result = await widget.onImport(source, _name.text.trim());
      if (!mounted) return;
      setState(() {
        _busy = false;
        _result = result;
        _status = _statusFor(result);
      });
      widget.onImported?.call(result.collection);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _describe(error);
      });
    }
  }

  static String _statusFor(OpenApiImportResult result) {
    final requests = result.requestCount;
    final folders = result.folderCount;
    return 'Imported $requests ${requests == 1 ? 'request' : 'requests'} in '
        '$folders ${folders == 1 ? 'folder' : 'folders'} into '
        '"${result.collection.name}".';
  }

  static String _describe(Object error) {
    final text = error.toString();
    for (final prefix in const ['Exception: ', 'FormatException: ']) {
      if (text.startsWith(prefix)) return text.substring(prefix.length);
    }
    return text;
  }

  void _clear() {
    setState(() {
      _source.clear();
      _name.clear();
      _error = null;
      _status = null;
      _result = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final warnings = _result?.warnings ?? const <String>[];
    return ColoredBox(
      color: c.canvas,
      child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(HtkSpace.x5),
          child: Container(
            constraints: const BoxConstraints(maxWidth: 720),
            padding: const EdgeInsets.all(HtkSpace.x5),
            decoration: BoxDecoration(
              color: c.surface,
              border: Border.all(color: c.hairline),
              borderRadius: const BorderRadius.all(HtkRadius.panel),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    HtkGlyph(HtkIcon.globe, size: 20, color: c.signal),
                    const SizedBox(width: HtkSpace.x2),
                    Expanded(
                      child: Semantics(
                        header: true,
                        child: Text(
                          'Import OpenAPI',
                          style: HtkType.title.copyWith(color: c.textPrimary),
                        ),
                      ),
                    ),
                    if (widget.onClose != null)
                      HtkButton(
                        key: const ValueKey('openapi-import-close'),
                        label: 'Close',
                        icon: HtkIcon.close,
                        kind: HtkButtonKind.quiet,
                        onPressed: widget.onClose,
                      ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'An OpenAPI 3.0/3.1 JSON or YAML document becomes one '
                  'collection. Tags become folders, servers become the baseUrl '
                  'variable, and parameters, bodies and security schemes become '
                  'request rows.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x4),
                const HtkLabel('OpenAPI JSON/YAML document or path'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x2,
                    vertical: HtkSpace.x1,
                  ),
                  child: HtkTextField(
                    key: const ValueKey('openapi-import-source'),
                    controller: _source,
                    placeholder:
                        'Paste {"openapi":"3.0.3", …} or openapi: 3.0.3 … '
                        'here, or /Users/me/Downloads/openapi.yaml',
                    maxLines: 8,
                    minHeight: 168,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                    onSubmitted: (_) => _import(),
                  ),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Collection name (optional)'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
                  child: HtkTextField(
                    key: const ValueKey('openapi-import-name'),
                    controller: _name,
                    placeholder: 'OpenAPI import',
                    style: HtkType.body.copyWith(color: c.textPrimary),
                  ),
                ),
                const SizedBox(height: HtkSpace.x4),
                Row(
                  children: [
                    HtkButton(
                      key: const ValueKey('openapi-import-submit'),
                      label: _busy ? 'Importing…' : 'Import',
                      icon: HtkIcon.chevronRight,
                      kind: HtkButtonKind.signal,
                      onPressed: _busy ? null : _import,
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    HtkButton(
                      key: const ValueKey('openapi-import-clear'),
                      label: 'Clear',
                      kind: HtkButtonKind.quiet,
                      onPressed: _busy ? null : _clear,
                    ),
                  ],
                ),
                if (_error != null) ...[
                  const SizedBox(height: HtkSpace.x3),
                  Semantics(
                    liveRegion: true,
                    child: Text(
                      _error!,
                      key: const ValueKey('openapi-import-error'),
                      style: HtkType.body.copyWith(color: c.danger),
                    ),
                  ),
                ],
                if (_status != null) ...[
                  const SizedBox(height: HtkSpace.x3),
                  Semantics(
                    liveRegion: true,
                    child: Text(
                      _status!,
                      key: const ValueKey('openapi-import-status'),
                      style: HtkType.body.copyWith(color: c.signal),
                    ),
                  ),
                ],
                if (warnings.isNotEmpty) ...[
                  const SizedBox(height: HtkSpace.x3),
                  HtkLabel('Warnings (${warnings.length})', color: c.warn),
                  const SizedBox(height: HtkSpace.x1),
                  Semantics(
                    label: 'Import warnings',
                    container: true,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        for (var i = 0; i < warnings.length; i++)
                          if (i < _maxShownWarnings)
                            Padding(
                              padding: const EdgeInsets.only(
                                bottom: HtkSpace.x1,
                              ),
                              child: Text(
                                '• ${warnings[i]}',
                                key: ValueKey('openapi-import-warning-$i'),
                                style: HtkType.body.copyWith(color: c.warn),
                              ),
                            ),
                        if (warnings.length > _maxShownWarnings)
                          Text(
                            'and ${warnings.length - _maxShownWarnings} more '
                            'warnings.',
                            key: const ValueKey('openapi-import-warnings-more'),
                            style: HtkType.body.copyWith(
                              color: c.textSecondary,
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
