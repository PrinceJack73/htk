/// Live capture: the Phase 2 spike screen bound to the daemon.
///
/// Deliberately shares the design language with the Phase 0 spike
/// (`capture_spike.dart`) and the row/header widgets from `capture_row.dart`,
/// but reads rows from [LiveCaptureSource] instead of sample data.
library;

import 'package:flutter/widgets.dart';

import '../data/capture_sample.dart';
import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../src/daemon/live_capture.dart';
import 'capture_row.dart';

enum _InspectorTab { overview, headers, body }

class LiveCaptureScreen extends StatefulWidget {
  const LiveCaptureScreen({super.key, this.connect});

  /// Overridable for tests and for pointing at a different daemon.
  final Future<LiveCaptureSource> Function()? connect;

  @override
  State<LiveCaptureScreen> createState() => _LiveCaptureScreenState();
}

class _LiveCaptureScreenState extends State<LiveCaptureScreen> {
  LiveCaptureSource? _source;
  String? _error;
  bool _connecting = true;
  bool _follow = true;
  int _lastRowCount = 0;
  final ScrollController _scroll = ScrollController();
  _InspectorTab _tab = _InspectorTab.body;

  @override
  void initState() {
    super.initState();
    _connect();
  }

  Future<void> _connect() async {
    try {
      final source = await (widget.connect ?? LiveCaptureSource.connect)();
      if (!mounted) {
        source.dispose();
        return;
      }
      source.addListener(_onSourceChanged);
      setState(() {
        _source = source;
        _connecting = false;
      });
      _lastRowCount = source.rows.length;
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _error = '$exception';
        _connecting = false;
      });
    }
  }

  void _onSourceChanged() {
    final count = _source?.rows.length ?? 0;
    final grew = count > _lastRowCount;
    _lastRowCount = count;
    if (mounted) setState(() {});
    if (grew && _follow && _scroll.hasClients) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!_scroll.hasClients) return;
        _scroll.jumpTo(_scroll.position.maxScrollExtent);
      });
    }
  }

  Future<void> _retry() async {
    setState(() {
      _connecting = true;
      _error = null;
    });
    await _connect();
  }

  @override
  void dispose() {
    _source?.removeListener(_onSourceChanged);
    _source?.dispose();
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ColoredBox(
      color: c.canvas,
      child: Column(
        children: [
          _CommandBar(
            source: _source,
            follow: _follow,
            onToggleFollow: () => setState(() => _follow = !_follow),
          ),
          const Hairline(),
          Expanded(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const _Rail(),
                const Hairline(axis: Axis.vertical),
                Expanded(flex: 61, child: _buildList()),
                const Hairline(axis: Axis.vertical),
                Expanded(flex: 39, child: _buildInspector()),
              ],
            ),
          ),
          const Hairline(),
          _StatusBar(source: _source),
        ],
      ),
    );
  }

  Widget _buildList() {
    final source = _source;
    if (_connecting) {
      return const _EmptyState(
        title: 'Connecting to the daemon',
        detail: 'htk daemon --grpc 127.0.0.1:8090',
      );
    }
    if (source == null) {
      return _EmptyState(
        title: 'No daemon connection',
        detail: _error ?? 'Start the daemon, then retry.',
        action: HtkButton(
          label: 'Retry',
          icon: HtkIcon.replay,
          kind: HtkButtonKind.outline,
          onPressed: _retry,
        ),
      );
    }

    if (!source.connected) {
      return _EmptyState(
        title: 'Daemon unreachable',
        detail: source.error ?? 'Start the daemon, then retry.',
        action: HtkButton(
          label: 'Retry',
          icon: HtkIcon.replay,
          kind: HtkButtonKind.outline,
          onPressed: () => source.reconnect(),
        ),
      );
    }

    final rows = source.rows;
    return Column(
      children: [
        const CaptureColumnHeader(),
        Expanded(
          child: rows.isEmpty
              ? const _EmptyState(
                  title: 'Waiting for traffic',
                  detail: 'Send a request through the proxy to see it here.',
                )
              : ListView.builder(
                  controller: _scroll,
                  padding: EdgeInsets.zero,
                  itemExtent: HtkSize.row,
                  itemCount: rows.length,
                  itemBuilder: (context, index) => GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: () => source.select(index),
                    child: CaptureRow(
                      exchange: rows[index],
                      selected: source.selected == index,
                    ),
                  ),
                ),
        ),
      ],
    );
  }

  Widget _buildInspector() {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) {
      return const _EmptyState(
        title: 'No request selected',
        detail: 'Pick a row to inspect headers and body.',
      );
    }

    final c = HtkTheme.of(context).c;
    return Container(
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x3,
              HtkSpace.x3,
              HtkSpace.x3,
              HtkSpace.x2,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    MethodPill(exchange.method),
                    const SizedBox(width: HtkSpace.x2),
                    Expanded(
                      child: Text(
                        '${exchange.host}${exchange.path}',
                        style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    StatusCode(exchange.status),
                  ],
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Text(
                      '${exchange.durationMs} ms',
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      exchange.size,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ],
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            child: Row(
              children: [
                HtkTab(
                  label: 'Overview',
                  selected: _tab == _InspectorTab.overview,
                  onTap: () => setState(() => _tab = _InspectorTab.overview),
                ),
                const SizedBox(width: HtkSpace.x4),
                HtkTab(
                  label: 'Headers',
                  selected: _tab == _InspectorTab.headers,
                  count: exchange.requestHeaders.length +
                      exchange.responseHeaders.length,
                  onTap: () => setState(() => _tab = _InspectorTab.headers),
                ),
                const SizedBox(width: HtkSpace.x4),
                HtkTab(
                  label: 'Body',
                  selected: _tab == _InspectorTab.body,
                  onTap: () => setState(() => _tab = _InspectorTab.body),
                ),
              ],
            ),
          ),
          const Hairline(),
          Expanded(child: _buildTab(source, exchange)),
        ],
      ),
    );
  }

  Widget _buildTab(LiveCaptureSource source, CapturedExchange exchange) {
    switch (_tab) {
      case _InspectorTab.overview:
        return _KeyValueList(entries: [
          ('Method', exchange.method),
          ('URL', '${exchange.host}${exchange.path}'),
          ('Status', '${exchange.status}'),
          ('Duration', '${exchange.durationMs} ms'),
          ('Size', exchange.size),
        ]);
      case _InspectorTab.headers:
        return ListView(
          padding: const EdgeInsets.all(HtkSpace.x3),
          children: [
            const HtkLabel('Request'),
            const SizedBox(height: HtkSpace.x1),
            _HeaderTable(headers: exchange.requestHeaders),
            const SizedBox(height: HtkSpace.x4),
            const HtkLabel('Response'),
            const SizedBox(height: HtkSpace.x1),
            _HeaderTable(headers: exchange.responseHeaders),
          ],
        );
      case _InspectorTab.body:
        return _buildBody(source, exchange);
    }
  }

  Widget _buildBody(LiveCaptureSource source, CapturedExchange exchange) {
    final c = HtkTheme.of(context).c;
    if (source.selectedBodyLoading) {
      return const _EmptyState(title: 'Loading body', detail: '');
    }
    if (source.selectedBodyError != null) {
      return _EmptyState(
        title: 'Could not load body',
        detail: source.selectedBodyError!,
      );
    }
    final body = source.selectedBody;
    if (body == null) {
      return _EmptyState(
        title: source.selectedHasBlob ? 'Body not loaded' : 'No body captured',
        detail: source.selectedHasBlob
            ? 'Select the row to fetch it.'
            : 'Bodies over 1 MiB are not stored.',
      );
    }

    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Text(
        body,
        style: HtkType.dataStyle.copyWith(color: c.textPrimary, height: 1.45),
      ),
    );
  }
}

