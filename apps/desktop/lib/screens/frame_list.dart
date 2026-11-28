/// WebSocket Frames tab: a virtualised, filterable frame list with selection.
///
/// Built from product primitives only (no Material chrome). Filters are
/// client-side over the frames most recently returned by `GetWebSocketFrames`:
/// direction, kind and a case-insensitive text query over the **preview**.
/// Full payload bytes are not fetched for filtering — the preview is capped at
/// 256 B by the daemon, so a search never sees beyond that window.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/proto/htk.pb.dart';

/// Column widths shared by the header and the rows.
abstract final class FrameColumns {
  static const double sequence = 44;
  static const double direction = 26;
  static const double opcode = 64;
  static const double size = 76;

  /// Selected-state stripe at the leading edge.
  static const double stripe = 2;
}

enum FrameDirectionFilter {
  all('All'),
  clientToServer('Client→Server'),
  serverToClient('Server→Client');

  const FrameDirectionFilter(this.label);

  final String label;

  bool matches(WebSocketFrame frame) => switch (this) {
    FrameDirectionFilter.all => true,
    FrameDirectionFilter.clientToServer => frame.clientToServer,
    FrameDirectionFilter.serverToClient => !frame.clientToServer,
  };
}

enum FrameKindFilter {
  all('All'),
  text('Text'),
  binary('Binary'),
  control('Control');

  const FrameKindFilter(this.label);

  final String label;

  bool matches(WebSocketFrame frame) => switch (this) {
    FrameKindFilter.all => true,
    FrameKindFilter.text => frame.opcode == 1,
    FrameKindFilter.binary => frame.opcode == 2,
    // Continuation and the control opcodes share the "frame plumbing" bucket.
    FrameKindFilter.control =>
      frame.opcode == 0 ||
          frame.opcode == 8 ||
          frame.opcode == 9 ||
          frame.opcode == 10,
  };
}

/// Case-insensitive preview search; `null`/blank matches everything.
bool frameMatchesSearch(WebSocketFrame frame, String? query) {
  final needle = query?.trim().toLowerCase() ?? '';
  if (needle.isEmpty) return true;
  return framePreview(frame).toLowerCase().contains(needle);
}

String frameDirectionLabel(WebSocketFrame frame) =>
    frame.clientToServer ? 'Client→Server' : 'Server→Client';

String frameOpcodeLabel(int opcode) => switch (opcode) {
  0 => 'cont',
  1 => 'text',
  2 => 'binary',
  8 => 'close',
  9 => 'ping',
  10 => 'pong',
  final other => '0x${other.toRadixString(16)}',
};

int frameSizeBytes(WebSocketFrame frame) {
  final payload = frame.payloadSize.toInt();
  return payload > 0 ? payload : frame.length.toInt();
}

String frameSizeLabel(WebSocketFrame frame) => '${frameSizeBytes(frame)} B';

/// One-line preview: hex for binary, sanitised UTF-8 for everything else.
String framePreview(WebSocketFrame frame) {
  if (frame.opcode == 2) {
    return frame.preview
        .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
        .join(' ');
  }
  final text = utf8
      .decode(frame.preview, allowMalformed: true)
      .replaceAll(RegExp(r'[\x00-\x1F\x7F]'), '·');
  return frame.truncated ? '$text…' : text;
}

/// The Frames tab body.
///
/// The owning screen keeps the last `GetWebSocketFrames` result in [frames];
/// this widget owns filters and the selected frame sequence so a Refresh that
/// replaces the list keeps both. Changing [exchangeId] clears the selection.
class FrameList extends StatefulWidget {
  const FrameList({
    super.key,
    required this.exchangeId,
    required this.frames,
    required this.loading,
    required this.error,
    required this.onRefresh,
    required this.loadPayload,
    this.saveDirectory,
  });

  final String exchangeId;
  final List<WebSocketFrame> frames;
  final bool loading;
  final String? error;
  final VoidCallback onRefresh;

  /// Passed through to the future detail pane so it can fetch a frame payload.
  final Future<Uint8List> Function(String blobId) loadPayload;

  /// Optional directory for the future detail pane's "save payload" action.
  final String? saveDirectory;

  @override
  State<FrameList> createState() => _FrameListState();
}

