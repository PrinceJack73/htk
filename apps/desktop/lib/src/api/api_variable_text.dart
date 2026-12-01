/// Inline `{{variable}}` highlighting and hover previews for the API builder.
///
/// Presentation only: the controller never rewrites the text and the hover
/// layer never consumes pointers. The send path keeps using
/// [ApiVariableScope] in `api_variables.dart`; this file only turns previews
/// into colours and tooltips.
library;

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

import '../../design/tokens.dart';
import '../../design/tooltip.dart';
import 'api_variables.dart';

/// One `{{name}}` match in the edited text.
class ApiVariableToken {
  const ApiVariableToken({
    required this.start,
    required this.end,
    required this.name,
    required this.escaped,
  });

  /// Offset of the match, including the leading backslash for escaped forms.
  final int start;

  /// Offset just past the closing braces.
  final int end;

  /// Trimmed variable name.
  final String name;

  /// True for `\{{name}}`, which is literal and is never highlighted.
  final bool escaped;

  @override
  bool operator ==(Object other) =>
      other is ApiVariableToken &&
      other.start == start &&
      other.end == end &&
      other.name == name &&
      other.escaped == escaped;

  @override
  int get hashCode => Object.hash(start, end, name, escaped);

  @override
  String toString() =>
      'ApiVariableToken($start-$end, $name${escaped ? ', escaped' : ''})';
}

/// All well-formed `{{name}}` matches, in text order. Malformed `{{` is
/// ignored (the regex requires closing braces), and `\{{name}}` is returned
/// with [ApiVariableToken.escaped] set so callers can leave it plain.
List<ApiVariableToken> apiVariableTokens(String text) {
  if (!text.contains('{{')) return const [];
  return [
    for (final match in apiVariablePattern.allMatches(text))
      ApiVariableToken(
        start: match.start,
        end: match.end,
        name: match.group(2)!.trim(),
        escaped: match.group(1) != null,
      ),
  ];
}

/// The non-escaped variable token under [offset], if any.
ApiVariableToken? apiVariableTokenAt(String text, int offset) {
  for (final token in apiVariableTokens(text)) {
    if (token.escaped) continue;
    if (offset >= token.start && offset < token.end) return token;
  }
  return null;
}

/// A [TextEditingController] that colours `{{name}}` spans while editing.
///
/// The text itself is never modified. Call [setVariables] with
/// [ApiWorkspaceController.previewVariables] before each build; resolved
/// variables use the signal colour, secrets the info colour (still fully
/// masked in the hover), and undefined names the warning colour. Composing
/// (IME) text keeps Flutter's underline decoration, and caret/selection are
/// untouched because spans use the same characters as the value.
class VariableTextEditingController extends TextEditingController {
  VariableTextEditingController({super.text, this.variables = const {}});

  Map<String, ApiVariablePreview> variables;

  /// Replaces the preview map without notifying listeners. The owning page
  /// calls this during build, so the following [EditableText] rebuild renders
  /// the new colours; notifying here would setState during build.
  void setVariables(Map<String, ApiVariablePreview> variables) {
    this.variables = variables;
  }

