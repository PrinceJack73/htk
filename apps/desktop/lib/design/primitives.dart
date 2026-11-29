/// Product primitives. Nothing here is a Material widget.
library;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'icons.dart';
import 'tokens.dart';
import 'tooltip.dart';

import 'dart:math' as math;

/// 1 px divider.
class Hairline extends StatelessWidget {
  const Hairline({
    super.key,
    this.axis = Axis.horizontal,
    this.color,
    this.indent = 0,
  });

  final Axis axis;
  final Color? color;
  final double indent;

  @override
  Widget build(BuildContext context) {
    final c = color ?? HtkTheme.of(context).c.hairline;
    return axis == Axis.horizontal
        ? Container(
            height: 1,
            margin: EdgeInsets.only(left: indent),
            color: c,
          )
        : Container(width: 1, color: c);
  }
}

/// Small uppercase section label.
class HtkLabel extends StatelessWidget {
  const HtkLabel(this.text, {super.key, this.color});

  final String text;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    return Text(
      text.toUpperCase(),
      style: HtkType.label.copyWith(
        color: color ?? HtkTheme.of(context).c.textTertiary,
      ),
    );
  }
}

/// HTTP method chip: 3 px radius, tinted, monospace.
class MethodPill extends StatelessWidget {
  const MethodPill(this.method, {super.key});

  final String method;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = c.forMethod(method);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.22)),
      ),
      child: Text(
        method.toUpperCase(),
        style: HtkType.pill.copyWith(color: color),
      ),
    );
  }
}

/// Status code, coloured by class, tabular figures.
class StatusCode extends StatelessWidget {
  const StatusCode(this.status, {super.key});

  final int status;

  @override
  Widget build(BuildContext context) {
    return Text(
      '$status',
      style: HtkType.numeric.copyWith(
        color: HtkTheme.of(context).c.forStatus(status),
      ),
    );
  }
}

/// 6 px dot used for live/health state.
class StatusDot extends StatelessWidget {
  const StatusDot({super.key, required this.color, this.size = 6});

  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    );
  }
}

/// 1 px `signal` focus ring drawn two pixels outside [child].
///
/// Focus never changes layout: the ring lives in an overflowing [Stack] and is
/// not hit-tested. It is distinct from hover (`bg.raised`) and selection
/// (`signal.dim`), which both stay inside the control bounds.
class HtkFocusRing extends StatelessWidget {
  const HtkFocusRing({
    super.key,
    required this.visible,
    required this.child,
    this.radius = HtkRadius.control,
    this.inset = false,
  });

  final bool visible;
  final Widget child;

  /// Radius of the control's own shape; the ring follows it two pixels out.
  final Radius radius;

  /// Draw the ring just inside the control instead of outside. Available for
  /// controls whose neighbours would clip an outer ring.
  final bool inset;

  @override
  Widget build(BuildContext context) {
    if (!visible) return child;
    final color = HtkTheme.of(context).c.signal;
    final ring = IgnorePointer(
      child: DecoratedBox(
        decoration: BoxDecoration(
          border: Border.all(color: color),
          borderRadius: BorderRadius.all(
            Radius.circular(radius.x + (inset ? 0 : 2)),
          ),
        ),
      ),
    );
    return Stack(
      clipBehavior: Clip.none,
      children: [
        child,
        if (inset)
          Positioned.fill(child: ring)
        else
          Positioned(left: -3, top: -3, right: -3, bottom: -3, child: ring),
      ],
    );
  }
}

/// Keyboard activation shared by the primitives: Enter and Space fire the
/// control's action, matching button semantics. Key repeat is ignored so a
/// held key does not toggle twice.
KeyEventResult htkActivateOnKey(KeyEvent event, VoidCallback? onActivate) {
  if (onActivate == null) return KeyEventResult.ignored;
  if (event is! KeyDownEvent) return KeyEventResult.ignored;
  final key = event.logicalKey;
  if (key != LogicalKeyboardKey.enter &&
      key != LogicalKeyboardKey.numpadEnter &&
      key != LogicalKeyboardKey.space) {
    return KeyEventResult.ignored;
  }
  onActivate();
  return KeyEventResult.handled;
}

/// Small indeterminate loader for short waits (daemon starting/connecting).
///
/// A 270° signal arc rotating once per second; no Material progress widget.
class HtkSpinner extends StatefulWidget {
  const HtkSpinner({super.key, this.size = 12, this.color});

  final double size;
  final Color? color;