class _CommandBar extends StatelessWidget {
  const _CommandBar({
    this.source,
    this.follow = true,
    this.onToggleFollow,
  });

  final LiveCaptureSource? source;
  final bool follow;
  final VoidCallback? onToggleFollow;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final connected = source?.connected ?? false;
    return Container(
      height: HtkSize.commandBar,
      color: c.surface,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.logo, size: 19, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text(
            'HTK',
            style: HtkType.bodyMedium
                .copyWith(color: c.textPrimary, letterSpacing: 0.6),
          ),
          const SizedBox(width: HtkSpace.x3),
          SizedBox(height: 16, child: Hairline(axis: Axis.vertical)),
          const SizedBox(width: HtkSpace.x3),
          StatusDot(color: connected ? c.signal : c.textTertiary),
          const SizedBox(width: 6),
          Text(
            connected ? 'LIVE' : 'OFFLINE',
            style: HtkType.label.copyWith(
              color: connected ? c.signal : c.textTertiary,
            ),
          ),
          if (source?.sessionId != null) ...[
            const SizedBox(width: HtkSpace.x3),
            Text(
              source!.sessionId!,
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ],
          const Spacer(),
          if (source != null && source!.connected)
            HtkButton(
              label: source!.recording ? 'Pause' : 'Resume',
              icon: source!.recording ? HtkIcon.pause : HtkIcon.play,
              kind: source!.recording
                  ? HtkButtonKind.outline
                  : HtkButtonKind.signal,
              onPressed: source!.recording ? source!.pause : source!.resume,
            ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            label: 'Follow',
            kind: HtkButtonKind.quiet,
            onPressed: onToggleFollow,
            trailing: StatusDot(
              color: follow ? c.signal : c.textTertiary,
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          Text(
            '${source?.rows.length ?? 0} requests',
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          const SizedBox(width: HtkSpace.x2),
          const RailButton(icon: HtkIcon.settings),
        ],
      ),
    );
  }
}

class _Rail extends StatelessWidget {
  const _Rail();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      width: HtkSize.rail,
      color: c.surface,
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      child: const Column(
        children: [
          RailButton(icon: HtkIcon.globe, selected: true),
          RailButton(icon: HtkIcon.rules),
          RailButton(icon: HtkIcon.certificate),
          Spacer(),
          RailButton(icon: HtkIcon.device),
          RailButton(icon: HtkIcon.settings),
        ],
      ),
    );
  }
}