  @override
  TextSpan buildTextSpan({
    required BuildContext context,
    TextStyle? style,
    required bool withComposing,
  }) {
    final text = value.text;
    final tokens = apiVariableTokens(text);
    final composing =
        withComposing && value.composing.isValid && value.isComposingRangeValid
        ? value.composing
        : null;
    if (tokens.isEmpty && composing == null) {
      return TextSpan(style: style, text: text);
    }

    final theme = context.dependOnInheritedWidgetOfExactType<HtkTheme>();
    final palette = theme?.palette ?? HtkPalettes.dark;
    final segments = <_VariableSegment>[];
    var cursor = 0;
    for (final token in tokens) {
      if (token.start > cursor) {
        segments.add(_VariableSegment(cursor, token.start));
      }
      TextStyle? tokenStyle;
      if (!token.escaped) {
        final preview = variables[token.name];
        if (preview == null || !preview.defined) {
          tokenStyle = TextStyle(
            color: palette.warn,
            backgroundColor: palette.warn.withValues(alpha: 0.10),
          );
        } else if (preview.secret) {
          tokenStyle = TextStyle(
            color: palette.info,
            backgroundColor: palette.info.withValues(alpha: 0.10),
          );
        } else {
          tokenStyle = TextStyle(
            color: palette.signal,
            backgroundColor: palette.signal.withValues(alpha: 0.10),
          );
        }
      }
      segments.add(_VariableSegment(token.start, token.end, tokenStyle));
      cursor = token.end;
    }
    if (cursor < text.length) {
      segments.add(_VariableSegment(cursor, text.length));
    }

    final children = <InlineSpan>[];
    void add(int start, int end, TextStyle? segmentStyle) {
      if (end <= start) return;
      children.add(
        TextSpan(text: text.substring(start, end), style: segmentStyle),
      );
    }

    if (composing == null) {
      for (final segment in segments) {
        add(segment.start, segment.end, segment.style);
      }
    } else {
      final composeStart = composing.start.clamp(0, text.length);
      final composeEnd = composing.end.clamp(0, text.length);
      for (final segment in segments) {
        if (segment.end <= composeStart || segment.start >= composeEnd) {
          add(segment.start, segment.end, segment.style);
          continue;
        }
        final before = math.min(segment.start, composeStart);
        final insideStart = math.max(segment.start, composeStart);
        final insideEnd = math.min(segment.end, composeEnd);
        final after = math.max(segment.end, composeEnd);
        add(segment.start, before, segment.style);
        add(
          insideStart,
          insideEnd,
          (segment.style ?? const TextStyle()).merge(
            const TextStyle(decoration: TextDecoration.underline),
          ),
        );
        add(after, segment.end, segment.style);
      }
    }
    return TextSpan(style: style, children: children);
  }
}

class _VariableSegment {
  const _VariableSegment(this.start, this.end, [this.style]);

  final int start;
  final int end;
  final TextStyle? style;
}

/// Shows a compact design-system bubble when the pointer is over a
/// highlighted `{{name}}` inside [child].
///
/// [child] is expected to contain an [EditableText] bound to [controller]
/// (normally an `HtkTextField`). Hover is hit-tested through the editor's own
/// [RenderEditable], so it follows wrapped lines and horizontal scrolling. The
/// bubble uses an [OverlayPortal] (never Material's `Tooltip`), ignores
/// pointers, hides on exit/edit and is a no-op when no [Overlay] exists.
class ApiVariableHover extends StatefulWidget {
  const ApiVariableHover({
    super.key,
    required this.controller,
    required this.variables,
    required this.child,
    this.wait = const Duration(milliseconds: 120),
  });

  final TextEditingController controller;
  final Map<String, ApiVariablePreview> variables;
  final Widget child;

  /// Delay before the first bubble; moving directly between two tokens keeps
  /// the existing bubble and just follows the pointer.
  final Duration wait;

  @override
  State<ApiVariableHover> createState() => _ApiVariableHoverState();
}

