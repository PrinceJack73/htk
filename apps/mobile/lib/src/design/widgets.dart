import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';

import 'tokens.dart';

/// Full-bleed page background with a centred, width-bounded content column.
class HtkPage extends StatelessWidget {
  const HtkPage({super.key, required this.child, this.padded = true});

  final Widget child;
  final bool padded;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Material(
      color: c.canvas,
      child: SafeArea(
        child: Align(
          alignment: Alignment.topCenter,
          child: ConstrainedBox(
            constraints: const BoxConstraints(
              maxWidth: HtkSize.maxContentWidth,
            ),
            child: Padding(
              padding: padded
                  ? const EdgeInsets.symmetric(horizontal: HtkSpace.x4)
                  : EdgeInsets.zero,
              child: child,
            ),
          ),
        ),
      ),
    );
  }
}

/// Top bar used by pushed screens.
class HtkTopBar extends StatelessWidget {
  const HtkTopBar({
    super.key,
    required this.title,
    this.subtitle,
    this.onBack,
    this.actions = const [],
    this.leading,
  });

  final String title;
  final String? subtitle;
  final VoidCallback? onBack;
  final List<Widget> actions;
  final Widget? leading;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final Widget? leadingWidget = onBack != null
        ? HtkIconButton(
            icon: Icons.arrow_back_rounded,
            label: 'Back',
            onPressed: onBack,
          )
        : leading;
    return Container(
      constraints: const BoxConstraints(minHeight: HtkSize.appBar),
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x2,
        vertical: HtkSpace.x1,
      ),
      child: Row(
        children: [
          ?leadingWidget,
          const SizedBox(width: HtkSpace.x1),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                if (subtitle != null)
                  Text(
                    subtitle!,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.label.copyWith(color: c.textTertiary),
                  ),
              ],
            ),
          ),
          ...actions,
        ],
      ),
    );
  }
}

enum HtkButtonVariant { primary, secondary, ghost, danger }

class HtkButton extends StatefulWidget {
  const HtkButton({
    super.key,
    required this.label,
    required this.onPressed,
    this.variant = HtkButtonVariant.secondary,
    this.icon,
    this.busy = false,
    this.expand = false,
  });

  final String label;
  final VoidCallback? onPressed;
  final HtkButtonVariant variant;
  final IconData? icon;
  final bool busy;
  final bool expand;

  @override
  State<HtkButton> createState() => _HtkButtonState();
}

