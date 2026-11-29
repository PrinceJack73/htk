/// Product primitives. Nothing here is a Material widget.
library;

import 'package:flutter/widgets.dart';

import 'icons.dart';
import 'tokens.dart';
import 'tooltip.dart';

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

enum HtkButtonKind { quiet, outline, signal }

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

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final (bg, fg, border) = switch (widget.kind) {
      HtkButtonKind.signal => (c.signal, c.canvas, c.signal),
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
      cursor: SystemMouseCursors.click,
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
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (widget.icon != null) ...[
                HtkGlyph(widget.icon!, size: 14, color: fg),
                const SizedBox(width: 6),
              ],
              Text(widget.label, style: HtkType.bodyMedium.copyWith(color: fg)),
              if (widget.trailing != null) ...[
                const SizedBox(width: 8),
                widget.trailing!,
              ],
            ],
          ),
        ),
      ),
    );
    if (widget.tooltip == null && widget.shortcut == null) return button;
    return HtkTooltip(
      message: widget.tooltip ?? widget.label,
      shortcut: widget.shortcut,
      child: button,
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

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final badge = widget.badge ?? 0;
    final button = MouseRegion(
      cursor: SystemMouseCursors.click,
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
    );
    final label = widget.tooltip;
    if (label == null) return button;
    return Semantics(
      label: label,
      button: true,
      selected: widget.selected,
      child: HtkTooltip(
        message: label,
        shortcut: widget.shortcut,
        child: button,
      ),
    );
  }
}

/// Text tab with a 1 px underline for the active item.
class HtkTab extends StatelessWidget {
  const HtkTab({
    super.key,
    required this.label,
    required this.selected,
    this.count,
    this.onTap,
    this.tooltip,
  });

  final String label;
  final bool selected;
  final int? count;
  final VoidCallback? onTap;

  /// Optional hover hint for tabs whose label needs more context.
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final tab = GestureDetector(
      onTap: onTap,
      child: Container(
        height: 32,
        padding: const EdgeInsets.symmetric(horizontal: 2),
        decoration: BoxDecoration(
          border: Border(
            bottom: BorderSide(
              width: 1,
              color: selected ? c.signal : const Color(0x00000000),
            ),
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              label,
              style: HtkType.bodyMedium.copyWith(
                color: selected ? c.textPrimary : c.textTertiary,
              ),
            ),
            if (count != null) ...[
              const SizedBox(width: 6),
              Text(
                '$count',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ],
        ),
      ),
    );
    final hint = tooltip;
    if (hint == null) return tab;
    return HtkTooltip(message: hint, child: tab);
  }
}

/// 34 × 20 binary switch. No Material: a track and a 14 px knob.
///
/// The whole 28 px hit target is tappable; [onChanged] null disables it.
class HtkToggle extends StatelessWidget {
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
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = onChanged != null;
    final toggle = Semantics(
      label: semanticLabel,
      toggled: value,
      enabled: enabled,
      child: MouseRegion(
        cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: enabled ? () => onChanged!(!value) : null,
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
    final hint = tooltip;
    if (hint == null) return toggle;
    return HtkTooltip(message: hint, child: toggle);
  }
}
