/// HAR 1.2 import page.
///
/// Standalone on purpose: the host mounts it wherever the session picker grows
/// an "Import HAR" action. There is no file picker (and no new package): paste
/// the document into the field, or type/paste a path and let
/// [importHarWithClient] read it.
library;

import 'dart:async';
import 'dart:io';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';

/// One import the page asks the host to perform.
@immutable
class HarImportRequest {
  const HarImportRequest({required this.source, this.name = ''});

  /// A HAR document or a path to one.
  final String source;

  /// Optional session display name; blank lets the daemon choose.
  final String name;

  /// A pasted JSON document (as opposed to a file path).
  bool get isPaste {
    final trimmed = source.trimLeft();
    return trimmed.startsWith('{') || trimmed.startsWith('[');
  }

  bool get isFile => !isPaste;
}

/// What a successful import produced. Mirrors the daemon's closed session.
@immutable
class HarImportOutcome {
  const HarImportOutcome({
    required this.sessionId,
    required this.sessionName,
    this.requestCount = 0,
  });

  final String sessionId;
  final String sessionName;
  final int requestCount;
}

/// The page's only dependency: perform an import. Tests fake this; the host
/// wires it to [importHarWithClient] or its own daemon call.
typedef HarImportCallback = Future<HarImportOutcome> Function(
  HarImportRequest request,
);

/// Default callback implementation: read a path when the source is not JSON,
/// then call the daemon's `ImportHar` RPC.
Future<HarImportOutcome> importHarWithClient(
  CaptureClient client,
  HarImportRequest request,
) async {
  final source = request.isFile
      ? await File(request.source.trim()).readAsString()
      : request.source;
  final session = await client.importHar(source, name: request.name.trim());
  return HarImportOutcome(
    sessionId: session.id,
    sessionName: session.name,
    requestCount: session.requestCount.toInt(),
  );
}

class HarImportPage extends StatefulWidget {
  const HarImportPage({
    super.key,
    required this.onImport,
    this.onImported,
    this.initialSource,
    this.autoImport = false,
  });

  final HarImportCallback onImport;

  /// Called after a successful import, e.g. to select the new session.
  final ValueChanged<HarImportOutcome>? onImported;

  /// Prefills the paste field (for example with a HAR copied from DevTools).
  final String? initialSource;

  /// Import [initialSource] automatically once the page is mounted.
  final bool autoImport;

  @override
  State<HarImportPage> createState() => _HarImportPageState();
}

class _HarImportPageState extends State<HarImportPage> {
  final _source = TextEditingController();
  final _name = TextEditingController();

  bool _busy = false;
  String? _error;
  String? _status;

  @override
  void initState() {
    super.initState();
    final initial = widget.initialSource?.trim() ?? '';
    if (initial.isNotEmpty) {
      _source.text = initial;
      if (widget.autoImport) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) unawaited(_import());
        });
      }
    }
  }

  @override
  void didUpdateWidget(HarImportPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    final next = widget.initialSource?.trim() ?? '';
    if (next.isNotEmpty && next != (oldWidget.initialSource?.trim() ?? '')) {
      _source.text = next;
      if (widget.autoImport) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) unawaited(_import());
        });
      }
    }
  }

  @override
  void dispose() {
    _source.dispose();
    _name.dispose();
    super.dispose();
  }

  Future<void> _import() async {
    if (_busy) return;
    final source = _source.text.trim();
    if (source.isEmpty) {
      setState(() {
        _error = 'Paste a HAR document or enter a path to one.';
        _status = null;
      });
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
      _status = null;
    });
    try {
      final outcome = await widget.onImport(
        HarImportRequest(source: source, name: _name.text.trim()),
      );
      if (!mounted) return;
      setState(() {
        _busy = false;
        _status =
            'Imported ${outcome.requestCount} '
            '${outcome.requestCount == 1 ? 'request' : 'requests'} into '
            '"${outcome.sessionName}".';
      });
      widget.onImported?.call(outcome);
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
    return text.startsWith('Exception: ') ? text.substring(11) : text;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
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
                    HtkGlyph(HtkIcon.logo, size: 20, color: c.signal),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      'Import HAR',
                      style: HtkType.title.copyWith(color: c.textPrimary),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'A HAR 1.2 document becomes one closed session. Paste the '
                  'JSON or enter a path; bodies are decoded (base64 included) '
                  'and stored up to 1 MiB each.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x4),
                const HtkLabel('HAR document or path'),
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
                    key: const ValueKey('har-import-source'),
                    controller: _source,
                    placeholder:
                        'Paste {"log": …} here, or /Users/me/Downloads/x.har',
                    maxLines: 8,
                    minHeight: 168,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                    onSubmitted: (_) => _import(),
                  ),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Session name (optional)'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
                  child: HtkTextField(
                    key: const ValueKey('har-import-name'),
                    controller: _name,
                    placeholder: 'HAR import',
                    style: HtkType.body.copyWith(color: c.textPrimary),
                  ),
                ),
                const SizedBox(height: HtkSpace.x4),
                Row(
                  children: [
                    HtkButton(
                      key: const ValueKey('har-import-submit'),
                      label: _busy ? 'Importing…' : 'Import',
                      icon: HtkIcon.chevronRight,
                      kind: HtkButtonKind.signal,
                      onPressed: _busy ? null : _import,
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    HtkButton(
                      label: 'Clear',
                      kind: HtkButtonKind.quiet,
                      onPressed: _busy
                          ? null
                          : () => setState(() {
                              _source.clear();
                              _name.clear();
                              _error = null;
                              _status = null;
                            }),
                    ),
                  ],
                ),
                if (_error != null) ...[
                  const SizedBox(height: HtkSpace.x3),
                  Text(
                    _error!,
                    key: const ValueKey('har-import-error'),
                    style: HtkType.body.copyWith(color: c.danger),
                  ),
                ],
                if (_status != null) ...[
                  const SizedBox(height: HtkSpace.x3),
                  Text(
                    _status!,
                    key: const ValueKey('har-import-status'),
                    style: HtkType.body.copyWith(color: c.signal),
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
