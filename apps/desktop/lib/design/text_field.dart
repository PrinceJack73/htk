/// Inline single-line text editor.
///
/// Built directly on [EditableText] so it has no Material decoration, ink,
/// or implicit theme. Intended for inspector rows: monospace text, a 1 px
/// hairline supplied by the caller, and no chrome until focused (the cursor
/// is the only focus indicator).
library;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'tokens.dart';

class HtkTextField extends StatefulWidget {
  const HtkTextField({
    super.key,
    required this.controller,
    this.focusNode,
    this.placeholder,
    this.onChanged,
    this.onSubmitted,
    this.onCancel,
    this.style,
    this.textAlign = TextAlign.start,
    this.maxLines = 1,
    this.autofocus = false,
    this.readOnly = false,
    this.obscureText = false,
    this.cursorColor,
    this.selectionColor,
    this.padding = const EdgeInsets.symmetric(
      horizontal: HtkSpace.x1,
      vertical: 4,
    ),
    this.minHeight = HtkSize.hitTarget,
    this.selectAllOnDoubleTap = false,
  });

  /// Owned by the caller, so resets can rewrite the text in place.
  final TextEditingController controller;

  /// Optional caller-owned node, used by rows that move focus on Enter.
  /// When omitted the field creates and disposes its own node.
  final FocusNode? focusNode;

  /// Shown (dimmed) while the field is empty. Never hit-tested.
  final String? placeholder;

  final ValueChanged<String>? onChanged;

  /// Called on Enter. The field does not change focus itself; the caller
  /// decides whether Enter commits or moves to the next cell.
  final ValueChanged<String>? onSubmitted;

  /// Called on Escape. The caller restores the previous value.
  final VoidCallback? onCancel;

  final TextStyle? style;
  final TextAlign textAlign;

  /// More than one line turns this into a soft-wrapping multi-line editor.
  final int maxLines;

  final bool autofocus;
  final bool readOnly;

  /// Hides the value (API keys and other secrets).
  final bool obscureText;
  final Color? cursorColor;
  final Color? selectionColor;
  final EdgeInsets padding;
  final double minHeight;

  /// Select the whole value on click/tap (including double-click). Used by
  /// small rename prompts where replacing the default name is the common action.
  final bool selectAllOnDoubleTap;

  @override
  State<HtkTextField> createState() => _HtkTextFieldState();
}

class _HtkTextFieldState extends State<HtkTextField>
    implements TextSelectionGestureDetectorBuilderDelegate {
  /// [EditableText]'s default single-line formatter denies `\n` only, which
  /// leaves `\r` behind from Windows CRLF paste. Strip both on one-line fields.
  static final TextInputFormatter _singleLineFormatter =
      FilteringTextInputFormatter.deny(RegExp(r'[\r\n]'));

  FocusNode? _ownedFocus;
  final GlobalKey<EditableTextState> _editableKey =
      GlobalKey<EditableTextState>();
  late final TextSelectionGestureDetectorBuilder _selectionGestures =
      TextSelectionGestureDetectorBuilder(delegate: this);

  // [EditableText] has no selection gestures of its own (unlike Material's
  // TextField, which wraps it in these same gestures). Without this delegate
  // the field only accepted keyboard editing; mouse drag/tap selection was
  // never recognised.
  @override
  GlobalKey<EditableTextState> get editableTextKey => _editableKey;

  @override
  bool get forcePressEnabled => false;

  @override
  bool get selectionEnabled => true;

  void _handleTapDown(PointerDownEvent event) {
    if (widget.readOnly) return;
    _focus.requestFocus();
    if (!widget.selectAllOnDoubleTap) return;
    // Rename-style fields select the whole value on click (and therefore on
    // double-click) so typing replaces the default name. The editable text
    // places its own selection on pointer-up, so apply ours after that.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final text = widget.controller.text;
      widget.controller.selection = TextSelection(
        baseOffset: 0,
        extentOffset: text.length,
      );
    });
  }

  FocusNode get _focus => widget.focusNode ?? (_ownedFocus ??= FocusNode());

  @override
  void didUpdateWidget(HtkTextField oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.focusNode != widget.focusNode &&
        _ownedFocus != null &&
        widget.focusNode != null) {
      _ownedFocus!.dispose();
      _ownedFocus = null;
    }
  }

  @override
  void dispose() {
    _ownedFocus?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final style = (widget.style ?? HtkType.dataStyle).copyWith(
      color: c.textPrimary,
    );

    return Focus(
      canRequestFocus: false,
      skipTraversal: true,
      onKeyEvent: (node, event) {
        if (widget.onCancel != null &&
            event is KeyDownEvent &&
            event.logicalKey == LogicalKeyboardKey.escape) {
          widget.onCancel!();
          return KeyEventResult.handled;
        }
        return KeyEventResult.ignored;
      },
      child: MouseRegion(
        cursor: SystemMouseCursors.text,
        child: Listener(
          behavior: HitTestBehavior.opaque,
          onPointerDown: widget.readOnly ? null : _handleTapDown,
          child: Container(
            constraints: BoxConstraints(minHeight: widget.minHeight),
            padding: widget.padding,
            child: Row(
              children: [
                Expanded(
                  child: Stack(
                    alignment: Alignment.centerLeft,
                    children: [
                      if (widget.placeholder != null)
                        ValueListenableBuilder<TextEditingValue>(
                          valueListenable: widget.controller,
                          builder: (context, value, _) => IgnorePointer(
                            child: Text(
                              value.text.isEmpty ? widget.placeholder! : '',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: style.copyWith(color: c.textTertiary),
                            ),
                          ),
                        ),
                      _selectionGestures.buildGestureDetector(
                        behavior: HitTestBehavior.translucent,
                        child: EditableText(
                          key: _editableKey,
                          controller: widget.controller,
                          focusNode: _focus,
                          style: style,
                          textAlign: widget.textAlign,
                          cursorColor: widget.cursorColor ?? c.signal,
                          backgroundCursorColor: c.textTertiary,
                          selectionColor:
                              widget.selectionColor ??
                              c.signal.withValues(alpha: 0.25),
                          readOnly: widget.readOnly,
                          obscureText: widget.obscureText,
                          autofocus: widget.autofocus,
                          maxLines: widget.maxLines,
                          inputFormatters: widget.maxLines == 1
                              ? <TextInputFormatter>[_singleLineFormatter]
                              : null,
                          textInputAction: widget.maxLines > 1
                              ? TextInputAction.newline
                              : TextInputAction.done,
                          keyboardType: widget.maxLines > 1
                              ? TextInputType.multiline
                              : TextInputType.text,
                          autocorrect: false,
                          enableSuggestions: false,
                          scrollPadding: EdgeInsets.zero,
                          cursorWidth: 1.5,
                          cursorHeight: 15,
                          onChanged: widget.onChanged,
                          onSubmitted: widget.onSubmitted,
                          onTapOutside: (_) => _focus.unfocus(),
                          // Delegate all pointer handling to the selection
                          // gesture detector above. Otherwise RenderEditable's
                          // internal tap recognisers win the arena and
                          // double/triple-click word/line selection never
                          // reaches the builder (Material's TextField does the
                          // same).
                          rendererIgnoresPointer: true,
                          enableInteractiveSelection: true,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