class _ApiVariableHoverState extends State<ApiVariableHover> {
  final OverlayPortalController _portal = OverlayPortalController();
  final ValueNotifier<_HoveredVariable?> _hover = ValueNotifier(null);
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_onTextChanged);
  }

  @override
  void didUpdateWidget(ApiVariableHover oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onTextChanged);
      widget.controller.addListener(_onTextChanged);
      _hideNow();
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    widget.controller.removeListener(_onTextChanged);
    _hover.dispose();
    super.dispose();
  }

  void _onTextChanged() {
    // Typing or moving the caret invalidates the hovered span. Only the edit
    // path runs outside a build; a programmatic rewrite during build defers to
    // the frame end so hide() cannot assert.
    if (_hover.value == null) return;
    final phase = SchedulerBinding.instance.schedulerPhase;
    if (phase == SchedulerPhase.idle ||
        phase == SchedulerPhase.postFrameCallbacks) {
      _hideNow();
    } else {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _hideNow();
      });
    }
  }

  void _hideNow() {
    _timer?.cancel();
    _timer = null;
    if (_hover.value == null) return;
    _hover.value = null;
    if (_portal.isShowing) _portal.hide();
  }

  void _handleHover(PointerHoverEvent event) {
    final token = _hitTest(event.position);
    if (token == null) {
      _hideNow();
      return;
    }
    final current = _hover.value;
    if (current != null && current.token == token) {
      _hover.value = _HoveredVariable(token, event.position);
      return;
    }
    _hover.value = _HoveredVariable(token, event.position);
    _timer?.cancel();
    if (_portal.isShowing) return;
    _timer = Timer(widget.wait, () {
      if (!mounted || _hover.value == null) return;
      _portal.show();
    });
  }

  ApiVariableToken? _hitTest(Offset globalPosition) {
    final text = widget.controller.text;
    if (!text.contains('{{')) return null;
    final render = _findRenderEditable(context.findRenderObject());
    if (render == null || !render.attached || !render.hasSize) return null;
    final offset = render.getPositionForPoint(globalPosition).offset;
    final token = apiVariableTokenAt(text, offset);
    if (token == null) return null;
    // The nearest caret can be the token's first character even for a pointer
    // far to its left or below the line; require the pointer to be in the
    // token's line box.
    final local = render.globalToLocal(globalPosition);
    final caret = render.getLocalRectForCaret(
      TextPosition(offset: token.start),
    );
    if (local.dy < caret.top - 1 || local.dy > caret.bottom + 1) return null;
    if (local.dx < caret.left - 2) return null;
    return token;
  }

  RenderEditable? _findRenderEditable(RenderObject? root) {
    if (root == null) return null;
    if (root is RenderEditable) return root;
    RenderEditable? found;
    root.visitChildren((child) {
      found ??= _findRenderEditable(child);
    });
    return found;
  }

  String _compact(String value) {
    final singleLine = value
        .replaceAll('\r\n', '\\n')
        .replaceAll('\n', '\\n')
        .replaceAll('\r', '\\n');
    if (singleLine.length <= 96) return singleLine;
    return '${singleLine.substring(0, 95)}…';
  }

  Widget _bubble(HtkPalette palette, ApiVariableToken token) {
    final preview = widget.variables[token.name];
    final defined = preview?.defined ?? false;
    if (!defined) {
      return HtkTooltipBubble(
        message: token.name,
        detail: 'Undefined variable',
        messageColor: palette.warn,
        palette: palette,
      );
    }
    final secret = preview!.secret;
    return HtkTooltipBubble(
      message: '${token.name} = ${_compact(preview.displayValue)}',
      detail: secret
          ? '${preview.scopeLabel} · secret value'
          : preview.scopeLabel,
      palette: palette,
    );
  }

  @override
  Widget build(BuildContext context) {
    if (Overlay.maybeOf(context) == null) return widget.child;
    final palette = HtkTheme.of(context).c;
    return OverlayPortal(
      controller: _portal,
      overlayChildBuilder: (context) {
        return Positioned.fill(
          child: IgnorePointer(
            child: ValueListenableBuilder<_HoveredVariable?>(
              valueListenable: _hover,
              builder: (context, hover, _) {
                if (hover == null) return const SizedBox.shrink();
                final size =
                    MediaQuery.maybeSizeOf(context) ?? const Size(1280, 800);
                final left = (hover.position.dx + 12)
                    .clamp(8.0, math.max(8.0, size.width - 328.0))
                    .toDouble();
                final top = (hover.position.dy + 18)
                    .clamp(8.0, math.max(8.0, size.height - 80.0))
                    .toDouble();
                return Stack(
                  children: [
                    Positioned(
                      left: left,
                      top: top,
                      child: _bubble(palette, hover.token),
                    ),
                  ],
                );
              },
            ),
          ),
        );
      },
      child: MouseRegion(
        onHover: _handleHover,
        onExit: (_) => _hideNow(),
        child: Listener(onPointerDown: (_) => _hideNow(), child: widget.child),
      ),
    );
  }
}

class _HoveredVariable {
  const _HoveredVariable(this.token, this.position);

  final ApiVariableToken token;
  final Offset position;
}
