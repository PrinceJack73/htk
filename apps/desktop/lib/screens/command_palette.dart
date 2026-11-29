/// Command palette and keyboard-shortcut help.
///
/// Both are product surfaces only: overlay panel, hairline borders, the
/// Obsidian & Signal type ramp, and the one permitted blur surface. The panel
/// is keyboard-first — the search field owns focus, Up/Down move the
/// highlight, Enter runs it and Escape closes — but every row is also a
/// pointer target.
library;

import 'dart:ui' show ImageFilter;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';

/// One runnable command in the palette.
///
/// [group] is the section heading; actions are listed in the order the host
/// provides them. [shortcut] is rendered as the standard hint chip.
class PaletteAction {
  const PaletteAction({
    required this.id,
    required this.label,
    required this.group,
    required this.onInvoke,
    this.shortcut,
    this.icon,
    this.enabled = true,
  });

  /// Stable identity used for keys and for keeping the highlight across
  /// filter changes.
  final String id;
  final String label;
  final String group;
  final VoidCallback onInvoke;
  final String? shortcut;
  final HtkIcon? icon;
  final bool enabled;
}

class _PaletteMoveIntent extends Intent {
  const _PaletteMoveIntent(this.delta);
  final int delta;
}

class _PaletteRunIntent extends Intent {
  const _PaletteRunIntent();
}

class _PaletteCloseIntent extends Intent {
  const _PaletteCloseIntent();
}

class _PaletteMoveAction extends Action<_PaletteMoveIntent> {
  _PaletteMoveAction(this.state);
  final _CommandPaletteState state;

  @override
  Object? invoke(_PaletteMoveIntent intent) {
    state._move(intent.delta);
    return null;
  }
}

class _PaletteRunAction extends Action<_PaletteRunIntent> {
  _PaletteRunAction(this.state);
  final _CommandPaletteState state;

  @override
  Object? invoke(_PaletteRunIntent intent) {
    state._run();
    return null;
  }
}

class _PaletteCloseAction extends Action<_PaletteCloseIntent> {
  _PaletteCloseAction(this.state);
  final _CommandPaletteState state;

  @override
  Object? invoke(_PaletteCloseIntent intent) {
    state.widget.onClose();
    return null;
  }
}

/// Overlay panel: search, grouped keyboard-first action list.
///
/// The host owns visibility; [onClose] is called for Escape, the scrim and
/// immediately before an action runs, so the palette never lingers over the
/// page it navigated to.
class CommandPalette extends StatefulWidget {
  const CommandPalette({
    super.key,
    required this.actions,
    required this.onClose,
  });

  final List<PaletteAction> actions;
  final VoidCallback onClose;

  @override
  State<CommandPalette> createState() => _CommandPaletteState();
}

class _CommandPaletteState extends State<CommandPalette> {
  final TextEditingController _query = TextEditingController();
  final FocusNode _searchFocus = FocusNode(debugLabel: 'palette-search');
  final Map<String, GlobalKey> _rowKeys = {};
  String _filter = '';
  String? _selectedId;
  String? _hoveredId;

  /// Enter can arrive through both the field's submit action and the palette
  /// shortcut; run the selected action once.
  bool _invoked = false;

  @override
  void dispose() {
    _query.dispose();
    _searchFocus.dispose();
    super.dispose();
  }

  GlobalKey _rowKey(String id) => _rowKeys.putIfAbsent(id, GlobalKey.new);

  List<PaletteAction> get _visible {
    final needle = _filter.trim().toLowerCase();
    if (needle.isEmpty) return widget.actions;
    final tokens = needle.split(RegExp(r'\s+'));
    return [
      for (final action in widget.actions)
        if (tokens.every(
          (token) =>
              action.label.toLowerCase().contains(token) ||
              action.group.toLowerCase().contains(token),
        ))
          action,
    ];
  }

  /// The visible action that currently owns the highlight. Falls back to the
  /// first enabled row when the previous selection was filtered away.
  PaletteAction? _selected(List<PaletteAction> visible) {
    final id = _selectedId;
    if (id != null) {
      for (final action in visible) {
        if (action.id == id) return action;
      }
    }
    for (final action in visible) {
      if (action.enabled) return action;
    }
    return visible.isEmpty ? null : visible.first;
  }

  void _onFilterChanged(String value) {
    setState(() {
      _filter = value;
      // Start at the top of the new result set rather than on a row that may
      // no longer exist.
      _selectedId = null;
    });
  }

  void _select(PaletteAction action) {
    if (_selectedId == action.id) return;
    setState(() => _selectedId = action.id);
    _reveal(action.id);
  }

