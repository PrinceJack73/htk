/// Run one enabled plugin against the selected exchange, manually.
///
/// This dialog owns no network or capture behaviour: it loads plugins, asks
/// the injected [PluginHookRunner] to evaluate the `exchange` hook and shows
/// the exact bounded input plus the returned string/JSON or error.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/plugins/plugin.dart';
import '../src/plugins/plugin_hook.dart';
import '../src/plugins/plugin_store.dart';

class RunPluginDialog extends StatefulWidget {
  const RunPluginDialog({
    super.key,
    required this.store,
    required this.runner,
    required this.input,
    required this.exchangeLabel,
    required this.onClose,
    this.timeout = pluginHookDefaultTimeout,
  });

  final PluginStore store;
  final PluginHookRunner runner;

  /// Already built by [buildPluginHookInput]; display and run use the same map.
  final Map<String, Object?> input;
  final String exchangeLabel;

  /// Injectable so tests can exercise the timeout without waiting seconds.
  final Duration timeout;
  final VoidCallback onClose;

  @override
  State<RunPluginDialog> createState() => _RunPluginDialogState();
}

class _RunPluginDialogState extends State<RunPluginDialog> {
  List<Plugin> _plugins = const [];
  String? _selectedId;
  bool _loading = true;
  bool _running = false;
  HookRunResult? _result;
  String? _error;
  String? _status;
  String _elapsed = '';

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    try {
      final all = await widget.store.load();
      if (!mounted) return;
      final runnable = [
        for (final plugin in all)
          if (plugin.enabled && plugin.supports(exchangeHookId)) plugin,
      ]..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
      setState(() {
        _plugins = runnable;
        _selectedId = runnable.isEmpty ? null : runnable.first.id;
        _loading = false;
      });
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

  Future<void> _run() async {
    final plugin = _selected;
    if (plugin == null || _running) return;
    setState(() {
      _running = true;
      _result = null;
      _error = null;
      _status = null;
      _elapsed = '';
    });
    final watch = Stopwatch()..start();
    final result = await runPluginHook(
      runner: widget.runner,
      plugin: plugin,
      input: widget.input,
      timeout: widget.timeout,
    );
    watch.stop();
    if (!mounted) return;
    setState(() {
      _running = false;
      _result = result;
      _elapsed = '${watch.elapsedMilliseconds} ms';
      if (result.ok) {
        _status = '${plugin.name} finished in $_elapsed.';
      } else {
        _status = null;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 1000 ? size.width - 48 : 940.0;
    final height = size.height < 820 ? size.height - 56 : 720.0;
    final host = widget.runner.buildHost(context);
    final inputJson = const JsonEncoder.withIndent('  ').convert(widget.input);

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
              key: const ValueKey('plugin-run-dialog'),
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
                      HtkGlyph(HtkIcon.rules, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'Run plugin',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Expanded(
                        child: Text(
                          'Manual run · ${widget.exchangeLabel}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      ),
                      RailButton(
                        key: const ValueKey('plugin-run-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close plugin runner',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Input headers and bodies are redacted and size-capped. '
                    'The hook runs in a local sandbox and cannot modify the '
                    'captured exchange.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Sandbox: ${widget.runner.sandboxLabel} — '
                    '${widget.runner.sandboxDetail}',
                    key: const ValueKey('plugin-run-sandbox'),
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x2),
                  Expanded(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        SizedBox(width: 250, child: _buildPicker(c)),
                        const SizedBox(width: HtkSpace.x3),
                        Expanded(child: _buildRunPane(c, inputJson)),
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
        HtkLabel('Plugins'),
        const SizedBox(height: HtkSpace.x2),
        if (_loading)
          Text(
            'Loading…',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          )
        else if (_error != null)
          Text(
            _error!,
            key: const ValueKey('plugin-run-load-error'),
            style: HtkType.numeric.copyWith(color: c.danger),
          )
        else if (_plugins.isEmpty)
          Text(
            'No enabled plugin declares the "exchange" hook. Add one in '
            'Settings → Plugins.',
            key: const ValueKey('plugin-run-empty'),
            style: HtkType.body.copyWith(color: c.textTertiary),
          )
        else
          Expanded(
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final plugin in _plugins)
                    _RunOption(
                      key: ValueKey('plugin-run-option-${plugin.id}'),
                      plugin: plugin,
                      selected: plugin.id == _selectedId,
                      onTap: _running
                          ? null
                          : () => setState(() => _selectedId = plugin.id),
                    ),
                ],
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildRunPane(HtkPalette c, String inputJson) {
    final result = _result;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            HtkButton(
              key: const ValueKey('plugin-run-start'),
              label: _running ? 'Running…' : 'Run plugin',
              icon: HtkIcon.play,
              kind: HtkButtonKind.signal,
              onPressed: _running || _selected == null || _loading
                  ? null
                  : () => unawaited(_run()),
            ),
            if (_running) ...[
              const SizedBox(width: HtkSpace.x2),
              const HtkSpinner(key: ValueKey('plugin-run-spinner'), size: 12),
            ],
            const SizedBox(width: HtkSpace.x3),
            if (_status != null)
              Flexible(
                child: Text(
                  _status!,
                  key: const ValueKey('plugin-run-status'),
                  style: HtkType.numeric.copyWith(color: c.signal),
                ),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        Expanded(
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Expanded(
                child: _Surface(
                  label: 'Input',
                  child: HtkSelectableText(
                    inputJson,
                    key: const ValueKey('plugin-run-input'),
                    style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                  ),
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: _Surface(
                  label: result != null && result.ok ? 'Output' : 'Result',
                  child: _buildResult(c, result),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildResult(HtkPalette c, HookRunResult? result) {
    if (result == null) {
      return Text(
        _running ? 'Running…' : 'Run the hook to see its output.',
        style: HtkType.body.copyWith(color: c.textTertiary),
      );
    }
    if (!result.ok) {
      return HtkSelectableText(
        result.error ?? 'Plugin failed.',
        key: const ValueKey('plugin-run-error'),
        style: HtkType.dataStyle.copyWith(color: c.danger),
      );
    }
    return HtkSelectableText(
      result.output.isEmpty ? '(empty string)' : result.output,
      key: const ValueKey('plugin-run-output'),
      style: HtkType.dataStyle.copyWith(color: c.textPrimary),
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

class _RunOption extends StatelessWidget {
  const _RunOption({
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
