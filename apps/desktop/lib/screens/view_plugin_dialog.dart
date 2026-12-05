/// Render one enabled plugin's `view` hook against the selected exchange.
///
/// The dialog is deliberately read-only: it loads plugins, asks the injected
/// [PluginHookRunner] to evaluate the `view` hook against the same redacted,
/// bounded input as the exchange runner, and shows the returned string in a
/// selectable local-only preview. It never edits the capture or sends data.
library;

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/plugins/plugin.dart';
import '../src/plugins/plugin_hook.dart';
import '../src/plugins/plugin_store.dart';

class ViewPluginDialog extends StatefulWidget {
  const ViewPluginDialog({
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

  /// Already built for [viewHookId]; display and run use the same map.
  final Map<String, Object?> input;
  final String exchangeLabel;

  /// Injectable so tests can exercise the timeout without waiting seconds.
  final Duration timeout;
  final VoidCallback onClose;

  @override
  State<ViewPluginDialog> createState() => _ViewPluginDialogState();
}

class _ViewPluginDialogState extends State<ViewPluginDialog> {
  List<Plugin> _plugins = const [];
  String? _selectedId;
  bool _loading = true;
  bool _running = false;
  HookRunResult? _result;
  String? _error;
  String? _status;
  bool _copied = false;
  Timer? _copiedTimer;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _copiedTimer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final all = await widget.store.load();
      if (!mounted) return;
      final runnable = [
        for (final plugin in all)
          if (plugin.enabled && plugin.supports(viewHookId)) plugin,
      ]..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
      setState(() {
        _plugins = runnable;
        _selectedId = runnable.isEmpty ? null : runnable.first.id;
        _loading = false;
      });
      // Opening "View with plugin" is an explicit request to run it; render
      // the first plugin immediately so one click produces a preview.
      if (_selectedId != null) unawaited(_run());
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

  void _select(Plugin plugin) {
    if (_running || plugin.id == _selectedId) return;
    _copiedTimer?.cancel();
    setState(() {
      _selectedId = plugin.id;
      _copied = false;
    });
    unawaited(_run());
  }

  Future<void> _run() async {
    final plugin = _selected;
    if (plugin == null || _running) return;
    _copiedTimer?.cancel();
    setState(() {
      _running = true;
      _result = null;
      _status = null;
      _copied = false;
    });
    final watch = Stopwatch()..start();
    final result = await runPluginHook(
      runner: widget.runner,
      plugin: plugin,
      input: widget.input,
      timeout: widget.timeout,
      hook: viewHookId,
    );
    watch.stop();
    if (!mounted) return;
    setState(() {
      _running = false;
      _result = result;
      if (result.ok) {
        _status = '${plugin.name} rendered in ${watch.elapsedMilliseconds} ms.';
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

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 1000 ? size.width - 48 : 900.0;
    final height = size.height < 760 ? size.height - 56 : 680.0;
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
              key: const ValueKey('plugin-view-dialog'),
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
                      Text(
                        'View with plugin',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Expanded(
                        child: Text(
                          'Local-only preview · ${widget.exchangeLabel}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      ),
                      RailButton(
                        key: const ValueKey('plugin-view-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close plugin preview',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Local-only: the selected plugin runs against redacted, '
                    'size-capped input in a local sandbox. It cannot modify '
                    'the captured exchange, and the output below is just text '
                    'returned by the hook.',
                    key: const ValueKey('plugin-view-local-note'),
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Sandbox: ${widget.runner.sandboxLabel} — '
                    '${widget.runner.sandboxDetail}',
                    key: const ValueKey('plugin-view-sandbox'),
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
                        Expanded(child: _buildPreview(c)),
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
        HtkLabel('View plugins'),
        const SizedBox(height: HtkSpace.x2),
        if (_loading)
          Text(
            'Loading…',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          )
        else if (_error != null)
          Text(
            _error!,
            key: const ValueKey('plugin-view-load-error'),
            style: HtkType.numeric.copyWith(color: c.danger),
          )
        else if (_plugins.isEmpty)
          Text(
            'No enabled plugin declares the "view" hook. Add one in '
            'Settings → Plugins.',
            key: const ValueKey('plugin-view-empty'),
            style: HtkType.body.copyWith(color: c.textTertiary),
          )
        else
          Expanded(
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final plugin in _plugins)
                    _ViewOption(
                      key: ValueKey('plugin-view-option-${plugin.id}'),
                      plugin: plugin,
                      selected: plugin.id == _selectedId,
                      onTap: _running ? null : () => _select(plugin),
                    ),
                ],
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildPreview(HtkPalette c) {
    final result = _result;
    final plugin = _selected;
    final output = result != null && result.ok ? result.output : null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            HtkButton(
              key: const ValueKey('plugin-view-run'),
              label: _running ? 'Rendering…' : 'Run view',
              icon: HtkIcon.play,
              kind: HtkButtonKind.signal,
              onPressed: _running || plugin == null || _loading
                  ? null
                  : () => unawaited(_run()),
            ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              key: const ValueKey('plugin-view-copy'),
              label: _copied ? 'Copied' : 'Copy',
              icon: HtkIcon.copy,
              onPressed: output == null || output.isEmpty
                  ? null
                  : () => unawaited(_copy(output)),
            ),
            if (_running) ...[
              const SizedBox(width: HtkSpace.x2),
              const HtkSpinner(key: ValueKey('plugin-view-spinner'), size: 12),
            ],
            const SizedBox(width: HtkSpace.x3),
            if (_status != null)
              Flexible(
                child: Text(
                  _status!,
                  key: const ValueKey('plugin-view-status'),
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
      ],
    );
  }

  Widget _buildResult(HtkPalette c, HookRunResult? result) {
    if (result == null) {
      return Text(
        _running ? 'Rendering…' : 'Run the view hook to see its output.',
        style: HtkType.body.copyWith(color: c.textTertiary),
      );
    }
    if (!result.ok) {
      return HtkSelectableText(
        result.error ?? 'Plugin failed.',
        key: const ValueKey('plugin-view-error'),
        style: HtkType.dataStyle.copyWith(color: c.danger),
      );
    }
    return HtkSelectableText(
      result.output.isEmpty ? '(empty string)' : result.output,
      key: const ValueKey('plugin-view-output'),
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

class _ViewOption extends StatelessWidget {
  const _ViewOption({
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