class _HtkButtonState extends State<HtkButton> {
  bool _focused = false;
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onPressed != null && !widget.busy;
    final (background, foreground, border) = switch (widget.variant) {
      HtkButtonVariant.primary => (
        enabled ? c.signal : c.signalDim,
        enabled ? c.canvas : c.textTertiary,
        Colors.transparent,
      ),
      HtkButtonVariant.secondary => (
        _hovered ? c.overlay : c.raised,
        enabled ? c.textPrimary : c.textTertiary,
        c.borderStrong,
      ),
      HtkButtonVariant.ghost => (
        _hovered ? c.raised : Colors.transparent,
        enabled ? c.textSecondary : c.textTertiary,
        Colors.transparent,
      ),
      HtkButtonVariant.danger => (
        c.danger.withValues(alpha: 0.14),
        enabled ? c.danger : c.textTertiary,
        c.danger.withValues(alpha: 0.4),
      ),
    };
    final button = Semantics(
      button: true,
      enabled: enabled,
      label: widget.label,
      child: FocusableActionDetector(
        enabled: enabled,
        onShowFocusHighlight: (value) => setState(() => _focused = value),
        onShowHoverHighlight: (value) => setState(() => _hovered = value),
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: enabled ? widget.onPressed : null,
          child: AnimatedContainer(
            duration: HtkMotion.quick,
            curve: HtkMotion.curve,
            constraints: const BoxConstraints(minHeight: HtkSize.touchTarget),
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x4),
            decoration: BoxDecoration(
              color: background,
              borderRadius: const BorderRadius.all(HtkRadius.control),
              border: Border.all(color: _focused ? c.signal : border),
            ),
            child: Row(
              mainAxisSize: widget.expand ? MainAxisSize.max : MainAxisSize.min,
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                if (widget.busy) ...[
                  SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: foreground,
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                ] else if (widget.icon != null) ...[
                  Icon(widget.icon, size: HtkSize.icon, color: foreground),
                  const SizedBox(width: HtkSpace.x2),
                ],
                Flexible(
                  child: Text(
                    widget.label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.bodyMedium.copyWith(color: foreground),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    return widget.expand ? SizedBox(width: double.infinity, child: button) : button;
  }
}

class HtkIconButton extends StatefulWidget {
  const HtkIconButton({
    super.key,
    required this.icon,
    required this.label,
    required this.onPressed,
    this.color,
  });

  final IconData icon;
  final String label;
  final VoidCallback? onPressed;
  final Color? color;

  @override
  State<HtkIconButton> createState() => _HtkIconButtonState();
}

class _HtkIconButtonState extends State<HtkIconButton> {
  bool _focused = false;
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.onPressed != null;
    final fg = widget.color ?? (enabled ? c.textSecondary : c.textTertiary);
    return Semantics(
      button: true,
      enabled: enabled,
      label: widget.label,
      child: Tooltip(
        message: widget.label,
        child: FocusableActionDetector(
          enabled: enabled,
          onShowFocusHighlight: (value) => setState(() => _focused = value),
          onShowHoverHighlight: (value) => setState(() => _hovered = value),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.onPressed,
            child: AnimatedContainer(
              duration: HtkMotion.quick,
              width: HtkSize.touchTarget,
              height: HtkSize.touchTarget,
              decoration: BoxDecoration(
                color: _hovered ? c.raised : Colors.transparent,
                borderRadius: const BorderRadius.all(HtkRadius.control),
                border: Border.all(
                  color: _focused ? c.signal : Colors.transparent,
                ),
              ),
              child: Icon(widget.icon, size: HtkSize.iconLarge, color: fg),
            ),
          ),
        ),
      ),
    );
  }
}

/// Labelled text field with design-system chrome and inline errors.
class HtkTextField extends StatelessWidget {
  const HtkTextField({
    super.key,
    required this.label,
    required this.controller,
    this.hint,
    this.error,
    this.helper,
    this.keyboardType,
    this.textInputAction,
    this.autocorrect = false,
    this.maxLines = 1,
    this.obscureText = false,
    this.enabled = true,
    this.onSubmitted,
  });

  final String label;
  final TextEditingController controller;
  final String? hint;
  final String? error;
  final String? helper;
  final TextInputType? keyboardType;
  final TextInputAction? textInputAction;
  final bool autocorrect;
  final int maxLines;
  final bool obscureText;
  final bool enabled;
  final ValueChanged<String>? onSubmitted;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final hasError = error != null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label.toUpperCase(),
          style: HtkType.label.copyWith(color: c.textTertiary),
        ),
        const SizedBox(height: HtkSpace.x1),
        Container(
          constraints: const BoxConstraints(minHeight: HtkSize.input),
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
          alignment: Alignment.centerLeft,
          decoration: BoxDecoration(
            color: c.surface,
            borderRadius: const BorderRadius.all(HtkRadius.control),
            border: Border.all(color: hasError ? c.danger : c.borderStrong),
          ),
          child: TextField(
            controller: controller,
            enabled: enabled,
            keyboardType: keyboardType,
            textInputAction: textInputAction,
            autocorrect: autocorrect,
            enableSuggestions: !obscureText,
            obscureText: obscureText,
            maxLines: obscureText ? 1 : maxLines,
            onSubmitted: onSubmitted,
            style: HtkType.body.copyWith(
              color: enabled ? c.textPrimary : c.textTertiary,
              fontFamily: maxLines == 1 && keyboardType == TextInputType.url
                  ? HtkType.data
                  : null,
            ),
            cursorColor: c.signal,
            decoration: InputDecoration(
              border: InputBorder.none,
              isDense: true,
              hintText: hint,
              hintStyle: HtkType.body.copyWith(color: c.textTertiary),
              contentPadding: const EdgeInsets.symmetric(
                vertical: HtkSpace.x3,
              ),
            ),
          ),
        ),
        if (error != null || helper != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            error ?? helper!,
            style: HtkType.label.copyWith(
              color: hasError ? c.danger : c.textTertiary,
              letterSpacing: 0,
            ),
          ),
        ],
      ],
    );
  }
}

class HtkPanel extends StatelessWidget {
  const HtkPanel({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(HtkSpace.x4),
    this.accent,
  });

  final Widget child;
  final EdgeInsets padding;
  final Color? accent;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      width: double.infinity,
      padding: padding,
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: accent ?? c.hairline),
      ),
      child: child,
    );
  }
}

