/// Unified API collection import dialog.
///
/// One modal handles Postman, OpenAPI 3 (JSON/YAML), `.http`, Insomnia, cURL,
/// HAR, Bruno and Requestly exports. The Format list defaults to Auto-detect; a file can be pasted,
/// typed as a path, chosen through the native file picker, or dragged onto the
/// app window. Choosing or dropping a file imports it immediately and reports
/// a clear mismatch when the selected format does not match the content.
library;

import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/api/api_workspace.dart';
import '../src/api/import_detect.dart';
import '../src/api/openapi.dart';
import '../src/platform/native_file_bridge.dart';

enum ApiImportChoice {
  auto,
  postman,
  openapi,
  httpFile,
  insomnia,
  curl,
  har,
  bruno,
  requestly,
}

extension ApiImportChoiceInfo on ApiImportChoice {
  String get label => switch (this) {
    ApiImportChoice.auto => 'Auto-detect',
    ApiImportChoice.postman => 'Postman collection',
    ApiImportChoice.openapi => 'OpenAPI 3 (JSON/YAML)',
    ApiImportChoice.httpFile => '.http file',
    ApiImportChoice.insomnia => 'Insomnia export',
    ApiImportChoice.curl => 'cURL command',
    ApiImportChoice.har => 'HAR 1.2 export',
    ApiImportChoice.bruno => 'Bruno request',
    ApiImportChoice.requestly => 'Requestly export',
  };

  String get description => switch (this) {
    ApiImportChoice.auto =>
      'Detect the format from the pasted document or selected file',
    ApiImportChoice.postman => 'Postman Collection v2.1 JSON',
    ApiImportChoice.openapi => 'OpenAPI 3.0 or 3.1 JSON/YAML document',
    ApiImportChoice.httpFile => 'JetBrains / VS Code .http request file',
    ApiImportChoice.insomnia => 'Insomnia v4 JSON export',
    ApiImportChoice.curl => 'One or more curl commands or a shell file path',
    ApiImportChoice.har =>
      'Browser DevTools HAR export imported as API requests',
    ApiImportChoice.bruno => 'Bruno .bru file or OpenCollection YAML request',
    ApiImportChoice.requestly => 'Requestly API Client .requestly.json export',
  };

  ApiImportFormat? get format => switch (this) {
    ApiImportChoice.auto => null,
    ApiImportChoice.postman => ApiImportFormat.postman,
    ApiImportChoice.openapi => ApiImportFormat.openapi,
    ApiImportChoice.httpFile => ApiImportFormat.httpFile,
    ApiImportChoice.insomnia => ApiImportFormat.insomnia,
    ApiImportChoice.curl => ApiImportFormat.curl,
    ApiImportChoice.har => ApiImportFormat.har,
    ApiImportChoice.bruno => ApiImportFormat.bruno,
    ApiImportChoice.requestly => ApiImportFormat.requestly,
  };

  List<String> get extensions => switch (this) {
    ApiImportChoice.auto => const [
      'json',
      'yaml',
      'yml',
      'http',
      'rest',
      'har',
      'bru',
      'sh',
      'curl',
    ],
    ApiImportChoice.postman => const ['json'],
    ApiImportChoice.openapi => const ['json', 'yaml', 'yml'],
    ApiImportChoice.httpFile => const ['http', 'rest'],
    ApiImportChoice.insomnia => const ['json'],
    ApiImportChoice.curl => const ['sh', 'curl', 'txt'],
    ApiImportChoice.har => const ['har', 'json'],
    ApiImportChoice.bruno => const ['bru', 'yml', 'yaml'],
    ApiImportChoice.requestly => const ['json'],
  };
}

String _formatLabel(ApiImportFormat format) => switch (format) {
  ApiImportFormat.postman => 'Postman collection',
  ApiImportFormat.openapi => 'OpenAPI 3 (JSON/YAML)',
  ApiImportFormat.httpFile => '.http file',
  ApiImportFormat.insomnia => 'Insomnia export',
  ApiImportFormat.curl => 'cURL command',
  ApiImportFormat.har => 'HAR 1.2 export',
  ApiImportFormat.bruno => 'Bruno request',
  ApiImportFormat.requestly => 'Requestly export',
};