class _FrameListState extends State<FrameList> {
  FrameDirectionFilter _direction = FrameDirectionFilter.all;
  FrameKindFilter _kind = FrameKindFilter.all;
  final TextEditingController _searchController = TextEditingController();
  final FocusNode _searchFocus = FocusNode(debugLabel: 'frame-search');
  String _search = '';

  /// Stable across refreshes: frames are replaced, their sequences are not.
  int? _selectedSequence;

  @override
  void didUpdateWidget(FrameList oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.exchangeId != widget.exchangeId) {
      _selectedSequence = null;
    }
  }

  @override
  void dispose() {
    _searchController.dispose();
    _searchFocus.dispose();
    super.dispose();
  }

  bool get _filterActive =>
      _direction != FrameDirectionFilter.all ||
      _kind != FrameKindFilter.all ||
      _search.trim().isNotEmpty;

  List<WebSocketFrame> get _visible => [
    for (final frame in widget.frames)
      if (_direction.matches(frame) &&
          _kind.matches(frame) &&
          frameMatchesSearch(frame, _search))
        frame,
  ];

  WebSocketFrame? get _selectedFrame {
    final sequence = _selectedSequence;
    if (sequence == null) return null;
    for (final frame in widget.frames) {
      if (frame.sequence.toInt() == sequence) return frame;
    }
    return null;
  }

  void _clearFilters() {
    _searchController.clear();
    setState(() {
      _direction = FrameDirectionFilter.all;
      _kind = FrameKindFilter.all;
      _search = '';
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final visible = _visible;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildHeader(c, visible.length),
        _FrameFilterBar(
          direction: _direction,
          kind: _kind,
          active: _filterActive,
          searchController: _searchController,
          searchFocus: _searchFocus,
          onDirection: (next) => setState(() => _direction = next),
          onKind: (next) => setState(() => _kind = next),
          onSearch: (value) => setState(() => _search = value),
          onClear: _clearFilters,
        ),
        if (widget.error != null && widget.frames.isNotEmpty)
          Container(
            key: const ValueKey('frame-refresh-error'),
            height: 20,
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            color: c.surface,
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                'Refresh failed: ${widget.error!}',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(color: c.danger),
              ),
            ),
          ),
        const Hairline(),
        const _FrameColumnHeader(),
        const Hairline(),
        Expanded(child: _buildList(c, visible)),
        _FrameDetailSlot(
          frame: _selectedFrame,
          loadPayload: widget.loadPayload,
          saveDirectory: widget.saveDirectory,
        ),
      ],
    );
  }

  Widget _buildHeader(HtkPalette c, int visibleCount) {
    return Container(
      height: 32,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      color: c.surface,
      child: Row(
        children: [
          Text(
            '${widget.frames.length} frames',
            key: const ValueKey('frame-count'),
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          if (_filterActive) ...[
            const SizedBox(width: HtkSpace.x2),
            Text(
              '$visibleCount of ${widget.frames.length} visible',
              key: const ValueKey('frame-visible-count'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ],
          const Spacer(),
          HtkButton(
            key: const ValueKey('frame-refresh'),
            label: 'Refresh',
            icon: HtkIcon.replay,
            kind: HtkButtonKind.quiet,
            onPressed: widget.onRefresh,
          ),
        ],
      ),
    );
  }

  Widget _buildList(HtkPalette c, List<WebSocketFrame> visible) {
    if (widget.frames.isEmpty) {
      if (widget.loading) {
        return const _FrameEmptyState(title: 'Loading frames', detail: '');
      }
      if (widget.error != null) {
        return _FrameEmptyState(
          title: 'Could not load frames',
          detail: widget.error!,
        );
      }
      return const _FrameEmptyState(
        title: 'No frames captured yet',
        detail: 'Frames flush about twice a second while the socket is open.',
      );
    }
    if (visible.isEmpty) {
      return _FrameEmptyState(
        title: 'No frames match the filters',
        detail: 'Text search covers the preview only.',
        action: HtkButton(
          key: const ValueKey('frame-empty-clear'),
          label: 'Clear',
          kind: HtkButtonKind.outline,
          onPressed: _clearFilters,
        ),
      );
    }
    return ListView.builder(
      key: const ValueKey('frame-list'),
      padding: EdgeInsets.zero,
      itemExtent: HtkSize.row,
      itemCount: visible.length,
      itemBuilder: (context, index) {
        final frame = visible[index];
        final sequence = frame.sequence.toInt();
        return _FrameRow(
          key: ValueKey('frame-row-$sequence'),
          frame: frame,
          selected: sequence == _selectedSequence,
          onTap: () => setState(() => _selectedSequence = sequence),
        );
      },
    );
  }
}

class _FrameFilterBar extends StatelessWidget {
  const _FrameFilterBar({
    required this.direction,
    required this.kind,
    required this.active,
    required this.searchController,
    required this.searchFocus,
    required this.onDirection,
    required this.onKind,
    required this.onSearch,
    required this.onClear,
  });

  final FrameDirectionFilter direction;
  final FrameKindFilter kind;
  final bool active;
  final TextEditingController searchController;
  final FocusNode searchFocus;
  final ValueChanged<FrameDirectionFilter> onDirection;
  final ValueChanged<FrameKindFilter> onKind;
  final ValueChanged<String> onSearch;
  final VoidCallback onClear;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      key: const ValueKey('frame-filter-bar'),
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
                        for (final value in FrameDirectionFilter.values)
                          Padding(
                            padding: const EdgeInsets.only(right: HtkSpace.x1),
                            child: _FrameFilterChip(
                              key: ValueKey(
                                'frame-filter-direction-${value.name}',
                              ),
                              label: value.label,
                              selected: direction == value,
                              onTap: () => onDirection(value),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                if (active) ...[
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('frame-filter-clear'),
                    label: 'Clear',
                    kind: HtkButtonKind.quiet,
                    onPressed: onClear,
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: HtkSpace.x1),
          SizedBox(
            height: 20,
            child: Row(
              children: [
                Expanded(
                  child: SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: Row(
                      children: [
                        for (final value in FrameKindFilter.values)
                          Padding(
                            padding: const EdgeInsets.only(right: HtkSpace.x1),
                            child: _FrameFilterChip(
                              key: ValueKey('frame-filter-kind-${value.name}'),
                              label: value.label,
                              selected: kind == value,
                              onTap: () => onKind(value),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(width: HtkSpace.x1),
                Text(
                  'preview only',
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          const SizedBox(height: HtkSpace.x1),
          SizedBox(
            height: 24,
            child: _FrameSearchField(
              controller: searchController,
              focusNode: searchFocus,
              onChanged: onSearch,
            ),
          ),
        ],
      ),
    );
  }
}

class _FrameFilterChip extends StatelessWidget {
  const _FrameFilterChip({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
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
              color: selected ? c.signal.withValues(alpha: 0.12) : null,
              borderRadius: const BorderRadius.all(HtkRadius.pill),
              border: Border.all(
                color: selected
                    ? c.signal.withValues(alpha: 0.42)
                    : c.hairline.withValues(alpha: 0.75),
              ),
            ),
            child: Center(
              child: Text(
                label,
                maxLines: 1,
                style: HtkType.pill.copyWith(
                  color: selected ? c.signal : c.textTertiary,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _FrameSearchField extends StatelessWidget {
  const _FrameSearchField({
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
        height: 24,
        padding: const EdgeInsets.symmetric(horizontal: 6),
        decoration: BoxDecoration(
          color: c.canvas,
          border: Border.all(color: focusNode.hasFocus ? c.signal : c.hairline),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        child: Row(
          children: [
            HtkGlyph(HtkIcon.search, size: 11, color: c.textTertiary),
            const SizedBox(width: 5),
            Expanded(
              child: HtkTextField(
                key: const ValueKey('frame-search'),
                controller: controller,
                focusNode: focusNode,
                placeholder: 'search preview…',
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

class _FrameColumnHeader extends StatelessWidget {
  const _FrameColumnHeader();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: 22,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      color: c.surface,
      child: const Row(
        children: [
          SizedBox(
            width: FrameColumns.sequence,
            child: Align(
              alignment: Alignment.centerRight,
              child: HtkLabel('Seq'),
            ),
          ),
          SizedBox(width: FrameColumns.direction, child: HtkLabel('Dir')),
          SizedBox(width: FrameColumns.opcode, child: HtkLabel('Opcode')),
          SizedBox(
            width: FrameColumns.size,
            child: Align(
              alignment: Alignment.centerRight,
              child: HtkLabel('Size'),
            ),
          ),
          SizedBox(width: HtkSpace.x2),
          HtkLabel('Preview'),
        ],
      ),
    );
  }
}

class _FrameRow extends StatelessWidget {
  const _FrameRow({
    super.key,
    required this.frame,
    required this.selected,
    required this.onTap,
  });

  final WebSocketFrame frame;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final preview = framePreview(frame);
    return Semantics(
      button: true,
      selected: selected,
      label:
          'Frame ${frame.sequence} ${frameDirectionLabel(frame)} '
          '${frameOpcodeLabel(frame.opcode)} ${frameSizeLabel(frame)} $preview',
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: onTap,
          child: Container(
            decoration: BoxDecoration(
              color: selected ? c.raised : c.canvas,
              border: Border(
                bottom: BorderSide(color: c.hairline.withValues(alpha: 0.55)),
              ),
            ),
            child: Row(
              children: [
                Container(
                  width: FrameColumns.stripe,
                  color: selected ? c.signal : const Color(0x00000000),
                ),
                const SizedBox(width: HtkSpace.x3 - FrameColumns.stripe),
                SizedBox(
                  width: FrameColumns.sequence,
                  child: Text(
                    '${frame.sequence}',
                    maxLines: 1,
                    softWrap: false,
                    textAlign: TextAlign.right,
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ),
                SizedBox(
                  width: FrameColumns.direction,
                  child: Text(
                    frame.clientToServer ? '→' : '←',
                    maxLines: 1,
                    softWrap: false,
                    style: HtkType.numeric.copyWith(
                      color: frame.clientToServer ? c.signal : c.info,
                    ),
                  ),
                ),
                SizedBox(
                  width: FrameColumns.opcode,
                  child: Text(
                    frameOpcodeLabel(frame.opcode),
                    maxLines: 1,
                    softWrap: false,
                    style: HtkType.numeric.copyWith(color: c.textSecondary),
                  ),
                ),
                SizedBox(
                  width: FrameColumns.size,
                  child: Text(
                    frameSizeLabel(frame),
                    maxLines: 1,
                    softWrap: false,
                    textAlign: TextAlign.right,
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                Expanded(
                  child: Text(
                    preview,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
                const SizedBox(width: HtkSpace.x3),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Reserved space for the payload detail pane.
///
/// `lib/screens/frame_detail_pane.dart` will be added by the frame-detail
/// work with this shape:
///
/// ```dart
/// FrameDetailPane(
///   frame: frame,
///   loadPayload: widget.loadPayload,
///   saveDirectory: widget.saveDirectory,
/// )
/// ```
///
/// Until then this slot shows the selection state and the placeholder copy.
class _FrameDetailSlot extends StatelessWidget {
  const _FrameDetailSlot({
    required this.frame,
    required this.loadPayload,
    required this.saveDirectory,
  });

  final WebSocketFrame? frame;
  final Future<Uint8List> Function(String blobId) loadPayload;
  final String? saveDirectory;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final selected = frame;
    return Container(
      key: const ValueKey('frame-detail-slot'),
      height: 190,
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: selected == null
          ? Center(
              child: Text(
                'Select a frame to inspect the payload',
                key: const ValueKey('frame-detail-placeholder'),
                style: HtkType.body.copyWith(color: c.textTertiary),
              ),
            )
          : Padding(
              padding: const EdgeInsets.all(HtkSpace.x3),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const HtkLabel('Selected frame'),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        '#${selected.sequence}',
                        key: const ValueKey('frame-detail-selected'),
                        style: HtkType.numeric.copyWith(color: c.textSecondary),
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    '${frameDirectionLabel(selected)} · '
                    '${frameOpcodeLabel(selected.opcode)} · '
                    '${frameSizeLabel(selected)}',
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    framePreview(selected),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                  ),
                  const Spacer(),
                  Text(
                    'Payload detail pane is provided separately.',
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
    );
  }
}

class _FrameEmptyState extends StatelessWidget {
  const _FrameEmptyState({
    required this.title,
    required this.detail,
    this.action,
  });

  final String title;
  final String detail;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(HtkSpace.x5),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              title,
              style: HtkType.title.copyWith(color: c.textPrimary),
              textAlign: TextAlign.center,
            ),
            if (detail.isNotEmpty) ...[
              const SizedBox(height: HtkSpace.x2),
              Text(
                detail,
                style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                textAlign: TextAlign.center,
              ),
            ],
            if (action != null) ...[
              const SizedBox(height: HtkSpace.x3),
              action!,
            ],
          ],
        ),
      ),
    );
  }
}
