/// Inline `{{variable}}` highlighting and hover previews for the API builder.
///
/// Presentation only: the controller never rewrites the text except when the
/// user explicitly picks a variable from the hover list. The send path keeps
/// using [ApiVariableScope] in `api_variables.dart`; this file turns previews
/// into colours and an interactive variable switcher.
library;

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

import '../../design/tokens.dart';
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

/// Shows an interactive variable list when the pointer is over a highlighted
/// `{{name}}` inside [child].
///
/// [child] is expected to contain an [EditableText] bound to [controller]
/// (normally an `HtkTextField`). Hover is hit-tested through the editor's own
/// [RenderEditable], so it follows wrapped lines and horizontal scrolling. The
/// popup uses an [OverlayPortal] (never Material's `Tooltip`), hides on
/// edit/leave and is a no-op when no [Overlay] exists. Clicking a row replaces
/// the hovered `{{token}}` with `{{selectedName}}` and calls [onChanged].
class ApiVariableHover extends StatefulWidget {
  const ApiVariableHover({
    super.key,
    required this.controller,
    required this.variables,
    required this.child,
    this.onChanged,
    this.wait = const Duration(milliseconds: 120),
  });

  final TextEditingController controller;
  final Map<String, ApiVariablePreview> variables;
  final Widget child;

  /// Called with the full new text after picking a variable from the list.
  final ValueChanged<String>? onChanged;

  /// Delay before the first popup; moving directly between two tokens keeps
  /// the existing popup and just follows the pointer.
  final Duration wait;

  @override
  State<ApiVariableHover> createState() => _ApiVariableHoverState();
}

class _ApiVariableHoverState extends State<ApiVariableHover> {
  static const double _popupWidth = 320;
  static const double _maxListHeight = 230;