  @override
  State<HtkSpinner> createState() => _HtkSpinnerState();
}

class _HtkSpinnerState extends State<HtkSpinner>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 900),
  )..repeat();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final color = widget.color ?? HtkTheme.of(context).c.signal;
    final reduceMotion = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    final arc = CustomPaint(
      size: Size.square(widget.size),
      painter: _SpinnerPainter(color),
    );
    return SizedBox.square(
      dimension: widget.size,
      child: reduceMotion
          ? arc
          : RotationTransition(turns: _controller, child: arc),
    );
  }
}

class _SpinnerPainter extends CustomPainter {
  _SpinnerPainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round;
    final rect = Rect.fromCircle(
      center: size.center(Offset.zero),
      radius: size.width / 2 - 1,
    );
    canvas.drawArc(rect, -math.pi / 2, math.pi * 1.5, false, paint);
  }

  @override
  bool shouldRepaint(_SpinnerPainter old) => old.color != color;
}

/// 16 px square checkbox with a 28 px hit target.
class HtkCheckbox extends StatelessWidget {
  const HtkCheckbox({
    super.key,
    required this.value,
    this.onChanged,
    this.semanticLabel,
  });

  final bool value;
  final ValueChanged<bool>? onChanged;
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = onChanged != null;
    return Semantics(
      label: semanticLabel,
      checked: value,
      enabled: enabled,
      child: MouseRegion(
        cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: enabled ? () => onChanged!(!value) : null,
          child: SizedBox(
            width: HtkSize.hitTarget,
            height: HtkSize.hitTarget,
            child: Center(
              child: Container(
                width: 16,
                height: 16,
                decoration: BoxDecoration(
                  color: value ? c.signal : const Color(0x00000000),
                  border: Border.all(
                    color: value
                        ? c.signal
                        : enabled
                        ? c.borderStrong
                        : c.hairline,
                  ),
                  borderRadius: const BorderRadius.all(Radius.circular(3)),
                ),
                child: value
                    ? CustomPaint(painter: _CheckPainter(c.canvas))
                    : null,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CheckPainter extends CustomPainter {
  _CheckPainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final path = Path()
      ..moveTo(size.width * 0.22, size.height * 0.52)
      ..lineTo(size.width * 0.42, size.height * 0.72)
      ..lineTo(size.width * 0.78, size.height * 0.3);
    canvas.drawPath(path, paint);
  }

  @override
  bool shouldRepaint(_CheckPainter old) => old.color != color;
}

enum HtkButtonKind { quiet, outline, signal, danger }

/// 28 px button. No ripple, no elevation, no Material ink.
class HtkButton extends StatefulWidget {
  const HtkButton({
    super.key,
    required this.label,
    this.icon,
    this.onPressed,
    this.kind = HtkButtonKind.quiet,
    this.trailing,
    this.tooltip,
    this.shortcut,
  });

  final String label;
  final HtkIcon? icon;
  final VoidCallback? onPressed;
  final HtkButtonKind kind;
  final Widget? trailing;

  /// Hover hint; defaults to nothing because the label is already visible.
  final String? tooltip;

  /// Keyboard hint shown with [tooltip], e.g. `⌘F`.
  final String? shortcut;

  @override
  State<HtkButton> createState() => _HtkButtonState();
}

class _HtkButtonState extends State<HtkButton> {
  bool _hovered = false;
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onPressed != null;
    final (bg, fg, border) = switch (widget.kind) {
      HtkButtonKind.signal => (c.signal, c.canvas, c.signal),
      HtkButtonKind.danger => (c.danger, c.canvas, c.danger),
      HtkButtonKind.outline => (
        _hovered ? c.raised : const Color(0x00000000),
        c.textPrimary,
        c.borderStrong,
      ),
      HtkButtonKind.quiet => (
        _hovered ? c.raised : const Color(0x00000000),
        c.textSecondary,
        const Color(0x00000000),
      ),
    };

    final button = MouseRegion(
      cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        onTap: widget.onPressed,
        child: AnimatedContainer(
          duration: HtkMotion.hover,
          curve: HtkMotion.curve,
          height: HtkSize.hitTarget,
          padding: EdgeInsets.symmetric(
            horizontal: widget.icon == null ? 10 : 8,
          ),
          decoration: BoxDecoration(
            color: bg,
            borderRadius: const BorderRadius.all(HtkRadius.control),
            border: Border.all(color: border),
          ),
          child: ExcludeSemantics(
            child: LayoutBuilder(
              builder: (context, constraints) {
                final label = Text(
                  widget.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.bodyMedium.copyWith(color: fg),
                );
                return Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (widget.icon != null) ...[
                      HtkGlyph(widget.icon!, size: 14, color: fg),
                      const SizedBox(width: 6),
                    ],
                    if (constraints.hasBoundedWidth)
                      Flexible(child: label)
                    else
                      label,
                    if (widget.trailing != null) ...[
                      const SizedBox(width: 8),
                      widget.trailing!,
                    ],
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
    final focusable = Focus(
      canRequestFocus: enabled,
      skipTraversal: !enabled,
      onFocusChange: (value) => setState(() => _focused = value),
      onKeyEvent: (_, event) => htkActivateOnKey(event, widget.onPressed),
      child: HtkFocusRing(visible: _focused, child: button),
    );
    final semantics = Semantics(
      label: widget.label,
      button: true,
      enabled: enabled,
      child: focusable,
    );
    if (widget.tooltip == null && widget.shortcut == null) return semantics;
    return HtkTooltip(
      message: widget.tooltip ?? widget.label,
      shortcut: widget.shortcut,
      focused: _focused,
      child: semantics,
    );
  }
}

/// Keyboard hint chip, e.g. ⌘K.
class KeyHint extends StatelessWidget {
  const KeyHint(this.text, {super.key});

  final String text;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
      ),
      child: Text(
        text,
        style: HtkType.numeric.copyWith(color: c.textTertiary, fontSize: 10),
      ),
    );
  }
}

/// Rail icon button.
class RailButton extends StatefulWidget {
  const RailButton({
    super.key,
    required this.icon,
    this.selected = false,
    this.onTap,
    this.badge,
    this.badgeKey,
    this.tooltip,
    this.shortcut,
  });

  final HtkIcon icon;
  final bool selected;
  final VoidCallback? onTap;

  /// Icon-only buttons have no visible label: this is shown on hover and is
  /// also their accessibility label.
  final String? tooltip;

  /// Optional keyboard hint shown with [tooltip].
  final String? shortcut;

  /// Optional small count in the corner (for example pending breakpoints).
  final int? badge;

  /// Identifies the badge for tests and semantics when [badge] is shown.
  final Key? badgeKey;

  @override
  State<RailButton> createState() => _RailButtonState();
}

class _RailButtonState extends State<RailButton> {
  bool _hovered = false;
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final badge = widget.badge ?? 0;
    final enabled = widget.onTap != null;
    final button = MouseRegion(
      cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        onTap: widget.onTap,
        child: Container(
          width: 36,
          height: 36,
          margin: const EdgeInsets.symmetric(vertical: 2),
          decoration: BoxDecoration(
            color: widget.selected
                ? c.signalDim
                : _hovered
                ? c.raised
                : const Color(0x00000000),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: ExcludeSemantics(
            child: Stack(
              children: [
                Center(
                  child: HtkGlyph(
                    widget.icon,
                    size: 17,
                    color: widget.selected ? c.signal : c.textSecondary,
                  ),
                ),
                if (badge > 0)
                  Positioned(
                    top: 2,
                    right: 2,
                    child: Container(
                      key: widget.badgeKey,
                      constraints: const BoxConstraints(minWidth: 14),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 3,
                        vertical: 1,
                      ),
                      decoration: BoxDecoration(
                        color: c.warn,
                        borderRadius: const BorderRadius.all(HtkRadius.pill),
                      ),
                      child: Text(
                        badge > 99 ? '99+' : '$badge',
                        textAlign: TextAlign.center,
                        style: HtkType.pill.copyWith(color: c.canvas),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
    final focusable = Focus(
      canRequestFocus: enabled,
      skipTraversal: !enabled,
      onFocusChange: (value) => setState(() => _focused = value),
      onKeyEvent: (_, event) => htkActivateOnKey(event, widget.onTap),
      child: HtkFocusRing(visible: _focused, child: button),
    );
    final label = widget.tooltip;
    if (label == null) return focusable;
    return Semantics(
      label: label,
      button: true,
      enabled: enabled,
      selected: widget.selected,
      child: HtkTooltip(
        message: label,
        shortcut: widget.shortcut,
        focused: _focused,
        child: focusable,
      ),
    );
  }
}

/// Text tab with a 1 px underline for the active item.
class HtkTab extends StatefulWidget {
  const HtkTab({
    super.key,
    required this.label,
    required this.selected,
    this.count,
    this.onTap,
    this.tooltip,
    this.shortcut,
  });

  final String label;
  final bool selected;
  final int? count;
  final VoidCallback? onTap;

  /// Optional hover hint for tabs whose label needs more context.
  final String? tooltip;

  /// Optional keyboard hint shown with [tooltip].
  final String? shortcut;

  @override
  State<HtkTab> createState() => _HtkTabState();
}

class _HtkTabState extends State<HtkTab> {
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onTap != null;
    final label = widget.label;
    final tab = GestureDetector(
      onTap: widget.onTap,
      child: Container(
        height: 32,
        padding: const EdgeInsets.symmetric(horizontal: 2),
        decoration: BoxDecoration(
          border: Border(
            bottom: BorderSide(
              width: 1,
              color: widget.selected ? c.signal : const Color(0x00000000),
            ),
          ),
        ),
        child: ExcludeSemantics(
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                label,
                style: HtkType.bodyMedium.copyWith(
                  color: widget.selected ? c.textPrimary : c.textTertiary,
                ),
              ),
              if (widget.count != null) ...[
                const SizedBox(width: 6),
                Text(
                  '${widget.count}',
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ],
          ),
        ),
      ),
    );
    final focusable = Focus(
      canRequestFocus: enabled,
      skipTraversal: !enabled,
      onFocusChange: (value) => setState(() => _focused = value),
      onKeyEvent: (_, event) => htkActivateOnKey(event, widget.onTap),
      child: HtkFocusRing(
        visible: _focused,
        radius: HtkRadius.control,
        child: tab,
      ),
    );
    final semantics = Semantics(
      label: widget.count == null
          ? label
          : '$label, ${widget.count} ${widget.count == 1 ? 'item' : 'items'}',
      button: true,
      selected: widget.selected,
      enabled: enabled,
      child: focusable,
    );
    final hint = widget.tooltip;
    if (hint == null) return semantics;
    return HtkTooltip(
      message: hint,
      shortcut: widget.shortcut,
      focused: _focused,
      child: semantics,
    );
  }
}

/// 34 × 20 binary switch. No Material: a track and a 14 px knob.
///
/// The whole 28 px hit target is tappable; [onChanged] null disables it.
class HtkToggle extends StatefulWidget {
  const HtkToggle({
    super.key,
    required this.value,
    required this.onChanged,
    this.semanticLabel,
    this.tooltip,
  });

  final bool value;
  final ValueChanged<bool>? onChanged;
  final String? semanticLabel;

  /// Optional hover hint; the visible row label usually says enough.
  final String? tooltip;

  @override
  State<HtkToggle> createState() => _HtkToggleState();
}

class _HtkToggleState extends State<HtkToggle> {
  bool _focused = false;

  void _toggle() => widget.onChanged?.call(!widget.value);

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onChanged != null;
    final value = widget.value;
    final toggle = Semantics(
      label: widget.semanticLabel,
      toggled: value,
      enabled: enabled,
      child: MouseRegion(
        cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: enabled ? _toggle : null,
          child: Container(
            width: 42,
            height: HtkSize.hitTarget,
            alignment: Alignment.centerLeft,
            child: AnimatedContainer(
              duration: HtkMotion.hover,
              curve: HtkMotion.curve,
              width: 34,
              height: 20,
              padding: const EdgeInsets.all(3),
              alignment: value ? Alignment.centerRight : Alignment.centerLeft,
              decoration: BoxDecoration(
                color: value
                    ? c.signal.withValues(alpha: enabled ? 1 : 0.4)
                    : c.surface,
                border: Border.all(color: value ? c.signal : c.borderStrong),
                borderRadius: const BorderRadius.all(Radius.circular(10)),
              ),
              child: Container(
                width: 14,
                height: 14,
                decoration: BoxDecoration(
                  color: value ? c.canvas : c.textTertiary,
                  shape: BoxShape.circle,
                ),
              ),
            ),
          ),
        ),
      ),
    );
    final focusable = Focus(
      canRequestFocus: enabled,
      skipTraversal: !enabled,
      onFocusChange: (value) => setState(() => _focused = value),
      onKeyEvent: (_, event) =>
          htkActivateOnKey(event, enabled ? _toggle : null),
      child: HtkFocusRing(
        visible: _focused,
        radius: const Radius.circular(10),
        child: toggle,
      ),
    );
    final hint = widget.tooltip;
    if (hint == null) return focusable;
    return HtkTooltip(message: hint, focused: _focused, child: focusable);
  }
}