  void _reveal(String id) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final context = _rowKeys[id]?.currentContext;
      if (context == null) return;
      Scrollable.ensureVisible(
        context,
        alignment: 0.5,
        duration: HtkMotion.hover,
        curve: HtkMotion.curve,
      );
    });
  }

  /// Move the highlight by [delta], skipping disabled actions.
  void _move(int delta) {
    final visible = _visible;
    final enabled = [
      for (final action in visible)
        if (action.enabled) action,
    ];
    if (enabled.isEmpty) return;
    final current = _selected(visible);
    final index = enabled.indexWhere((action) => action.id == current?.id);
    final next = index < 0
        ? (delta > 0 ? 0 : enabled.length - 1)
        : (index + delta).clamp(0, enabled.length - 1);
    _select(enabled[next]);
  }

  void _run() {
    final action = _selected(_visible);
    if (action == null || !action.enabled) return;
    _invoke(action);
  }

  void _invoke(PaletteAction action) {
    if (!action.enabled || _invoked) return;
    _invoked = true;
    widget.onClose();
    action.onInvoke();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final visible = _visible;
    final selected = _selected(visible);
    final rows = <Widget>[];
    String? group;
    for (final action in visible) {
      if (action.group != group) {
        group = action.group;
        rows.add(_PaletteGroupHeader(label: group));
      }
      rows.add(
        _PaletteRow(
          key: _rowKey(action.id),
          action: action,
          selected: action.id == selected?.id,
          hovered: action.id == _hoveredId,
          onHover: (hovering) =>
              setState(() => _hoveredId = hovering ? action.id : null),
          onTap: () => _invoke(action),
        ),
      );
    }

    return Shortcuts(
      shortcuts: const {
        SingleActivator(LogicalKeyboardKey.arrowDown): _PaletteMoveIntent(1),
        SingleActivator(LogicalKeyboardKey.arrowUp): _PaletteMoveIntent(-1),
        SingleActivator(LogicalKeyboardKey.enter): _PaletteRunIntent(),
        SingleActivator(LogicalKeyboardKey.numpadEnter): _PaletteRunIntent(),
        SingleActivator(LogicalKeyboardKey.escape): _PaletteCloseIntent(),
        SingleActivator(LogicalKeyboardKey.keyK, meta: true):
            _PaletteCloseIntent(),
        SingleActivator(LogicalKeyboardKey.keyK, control: true):
            _PaletteCloseIntent(),
      },
      child: Actions(
        actions: {
          _PaletteMoveIntent: _PaletteMoveAction(this),
          _PaletteRunIntent: _PaletteRunAction(this),
          _PaletteCloseIntent: _PaletteCloseAction(this),
        },
        child: Stack(
          children: [
            Positioned.fill(
              child: GestureDetector(
                key: const ValueKey('command-palette-scrim'),
                behavior: HitTestBehavior.opaque,
                onTap: widget.onClose,
                child: BackdropFilter(
                  filter: ImageFilter.blur(sigmaX: 8, sigmaY: 8),
                  child: const ColoredBox(color: Color(0x66000000)),
                ),
              ),
            ),
            Align(
              alignment: Alignment.topCenter,
              child: Padding(
                padding: const EdgeInsets.only(top: 96),
                child: Semantics(
                  scopesRoute: true,
                  namesRoute: true,
                  label: 'Command palette',
                  explicitChildNodes: true,
                  child: Container(
                    key: const ValueKey('command-palette'),
                    width: 560,
                    constraints: const BoxConstraints(maxHeight: 460),
                    decoration: BoxDecoration(
                      color: c.overlay,
                      borderRadius: const BorderRadius.all(HtkRadius.panel),
                      border: Border.all(color: c.borderStrong),
                      boxShadow: const [
                        BoxShadow(
                          color: Color(0x66000000),
                          blurRadius: 28,
                          offset: Offset(0, 12),
                        ),
                      ],
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        _buildSearch(c),
                        const Hairline(),
                        if (rows.isEmpty)
                          Padding(
                            padding: const EdgeInsets.all(HtkSpace.x5),
                            child: Text(
                              'No matching actions',
                              key: const ValueKey('command-palette-empty'),
                              style: HtkType.body.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                          )
                        else
                          Flexible(
                            child: ListView(
                              key: const ValueKey('command-palette-list'),
                              shrinkWrap: true,
                              padding: const EdgeInsets.symmetric(
                                vertical: HtkSpace.x1,
                              ),
                              children: rows,
                            ),
                          ),
                        const Hairline(),
                        _buildFooter(c),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildSearch(HtkPalette c) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x3,
        HtkSpace.x2,
        HtkSpace.x2,
        HtkSpace.x2,
      ),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.search, size: 14, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: HtkTextField(
              key: const ValueKey('command-palette-search'),
              controller: _query,
              focusNode: _searchFocus,
              autofocus: true,
              placeholder: 'Type a command…',
              style: HtkType.body.copyWith(color: c.textPrimary),
              padding: const EdgeInsets.symmetric(vertical: 4),
              minHeight: 24,
              onChanged: _onFilterChanged,
              onSubmitted: (_) => _run(),
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          const KeyHint('esc'),
        ],
      ),
    );
  }

  Widget _buildFooter(HtkPalette c) {
    return Container(
      height: 28,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      alignment: Alignment.centerLeft,
      child: Row(
        children: [
          Text(
            '↑↓ move',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          const SizedBox(width: HtkSpace.x3),
          Text('↵ run', style: HtkType.numeric.copyWith(color: c.textTertiary)),
          const Spacer(),
          Text(
            '${_visible.length} actions',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
        ],
      ),
    );
  }
}

class _PaletteGroupHeader extends StatelessWidget {
  const _PaletteGroupHeader({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x3,
        HtkSpace.x2,
        HtkSpace.x3,
        HtkSpace.x1,
      ),
      child: HtkLabel(label),
    );
  }
}

class _PaletteRow extends StatelessWidget {
  const _PaletteRow({
    super.key,
    required this.action,
    required this.selected,
    required this.hovered,
    required this.onHover,
    required this.onTap,
  });

  final PaletteAction action;
  final bool selected;
  final bool hovered;
  final ValueChanged<bool> onHover;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = action.enabled;
    final foreground = !enabled
        ? c.textTertiary
        : selected
        ? c.textPrimary
        : c.textSecondary;
    return Semantics(
      button: true,
      enabled: enabled,
      selected: selected,
      label: [
        action.label,
        action.group,
        if (action.shortcut != null) action.shortcut!,
      ].join(', '),
      child: MouseRegion(
        cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
        onEnter: (_) => onHover(true),
        onExit: (_) => onHover(false),
        child: GestureDetector(
          key: ValueKey('palette-action-${action.id}'),
          behavior: HitTestBehavior.opaque,
          onTap: enabled ? onTap : null,
          child: Container(
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            decoration: BoxDecoration(
              color: selected
                  ? c.signalDim
                  : hovered
                  ? c.raised
                  : const Color(0x00000000),
              border: Border(
                left: BorderSide(
                  width: 2,
                  color: selected ? c.signal : const Color(0x00000000),
                ),
              ),
            ),
            child: Row(
              children: [
                if (action.icon != null) ...[
                  HtkGlyph(
                    action.icon!,
                    size: 14,
                    color: enabled ? c.signal : c.textTertiary,
                  ),
                  const SizedBox(width: HtkSpace.x2),
                ],
                Expanded(
                  child: Text(
                    action.label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.bodyMedium.copyWith(color: foreground),
                  ),
                ),
                if (action.shortcut != null) ...[
                  const SizedBox(width: HtkSpace.x2),
                  KeyHint(action.shortcut!),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Static reference panel for `?`.
class ShortcutsHelpPanel extends StatelessWidget {
  const ShortcutsHelpPanel({
    super.key,
    required this.entries,
    required this.onClose,
  });

  /// `(keys, description)` pairs, in the order shown.
  final List<(String, String)> entries;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Focus(
      autofocus: true,
      onKeyEvent: (node, event) {
        if (event is! KeyDownEvent) return KeyEventResult.ignored;
        final key = event.logicalKey;
        final keyboard = HardwareKeyboard.instance;
        final close =
            key == LogicalKeyboardKey.escape ||
            (key == LogicalKeyboardKey.keyK &&
                (keyboard.isMetaPressed || keyboard.isControlPressed));
        if (!close) return KeyEventResult.ignored;
        onClose();
        return KeyEventResult.handled;
      },
      child: Stack(
        children: [
          Positioned.fill(
            child: GestureDetector(
              key: const ValueKey('shortcuts-help-scrim'),
              behavior: HitTestBehavior.opaque,
              onTap: onClose,
              child: BackdropFilter(
                filter: ImageFilter.blur(sigmaX: 8, sigmaY: 8),
                child: const ColoredBox(color: Color(0x66000000)),
              ),
            ),
          ),
          Center(
            child: Semantics(
              scopesRoute: true,
              namesRoute: true,
              label: 'Keyboard shortcuts',
              explicitChildNodes: true,
              child: Container(
                key: const ValueKey('shortcuts-help'),
                width: 460,
                padding: const EdgeInsets.all(HtkSpace.x5),
                decoration: BoxDecoration(
                  color: c.overlay,
                  borderRadius: const BorderRadius.all(HtkRadius.panel),
                  border: Border.all(color: c.borderStrong),
                  boxShadow: const [
                    BoxShadow(
                      color: Color(0x66000000),
                      blurRadius: 28,
                      offset: Offset(0, 12),
                    ),
                  ],
                ),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(
                      children: [
                        const HtkLabel('Keyboard shortcuts'),
                        const Spacer(),
                        RailButton(
                          key: const ValueKey('shortcuts-help-close'),
                          icon: HtkIcon.close,
                          onTap: onClose,
                          tooltip: 'Close shortcuts',
                          shortcut: 'esc',
                        ),
                      ],
                    ),
                    const SizedBox(height: HtkSpace.x3),
                    const Hairline(),
                    const SizedBox(height: HtkSpace.x2),
                    for (final (keys, description) in entries)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 3),
                        child: Row(
                          children: [
                            SizedBox(
                              width: 92,
                              child: Align(
                                alignment: Alignment.centerLeft,
                                child: KeyHint(keys),
                              ),
                            ),
                            const SizedBox(width: HtkSpace.x2),
                            Expanded(
                              child: Text(
                                description,
                                style: HtkType.body.copyWith(
                                  color: c.textSecondary,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    const SizedBox(height: HtkSpace.x3),
                    Text(
                      'Shortcuts work everywhere except while a text field has '
                      'focus, where typing wins.',
                      style: HtkType.body.copyWith(color: c.textTertiary),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