  final OverlayPortalController _portal = OverlayPortalController();
  final ValueNotifier<_HoveredVariable?> _hover = ValueNotifier(null);
  Timer? _timer;
  Timer? _hideTimer;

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
    _hideTimer?.cancel();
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
    _hideTimer?.cancel();
    _hideTimer = null;
    if (_hover.value == null) return;
    _hover.value = null;
    if (_portal.isShowing) _portal.hide();
  }

  /// Keep an open popup around briefly so the pointer can travel from the
  /// token to a list row; without an open popup hide immediately.
  void _scheduleHide() {
    _timer?.cancel();
    _timer = null;
    if (_hover.value == null) return;
    if (!_portal.isShowing) {
      _hideNow();
      return;
    }
    _hideTimer?.cancel();
    _hideTimer = Timer(const Duration(milliseconds: 360), () {
      if (mounted) _hideNow();
    });
  }

  void _handlePopupExit() {
    _hideTimer?.cancel();
    _hideTimer = Timer(const Duration(milliseconds: 160), () {
      if (mounted) _hideNow();
    });
  }

  void _handleHover(PointerHoverEvent event) {
    final token = _hitTest(event.position);
    if (token == null) {
      _scheduleHide();
      return;
    }
    _hideTimer?.cancel();
    _hideTimer = null;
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

  void _select(String name) {
    final hover = _hover.value;
    if (hover == null) return;
    final token = hover.token;
    if (name == token.name) {
      _hideNow();
      return;
    }
    final text = widget.controller.text;
    if (token.start < 0 || token.end > text.length) {
      _hideNow();
      return;
    }
    final replacement = '{{$name}}';
    final next = text.replaceRange(token.start, token.end, replacement);
    _hideNow();
    widget.controller.value = TextEditingValue(
      text: next,
      selection: TextSelection.collapsed(
        offset: token.start + replacement.length,
      ),
    );
    widget.onChanged?.call(next);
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

  String _singleLine(String value) {
    final singleLine = value
        .replaceAll('\r\n', '\\n')
        .replaceAll('\n', '\\n')
        .replaceAll('\r', '\\n');
    if (singleLine.length <= 96) return singleLine;
    return '${singleLine.substring(0, 95)}…';
  }

  Widget _popup(HtkPalette palette, ApiVariableToken token, Size media) {
    final defined = widget.variables[token.name]?.defined ?? false;
    final entries = widget.variables.values.toList()
      ..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
    final available = math.max(80.0, media.height - 132);
    final listHeight = math.min(_maxListHeight, entries.length * 46.0);
    return Container(
      key: const ValueKey('api-variable-picker'),
      width: _popupWidth,
      constraints: BoxConstraints(
        maxHeight: math.max(120.0, media.height - 24),
      ),
      decoration: BoxDecoration(
        color: palette.overlay,
        border: Border.all(color: palette.borderStrong),
        borderRadius: const BorderRadius.all(HtkRadius.control),
        boxShadow: const [
          BoxShadow(
            color: Color(0x33000000),
            blurRadius: 12,
            offset: Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(10, 8, 10, 6),
            child: Row(
              children: [
                Text(
                  'Variables',
                  style: HtkType.label.copyWith(color: palette.textTertiary),
                ),
                const Spacer(),
                Text(
                  'Click to use',
                  style: HtkType.body.copyWith(
                    color: palette.textTertiary,
                    fontSize: 10.5,
                    height: 14 / 10.5,
                  ),
                ),
              ],
            ),
          ),
          if (!defined) ...[
            Container(height: 1, color: palette.hairline),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      token.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.dataStyle.copyWith(
                        color: palette.warn,
                        fontSize: 11.5,
                        height: 16 / 11.5,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    'Undefined variable',
                    style: HtkType.body.copyWith(
                      color: palette.warn,
                      fontSize: 11,
                      height: 14 / 11,
                    ),
                  ),
                ],
              ),
            ),
          ],
          Container(height: 1, color: palette.hairline),
          if (entries.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
              child: Text(
                'No variables defined yet.',
                style: HtkType.body.copyWith(
                  color: palette.textTertiary,
                  fontSize: 12,
                ),
              ),
            )
          else
            ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: math.min(listHeight, math.max(76.0, available - 44)),
              ),
              child: ListView.builder(
                key: const ValueKey('api-variable-list'),
                shrinkWrap: true,
                padding: const EdgeInsets.symmetric(vertical: 4),
                itemCount: entries.length,
                itemBuilder: (context, index) => _optionRow(
                  palette,
                  entries[index],
                  current: entries[index].name == token.name,
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _optionRow(
    HtkPalette palette,
    ApiVariablePreview preview, {
    required bool current,
  }) {
    final scope = preview.secret
        ? '${preview.scopeLabel} · secret value'
        : preview.scopeLabel;
    return Semantics(
      button: true,
      label:
          'Use variable ${preview.name}'
          '${current ? ' (current)' : ''}, $scope',
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(
          key: ValueKey('api-variable-option-${preview.name}'),
          behavior: HitTestBehavior.opaque,
          onTap: () => _select(preview.name),
          child: Container(
            color: current ? palette.signalDim : const Color(0x00000000),
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        '${preview.name} = ${_singleLine(preview.displayValue)}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: HtkType.dataStyle.copyWith(
                          color: preview.secret
                              ? palette.info
                              : palette.textPrimary,
                          fontSize: 11.5,
                          height: 16 / 11.5,
                        ),
                      ),
                    ),
                    if (current) ...[
                      const SizedBox(width: 6),
                      Text(
                        'current',
                        style: HtkType.pill.copyWith(
                          color: palette.signal,
                          fontSize: 9,
                        ),
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  scope,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.body.copyWith(
                    color: palette.textTertiary,
                    fontSize: 11,
                    height: 14 / 11,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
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
          child: ValueListenableBuilder<_HoveredVariable?>(
            valueListenable: _hover,
            builder: (context, hover, _) {
              if (hover == null) return const SizedBox.shrink();
              final size =
                  MediaQuery.maybeSizeOf(context) ?? const Size(1280, 800);
              final left = (hover.position.dx + 12)
                  .clamp(8.0, math.max(8.0, size.width - _popupWidth - 8))
                  .toDouble();
              final listHeight = math.min(
                _maxListHeight,
                widget.variables.length * 46.0,
              );
              final estimatedHeight =
                  48.0 +
                  (widget.variables.isEmpty ? 38.0 : listHeight) +
                  (widget.variables[hover.token.name] == null ? 34.0 : 0.0);
              var top = hover.position.dy + 18;
              if (top + estimatedHeight > size.height - 8) {
                top = hover.position.dy - estimatedHeight - 12;
              }
              top = top
                  .clamp(8.0, math.max(8.0, size.height - estimatedHeight - 8))
                  .toDouble();
              return Stack(
                children: [
                  Positioned(
                    left: left,
                    top: top,
                    child: MouseRegion(
                      onEnter: (_) {
                        _hideTimer?.cancel();
                        _hideTimer = null;
                      },
                      onExit: (_) => _handlePopupExit(),
                      child: _popup(palette, hover.token, size),
                    ),
                  ),
                ],
              );
            },
          ),
        );
      },
      child: MouseRegion(
        onHover: _handleHover,
        onExit: (_) => _scheduleHide(),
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
