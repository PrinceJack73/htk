/// Read-only selectable text built on widgets-layer primitives only.
///
/// `SelectableText` and `SelectionArea` live in the Material layer, which the
/// design system deliberately avoids. [EditableText] itself is a widgets-layer
/// primitive, but it does **not** install its own selection gestures: callers
/// must wrap it with a [TextSelectionGestureDetectorBuilder] (that is what
/// Material's `TextField` does). This widget supplies those gestures so mouse
/// drag, double-click word and triple-click line selection, plus the standard
/// copy/select-all shortcuts, work without any Material theme, ink or
/// localisation.
library;

import 'package:flutter/rendering.dart' show SelectedContent;
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'tokens.dart';

/// A read-only, selectable run of text.
///
/// Rendered with the same [style], line count and text scaler as a plain
/// [Text]; selection is painted with [selectionColor] and no cursor or
/// Material selection toolbar is shown (keyboard copy is enough on desktop).
///
/// Dense panes (body viewers, JSON trees, header tables) should prefer a
/// single [HtkSelectableRegion] around plain [Text] widgets: each
/// [EditableText] here owns a controller, focus node and render editable, so
/// one per cell does not scale to long documents or virtualized lists.
class HtkSelectableText extends StatefulWidget {
  const HtkSelectableText(
    this.text, {
    super.key,
    required this.style,
    this.maxLines,
    this.selectionColor,
    this.cursorColor,
    this.textAlign = TextAlign.start,
    this.textScaler,
    this.autofocus = false,
  });

  final String text;
  final TextStyle style;

  /// `null` wraps like [Text] (the default); `1` keeps a single line.
  final int? maxLines;

  final Color? selectionColor;
  final Color? cursorColor;
  final TextAlign textAlign;
  final TextScaler? textScaler;
  final bool autofocus;

  @override
  State<HtkSelectableText> createState() => _HtkSelectableTextState();
}

class _HtkSelectableTextState extends State<HtkSelectableText>
    implements TextSelectionGestureDetectorBuilderDelegate {
  final GlobalKey<EditableTextState> _editableKey =
      GlobalKey<EditableTextState>();
  late final TextEditingController _controller = TextEditingController(
    text: widget.text,
  );
  final FocusNode _focus = FocusNode(
    debugLabel: 'htk-selectable-text',
    skipTraversal: true,
  );
  late final TextSelectionGestureDetectorBuilder _selectionGestures =
      TextSelectionGestureDetectorBuilder(delegate: this);

  @override
  GlobalKey<EditableTextState> get editableTextKey => _editableKey;

  @override
  bool get forcePressEnabled => false;

  @override
  bool get selectionEnabled => true;

  @override
  void didUpdateWidget(HtkSelectableText oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text && _controller.text != widget.text) {
      _controller.text = widget.text;
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    _focus.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final multiline = widget.maxLines != 1;
    final selectionColor =
        widget.selectionColor ?? c.signal.withValues(alpha: 0.25);

    return MouseRegion(
      cursor: SystemMouseCursors.text,
      child: Listener(
        behavior: HitTestBehavior.translucent,
        // Focus before the selection gesture runs so EditableText does not
        // need to build a selection overlay just to obtain focus (read-only
        // surfaces deliberately have no toolbar/handles and therefore no
        // Overlay dependency).
        onPointerDown: (_) => _focus.requestFocus(),
        child: _selectionGestures.buildGestureDetector(
          behavior: HitTestBehavior.translucent,
          child: EditableText(
            key: _editableKey,
            controller: _controller,
            focusNode: _focus,
            readOnly: true,
            showCursor: false,
            autofocus: widget.autofocus,
            style: widget.style,
            textAlign: widget.textAlign,
            textScaler: widget.textScaler,
            maxLines: widget.maxLines,
            keyboardType: multiline
                ? TextInputType.multiline
                : TextInputType.text,
            textInputAction: multiline
                ? TextInputAction.newline
                : TextInputAction.done,
            autocorrect: false,
            enableSuggestions: false,
            cursorColor: widget.cursorColor ?? const Color(0x00000000),
            backgroundCursorColor: const Color(0x00000000),
            selectionColor: selectionColor,
            enableInteractiveSelection: true,
            // Let the gesture detector above own taps so double/triple-click
            // word/line selection reaches it; RenderEditable's internal tap
            // recognisers would otherwise win the arena.
            rendererIgnoresPointer: true,
            onTapOutside: (_) => _focus.unfocus(),
          ),
        ),
      ),
    );
  }
}

/// One selection region for a subtree of plain [Text] widgets.
///
/// [SelectableRegion] is a widgets-layer primitive, so this keeps the
/// no-Material design system while letting dense read-only panes render cheap
/// [Text] widgets instead of one [EditableText] per cell. Mouse drag,
/// double/triple-click word/line selection and keyboard copy/select-all work
/// across the whole region; no Material toolbar or handles are shown.
class HtkSelectableRegion extends StatelessWidget {
  const HtkSelectableRegion({
    super.key,
    required this.child,
    this.focusNode,
    this.selectionColor,
    this.onSelectionChanged,
  });

  final Widget child;
  final FocusNode? focusNode;
  final Color? selectionColor;
  final ValueChanged<SelectedContent?>? onSelectionChanged;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = selectionColor ?? c.signal.withValues(alpha: 0.25);
    // SelectableRegion requires an Overlay for its selection overlay. Product
    // routes always have one (WidgetsApp's Navigator); detached previews and
    // simple test hosts fall back to plain, non-selectable text.
    if (Overlay.maybeOf(context) == null) {
      return DefaultSelectionStyle(selectionColor: color, child: child);
    }
    return DefaultSelectionStyle(
      selectionColor: color,
      child: SelectableRegion(
        focusNode: focusNode,
        selectionControls: emptyTextSelectionControls,
        magnifierConfiguration: TextMagnifierConfiguration.disabled,
        onSelectionChanged: onSelectionChanged,
        child: child,
      ),
    );
  }
}
