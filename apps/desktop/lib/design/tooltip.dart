/// Hover tooltip for icon-only controls and shortcut hints.
///
/// Deliberately not Material's `Tooltip`: this uses the overlay directly so
/// the bubble keeps the Obsidian & Signal surface, hairline and type ramp in
/// both palettes.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import 'tokens.dart';

/// Wraps [child] and shows [message] after [wait] while the pointer is over it.
///
/// The bubble is anchored under the target and aligns left, centre or right
/// depending on the target's position, so rail buttons and right-edge close
/// buttons both stay on screen.
///
/// Keyboard focus shows the same bubble immediately (no hover delay). Set
/// [focused] from the wrapped control's focus state; mouse behaviour is
/// unchanged when it is false.
class HtkTooltip extends StatefulWidget {
  const HtkTooltip({
    super.key,
    required this.message,
    required this.child,
    this.shortcut,
    this.wait = const Duration(milliseconds: 350),
    this.enabled = true,
    this.focused = false,
  });

  final String message;

  /// Optional keyboard hint rendered after the message, e.g. `⌘F`.
  final String? shortcut;
  final Widget child;
  final Duration wait;
  final bool enabled;

  /// True while the wrapped control has keyboard focus: shows the bubble
  /// immediately and keeps it up after the pointer leaves.
  final bool focused;

  @override
  State<HtkTooltip> createState() => _HtkTooltipState();
}

class _HtkTooltipState extends State<HtkTooltip> {
  final OverlayPortalController _portal = OverlayPortalController();
  final LayerLink _link = LayerLink();
  Timer? _timer;
  bool _hovering = false;
  Alignment _targetAnchor = Alignment.bottomCenter;
  Alignment _followerAnchor = Alignment.topCenter;

  @override
  void initState() {
    super.initState();
    if (widget.focused) {
      // The portal cannot be shown until this widget is attached; focus can
      // arrive in the same frame that builds it (autofocus, restored focus).
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !widget.focused) return;
        _chooseAlignment();
        _portal.show();
      });
    }
  }

  @override
  void didUpdateWidget(HtkTooltip oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!widget.enabled) return;
    // show()/hide() assert during build; focus changes arrive mid-build, so
    // apply them once the frame is done.
    if (widget.focused && !oldWidget.focused) {
      _timer?.cancel();
      _timer = null;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !widget.focused) return;
        _chooseAlignment();
        if (!_portal.isShowing) _portal.show();
      });
    } else if (!widget.focused && oldWidget.focused && !_hovering) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || widget.focused || _hovering) return;
        if (_portal.isShowing) _portal.hide();
      });
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  void _onEnter() {
    if (!widget.enabled) return;
    _hovering = true;
    if (widget.focused) return;
    _timer?.cancel();
    _timer = Timer(widget.wait, () {
      if (!mounted || !_hovering) return;
      _chooseAlignment();
      _portal.show();
    });
  }

  void _onExit() {
    _hovering = false;
    _timer?.cancel();
    _timer = null;
    if (widget.focused) return;
    if (_portal.isShowing) _portal.hide();
  }

  /// Keep the bubble inside the window: left/right near the edges, otherwise
  /// centred under the target.
  void _chooseAlignment() {
    final box = context.findRenderObject();
    final size = MediaQuery.maybeSizeOf(context);
    if (box is! RenderBox || size == null || !box.hasSize) return;
    final origin = box.localToGlobal(Offset.zero);
    final center = origin.dx + box.size.width / 2;
    const edge = 120.0;
    if (center < edge) {
      _targetAnchor = Alignment.bottomLeft;
      _followerAnchor = Alignment.topLeft;
    } else if (center > size.width - edge) {
      _targetAnchor = Alignment.bottomRight;
      _followerAnchor = Alignment.topRight;
    } else {
      _targetAnchor = Alignment.bottomCenter;
      _followerAnchor = Alignment.topCenter;
    }
  }

  @override
  Widget build(BuildContext context) {
    // Be a no-op outside an app shell (design spikes, embedded previews):
    // OverlayPortal requires an Overlay ancestor.
    if (!widget.enabled || Overlay.maybeOf(context) == null) {
      return widget.child;
    }
    // Capture the palette here: overlay entries are built above the local
    // HtkThemeScope (the Navigator's Overlay sits outside the app builder), so
    // reading the theme inside overlayChildBuilder would find no scope.
    final palette = HtkTheme.of(context).c;
    return OverlayPortal(
      controller: _portal,
      overlayChildBuilder: (context) {
        return Positioned(
          left: 0,
          top: 0,
          child: CompositedTransformFollower(
            link: _link,
            showWhenUnlinked: false,
            targetAnchor: _targetAnchor,
            followerAnchor: _followerAnchor,
            offset: const Offset(0, 6),
            child: HtkTooltipBubble(
              message: widget.message,
              shortcut: widget.shortcut,
              palette: palette,
            ),
          ),
        );
      },
      child: CompositedTransformTarget(
        link: _link,
        child: MouseRegion(
          onEnter: (_) => _onEnter(),
          onExit: (_) => _onExit(),
          child: Listener(onPointerDown: (_) => _onExit(), child: widget.child),
        ),
      ),
    );
  }
}

/// The palette-styled bubble used by [HtkTooltip].
///
/// Public so other pointer-anchored hints (for example the API builder's
/// variable preview) can share the exact surface, hairline and type ramp.
class HtkTooltipBubble extends StatelessWidget {
  const HtkTooltipBubble({
    super.key,
    required this.message,
    required this.palette,
    this.shortcut,
    this.detail,
    this.messageColor,
  });

  final String message;
  final String? shortcut;

  /// Optional second line in the secondary text colour.
  final String? detail;

  /// Overrides the primary text colour, e.g. the warning tone for an
  /// undefined API variable.
  final Color? messageColor;

  final HtkPalette palette;

  @override
  Widget build(BuildContext context) {
    final c = palette;
    return ExcludeSemantics(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 320),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
          decoration: BoxDecoration(
            color: c.overlay,
            border: Border.all(color: c.borderStrong),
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
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Flexible(
                    child: Text(
                      message,
                      style: HtkType.body.copyWith(
                        color: messageColor ?? c.textPrimary,
                        fontSize: 12,
                        height: 16 / 12,
                      ),
                    ),
                  ),
                  if (shortcut != null) ...[
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 5,
                        vertical: 1,
                      ),
                      decoration: BoxDecoration(
                        border: Border.all(color: c.hairline),
                        borderRadius: const BorderRadius.all(HtkRadius.pill),
                      ),
                      child: Text(
                        shortcut!,
                        style: HtkType.numeric.copyWith(
                          color: c.textTertiary,
                          fontSize: 10,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
              if (detail != null) ...[
                const SizedBox(height: 2),
                Text(
                  detail!,
                  style: HtkType.body.copyWith(
                    color: c.textTertiary,
                    fontSize: 11,
                    height: 14 / 11,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