class _StatusBar extends StatelessWidget {
  const _StatusBar({this.source});

  final LiveCaptureSource? source;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final source = this.source;
    return Container(
      height: HtkSize.statusBar,
      color: c.surface,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          StatusDot(color: source?.connected ?? false ? c.signal : c.textTertiary),
          const SizedBox(width: 6),
          Text(
            'daemon 127.0.0.1:8090',
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          const SizedBox(width: HtkSpace.x3),
          SizedBox(height: 10, child: Hairline(axis: Axis.vertical)),
          const SizedBox(width: HtkSpace.x3),
          Text(
            source == null
                ? 'disconnected'
                : (source.recording ? 'recording' : 'paused'),
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          const Spacer(),
          if ((source?.droppedEvents ?? 0) > 0)
            Text(
              'dropped ${source!.droppedEvents}',
              style: HtkType.numeric.copyWith(color: c.warn),
            ),
          const SizedBox(width: HtkSpace.x3),
          Text(
            '${source?.rows.length ?? 0} requests',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
        ],
      ),
    );
  }
}

class _HeaderTable extends StatelessWidget {
  const _HeaderTable({required this.headers});

  final Map<String, String> headers;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    if (headers.isEmpty) {
      return Text('none', style: HtkType.dataStyle.copyWith(color: c.textTertiary));
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final entry in headers.entries)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: 170,
                  child: Text(
                    entry.key,
                    style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                  ),
                ),
                Expanded(
                  child: Text(
                    entry.value,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

class _KeyValueList extends StatelessWidget {
  const _KeyValueList({required this.entries});

  final List<(String, String)> entries;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ListView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      children: [
        for (final (key, value) in entries)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 3),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: 90,
                  child: Text(
                    key,
                    style: HtkType.label.copyWith(color: c.textTertiary),
                  ),
                ),
                Expanded(
                  child: Text(
                    value,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

class _EmptyState extends StatelessWidget {
  const _EmptyState({required this.title, required this.detail, this.action});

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
