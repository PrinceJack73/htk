/// Generate a local text export for the selected exchange, then save it.
///
/// Opening this dialog never runs a plugin and presses nothing on the user's
/// behalf: choose an enabled plugin declaring the `export` hook, press
/// **Generate**, review the selectable output, edit the filename if desired,
/// and press **Save**. The runner receives the same redacted, bounded exchange
/// input as the other manual hooks. This surface owns no capture behaviour; the
/// only side effect is the explicit file write on Save.
library;

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/plugins/plugin.dart';
import '../src/plugins/plugin_export.dart';
import '../src/plugins/plugin_hook.dart';
import '../src/plugins/plugin_store.dart';

class ExportPluginDialog extends StatefulWidget {
  const ExportPluginDialog({
    super.key,
    required this.store,
    required this.runner,
    required this.input,
    required this.exchangeLabel,
    required this.onClose,
    this.timeout = pluginHookDefaultTimeout,
    this.saveDirectory,
  });

  final PluginStore store;
  final PluginHookRunner runner;

  /// Already built by [buildPluginHookInput] with [exportHookId].
  final Map<String, Object?> input;
  final String exchangeLabel;

  /// Injectable so tests can exercise the timeout without waiting seconds.
  final Duration timeout;

  /// Injectable save directory. Production leaves this null and uses
  /// [defaultPluginExportDirectory] (normally `~/Downloads`).
  final String? saveDirectory;
  final VoidCallback onClose;

  @override
  State<ExportPluginDialog> createState() => _ExportPluginDialogState();
}

