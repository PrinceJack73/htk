/// Server-Sent Events inspector tab: an ordered event list plus a detail pane.
///
/// Events arrive oldest-first from `GetSseEvents` and are merged with live
/// `CaptureEvent.sse` updates by the owning screen. Selection is keyed by the
/// per-exchange sequence so a live append or refresh keeps the selected event.
/// The detail pane reuses [BodyInspectorView] for Pretty/Raw/Hex, Copy and
/// Save. Stored events carry a 256 B preview plus a blob id; live events carry
/// the complete bounded data inline, so no fetch is needed for them.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../src/proto/htk.pb.dart';
import 'body_inspector_view.dart';

/// Column widths shared by the header and rows.
abstract final class SseColumns {
  static const double sequence = 48;
  static const double event = 120;
  static const double id = 96;
  static const double size = 72;
}

/// Case-insensitive preview search over an event (blank matches everything).
bool sseMatchesSearch(SseEvent event, String? query) {
  final needle = query?.trim().toLowerCase() ?? '';
  if (needle.isEmpty) return true;
  return ssePreview(event).toLowerCase().contains(needle);
}

/// Data shown for an event: complete inline bytes for a live event, otherwise
/// the 256 B stored preview.
Uint8List sseInlineData(SseEvent event) {
  if (event.data.isNotEmpty) return Uint8List.fromList(event.data);
  return Uint8List.fromList(event.dataPreview);
}

/// True when this event arrived over the live capture stream (its complete
/// data is inline; stored rows only carry preview + blob id). An event with
/// empty data cannot be distinguished from a stored row and omits the badge.
bool sseIsLive(SseEvent event) => event.data.isNotEmpty;

/// Single-line preview with control characters made visible.
String ssePreview(SseEvent event) {
  final bytes = sseInlineData(event);
  final text = utf8
      .decode(bytes, allowMalformed: true)
      .replaceAll(RegExp(r'[\x00-\x1F\x7F]'), '·');
  if (text.length > 160) return '${text.substring(0, 160)}…';
  return event.truncated ? '$text…' : text;
}

/// Event size: stored/inline bytes, or the pre-cap byte count when truncated.
int sseSizeBytes(SseEvent event) {
  final size = event.dataSize.toInt();
  return size > 0 ? size : event.dataBytes.toInt();
}

String sseSizeLabel(SseEvent event) => '${sseSizeBytes(event)} B';

String sseEventName(SseEvent event) =>
    event.event.isEmpty ? 'message' : event.event;

/// The Events tab body. The owning screen owns loading/refresh and the merged
/// live+stored list.
class SseEventList extends StatefulWidget {
  const SseEventList({
    super.key,
    required this.exchangeId,
    required this.events,
    required this.loading,
    required this.error,
    required this.onRefresh,
    required this.loadPayload,
    this.total = 0,
    this.saveDirectory,
  });

  final String exchangeId;
  final List<SseEvent> events;
  final bool loading;
  final String? error;
  final int total;
  final VoidCallback onRefresh;

  /// Fetch a stored event's complete data blob.
  final Future<Uint8List> Function(String blobId) loadPayload;
  final String? saveDirectory;

  @override
  State<SseEventList> createState() => _SseEventListState();
}

class _SseEventListState extends State<SseEventList> {
  int? _selectedSequence;
  SseEvent? _selectedSnapshot;