class ApiImportDialog extends StatefulWidget {
  const ApiImportDialog({
    super.key,
    required this.controller,
    required this.onClose,
    this.filePicker,
    this.fileDrops,
    this.fileDragActive,
  });

  final ApiWorkspaceController controller;
  final VoidCallback onClose;

  /// Test/custom hook for the Choose file button. Defaults to the native
  /// Windows file dialog.
  final Future<String?> Function()? filePicker;

  /// Test/custom hook for files dropped onto the window. Defaults to the
  /// native `htk/files` bridge.
  final Stream<List<String>>? fileDrops;

  /// Test/custom hook for drag-hover state used to highlight the drop zone.
  final Stream<bool>? fileDragActive;

  @override
  State<ApiImportDialog> createState() => _ApiImportDialogState();
}

class _ApiImportDialogState extends State<ApiImportDialog> {
  late final TextEditingController _source;
  late final TextEditingController _name;
  StreamSubscription<List<String>>? _dropSubscription;
  StreamSubscription<bool>? _dragSubscription;

  ApiImportChoice _format = ApiImportChoice.auto;
  bool _formatMenuOpen = false;
  bool _busy = false;
  bool _choosing = false;
  bool _dragActive = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _source = TextEditingController();
    _name = TextEditingController();
    _subscribeFileEvents();
  }

  @override
  void didUpdateWidget(ApiImportDialog oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.fileDrops != widget.fileDrops ||
        oldWidget.fileDragActive != widget.fileDragActive) {
      _subscribeFileEvents();
    }
  }

  @override
  void dispose() {
    _dropSubscription?.cancel();
    _dragSubscription?.cancel();
    _source.dispose();
    _name.dispose();
    super.dispose();
  }

  void _subscribeFileEvents() {
    _dropSubscription?.cancel();
    _dragSubscription?.cancel();
    _dropSubscription =
        (widget.fileDrops ?? NativeFileBridge.instance.fileDrops).listen(
          _onFilesDropped,
        );
    _dragSubscription =
        (widget.fileDragActive ?? NativeFileBridge.instance.dragActive).listen(
          _onDragActive,
        );
  }

  void _onDragActive(bool active) {
    if (!mounted || _dragActive == active) return;
    setState(() => _dragActive = active);
  }

  String? _preferredDropPath(List<String> paths) {
    final cleaned = [
      for (final path in paths)
        if (path.trim().isNotEmpty) path.trim(),
    ];
    if (cleaned.isEmpty) return null;
    final extensions = _format.extensions;
    for (final path in cleaned) {
      final lower = path.toLowerCase();
      for (final extension in extensions) {
        if (lower.endsWith('.$extension')) return path;
      }
    }
    return cleaned.first;
  }

  void _onFilesDropped(List<String> paths) {
    if (!mounted) return;
    if (_dragActive) setState(() => _dragActive = false);
    if (_busy) return;
    final path = _preferredDropPath(paths);
    if (path == null) return;
    setState(() {
      _formatMenuOpen = false;
      _error = null;
      _source.text = path;
    });
    unawaited(_runImport());
  }

  Future<String?> _pickFile() {
    final picker = widget.filePicker;
    if (picker != null) return picker();
    return NativeFileBridge.instance.pickFile(
      title: 'Select ${_format.label}',
      extensions: _format.extensions,
    );
  }

  Future<void> _chooseFile() async {
    if (_busy || _choosing) return;
    setState(() {
      _choosing = true;
      _formatMenuOpen = false;
      _error = null;
    });
    String? path;
    try {
      path = await _pickFile();
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _choosing = false;
        _error = _describe(error);
      });
      return;
    }
    if (!mounted) return;
    setState(() => _choosing = false);
    final trimmed = path?.trim() ?? '';
    if (trimmed.isEmpty) return;
    _source.text = trimmed;
    await _runImport();
  }

  bool get _showPicker =>
      widget.filePicker != null || NativeFileBridge.instance.isSupported;

  bool _looksLikeDocument(String source) {
    final trimmed = source.trimLeft();
    if (trimmed.isEmpty) return false;
    if (trimmed.contains('\n')) return true;
    if (trimmed.startsWith('{') ||
        trimmed.startsWith('[') ||
        trimmed.startsWith('---') ||
        trimmed.startsWith('#') ||
        trimmed.startsWith('@') ||
        trimmed.startsWith('//')) {
      return true;
    }
    if (RegExp(
      r'^(openapi|swagger)\s*:',
      caseSensitive: false,
    ).hasMatch(trimmed)) {
      return true;
    }
    if (RegExp(
      r'^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+',
      caseSensitive: false,
    ).hasMatch(trimmed)) {
      return true;
    }
    if (RegExp(r'^curl(?:\.exe)?\s+', caseSensitive: false).hasMatch(trimmed)) {
      return true;
    }
    return false;
  }

  ({String content, String? path}) _readInput(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) {
      throw const FormatException(
        'Paste a document, enter a file path, or choose/drop a file.',
      );
    }
    if (_looksLikeDocument(trimmed)) return (content: raw, path: null);
    final file = File(trimmed);
    if (!file.existsSync()) {
      throw FormatException('File not found: $trimmed');
    }
    try {
      return (content: file.readAsStringSync(), path: trimmed);
    } catch (error) {
      throw FormatException('Could not read "$trimmed": $error');
    }
  }

  String _mismatchMessage(
    ApiImportFormat selected,
    ApiImportFormat detected, {
    String? filePath,
  }) {
    final source = filePath == null ? 'The content' : 'The selected file';
    final selectedLabel = _formatLabel(selected);
    final detectedLabel = _formatLabel(detected);
    return 'Format mismatch: $selectedLabel was selected, but $source looks '
        'like $detectedLabel. Change Format to Auto-detect or $detectedLabel, '
        'or choose a $selectedLabel file.';
  }

  Future<void> _runImport() async {
    if (_busy) return;
    final raw = _source.text.trim();
    if (raw.isEmpty) {
      setState(() {
        _error = 'Paste a document, enter a file path, or choose/drop a file.';
        _formatMenuOpen = false;
      });
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
      _formatMenuOpen = false;
    });
    try {
      final input = _readInput(raw);
      final detected = detectApiImportFormat(input.content);
      final selected = _format.format;
      final ApiImportFormat target;
      if (selected == null) {
        if (detected == null) {
          throw const FormatException(
            'Could not detect the import format. Choose Postman, OpenAPI 3, '
            '.http, Insomnia, cURL, HAR, Bruno or Requestly in the Format '
            'list.',
          );
        }
        target = detected;
      } else {
        if (detected != null && detected != selected) {
          throw FormatException(
            _mismatchMessage(selected, detected, filePath: input.path),
          );
        }
        target = selected;
      }
      final name = _name.text.trim();
      final collectionName = name.isEmpty ? null : name;
      switch (target) {
        case ApiImportFormat.postman:
          await widget.controller.importPostman(
            input.content,
            name: collectionName,
          );
        case ApiImportFormat.openapi:
          final result = importOpenApi(input.content, name: collectionName);
          await widget.controller.saveImportedOpenApi(result);
          if (result.warnings.isNotEmpty) {
            widget.controller.importWarnings = [
              ...result.warnings,
              ...widget.controller.importWarnings,
            ];
          }
        case ApiImportFormat.httpFile:
          await widget.controller.importHttpRequests(
            input.content,
            name: collectionName,
          );
        case ApiImportFormat.insomnia:
          await widget.controller.importInsomnia(
            input.content,
            name: collectionName,
          );
        case ApiImportFormat.curl:
          await widget.controller.importCurl(
            input.content,
            name: collectionName,
          );
        case ApiImportFormat.har:
          await widget.controller.importHarCollection(
            input.content,
            name: collectionName,
          );
        case ApiImportFormat.bruno:
          await widget.controller.importBruno(
            input.content,
            name: collectionName,
          );
        case ApiImportFormat.requestly:
          await widget.controller.importRequestly(
            input.content,
            name: collectionName,
          );
      }
      if (!mounted) return;
      widget.onClose();
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _describe(error);
      });
    }
  }

  static String _describe(Object error) {
    final text = error.toString();
    for (final prefix in const ['Exception: ', 'FormatException: ']) {
      if (text.startsWith(prefix)) return text.substring(prefix.length);
    }
    return text;
  }

  void _selectFormat(ApiImportChoice format) {
    setState(() {
      _format = format;
      _formatMenuOpen = false;
      _error = null;
    });
  }

  void _close() {
    if (_busy) return;
    widget.onClose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final maxHeight = math.max(320.0, size.height - 48);
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            key: const ValueKey('api-import-barrier'),
            behavior: HitTestBehavior.opaque,
            onTap: _close,
            child: ColoredBox(color: c.canvas.withValues(alpha: 0.78)),
          ),
        ),
        Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: 700, maxHeight: maxHeight),
              child: Container(
                key: const ValueKey('api-import-dialog'),
                decoration: BoxDecoration(
                  color: c.surface,
                  border: Border.all(color: c.borderStrong),
                  borderRadius: const BorderRadius.all(HtkRadius.panel),
                ),
                child: SingleChildScrollView(
                  padding: const EdgeInsets.all(HtkSpace.x5),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _header(c),
                      const SizedBox(height: 4),
                      Text(
                        'Import a Postman collection, OpenAPI 3 spec, .http '
                        'file, Insomnia export, cURL command, HAR export, '
                        'Bruno request or Requestly export. Paste a document, '
                        'choose a file, or drag and drop it here.',
                        style: HtkType.body.copyWith(color: c.textSecondary),
                      ),
                      const SizedBox(height: HtkSpace.x4),
                      const HtkLabel('Format'),
                      const SizedBox(height: HtkSpace.x1),
                      _formatDropdown(c),
                      if (_formatMenuOpen) ...[
                        const SizedBox(height: HtkSpace.x1),
                        _formatOptions(c),
                      ],
                      const SizedBox(height: HtkSpace.x3),
                      _sourceHeader(c),
                      const SizedBox(height: HtkSpace.x1),
                      _sourceField(c),
                      const SizedBox(height: HtkSpace.x1),
                      _dropHint(c),
                      const SizedBox(height: HtkSpace.x3),
                      const HtkLabel('Collection name (optional)'),
                      const SizedBox(height: HtkSpace.x1),
                      Container(
                        decoration: BoxDecoration(
                          color: c.canvas,
                          border: Border.all(color: c.hairline),
                          borderRadius: const BorderRadius.all(
                            HtkRadius.control,
                          ),
                        ),
                        padding: const EdgeInsets.symmetric(
                          horizontal: HtkSpace.x2,
                        ),
                        child: HtkTextField(
                          key: const ValueKey('api-import-name'),
                          controller: _name,
                          placeholder: 'Imported collection',
                          style: HtkType.body.copyWith(color: c.textPrimary),
                        ),
                      ),
                      const SizedBox(height: HtkSpace.x4),
                      Row(
                        children: [
                          HtkButton(
                            key: const ValueKey('api-import-submit'),
                            label: _busy ? 'Importing…' : 'Import',
                            icon: HtkIcon.chevronRight,
                            kind: HtkButtonKind.signal,
                            onPressed: _busy
                                ? null
                                : () => unawaited(_runImport()),
                          ),
                        ],
                      ),
                      if (_error != null) ...[
                        const SizedBox(height: HtkSpace.x3),
                        Container(
                          padding: const EdgeInsets.all(HtkSpace.x2),
                          decoration: BoxDecoration(
                            color: c.danger.withValues(alpha: 0.08),
                            border: Border.all(
                              color: c.danger.withValues(alpha: 0.35),
                            ),
                            borderRadius: const BorderRadius.all(
                              HtkRadius.control,
                            ),
                          ),
                          child: Semantics(
                            liveRegion: true,
                            child: Text(
                              _error!,
                              key: const ValueKey('api-import-error'),
                              style: HtkType.body.copyWith(color: c.danger),
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _header(HtkPalette c) {
    return Row(
      children: [
        HtkGlyph(HtkIcon.folder, size: 20, color: c.signal),
        const SizedBox(width: HtkSpace.x2),
        Expanded(
          child: Semantics(
            header: true,
            child: Text(
              'Import API collection',
              style: HtkType.title.copyWith(color: c.textPrimary),
            ),
          ),
        ),
        HtkButton(
          key: const ValueKey('api-import-close'),
          label: 'Close',
          icon: HtkIcon.close,
          kind: HtkButtonKind.quiet,
          onPressed: _busy ? null : _close,
        ),
      ],
    );
  }

  Widget _formatDropdown(HtkPalette c) {
    return GestureDetector(
      key: const ValueKey('api-import-format'),
      behavior: HitTestBehavior.opaque,
      onTap: _busy
          ? null
          : () => setState(() {
              _formatMenuOpen = !_formatMenuOpen;
            }),
      child: Container(
        height: 34,
        padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
        decoration: BoxDecoration(
          color: c.canvas,
          border: Border.all(
            color: _formatMenuOpen ? c.signal : c.borderStrong,
          ),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        child: Row(
          children: [
            Expanded(
              child: Text(
                _format.label,
                key: const ValueKey('api-import-format-label'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
              ),
            ),
            Transform.rotate(
              angle: _formatMenuOpen ? math.pi / 2 : 0,
              child: HtkGlyph(
                HtkIcon.chevronRight,
                size: 12,
                color: c.textTertiary,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _formatOptions(HtkPalette c) {
    return Container(
      key: const ValueKey('api-import-format-options'),
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.borderStrong),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (
            var index = 0;
            index < ApiImportChoice.values.length;
            index++
          ) ...[
            if (index > 0) const Hairline(),
            _formatOption(c, ApiImportChoice.values[index]),
          ],
        ],
      ),
    );
  }

  Widget _formatOption(HtkPalette c, ApiImportChoice option) {
    final selected = option == _format;
    return GestureDetector(
      key: ValueKey('api-import-format-option-${option.name}'),
      behavior: HitTestBehavior.opaque,
      onTap: () => _selectFormat(option),
      child: Container(
        color: selected ? c.signalDim : const Color(0x00000000),
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x2,
          vertical: 7,
        ),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    option.label,
                    style: HtkType.bodyMedium.copyWith(
                      color: selected ? c.textPrimary : c.textSecondary,
                    ),
                  ),
                  Text(
                    option.description,
                    style: HtkType.body.copyWith(
                      color: c.textTertiary,
                      fontSize: 11,
                      height: 15 / 11,
                    ),
                  ),
                ],
              ),
            ),
            if (selected) ...[
              const SizedBox(width: HtkSpace.x2),
              Text(
                'selected',
                style: HtkType.pill.copyWith(color: c.signal, fontSize: 9),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _sourceHeader(HtkPalette c) {
    return Row(
      children: [
        const Expanded(child: HtkLabel('Document, path, or file')),
        if (_showPicker) ...[
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            key: const ValueKey('api-import-choose-file'),
            label: _choosing ? 'Choosing…' : 'Choose file',
            icon: HtkIcon.folder,
            onPressed: (_busy || _choosing)
                ? null
                : () => unawaited(_chooseFile()),
          ),
        ],
      ],
    );
  }

  Widget _sourceField(HtkPalette c) {
    return Container(
      decoration: BoxDecoration(
        color: _dragActive
            ? Color.alphaBlend(c.signal.withValues(alpha: 0.10), c.canvas)
            : c.canvas,
        border: Border.all(color: _dragActive ? c.signal : c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x2,
        vertical: HtkSpace.x1,
      ),
      child: HtkTextField(
        key: const ValueKey('api-import-source'),
        controller: _source,
        placeholder: 'Paste a Postman, OpenAPI, .http, Insomnia, cURL, HAR, Bruno or Requestly document, or a file path',
        maxLines: 8,
        minHeight: 168,
        style: HtkType.dataStyle.copyWith(color: c.textPrimary),
        onSubmitted: (_) => _runImport(),
      ),
    );
  }

  Widget _dropHint(HtkPalette c) {
    return Row(
      children: [
        HtkGlyph(
          HtkIcon.download,
          size: 12,
          color: _dragActive ? c.signal : c.textTertiary,
        ),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            _dragActive
                ? 'Drop the file to import it as ${_format.label}.'
                : 'Drag and drop a file anywhere in this window.',
            key: const ValueKey('api-import-drop-hint'),
            style: HtkType.body.copyWith(
              color: _dragActive ? c.signal : c.textTertiary,
              fontSize: 11.5,
              height: 16 / 11.5,
            ),
          ),
        ),
      ],
    );
  }
}
