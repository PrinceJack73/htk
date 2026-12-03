/// Capture-list filter bar and saved-views panel.
///
/// Both are composed from the product primitives only (`HtkButton`,
/// `HtkTextField`, `Hairline`, `HtkGlyph`); there is no Material chrome.
library;

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/ui/capture_filter.dart';
import '../src/ui/saved_views.dart';

/// Compact strip between the column header and the rows.
///
/// Everything before the count scrolls horizontally, so narrow windows keep
/// the total/clear/views controls reachable instead of overflowing.
class CaptureFilterBar extends StatelessWidget {
  const CaptureFilterBar({
    super.key,
    required this.filter,
    required this.visible,
    required this.total,
    required this.tags,
    required this.hostController,
    required this.hostFocus,
    required this.onChanged,
    required this.onClear,
    required this.onClearTags,
    required this.onOpenViews,
  });

  final CaptureFilter filter;
  final int visible;
  final int total;

  /// Tags present in the active session, with their exchange counts.
  final List<CaptureTagCount> tags;
  final TextEditingController hostController;
  final FocusNode hostFocus;
  final ValueChanged<CaptureFilter> onChanged;
  final VoidCallback onClear;
  final VoidCallback onClearTags;
  final VoidCallback onOpenViews;

  void _toggleTag(String tag) {
    final next = Set<String>.of(filter.tags);
    if (next.any((selected) => sameTag(selected, tag))) {
      next.removeWhere((selected) => sameTag(selected, tag));
    } else {
      next.add(tag);
    }
    onChanged(filter.copyWith(tags: next));
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      key: const ValueKey('capture-filter-bar'),
      height: tags.isEmpty ? 60 : 92,
      color: c.surface,
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x1,
      ),
      child: Column(
        children: [
          SizedBox(
            height: 20,
            child: Row(
              children: [
                HtkGlyph(HtkIcon.filter, size: 12, color: c.textTertiary),
                const SizedBox(width: 6),
                Expanded(
                  child: SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: Row(
                      children: [
                        for (final method in CaptureMethodFilter.values)
                          Padding(
                            padding: const EdgeInsets.only(right: HtkSpace.x1),
                            child: _FilterChip(
                              key: ValueKey('filter-method-${method.name}'),
                              label: method.label,
                              selected: filter.method == method,
                              color: c.forMethod(method.label),
                              onTap: () =>
                                  onChanged(filter.copyWith(method: method)),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: HtkSpace.x1),
          SizedBox(
            height: 28,
            child: Row(
              children: [
                Expanded(
                  child: SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: Row(
                      children: [
                        for (final status in CaptureStatusFilter.values)
                          Padding(
                            padding: const EdgeInsets.only(right: HtkSpace.x1),
                            child: _FilterChip(
                              key: ValueKey('filter-status-${status.name}'),
                              label: status.label,
                              selected: filter.status == status,
                              color: c.forStatus(status.sampleStatus),
                              onTap: () =>
                                  onChanged(filter.copyWith(status: status)),
                            ),
                          ),
                        const SizedBox(width: HtkSpace.x1),
                        SizedBox(
                          height: 14,
                          child: Hairline(axis: Axis.vertical),
                        ),
                        const SizedBox(width: HtkSpace.x2),
                        _HostFilterField(
                          controller: hostController,
                          focusNode: hostFocus,
                          onChanged: (value) =>
                              onChanged(filter.copyWith(host: value)),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                Semantics(
                  label: '$visible of $total requests visible',
                  child: Text(
                    '$visible / $total',
                    key: const ValueKey('capture-filter-count'),
                    style: HtkType.numeric.copyWith(color: c.textSecondary),
                  ),
                ),
                if (filter.isActive) ...[
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('capture-filter-clear'),
                    label: 'Clear',
                    kind: HtkButtonKind.quiet,
                    onPressed: onClear,
                  ),
                ],
                const SizedBox(width: HtkSpace.x1),
                HtkButton(
                  key: const ValueKey('capture-views'),
                  label: 'Views',
                  icon: HtkIcon.chevronRight,
                  kind: HtkButtonKind.quiet,
                  onPressed: onOpenViews,
                ),
              ],
            ),
          ),
          if (tags.isNotEmpty) ...[
            const SizedBox(height: HtkSpace.x1),
            SizedBox(
              height: 28,
              child: Row(
                children: [
                  SizedBox(
                    width: 12,
                    child: Text(
                      '#',
                      textAlign: TextAlign.center,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: SingleChildScrollView(
                      key: const ValueKey('capture-tag-scroll'),
                      scrollDirection: Axis.horizontal,
                      child: Row(
                        children: [
                          for (final tag in tags)
                            Padding(
                              padding: const EdgeInsets.only(
                                right: HtkSpace.x1,
                              ),
                              child: _FilterChip(
                                key: ValueKey('filter-tag-${tag.key}'),
                                label: '${tag.tag} ${tag.count}',
                                selected: filter.tags.any(
                                  (selected) => sameTag(selected, tag.tag),
                                ),
                                color: c.signal,
                                onTap: () => _toggleTag(tag.tag),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                  if (filter.tags.isNotEmpty) ...[
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('capture-filter-clear-tags'),
                      label: 'Clear tags',
                      kind: HtkButtonKind.quiet,
                      onPressed: onClearTags,
                    ),
                  ],
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _HostFilterField extends StatelessWidget {
  const _HostFilterField({
    required this.controller,
    required this.focusNode,
    required this.onChanged,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final ValueChanged<String> onChanged;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ListenableBuilder(
      listenable: focusNode,
      builder: (context, _) => Container(
        width: 150,
        height: 24,
        padding: const EdgeInsets.symmetric(horizontal: 6),
        decoration: BoxDecoration(
          color: c.canvas,
          border: Border.all(color: focusNode.hasFocus ? c.signal : c.hairline),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        child: Row(
          children: [
            HtkGlyph(HtkIcon.globe, size: 11, color: c.textTertiary),
            const SizedBox(width: 5),
            Expanded(
              child: HtkTextField(
                key: const ValueKey('capture-host-filter'),
                controller: controller,
                focusNode: focusNode,
                placeholder: 'host contains…',
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                padding: EdgeInsets.zero,
                minHeight: 20,
                onChanged: onChanged,
                onCancel: () {
                  controller.clear();
                  onChanged('');
                  focusNode.unfocus();
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 20 px selectable chip used for the method/status dimensions.
class _FilterChip extends StatelessWidget {
  const _FilterChip({
    super.key,
    required this.label,
    required this.selected,
    required this.color,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final Color color;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Semantics(
      button: true,
      selected: selected,
      label: '$label filter',
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: onTap,
          child: AnimatedContainer(
            duration: HtkMotion.hover,
            curve: HtkMotion.curve,
            height: 20,
            padding: const EdgeInsets.symmetric(horizontal: 5),
            decoration: BoxDecoration(
              color: selected ? color.withValues(alpha: 0.12) : null,
              borderRadius: const BorderRadius.all(HtkRadius.pill),
              border: Border.all(
                color: selected
                    ? color.withValues(alpha: 0.42)
                    : c.hairline.withValues(alpha: 0.75),
              ),
            ),
            child: Center(
              child: Text(
                label,
                maxLines: 1,
                style: HtkType.pill.copyWith(
                  color: selected ? color : c.textTertiary,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Small modal panel to save the current filter, apply a saved one, or delete.
class CaptureViewsPanel extends StatelessWidget {
  const CaptureViewsPanel({
    super.key,
    required this.views,
    required this.filter,
    required this.nameController,
    required this.error,
    required this.onSave,
    required this.onApply,
    required this.onDelete,
    required this.onClose,
  });

  final List<SavedView> views;
  final CaptureFilter filter;
  final TextEditingController nameController;
  final String? error;
  final ValueChanged<String> onSave;
  final ValueChanged<SavedView> onApply;
  final ValueChanged<SavedView> onDelete;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: onClose,
            child: const ColoredBox(color: Color(0x8C000000)),
          ),
        ),
        Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 460, maxHeight: 480),
            child: Container(
              key: const ValueKey('capture-views-panel'),
              width: 460,
              padding: const EdgeInsets.all(HtkSpace.x5),
              decoration: BoxDecoration(
                color: c.overlay,
                borderRadius: const BorderRadius.all(HtkRadius.panel),
                border: Border.all(color: c.hairline),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const HtkLabel('Saved views'),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('capture-views-close'),
                        icon: HtkIcon.close,
                        onTap: onClose,
                        tooltip: 'Close saved views',
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    'Save the current filters as a named view. '
                    'Current: ${filter.summary}.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Row(
                    children: [
                      Expanded(
                        child: Container(
                          height: 28,
                          padding: const EdgeInsets.symmetric(horizontal: 6),
                          decoration: BoxDecoration(
                            color: c.canvas,
                            border: Border.all(color: c.hairline),
                            borderRadius: const BorderRadius.all(
                              HtkRadius.control,
                            ),
                          ),
                          child: HtkTextField(
                            key: const ValueKey('capture-view-name'),
                            controller: nameController,
                            placeholder: 'view name',
                            padding: EdgeInsets.zero,
                            minHeight: 24,
                            onSubmitted: onSave,
                          ),
                        ),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      HtkButton(
                        key: const ValueKey('capture-view-save'),
                        label: 'Save view',
                        kind: HtkButtonKind.outline,
                        onPressed: () => onSave(nameController.text),
                      ),
                    ],
                  ),
                  if (error != null) ...[
                    const SizedBox(height: HtkSpace.x2),
                    Text(
                      error!,
                      style: HtkType.numeric.copyWith(color: c.danger),
                    ),
                  ],
                  const SizedBox(height: HtkSpace.x4),
                  const Hairline(),
                  if (views.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        vertical: HtkSpace.x4,
                      ),
                      child: Text(
                        'No saved views yet',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                    )
                  else
                    Flexible(
                      child: ListView(
                        shrinkWrap: true,
                        padding: EdgeInsets.zero,
                        children: [
                          for (final view in views)
                            _SavedViewRow(
                              key: ValueKey('capture-view-${view.name}'),
                              view: view,
                              onApply: () => onApply(view),
                              onDelete: () => onDelete(view),
                            ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _SavedViewRow extends StatelessWidget {
  const _SavedViewRow({
    super.key,
    required this.view,
    required this.onApply,
    required this.onDelete,
  });

  final SavedView view;
  final VoidCallback onApply;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      decoration: BoxDecoration(
        border: Border(
          bottom: BorderSide(color: c.hairline.withValues(alpha: 0.6)),
        ),
      ),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  view.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: 2),
                Text(
                  view.filter.summary,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            key: ValueKey('capture-view-apply-${view.name}'),
            label: 'Apply',
            kind: HtkButtonKind.outline,
            onPressed: onApply,
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            key: ValueKey('capture-view-delete-${view.name}'),
            label: 'Delete',
            kind: HtkButtonKind.quiet,
            onPressed: onDelete,
          ),
        ],
      ),
    );
  }
}