/// Small uppercase data pill, e.g. a method or a status code.
class HtkBadge extends StatelessWidget {
  const HtkBadge({
    super.key,
    required this.text,
    required this.color,
    this.filled = false,
  });

  final String text;
  final Color color;
  final bool filled;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x2,
        vertical: 3,
      ),
      decoration: BoxDecoration(
        color: filled ? color.withValues(alpha: 0.16) : Colors.transparent,
        border: Border.all(color: color.withValues(alpha: 0.55)),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
      ),
      child: Text(text, style: HtkType.pill.copyWith(color: color)),
    );
  }
}

class HtkSegmented extends StatelessWidget {
  const HtkSegmented({
    super.key,
    required this.values,
    required this.selected,
    required this.onSelected,
  });

  final List<String> values;
  final int selected;
  final ValueChanged<int> onSelected;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x1),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.control),
        border: Border.all(color: c.hairline),
      ),
      child: Row(
        children: [
          for (var i = 0; i < values.length; i++)
            Expanded(
              child: Semantics(
                button: true,
                selected: selected == i,
                child: GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: () => onSelected(i),
                  child: AnimatedContainer(
                    duration: HtkMotion.quick,
                    constraints: const BoxConstraints(
                      minHeight: HtkSize.touchTarget - HtkSpace.x1 * 2,
                    ),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: selected == i ? c.signalDim : Colors.transparent,
                      borderRadius: const BorderRadius.all(HtkRadius.control),
                    ),
                    child: Text(
                      values[i],
                      style: HtkType.label.copyWith(
                        color: selected == i ? c.signal : c.textSecondary,
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class HtkEmptyState extends StatelessWidget {
  const HtkEmptyState({
    super.key,
    required this.icon,
    required this.title,
    required this.message,
    this.action,
  });

  final IconData icon;
  final String title;
  final String message;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(HtkSpace.x6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 64,
              height: 64,
              decoration: BoxDecoration(
                color: c.surface,
                shape: BoxShape.circle,
                border: Border.all(color: c.hairline),
              ),
              child: Icon(icon, size: 28, color: c.textTertiary),
            ),
            const SizedBox(height: HtkSpace.x4),
            Text(
              title,
              textAlign: TextAlign.center,
              style: HtkType.title.copyWith(color: c.textPrimary),
            ),
            const SizedBox(height: HtkSpace.x2),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 340),
              child: Text(
                message,
                textAlign: TextAlign.center,
                style: HtkType.body.copyWith(color: c.textSecondary),
              ),
            ),
            if (action != null) ...[
              const SizedBox(height: HtkSpace.x5),
              action!,
            ],
          ],
        ),
      ),
    );
  }
}

class HtkErrorState extends StatelessWidget {
  const HtkErrorState({
    super.key,
    required this.title,
    required this.message,
    this.onRetry,
    this.retryLabel = 'Try again',
  });

  final String title;
  final String message;
  final VoidCallback? onRetry;
  final String retryLabel;

  @override
  Widget build(BuildContext context) {
    return HtkEmptyState(
      icon: Icons.error_outline_rounded,
      title: title,
      message: message,
      action: onRetry == null
          ? null
          : HtkButton(
              label: retryLabel,
              icon: Icons.refresh_rounded,
              onPressed: onRetry,
            ),
    );
  }
}

class HtkBanner extends StatelessWidget {
  const HtkBanner({
    super.key,
    required this.message,
    required this.color,
    this.icon = Icons.sync_rounded,
    this.action,
    this.spinner = false,
  });

  final String message;
  final Color color;
  final IconData icon;
  final Widget? action;
  final bool spinner;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.1),
        border: Border(bottom: BorderSide(color: color.withValues(alpha: 0.35))),
      ),
      child: Row(
        children: [
          if (spinner)
            SizedBox(
              width: 14,
              height: 14,
              child: CircularProgressIndicator(strokeWidth: 2, color: color),
            )
          else
            Icon(icon, size: 16, color: color),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              message,
              style: HtkType.label.copyWith(color: c.textPrimary),
            ),
          ),
          ?action,
        ],
      ),
    );
  }
}

class HtkLoading extends StatelessWidget {
  const HtkLoading({super.key, this.label = 'Loading'});

  final String label;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          SizedBox(
            width: 22,
            height: 22,
            child: CircularProgressIndicator(strokeWidth: 2, color: c.signal),
          ),
          const SizedBox(height: HtkSpace.x3),
          Text(label, style: HtkType.label.copyWith(color: c.textTertiary)),
        ],
      ),
    );
  }
}