  @override
  void didUpdateWidget(SseEventList oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.exchangeId != widget.exchangeId) {
      _selectedSequence = null;
      _selectedSnapshot = null;
      return;
    }
    // Keep the selection object in step with live updates of the same event.
    final sequence = _selectedSequence;
    if (sequence == null) return;
    for (final event in widget.events) {
      if (event.sequence.toInt() == sequence) {
        _selectedSnapshot = event;
        break;
      }
    }
  }

  SseEvent? get _selected {
    final sequence = _selectedSequence;
    if (sequence == null) return null;
    for (final event in widget.events) {
      if (event.sequence.toInt() == sequence) return event;
    }
    final snapshot = _selectedSnapshot;
    return snapshot != null && snapshot.sequence.toInt() == sequence
        ? snapshot
        : null;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildHeader(c),
        if (widget.error != null && widget.events.isNotEmpty)
          Container(
            key: const ValueKey('sse-refresh-error'),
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
        const _SseColumnHeader(),
        const Hairline(),
        Expanded(child: _buildList(c)),
        _SseDetailSlot(
          event: _selected,
          loadPayload: widget.loadPayload,
          saveDirectory: widget.saveDirectory,
        ),
      ],
    );
  }

  Widget _buildHeader(HtkPalette c) {
    final live = widget.events.where(sseIsLive).length;
    return Container(
      height: 32,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      color: c.surface,
      child: Row(
        children: [
          Text(
            widget.total > widget.events.length
                ? '${widget.events.length} of ${widget.total} events'
                : '${widget.events.length} events',
            key: const ValueKey('sse-count'),
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          if (live > 0) ...[
            const SizedBox(width: HtkSpace.x2),
            Text(
              '$live live',
              key: const ValueKey('sse-live-count'),
              style: HtkType.numeric.copyWith(color: c.signal),
            ),
          ],
          const Spacer(),
          HtkButton(
            key: const ValueKey('sse-refresh'),
            label: 'Refresh',
            icon: HtkIcon.replay,
            kind: HtkButtonKind.quiet,
            onPressed: widget.onRefresh,
          ),
        ],
      ),
    );
  }

  Widget _buildList(HtkPalette c) {
    if (widget.events.isEmpty) {
      if (widget.loading) {
        return const _SseEmptyState(title: 'Loading events', detail: '');
      }
      if (widget.error != null) {
        return _SseEmptyState(
          title: 'Could not load events',
          detail: widget.error!,
        );
      }
      return const _SseEmptyState(
        title: 'No events captured yet',
        detail: 'Events appear here as the stream emits them.',
      );
    }
    return ListView.builder(
      key: const ValueKey('sse-list'),
      padding: EdgeInsets.zero,
      itemExtent: HtkSize.row,
      addAutomaticKeepAlives: false,
      itemCount: widget.events.length,
      itemBuilder: (context, index) {
        final event = widget.events[index];
        final sequence = event.sequence.toInt();
        return _SseRow(
          key: ValueKey('sse-row-$sequence'),
          event: event,
          selected: sequence == _selectedSequence,
          onTap: () => setState(() {
            _selectedSequence = sequence;
            _selectedSnapshot = event;
          }),
        );
      },
    );
  }
}

class _SseColumnHeader extends StatelessWidget {
  const _SseColumnHeader();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    Widget cell(
      String label,
      double width, {
      Alignment alignment = Alignment.centerLeft,
    }) {
      return SizedBox(
        width: width,
        child: Align(
          alignment: alignment,
          child: Text(
            label,
            style: HtkType.label.copyWith(color: c.textTertiary),
          ),
        ),
      );
    }

    return Container(
      height: 24,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      color: c.surface,
      child: Row(
        children: [
          cell('#', SseColumns.sequence),
          cell('Event', SseColumns.event),
          cell('ID', SseColumns.id),
          cell('Size', SseColumns.size),
          Expanded(
            child: Text(
              'Data',
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
          ),
        ],
      ),
    );
  }
}

class _SseRow extends StatelessWidget {
  const _SseRow({
    super.key,
    required this.event,
    required this.selected,
    required this.onTap,
  });