class _ExportPluginDialogState extends State<ExportPluginDialog> {
  final TextEditingController _filename = TextEditingController();
  List<Plugin> _plugins = const [];
  String? _selectedId;
  bool _loading = true;
  bool _running = false;
  bool _saving = false;
  bool _filenameEdited = false;
  bool _copied = false;
  HookRunResult? _result;
  String? _error;
  String? _status;
  String? _savePath;
  String? _saveError;
  Timer? _copiedTimer;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _copiedTimer?.cancel();
    _filename.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final all = await widget.store.load();
      if (!mounted) return;
      final runnable = [
        for (final plugin in all)
          if (plugin.enabled && plugin.supports(exportHookId)) plugin,
      ]..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
      final first = runnable.isEmpty ? null : runnable.first;
      setState(() {
        _plugins = runnable;
        _selectedId = first?.id;
        _loading = false;
      });
      if (first != null) _resetFilename(first);
    } on Object catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = 'Could not read ${widget.store.path}: $error';
      });
    }
  }

  Plugin? get _selected {
    for (final plugin in _plugins) {
      if (plugin.id == _selectedId) return plugin;
    }
    return null;
  }

  void _resetFilename(Plugin plugin) {
    _filenameEdited = false;
    _filename.text = suggestedPluginExportFilename(
      pluginName: plugin.name,
      exchangeLabel: widget.exchangeLabel,
    );
  }

  void _select(Plugin plugin) {
    if (_running || _saving || plugin.id == _selectedId) return;
    _copiedTimer?.cancel();
    setState(() {
      _selectedId = plugin.id;
      _result = null;
      _status = null;
      _savePath = null;
      _saveError = null;
      _copied = false;
    });
    _resetFilename(plugin);
  }

  Future<void> _run() async {
    final plugin = _selected;
    if (plugin == null || _running || _saving) return;
    _copiedTimer?.cancel();
    setState(() {
      _running = true;
      _result = null;
      _status = null;
      _savePath = null;
      _saveError = null;
      _copied = false;
    });
    final watch = Stopwatch()..start();
    final result = await runPluginHook(
      runner: widget.runner,
      plugin: plugin,
      input: widget.input,
      timeout: widget.timeout,
      hook: exportHookId,
    );
    watch.stop();
    if (!mounted) return;
    setState(() {
      _running = false;
      _result = result;
      if (result.ok) {
        if (!_filenameEdited) {
          _filename.text = suggestedPluginExportFilename(
            pluginName: plugin.name,
            exchangeLabel: widget.exchangeLabel,
            output: result.output,
          );
        }
        _status =
            '${plugin.name} generated in ${watch.elapsedMilliseconds} ms.';
      } else {
        _status = null;
      }
    });
  }

  Future<void> _copy(String text) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    setState(() => _copied = true);
    _copiedTimer?.cancel();
    _copiedTimer = Timer(const Duration(milliseconds: 1500), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  void _save() {
    final result = _result;
    final plugin = _selected;
    if (plugin == null || result == null || !result.ok || _saving) return;
    final filename = _filename.text.trim();
    if (filename.isEmpty) {
      setState(() => _saveError = 'Enter a filename before saving.');
      return;
    }
    setState(() {
      _saving = true;
      _savePath = null;
      _saveError = null;
    });
    try {
      final configured = widget.saveDirectory;
      final directory = configured != null && configured.trim().isNotEmpty
          ? configured
          : defaultPluginExportDirectory();
      final path = writePluginExport(
        directory: directory,
        filename: filename,
        contents: result.output,
      );
      if (!mounted) return;
      setState(() {
        _saving = false;
        _savePath = path;
      });
    } on Object catch (error) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _saveError = 'Could not save export: $error';
      });
    }
  }

  bool get _outputTruncated {
    final result = _result;
    if (result == null || !result.ok) return false;
    return result.output.length >= pluginHookMaxOutputChars &&
        result.output.contains('output truncated');
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 1000 ? size.width - 48 : 920.0;
    final height = size.height < 780 ? size.height - 56 : 700.0;
    final host = widget.runner.buildHost(context);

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
              key: const ValueKey('plugin-export-dialog'),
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
                      HtkGlyph(HtkIcon.download, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'Export with plugin',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Expanded(
                        child: Text(
                          'Local file · ${widget.exchangeLabel}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      ),
                      RailButton(
                        key: const ValueKey('plugin-export-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close plugin exporter',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'The selected plugin runs against redacted, size-capped '
                    'input in a local sandbox. Nothing is written until you '
                    'press Save, and the output is just text returned by the '
                    'hook.',
                    key: const ValueKey('plugin-export-local-note'),
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Sandbox: ${widget.runner.sandboxLabel} — '
                    '${widget.runner.sandboxDetail}',
                    key: const ValueKey('plugin-export-sandbox'),
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x2),
                  Expanded(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        SizedBox(width: 240, child: _buildPicker(c)),
                        const SizedBox(width: HtkSpace.x3),
                        Expanded(child: _buildExportPane(c)),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
        if (host != null)
          Positioned(
            left: 0,
            bottom: 0,
            child: SizedBox(width: 1, height: 1, child: host),
          ),
      ],
    );
  }

  Widget _buildPicker(HtkPalette c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        HtkLabel('Export plugins'),
        const SizedBox(height: HtkSpace.x2),
        if (_loading)
          Text(
            'Loading…',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          )
        else if (_error != null)
          Text(
            _error!,
            key: const ValueKey('plugin-export-load-error'),
            style: HtkType.numeric.copyWith(color: c.danger),
          )
        else if (_plugins.isEmpty)
          Text(
            'No enabled plugin declares the "export" hook. Add one in '
            'Settings → Plugins.',
            key: const ValueKey('plugin-export-empty'),
            style: HtkType.body.copyWith(color: c.textTertiary),
          )
        else
          Expanded(
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final plugin in _plugins)
                    _ExportOption(
                      key: ValueKey('plugin-export-option-${plugin.id}'),
                      plugin: plugin,
                      selected: plugin.id == _selectedId,
                      onTap: _running || _saving ? null : () => _select(plugin),
                    ),
                ],
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildExportPane(HtkPalette c) {
    final result = _result;
    final plugin = _selected;
    final output = result != null && result.ok ? result.output : null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            HtkButton(
              key: const ValueKey('plugin-export-run'),
              label: _running ? 'Generating…' : 'Generate',
              icon: HtkIcon.play,
              kind: HtkButtonKind.signal,
              onPressed: _running || _saving || plugin == null || _loading
                  ? null
                  : () => unawaited(_run()),
            ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              key: const ValueKey('plugin-export-copy'),
              label: _copied ? 'Copied' : 'Copy',
              icon: HtkIcon.copy,
              onPressed: output == null || output.isEmpty || _running
                  ? null
                  : () => unawaited(_copy(output)),
            ),
            if (_running) ...[
              const SizedBox(width: HtkSpace.x2),
              const HtkSpinner(
                key: ValueKey('plugin-export-spinner'),
                size: 12,
              ),
            ],
            const SizedBox(width: HtkSpace.x3),
            if (_status != null)
              Flexible(
                child: Text(
                  _status!,
                  key: const ValueKey('plugin-export-status'),
                  style: HtkType.numeric.copyWith(color: c.signal),
                ),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        Expanded(
          child: _Surface(
            label: plugin == null ? 'Output' : 'Output · ${plugin.name}',
            child: _buildResult(c, result),
          ),
        ),
        if (_outputTruncated) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            'Output was capped at ${pluginHookMaxOutputChars ~/ 1024} KiB; '
            'the saved file will contain the truncated preview.',
            key: const ValueKey('plugin-export-truncated'),
            style: HtkType.numeric.copyWith(color: c.warn),
          ),
        ],
        const SizedBox(height: HtkSpace.x2),
        _buildSaveRow(c),
      ],
    );
  }

  Widget _buildResult(HtkPalette c, HookRunResult? result) {
    if (result == null) {
      return Text(
        _running
            ? 'Generating…'
            : 'Choose a plugin and press Generate to preview its export.',
        style: HtkType.body.copyWith(color: c.textTertiary),
      );
    }
    if (!result.ok) {
      return HtkSelectableText(
        result.error ?? 'Plugin failed.',
        key: const ValueKey('plugin-export-error'),
        style: HtkType.dataStyle.copyWith(color: c.danger),
      );
    }
    return HtkSelectableText(
      result.output.isEmpty ? '(empty string)' : result.output,
      key: const ValueKey('plugin-export-output'),
      style: HtkType.dataStyle.copyWith(color: c.textPrimary),
    );
  }

  Widget _buildSaveRow(HtkPalette c) {
    final canSave = _result?.ok == true && !_running && !_saving;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              HtkLabel('Filename'),
              const SizedBox(height: 2),
              Container(
                constraints: const BoxConstraints(minHeight: 30),
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                decoration: BoxDecoration(
                  color: c.canvas,
                  border: Border.all(color: c.hairline),
                  borderRadius: const BorderRadius.all(HtkRadius.control),
                ),
                child: HtkTextField(
                  key: const ValueKey('plugin-export-filename'),
                  controller: _filename,
                  onChanged: (_) => _filenameEdited = true,
                  style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  padding: EdgeInsets.zero,
                  minHeight: 24,
                ),
              ),
              if (_savePath != null) ...[
                const SizedBox(height: 3),
                Text(
                  'Saved to $_savePath',
                  key: const ValueKey('plugin-export-saved'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.numeric.copyWith(color: c.signal),
                ),
              ],
              if (_saveError != null) ...[
                const SizedBox(height: 3),
                Text(
                  _saveError!,
                  key: const ValueKey('plugin-export-save-error'),
                  style: HtkType.numeric.copyWith(color: c.danger),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(width: HtkSpace.x2),
        Padding(
          padding: const EdgeInsets.only(top: 18),
          child: HtkButton(
            key: const ValueKey('plugin-export-save'),
            label: _saving ? 'Saving…' : 'Save',
            icon: HtkIcon.download,
            kind: HtkButtonKind.outline,
            onPressed: canSave ? _save : null,
          ),
        ),
      ],
    );
  }
}