/// Copies [text] to the clipboard and shows an inline confirmation.
class HtkCopyButton extends StatefulWidget {
  const HtkCopyButton({
    super.key,
    required this.text,
    this.label = 'Copy',
    this.compact = false,
  });

  final String text;
  final String label;
  final bool compact;

  @override
  State<HtkCopyButton> createState() => _HtkCopyButtonState();
}

class _HtkCopyButtonState extends State<HtkCopyButton> {
  bool _copied = false;
  Timer? _reset;

  @override
  void dispose() {
    _reset?.cancel();
    super.dispose();
  }

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: widget.text));
    if (!mounted) return;
    setState(() => _copied = true);
    _reset?.cancel();
    _reset = Timer(const Duration(milliseconds: 1400), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    return HtkButton(
      label: _copied ? 'Copied' : widget.label,
      icon: _copied ? Icons.check_rounded : Icons.copy_rounded,
      variant: HtkButtonVariant.ghost,
      onPressed: _copy,
    );
  }
}

class HtkKvRow extends StatelessWidget {
  const HtkKvRow({
    super.key,
    required this.label,
    required this.value,
    this.valueColor,
    this.mono = false,
    this.trailing,
  });

  final String label;
  final String value;
  final Color? valueColor;
  final bool mono;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 96,
            child: Text(
              label,
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
          ),
          Expanded(
            child: SelectableText(
              value,
              style: (mono ? HtkType.dataStyle : HtkType.body).copyWith(
                color: valueColor ?? c.textPrimary,
              ),
            ),
          ),
          ?trailing,
        ],
      ),
    );
  }
}

class HtkSectionHeader extends StatelessWidget {
  const HtkSectionHeader({super.key, required this.title, this.trailing});

  final String title;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.only(
        top: HtkSpace.x5,
        bottom: HtkSpace.x2,
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              title.toUpperCase(),
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
          ),
          ?trailing,
        ],
      ),
    );
  }
}

class HtkDivider extends StatelessWidget {
  const HtkDivider({super.key});

  @override
  Widget build(BuildContext context) {
    return Container(
      height: 1,
      color: HtkTheme.of(context).c.hairline,
    );
  }
}

/// Bottom navigation with two large targets. No Material NavigationBar.
class HtkBottomBar extends StatelessWidget {
  const HtkBottomBar({
    super.key,
    required this.destinations,
    required this.selected,
    required this.onSelected,
  });

  final List<(IconData, String)> destinations;
  final int selected;
  final ValueChanged<int> onSelected;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: SafeArea(
        top: false,
        child: SizedBox(
          height: HtkSize.bottomBar,
          child: Row(
            children: [
              for (var i = 0; i < destinations.length; i++)
                Expanded(
                  child: Semantics(
                    button: true,
                    selected: selected == i,
                    label: destinations[i].$2,
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: () => onSelected(i),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Icon(
                            destinations[i].$1,
                            size: 22,
                            color: selected == i
                                ? c.signal
                                : c.textTertiary,
                          ),
                          const SizedBox(height: 2),
                          Text(
                            destinations[i].$2,
                            style: HtkType.label.copyWith(
                              color: selected == i
                                  ? c.signal
                                  : c.textTertiary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// A selectable row body shared by lists.
class HtkInkRow extends StatefulWidget {
  const HtkInkRow({
    super.key,
    required this.child,
    required this.onTap,
    this.selected = false,
    this.padding = const EdgeInsets.symmetric(
      horizontal: HtkSpace.x4,
      vertical: HtkSpace.x3,
    ),
  });

  final Widget child;
  final VoidCallback? onTap;
  final bool selected;
  final EdgeInsets padding;

  @override
  State<HtkInkRow> createState() => _HtkInkRowState();
}

class _HtkInkRowState extends State<HtkInkRow> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Semantics(
      button: widget.onTap != null,
      selected: widget.selected,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        onTapDown: (_) => setState(() => _hovered = true),
        onTapCancel: () => setState(() => _hovered = false),
        onTapUp: (_) => setState(() => _hovered = false),
        child: Container(
          constraints: const BoxConstraints(minHeight: HtkSize.touchTarget),
          color: widget.selected
              ? c.signalDim
              : (_hovered ? c.raised : Colors.transparent),
          padding: widget.padding,
          child: widget.child,
        ),
      ),
    );
  }
}
