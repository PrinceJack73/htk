import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';
import '../design/widgets.dart';
import '../model/models.dart';
import '../state/companion_controller.dart';
import '../util/format.dart';
import 'connection_banner.dart';
import 'exchange_detail_screen.dart';
import 'har_feedback_banner.dart';

class LiveScreen extends StatefulWidget {
  const LiveScreen({
    super.key,
    required this.controller,
    required this.session,
  });

  final CompanionController controller;
  final SessionInfo session;

  @override
  State<LiveScreen> createState() => _LiveScreenState();
}

class _LiveScreenState extends State<LiveScreen> {
  final TextEditingController _searchController = TextEditingController();
  _SearchFilter _filter = _SearchFilter.all;

  @override
  void initState() {
    super.initState();
    final controller = widget.controller;
    _searchController.text = controller.searchQuery;
    _filter = _SearchFilter.fromState(controller);
    if (controller.selectedSession?.id != widget.session.id) {
      controller.selectSession(widget.session);
    }
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  void _leave() {
    widget.controller.clearSelectedSession();
    Navigator.of(context).maybePop();
  }

  Future<void> _runSearch(CompanionController controller) async {
    final query = _searchController.text.trim();
    if (query.isEmpty && _filter == _SearchFilter.all) {
      controller.clearSearch();
      return;
    }
    await controller.searchExchanges(
      query,
      statusClass: _filter.statusClass,
      errorsOnly: _filter == _SearchFilter.errors,
    );
  }

  void _selectFilter(_SearchFilter filter) {
    if (_filter == filter) return;
    setState(() => _filter = filter);
    _runSearch(widget.controller);
  }

  void _clearSearch() {
    _searchController.clear();
    setState(() => _filter = _SearchFilter.all);
    widget.controller.clearSearch();
  }

  void _open(ExchangeView exchange) {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ExchangeDetailScreen(
          controller: widget.controller,
          exchangeId: exchange.id,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final session = controller.selectedSession ?? widget.session;
        final c = HtkTheme.of(context).c;
        final stateColor = switch (session.phase) {
          SessionPhase.recording => c.signal,
          SessionPhase.paused => c.warn,
          SessionPhase.closed => c.textTertiary,
          SessionPhase.unspecified => c.textTertiary,
        };
        return PopScope<void>(
          onPopInvokedWithResult: (didPop, _) {
            if (didPop) controller.clearSelectedSession();
          },
          child: HtkPage(
            padded: false,
            child: Column(
              children: [
                HtkTopBar(
                  title: session.name,
                  subtitle:
                      '${session.stateLabel} · '
                      '${formatCount(controller.exchangeTotal)} exchanges',
                  onBack: _leave,
                  actions: [
                    if (session.isOpen)
                      HtkIconButton(
                        icon: session.isPaused
                            ? Icons.play_arrow_rounded
                            : Icons.pause_rounded,
                        label: session.isPaused
                            ? 'Resume capture'
                            : 'Pause capture',
                        color: session.isPaused ? c.signal : null,
                        onPressed: controller.togglePause,
                      ),
                    HtkIconButton(
                      icon: Icons.ios_share_rounded,
                      label: 'Share HAR',
                      onPressed: controller.isExportingHar
                          ? null
                          : () => controller.shareSessionHar(session),
                    ),
                    HtkIconButton(
                      icon: Icons.refresh_rounded,
                      label: 'Refresh exchanges',
                      onPressed: () => controller.refreshSearch(),
                    ),
                  ],
                ),
                ConnectionBanner(controller: controller),
                HarFeedbackBanner(controller: controller),
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x4,
                    vertical: HtkSpace.x2,
                  ),
                  child: Row(
                    children: [
                      Container(
                        width: 7,
                        height: 7,
                        decoration: BoxDecoration(
                          color: stateColor,
                          shape: BoxShape.circle,
                        ),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        session.stateLabel.toUpperCase(),
                        style: HtkType.label.copyWith(color: stateColor),
                      ),
                      const Spacer(),
                      if (session.isOpen)
                        Text(
                          session.isPaused
                              ? 'CAPTURE PAUSED'
                              : 'CAPTURING LIVE',
                          style: HtkType.label.copyWith(
                            color: session.isPaused ? c.warn : c.signal,
                          ),
                        ),
                    ],
                  ),
                ),
                _searchControls(context, controller),
                Expanded(
                  child: RefreshIndicator(
                    color: c.signal,
                    backgroundColor: c.surface,
                    onRefresh: () => controller.refreshSearch(),
                    child: _list(context, controller, session),
                  ),
                ),
                _StatsBar(controller: controller, session: session),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _searchControls(BuildContext context, CompanionController controller) {
    final c = HtkTheme.of(context).c;
    final searching = controller.isSearchActive;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x4,
        0,
        HtkSpace.x4,
        HtkSpace.x2,
      ),
      child: Column(
        children: [
          Row(
            children: [
              Expanded(
                child: Container(
                  constraints: const BoxConstraints(minHeight: 40),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
                  decoration: BoxDecoration(
                    color: c.surface,
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                    border: Border.all(
                      color: searching ? c.borderStrong : c.hairline,
                    ),
                  ),
                  child: Row(
                    children: [
                      Icon(
                        Icons.search_rounded,
                        size: 18,
                        color: c.textTertiary,
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      Expanded(
                        child: TextField(
                          key: const Key('live-search-field'),
                          controller: _searchController,
                          textInputAction: TextInputAction.search,
                          autocorrect: false,
                          enableSuggestions: false,
                          onSubmitted: (_) => _runSearch(controller),
                          style: HtkType.body.copyWith(color: c.textPrimary),
                          cursorColor: c.signal,
                          decoration: InputDecoration(
                            isDense: true,
                            border: InputBorder.none,
                            hintText: 'Search URL, host or body',
                            hintStyle: HtkType.body.copyWith(
                              color: c.textTertiary,
                            ),
                            contentPadding: const EdgeInsets.symmetric(
                              vertical: HtkSpace.x2,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              const SizedBox(width: HtkSpace.x1),
              HtkIconButton(
                icon: Icons.arrow_forward_rounded,
                label: 'Search exchanges',
                onPressed: () => _runSearch(controller),
              ),
              if (searching)
                HtkIconButton(
                  icon: Icons.close_rounded,
                  label: 'Clear search',
                  onPressed: _clearSearch,
                ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          SizedBox(
            height: 36,
            child: ListView(
              scrollDirection: Axis.horizontal,
              children: [
                for (final filter in _SearchFilter.values)
                  _FilterChip(
                    label: filter.label,
                    accent: filter.accent(c),
                    selected: _filter == filter,
                    onTap: () => _selectFilter(filter),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _list(
    BuildContext context,
    CompanionController controller,
    SessionInfo session,
  ) {
    final searching = controller.isSearchActive;
    final exchanges = searching
        ? controller.searchResults
        : controller.exchanges;
    if (searching) {
      if (controller.searchLoading && exchanges.isEmpty) {
        return _scrollable(const HtkLoading(label: 'Searching exchanges'));
      }
      if (controller.searchError != null) {
        return _scrollable(
          HtkErrorState(
            title: 'Search failed',
            message: controller.searchError!,
            onRetry: () => controller.refreshSearch(),
          ),
        );
      }
      if (exchanges.isEmpty) {
        if (controller.searchMoreError != null) {
          return _scrollable(
            HtkErrorState(
              title: 'Could not load more matches',
              message: controller.searchMoreError!,
              onRetry: () => controller.loadMoreSearch(),
            ),
          );
        }
        if (controller.searchHasMore || controller.searchLoadingMore) {
          return _scrollable(
            HtkEmptyState(
              icon: Icons.expand_more_rounded,
              title: controller.searchErrorsOnly
                  ? 'No errors on the loaded pages'
                  : 'No matches on the loaded pages',
              message: controller.searchErrorsOnly
                  ? 'Errors are matched on this device within the pages '
                        'loaded so far. Load the next page to keep looking.'
                  : 'Load the next page of stored matches to keep looking.',
              action: HtkButton(
                key: const Key('load-more-search-empty'),
                label: controller.searchLoadingMore ? 'Loading…' : 'Load more',
                icon: Icons.expand_more_rounded,
                busy: controller.searchLoadingMore,
                onPressed: controller.searchLoadingMore
                    ? null
                    : () => controller.loadMoreSearch(),
              ),
            ),
          );
        }
        return _scrollable(
          HtkEmptyState(
            icon: Icons.search_off_rounded,
            title: 'No matching exchanges',
            message:
                'No stored exchanges in this session match the query or '
                'filter. Try a broader search or clear the filters.',
            action: HtkButton(
              label: 'Clear search',
              icon: Icons.close_rounded,
              onPressed: _clearSearch,
            ),
          ),
        );
      }
    } else if (exchanges.isEmpty) {
      if (controller.exchangesLoading) {
        return _scrollable(const HtkLoading(label: 'Loading exchanges'));
      }
      if (controller.status == CompanionStatus.reconnecting) {
        return _scrollable(
          const HtkLoading(label: 'Reconnecting to the desktop'),
        );
      }
      if (controller.exchangesError != null) {
        return _scrollable(
          HtkErrorState(
            title: 'Could not load exchanges',
            message: controller.exchangesError!,
            onRetry: () => controller.refreshExchanges(),
          ),
        );
      }
      if (session.isPaused) {
        return _scrollable(
          HtkEmptyState(
            icon: Icons.pause_circle_outline_rounded,
            title: 'Capture paused',
            message:
                'The desktop session is paused. Resume capture to keep '
                'recording traffic.',
            action: HtkButton(
              label: 'Resume capture',
              icon: Icons.play_arrow_rounded,
              variant: HtkButtonVariant.primary,
              onPressed: controller.togglePause,
            ),
          ),
        );
      }
      if (!session.isOpen) {
        return _scrollable(
          const HtkEmptyState(
            icon: Icons.history_rounded,
            title: 'This session is empty',
            message: 'No exchanges were stored in this session.',
          ),
        );
      }
      return _scrollable(
        const HtkEmptyState(
          icon: Icons.wifi_tethering_rounded,
          title: 'Waiting for traffic',
          message:
              'Requests captured by the desktop session stream here live. '
              'Browse through the desktop proxy to see exchanges.',
        ),
      );
    }

    return ListView.builder(
      physics: const AlwaysScrollableScrollPhysics(),
      itemCount: exchanges.length + (searching ? 1 : 0),
      itemBuilder: (context, index) {
        if (searching && index == exchanges.length) {
          return _searchFooter(context, controller);
        }
        final exchange = exchanges[index];
        return _ExchangeRow(exchange: exchange, onTap: () => _open(exchange));
      },
    );
  }

  Widget _searchFooter(BuildContext context, CompanionController controller) {
    final c = HtkTheme.of(context).c;
    final loaded = controller.searchResults.length;
    final countLabel = controller.searchErrorsOnly
        ? '${formatCount(loaded)} errors in '
              '${formatCount(controller.searchLoadedCount)} matches loaded'
        : 'Loaded ${formatCount(loaded)} of '
              '${formatCount(controller.searchTotal)}';
    final moreError = controller.searchMoreError;
    final moreLabel = moreError == null ? 'Load more' : 'Retry';
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x4,
        vertical: HtkSpace.x3,
      ),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  countLabel,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ),
              if (controller.searchHasMore)
                HtkButton(
                  key: const Key('load-more-search'),
                  label: controller.searchLoadingMore ? 'Loading…' : moreLabel,
                  icon: Icons.expand_more_rounded,
                  busy: controller.searchLoadingMore,
                  onPressed: controller.searchLoadingMore
                      ? null
                      : () => controller.loadMoreSearch(),
                ),
            ],
          ),
          if (moreError != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              'Could not load more: $moreError',
              style: HtkType.label.copyWith(color: c.warn),
            ),
          ],
        ],
      ),
    );
  }

  Widget _scrollable(Widget child) {
    return LayoutBuilder(
      builder: (context, constraints) {
        return SingleChildScrollView(
          physics: const AlwaysScrollableScrollPhysics(),
          child: SizedBox(height: constraints.maxHeight, child: child),
        );
      },
    );
  }
}

enum _SearchFilter {
  all('All'),
  success('2xx'),
  redirect('3xx'),
  clientError('4xx'),
  serverError('5xx'),
  errors('Errors');

  const _SearchFilter(this.label);

  final String label;

  int get statusClass => switch (this) {
    _SearchFilter.success => 2,
    _SearchFilter.redirect => 3,
    _SearchFilter.clientError => 4,
    _SearchFilter.serverError => 5,
    _SearchFilter.all || _SearchFilter.errors => 0,
  };

  Color accent(HtkPalette c) => switch (this) {
    _SearchFilter.all => c.textSecondary,
    _SearchFilter.success => c.signal,
    _SearchFilter.redirect => c.info,
    _SearchFilter.clientError => c.warn,
    _SearchFilter.serverError || _SearchFilter.errors => c.danger,
  };

  static _SearchFilter fromState(CompanionController controller) {
    if (controller.searchErrorsOnly) return _SearchFilter.errors;
    return switch (controller.searchStatusClass) {
      2 => _SearchFilter.success,
      3 => _SearchFilter.redirect,
      4 => _SearchFilter.clientError,
      5 => _SearchFilter.serverError,
      _ => _SearchFilter.all,
    };
  }
}

class _FilterChip extends StatelessWidget {
  const _FilterChip({
    required this.label,
    required this.accent,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final Color accent;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Semantics(
      button: true,
      selected: selected,
      label: '$label filter',
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: AnimatedContainer(
          duration: HtkMotion.quick,
          curve: HtkMotion.curve,
          constraints: const BoxConstraints(minHeight: 32),
          margin: const EdgeInsets.only(right: HtkSpace.x2),
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: selected ? accent.withValues(alpha: 0.16) : c.surface,
            borderRadius: const BorderRadius.all(HtkRadius.pill),
            border: Border.all(color: selected ? accent : c.hairline),
          ),
          child: Text(
            label,
            style: HtkType.label.copyWith(
              color: selected ? accent : c.textSecondary,
            ),
          ),
        ),
      ),
    );
  }
}

class _ExchangeRow extends StatelessWidget {
  const _ExchangeRow({required this.exchange, required this.onTap});

  final ExchangeView exchange;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final methodColor = c.forMethod(exchange.method);
    final statusColor = exchange.failed
        ? c.danger
        : c.forStatus(exchange.status);
    final host = exchange.host;
    final path = exchange.path;
    return Container(
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: HtkInkRow(
        onTap: onTap,
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x4,
          vertical: HtkSpace.x3,
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(
              width: 54,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  HtkBadge(
                    text: methodLabel(exchange.method),
                    color: methodColor,
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  HtkBadge(
                    text: exchange.failed ? 'ERR' : exchange.statusLabel,
                    color: statusColor,
                    filled: true,
                  ),
                ],
              ),
            ),
            const SizedBox(width: HtkSpace.x3),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          host.isEmpty ? exchange.url : host,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.bodyMedium.copyWith(
                            color: c.textPrimary,
                          ),
                        ),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        formatClock(exchange.startedAt),
                        style: HtkType.numeric.copyWith(color: c.textTertiary),
                      ),
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    path,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(
                      color: c.textSecondary,
                      fontSize: 12,
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  Row(
                    children: [
                      if (exchange.durationMs > 0)
                        _meta(c, formatDuration(exchange.durationMs)),
                      if (exchange.responseBodyBytes > 0) ...[
                        const SizedBox(width: HtkSpace.x2),
                        _meta(
                          c,
                          '↓ ${formatBytes(exchange.responseBodyBytes)}',
                        ),
                      ],
                      if (exchange.httpVersion.isNotEmpty) ...[
                        const SizedBox(width: HtkSpace.x2),
                        _meta(c, exchange.httpVersion.toUpperCase()),
                      ],
                      if (exchange.tls) ...[
                        const SizedBox(width: HtkSpace.x1),
                        Icon(
                          Icons.lock_outline_rounded,
                          size: 11,
                          color: c.textTertiary,
                        ),
                      ],
                      if (exchange.failed) ...[
                        const SizedBox(width: HtkSpace.x2),
                        Expanded(
                          child: Text(
                            exchange.error ?? 'Failed',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: HtkType.label.copyWith(color: c.danger),
                          ),
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(width: HtkSpace.x1),
            Icon(Icons.chevron_right_rounded, size: 20, color: c.textTertiary),
          ],
        ),
      ),
    );
  }

  Widget _meta(HtkPalette c, String text) {
    return Text(
      text,
      style: HtkType.label.copyWith(color: c.textTertiary, letterSpacing: 0),
    );
  }
}

class _StatsBar extends StatelessWidget {
  const _StatsBar({required this.controller, required this.session});

  final CompanionController controller;
  final SessionInfo session;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final stats = controller.stats;
    final searchSummary = controller.searchErrorsOnly
        ? '${formatCount(controller.searchResults.length)} errors in '
              '${formatCount(controller.searchLoadedCount)} loaded'
        : '${formatCount(controller.searchResults.length)} of '
              '${formatCount(controller.searchTotal)} found';
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x4,
        vertical: HtkSpace.x2,
      ),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: Row(
        children: [
          Text(
            '${formatCount(stats.totalRequests > 0 ? stats.totalRequests : session.requestCount)} req',
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          const SizedBox(width: HtkSpace.x3),
          Text(
            formatBytes(
              stats.totalBytes > 0 ? stats.totalBytes : session.bytesCaptured,
            ),
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          const SizedBox(width: HtkSpace.x3),
          Text(
            controller.isSearchActive
                ? searchSummary
                : '${formatCount(controller.exchanges.length)} in view',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          const Spacer(),
          if (stats.droppedEvents > 0)
            Text(
              '${stats.droppedEvents} dropped',
              style: HtkType.label.copyWith(color: c.warn),
            )
          else
            Row(
              children: [
                Container(
                  width: 6,
                  height: 6,
                  decoration: BoxDecoration(
                    color: controller.isConnected ? c.signal : c.textTertiary,
                    shape: BoxShape.circle,
                  ),
                ),
                const SizedBox(width: HtkSpace.x1),
                Text(
                  controller.isConnected ? 'STREAMING' : 'OFFLINE',
                  style: HtkType.label.copyWith(color: c.textTertiary),
                ),
              ],
            ),
        ],
      ),
    );
  }
}
