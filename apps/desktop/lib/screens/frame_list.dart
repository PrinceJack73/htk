/// WebSocket Frames tab: a virtualised, filterable frame list with selection.
///
/// Built from product primitives only (no Material chrome). Direction and kind
/// filters are always local. Text search has two scopes: **Preview** filters
/// the 256 B preview locally, **Full payload** debounces and asks the daemon to
/// search indexed complete messages: text for ordinary queries, binary hex for
/// even-length hex queries. Fragmented messages appear once, on their first
/// frame, tagged `reassembled`.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';
import '../src/proto/htk.pb.dart';
import 'frame_composer.dart';
import 'frame_detail_pane.dart';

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

/// Where the Frames tab text query runs.
enum FrameSearchScope {
  /// Local, case-insensitive match over the 256 B preview (no RPC).
  preview('Preview'),

  /// Daemon-side search over indexed text-frame payloads (debounced).
  payload('Full payload');

  const FrameSearchScope(this.label);

  final String label;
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
    required this.searchPayload,
    this.saveDirectory,
    this.live = false,
    this.maxPayloadBytes = defaultMaxFramePayloadBytes,
    this.onSendFrame,
  });

  final String exchangeId;
  final List<WebSocketFrame> frames;
  final bool loading;
  final String? error;
  final VoidCallback onRefresh;

  /// Passed through to the future detail pane so it can fetch a frame payload.
  final Future<Uint8List> Function(String blobId) loadPayload;

  /// Daemon-side full-payload search for this exchange. Returns the matching
  /// frames plus the exchange's total and matched frame counts.
  final Future<WsFramePage> Function(String exchangeId, String query)
  searchPayload;

  /// Optional directory for the future detail pane's "save payload" action.
  final String? saveDirectory;

  /// True while the daemon still relays this exchange's socket. The composer
  /// only sends while live.
  final bool live;

  /// Daemon cap for one injected frame payload.
  final int maxPayloadBytes;

  /// Injects one frame; resolves to the captured frame (or null when deferred).
  final Future<WebSocketFrame?> Function(FrameDraft draft)? onSendFrame;

  @override
  State<FrameList> createState() => _FrameListState();
}

class _FrameListState extends State<FrameList> {
  /// Debounce for the daemon-side payload search (matches the capture search).
  static const Duration _payloadSearchDebounce = Duration(milliseconds: 250);

  /// How often a live socket is re-checked while the Frames tab is visible.
  /// The refresh also updates `live` and `max_frame_payload_bytes`, so the
  /// composer disables itself within one tick of the socket closing.
  static const Duration livenessInterval = Duration(seconds: 1);

  FrameDirectionFilter _direction = FrameDirectionFilter.all;
  FrameKindFilter _kind = FrameKindFilter.all;
  FrameSearchScope _scope = FrameSearchScope.preview;
  final TextEditingController _searchController = TextEditingController();
  final FocusNode _searchFocus = FocusNode(debugLabel: 'frame-search');
  String _search = '';

  /// The query whose daemon result is in [_payloadFrames]; empty means the
  /// list is unfiltered. Updated only when a search actually runs.
  String _payloadQuery = '';
  List<WebSocketFrame> _payloadFrames = const [];
  int _payloadMatched = 0;
  int _payloadTotal = 0;
  bool _payloadLoading = false;
  String? _payloadError;
  Timer? _payloadDebounce;

  /// Monotonic token so a slow earlier search cannot overwrite a newer one.
  int _payloadGeneration = 0;

  /// Stable across refreshes: frames are replaced, their sequences are not.
  int? _selectedSequence;

  /// Last frame object selected. Keeps the detail pane populated when a
  /// refresh or payload search momentarily drops the row from the list.
  WebSocketFrame? _selectedSnapshot;

  /// Lazy sequence lookup so the detail slot does not scan 10k frames on every
  /// rebuild. Invalidated when the displayed frames change.
  Map<int, WebSocketFrame>? _frameBySequence;