class _Surface extends StatelessWidget {
  const _Surface({required this.label, required this.child});

  final String label;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          HtkLabel(label),
          const SizedBox(height: HtkSpace.x1),
          Expanded(child: SingleChildScrollView(child: child)),
        ],
      ),
    );
  }
}

class _ExportOption extends StatelessWidget {
  const _ExportOption({
    super.key,
    required this.plugin,
    required this.selected,
    required this.onTap,
  });

  final Plugin plugin;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return MouseRegion(
      cursor: onTap == null
          ? SystemMouseCursors.basic
          : SystemMouseCursors.click,
      child: GestureDetector(
        onTap: onTap,
        child: Container(
          margin: const EdgeInsets.only(bottom: HtkSpace.x1),
          padding: const EdgeInsets.all(HtkSpace.x2),
          decoration: BoxDecoration(
            color: selected ? c.signalDim : const Color(0x00000000),
            border: Border.all(color: selected ? c.signal : c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                plugin.name,
                style: HtkType.bodyMedium.copyWith(
                  color: selected ? c.textPrimary : c.textSecondary,
                ),
              ),
              if (plugin.description.isNotEmpty) ...[
                const SizedBox(height: 2),
                Text(
                  plugin.description,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
              const SizedBox(height: 3),
              Text(
                plugin.hooks.join(', '),
                style: HtkType.numeric.copyWith(
                  color: selected ? c.signal : c.textTertiary,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