  final SseEvent event;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final style = HtkType.dataStyle.copyWith(
      color: selected ? c.textPrimary : c.textSecondary,
    );
    final live = sseIsLive(event);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
        color: selected ? c.signalDim : null,
        child: Row(
          children: [
            SizedBox(
              width: SseColumns.sequence,
              child: Text(
                '${event.sequence.toInt()}',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ),
            SizedBox(
              width: SseColumns.event,
              child: Row(
                children: [
                  Flexible(
                    child: Text(
                      sseEventName(event),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: style,
                    ),
                  ),
                  if (live) ...[
                    const SizedBox(width: 6),
                    _LiveBadge(
                      key: ValueKey('sse-live-${event.sequence.toInt()}'),
                    ),
                  ],
                ],
              ),
            ),
            SizedBox(
              width: SseColumns.id,
              child: Text(
                event.id,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ),
            SizedBox(
              width: SseColumns.size,
              child: Text(
                sseSizeLabel(event),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ),
            Expanded(
              child: Text(
                ssePreview(event),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: style,
              ),
            ),
            if (event.truncated)
              Padding(
                padding: const EdgeInsets.only(left: 6),
                child: Text(
                  'truncated',
                  key: ValueKey('sse-truncated-${event.sequence.toInt()}'),
                  style: HtkType.pill.copyWith(color: c.warn),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _LiveBadge extends StatelessWidget {
  const _LiveBadge({super.key});

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
      decoration: BoxDecoration(
        color: c.signal.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: c.signal.withValues(alpha: 0.30)),
      ),
      child: Text('LIVE', style: HtkType.pill.copyWith(color: c.signal)),
    );
  }
}

class _SseDetailSlot extends StatelessWidget {
  const _SseDetailSlot({
    required this.event,
    required this.loadPayload,
    required this.saveDirectory,
  });

  final SseEvent? event;
  final Future<Uint8List> Function(String blobId) loadPayload;
  final String? saveDirectory;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final selected = event;
    return Container(
      key: const ValueKey('sse-detail-slot'),
      height: 300,
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: selected == null
          ? Center(
              child: Text(
                'Select an event to inspect its data',
                key: const ValueKey('sse-detail-placeholder'),
                style: HtkType.body.copyWith(color: c.textTertiary),
              ),
            )
          : SseEventDetailPane(
              key: ValueKey('sse-detail-${selected.sequence.toInt()}'),
              event: selected,
              loadPayload: loadPayload,
              saveDirectory: saveDirectory,
            ),
    );
  }
}

/// Detail view for one SSE event: metadata plus the reusable body inspector.
class SseEventDetailPane extends StatefulWidget {
  const SseEventDetailPane({
    super.key,
    required this.event,
    required this.loadPayload,
    this.saveDirectory,
  });

  final SseEvent event;
  final Future<Uint8List> Function(String blobId) loadPayload;
  final String? saveDirectory;

  @override
  State<SseEventDetailPane> createState() => _SseEventDetailPaneState();
}

class _SseEventDetailPaneState extends State<SseEventDetailPane> {
  Uint8List? _bytes;
  bool _loading = false;
  String? _error;
  int _token = 0;

  @override
  void initState() {
    super.initState();
    _resolve();
  }

  @override
  void didUpdateWidget(SseEventDetailPane oldWidget) {
    super.didUpdateWidget(oldWidget);
    final previous = oldWidget.event;
    final next = widget.event;
    if (previous.sequence != next.sequence ||
        previous.dataBlobId != next.dataBlobId ||
        !identical(previous.data, next.data) ||
        previous.dataSize != next.dataSize) {
      _resolve();
    }
  }

  @override
  void dispose() {
    _token++;
    super.dispose();
  }

  void _resolve() {
    final token = ++_token;
    final event = widget.event;
    if (event.data.isNotEmpty) {
      _bytes = Uint8List.fromList(event.data);
      _loading = false;
      _error = null;
      return;
    }
    if (event.dataBlobId.isEmpty) {
      _bytes = Uint8List.fromList(event.dataPreview);
      _loading = false;
      _error = null;
      return;
    }
    _bytes = null;
    _loading = true;
    _error = null;
    unawaited(() async {
      try {
        final bytes = await widget.loadPayload(event.dataBlobId);
        if (!mounted || token != _token) return;
        setState(() {
          _bytes = bytes;
          _loading = false;
        });
      } catch (error) {
        if (!mounted || token != _token) return;
        setState(() {
          _loading = false;
          _error = '$error';
        });
      }
    }());
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final event = widget.event;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          height: 30,
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
          color: c.surface,
          child: Row(
            children: [
              Text(
                sseEventName(event),
                key: const ValueKey('sse-detail-name'),
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              ),
              const SizedBox(width: HtkSpace.x2),
              Text(
                '#${event.sequence.toInt()}',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
              if (event.id.isNotEmpty) ...[
                const SizedBox(width: HtkSpace.x2),
                Flexible(
                  child: Text(
                    'id ${event.id}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ),
              ],
              if (event.hasRetry()) ...[
                const SizedBox(width: HtkSpace.x2),
                Text(
                  'retry ${event.retry} ms',
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
              const Spacer(),
              Text(
                sseSizeLabel(event),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
              if (event.truncated) ...[
                const SizedBox(width: HtkSpace.x2),
                Text(
                  'truncated',
                  key: const ValueKey('sse-detail-truncated'),
                  style: HtkType.pill.copyWith(color: c.warn),
                ),
              ],
            ],
          ),
        ),
        const Hairline(),
        Expanded(child: _buildBody(c)),
      ],
    );
  }

  Widget _buildBody(HtkPalette c) {
    if (_loading) {
      return Center(
        child: Text(
          'Loading event data…',
          key: const ValueKey('sse-detail-loading'),
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
      );
    }
    if (_error != null) {
      return Center(
        child: Text(
          'Could not load event data: $_error',
          key: const ValueKey('sse-detail-error'),
          style: HtkType.body.copyWith(color: c.danger),
        ),
      );
    }
    final bytes = _bytes ?? Uint8List.fromList(widget.event.dataPreview);
    return BodyInspectorView(
      key: ValueKey('sse-body-${widget.event.sequence.toInt()}'),
      bytes: bytes,
      contentType: 'text/plain; charset=utf-8',
      saveDirectory: widget.saveDirectory,
    );
  }
}

class _SseEmptyState extends StatelessWidget {
  const _SseEmptyState({required this.title, required this.detail});

  final String title;
  final String detail;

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
          ],
        ),
      ),
    );
  }
}