  /// Frames injected from the composer since the list was last fetched. They
  /// are appended in send order and deduped against the stored page so a
  /// refresh does not show them twice.
  final List<WebSocketFrame> _appended = [];

  bool _composerOpen = false;
  WebSocketFrame? _composerSeed;

  /// Periodic liveness refresh while the tunnel is open. Cancelled when the
  /// socket closes (the parent rebuilds with `live: false`), when the exchange
  /// changes, and when the tab/page is disposed.
  Timer? _liveness;

  @override
  void initState() {
    super.initState();
    _syncLiveness();
  }

  void _syncLiveness() {
    if (!widget.live) {
      _liveness?.cancel();
      _liveness = null;
      return;
    }
    _liveness ??= Timer.periodic(livenessInterval, (_) {
      if (mounted) widget.onRefresh();
    });
  }

  void _restartLiveness() {
    _liveness?.cancel();
    _liveness = null;
    _syncLiveness();
  }

  @override
  void didUpdateWidget(FrameList oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.exchangeId != widget.exchangeId) {
      _restartLiveness();
    } else if (oldWidget.live != widget.live) {
      _syncLiveness();
    }
    if (!identical(oldWidget.frames, widget.frames)) {
      _frameBySequence = null;
      // Drop appended copies once the fetched page contains them.
      final stored = {
        for (final frame in widget.frames) frame.sequence.toInt(),
      };
      _appended.removeWhere((frame) => stored.contains(frame.sequence.toInt()));
    }
    if (oldWidget.exchangeId != widget.exchangeId) {
      _selectedSequence = null;
      _selectedSnapshot = null;
      _composerSeed = null;
      _composerOpen = false;
      _appended.clear();
      _resetPayloadResults();
    }
  }

  @override
  void dispose() {
    _liveness?.cancel();
    _payloadDebounce?.cancel();
    _searchController.dispose();
    _searchFocus.dispose();
    super.dispose();
  }

  bool get _payloadMode => _scope == FrameSearchScope.payload;

  /// True when the daemon result is what the list currently shows.
  bool get _serverSearchActive => _payloadMode && _payloadQuery.isNotEmpty;

  /// Fetched frames plus any frames injected since that fetch.
  List<WebSocketFrame> get _localFrames {
    if (_appended.isEmpty) return widget.frames;
    final stored = {for (final frame in widget.frames) frame.sequence.toInt()};
    final merged = [
      ...widget.frames,
      ..._appended.where((frame) => !stored.contains(frame.sequence.toInt())),
    ];
    return merged;
  }

  /// Frames before local direction/kind filtering.
  List<WebSocketFrame> get _sourceFrames =>
      _serverSearchActive ? _payloadFrames : _localFrames;

  bool get _textFilterActive => _search.trim().isNotEmpty;

  bool get _filterActive =>
      _direction != FrameDirectionFilter.all ||
      _kind != FrameKindFilter.all ||
      _textFilterActive;

  /// Single pass over the frames with the search term prepared once. In full
  /// payload mode the daemon already applied the text query, so only the
  /// local direction/kind filters run here.
  List<WebSocketFrame> get _visible {
    final source = _sourceFrames;
    if (!_filterActive) return source;
    final direction = _direction;
    final kind = _kind;
    final needle = _serverSearchActive ? '' : _search.trim().toLowerCase();
    final result = <WebSocketFrame>[];
    for (final frame in source) {
      if (!direction.matches(frame)) continue;
      if (!kind.matches(frame)) continue;
      if (needle.isNotEmpty &&
          !framePreview(frame).toLowerCase().contains(needle)) {
        continue;
      }
      result.add(frame);
    }
    return result;
  }

  WebSocketFrame? get _selectedFrame {
    final sequence = _selectedSequence;
    if (sequence == null) return null;
    final bySequence = _frameBySequence ??= {
      for (final frame in _sourceFrames) frame.sequence.toInt(): frame,
    };
    final frame = bySequence[sequence];
    if (frame != null) return frame;
    final snapshot = _selectedSnapshot;
    return snapshot != null && snapshot.sequence.toInt() == sequence
        ? snapshot
        : null;
  }

  void _resetPayloadResults() {
    _payloadGeneration++;
    _payloadQuery = '';
    _payloadFrames = const [];
    _payloadMatched = 0;
    _payloadTotal = 0;
    _payloadLoading = false;
    _payloadError = null;
    _frameBySequence = null;
  }

  void _onSearchChanged(String value) {
    setState(() => _search = value);
    if (!_payloadMode) return;
    _payloadDebounce?.cancel();
    final query = value.trim();
    if (query.isEmpty) {
      setState(_resetPayloadResults);
      return;
    }
    _payloadDebounce = Timer(
      _payloadSearchDebounce,
      () => unawaited(_runPayloadSearch(query)),
    );
  }

  Future<void> _runPayloadSearch(String query) async {
    final exchangeId = widget.exchangeId;
    final generation = ++_payloadGeneration;
    setState(() {
      _payloadQuery = query;
      _payloadLoading = true;
      _payloadError = null;
      _frameBySequence = null;
    });
    try {
      final page = await widget.searchPayload(exchangeId, query);
      if (!mounted ||
          generation != _payloadGeneration ||
          exchangeId != widget.exchangeId) {
        return;
      }
      setState(() {
        _payloadFrames = page.frames;
        _payloadMatched = page.matched;
        _payloadTotal = page.total;
        _payloadLoading = false;
        _frameBySequence = null;
      });
    } catch (exception) {
      if (!mounted || generation != _payloadGeneration) return;
      setState(() {
        _payloadError = '$exception';
        _payloadFrames = const [];
        _payloadMatched = 0;
        _payloadTotal = 0;
        _payloadLoading = false;
        _frameBySequence = null;
      });
    }
  }

  void _setScope(FrameSearchScope scope) {
    if (scope == _scope) return;
    _payloadDebounce?.cancel();
    setState(() => _scope = scope);
    if (scope == FrameSearchScope.payload) {
      final query = _search.trim();
      if (query.isEmpty) {
        setState(_resetPayloadResults);
      } else {
        unawaited(_runPayloadSearch(query));
      }
    }
  }

  void _refresh() {
    widget.onRefresh();
    if (_serverSearchActive) {
      unawaited(_runPayloadSearch(_payloadQuery));
    }
  }

  void _clearFilters() {
    _payloadDebounce?.cancel();
    _searchController.clear();
    setState(() {
      _direction = FrameDirectionFilter.all;
      _kind = FrameKindFilter.all;
      _search = '';
      _resetPayloadResults();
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
          scope: _scope,
          active: _filterActive,
          searchController: _searchController,
          searchFocus: _searchFocus,
          onDirection: (next) => setState(() => _direction = next),
          onKind: (next) => setState(() => _kind = next),
          onScope: _setScope,
          onSearch: _onSearchChanged,
          onClear: _clearFilters,
        ),
        if (_payloadError != null)
          Container(
            key: const ValueKey('frame-payload-error'),
            height: 20,
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            color: c.surface,
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                'Payload search failed: $_payloadError',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(color: c.danger),
              ),
            ),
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
        if (_composerOpen)
          FrameComposer(
            key: const ValueKey('frame-composer'),
            live: widget.live,
            maxPayloadBytes: widget.maxPayloadBytes,
            seed: _composerSeed,
            loadPayload: widget.loadPayload,
            onSend: _sendFrame,
            onClose: () => setState(() {
              _composerOpen = false;
              _composerSeed = null;
            }),
          ),
        _FrameDetailSlot(
          frame: _selectedFrame,
          loadPayload: widget.loadPayload,
          saveDirectory: widget.saveDirectory,
          onEditAndSend: _editable(_selectedFrame) ? _editAndSend : null,
        ),
      ],
    );
  }

  /// Only complete data/control frames can be re-sent; continuations and close
  /// frames have no composer equivalent.
  bool _editable(WebSocketFrame? frame) =>
      widget.live &&
      widget.onSendFrame != null &&
      frame != null &&
      (frame.opcode == 1 ||
          frame.opcode == 2 ||
          frame.opcode == 9 ||
          frame.opcode == 10);

  void _editAndSend(WebSocketFrame frame) {
    setState(() {
      _composerSeed = frame;
      _composerOpen = true;
    });
  }

  /// Send one composed frame and append the captured injected frame. Errors
  /// propagate so the composer can show them inline.
  Future<WebSocketFrame?> _sendFrame(FrameDraft draft) async {
    final send = widget.onSendFrame;
    if (send == null) return null;
    final frame = await send(draft);
    if (frame != null && mounted) {
      setState(() {
        if (!_appended.any((existing) => existing.sequence == frame.sequence)) {
          _appended.add(frame);
        }
        _frameBySequence = null;
      });
    }
    return frame;
  }

  Widget _buildHeader(HtkPalette c, int visibleCount) {
    final sourceCount = _sourceFrames.length;
    final localFilter =
        _direction != FrameDirectionFilter.all || _kind != FrameKindFilter.all;
    final showVisible =
        localFilter || (!_serverSearchActive && _textFilterActive);
    return Container(
      height: 32,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      color: c.surface,
      child: Row(
        children: [
          Expanded(
            child: Row(
              children: [
                Text(
                  '${widget.frames.length} frames',
                  key: const ValueKey('frame-count'),
                  style: HtkType.numeric.copyWith(color: c.textSecondary),
                ),
                if (_serverSearchActive) ...[
                  const SizedBox(width: HtkSpace.x2),
                  Flexible(
                    child: Text(
                      _payloadLoading
                          ? '$_payloadMatched of $_payloadTotal matching…'
                          : '$_payloadMatched of $_payloadTotal matching',
                      key: const ValueKey('frame-payload-count'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ),
                ],
                if (showVisible) ...[
                  const SizedBox(width: HtkSpace.x2),
                  Flexible(
                    child: Text(
                      '$visibleCount of $sourceCount visible',
                      key: const ValueKey('frame-visible-count'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ),
                ],
              ],
            ),
          ),
          HtkButton(
            key: const ValueKey('frame-compose-open'),
            label: 'Compose',
            icon: HtkIcon.play,
            kind: _composerOpen ? HtkButtonKind.signal : HtkButtonKind.quiet,
            onPressed: () => setState(() {
              _composerOpen = !_composerOpen;
              if (!_composerOpen) _composerSeed = null;
            }),
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            key: const ValueKey('frame-refresh'),
            label: 'Refresh',
            icon: HtkIcon.replay,
            kind: HtkButtonKind.quiet,
            onPressed: _refresh,
          ),
        ],
      ),
    );
  }

  Widget _buildList(HtkPalette c, List<WebSocketFrame> visible) {
    if (widget.frames.isEmpty && _payloadFrames.isEmpty) {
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
        detail: 'Frames flush within ~100 ms while the socket is open.',
      );
    }
    if (visible.isEmpty) {
      return _FrameEmptyState(
        title: 'No frames match the filters',
        detail: _payloadMode
            ? 'Full-payload search covers complete text messages and binary '
                  'messages by even-length hex (first 64 KiB). Fragments match '
                  'once, on their first frame.'
            : 'Text search covers the preview only.',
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
      // Rows are stateless; keeping every visited row alive only grows memory
      // on a 10k-frame socket.
      addAutomaticKeepAlives: false,
      itemCount: visible.length,
      itemBuilder: (context, index) {
        final frame = visible[index];
        final sequence = frame.sequence.toInt();
        return _FrameRow(
          key: ValueKey('frame-row-$sequence'),
          frame: frame,
          selected: sequence == _selectedSequence,
          onTap: () => setState(() {
            _selectedSequence = sequence;
            _selectedSnapshot = frame;
          }),
        );
      },
    );
  }
}

class _FrameFilterBar extends StatelessWidget {
  const _FrameFilterBar({
    required this.direction,
    required this.kind,
    required this.scope,
    required this.active,
    required this.searchController,
    required this.searchFocus,
    required this.onDirection,
    required this.onKind,
    required this.onScope,
    required this.onSearch,
    required this.onClear,
  });

  final FrameDirectionFilter direction;
  final FrameKindFilter kind;
  final FrameSearchScope scope;
  final bool active;
  final TextEditingController searchController;
  final FocusNode searchFocus;
  final ValueChanged<FrameDirectionFilter> onDirection;
  final ValueChanged<FrameKindFilter> onKind;
  final ValueChanged<FrameSearchScope> onScope;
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
                  scope == FrameSearchScope.preview ? 'local' : 'daemon search',
                  key: const ValueKey('frame-search-scope-note'),
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          const SizedBox(height: HtkSpace.x1),
          SizedBox(
            height: 20,
            child: Row(
              children: [
                HtkGlyph(HtkIcon.search, size: 12, color: c.textTertiary),
                const SizedBox(width: 6),
                Text(
                  'Search',
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
                const SizedBox(width: HtkSpace.x2),
                for (final value in FrameSearchScope.values)
                  Padding(
                    padding: const EdgeInsets.only(right: HtkSpace.x1),
                    child: _FrameFilterChip(
                      key: ValueKey('frame-scope-${value.name}'),
                      label: value.label,
                      selected: scope == value,
                      onTap: () => onScope(value),
                    ),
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
              payload: scope == FrameSearchScope.payload,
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
    required this.payload,
    required this.onChanged,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final bool payload;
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
                placeholder: payload
                    ? 'search full payload…'
                    : 'search preview…',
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
    final sequence = frame.sequence.toInt();
    // Only the first frame of a reassembled message carries the full payload
    // and the search hit; tag it so the repeated continuation rows read as one
    // message.
    final messageStart =
        frame.reassembled && frame.messageFirstSequence.toInt() == sequence;
    return Semantics(
      button: true,
      selected: selected,
      label:
          'Frame ${frame.sequence} ${frameDirectionLabel(frame)} '
          '${frameOpcodeLabel(frame.opcode)} ${frameSizeLabel(frame)} '
          '${frame.injected ? 'injected ' : ''}'
          '${messageStart ? 'reassembled message ' : ''}$preview',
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
                if (messageStart) ...[
                  _FrameTag(
                    key: ValueKey('frame-reassembled-$sequence'),
                    label: 'reassembled',
                    color: c.info,
                  ),
                  const SizedBox(width: 6),
                ],
                if (frame.injected) ...[
                  _FrameTag(
                    key: ValueKey('frame-injected-$sequence'),
                    label: 'injected',
                    color: c.warn,
                  ),
                  const SizedBox(width: 6),
                ],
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

/// 3 px inline pill used for row-level markers such as `reassembled`.
class _FrameTag extends StatelessWidget {
  const _FrameTag({super.key, required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.22)),
      ),
      child: Text(label, style: HtkType.pill.copyWith(color: color)),
    );
  }
}

/// Payload detail for the selected frame.
class _FrameDetailSlot extends StatelessWidget {
  const _FrameDetailSlot({
    required this.frame,
    required this.loadPayload,
    required this.saveDirectory,
    this.onEditAndSend,
  });

  final WebSocketFrame? frame;
  final Future<Uint8List> Function(String blobId) loadPayload;
  final String? saveDirectory;
  final void Function(WebSocketFrame frame)? onEditAndSend;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final selected = frame;
    return Container(
      key: const ValueKey('frame-detail-slot'),
      height: 280,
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
          : FrameDetailPane(
              frame: selected,
              loadPayload: loadPayload,
              saveDirectory: saveDirectory,
              onEditAndSend: onEditAndSend == null
                  ? null
                  : () => onEditAndSend!(selected),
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
