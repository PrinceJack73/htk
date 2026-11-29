import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';
import '../design/widgets.dart';
import '../model/models.dart';
import '../state/companion_controller.dart';
import '../util/format.dart';
import 'connection_banner.dart';
import 'exchange_detail_screen.dart';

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
  @override
  void initState() {
    super.initState();
    final controller = widget.controller;
    if (controller.selectedSession?.id != widget.session.id) {
      controller.selectSession(widget.session);
    }
  }

  void _leave() {
    widget.controller.clearSelectedSession();
    Navigator.of(context).maybePop();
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
                      icon: Icons.refresh_rounded,
                      label: 'Refresh exchanges',
                      onPressed: () => controller.refreshExchanges(),
                    ),
                  ],
                ),
                ConnectionBanner(controller: controller),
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
                Expanded(
                  child: RefreshIndicator(
                    color: c.signal,
                    backgroundColor: c.surface,
                    onRefresh: () => controller.refreshExchanges(),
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

  Widget _list(
    BuildContext context,
    CompanionController controller,
    SessionInfo session,
  ) {
    final exchanges = controller.exchanges;
    if (exchanges.isEmpty) {
      if (controller.exchangesLoading) {
        return _scrollable(const HtkLoading(label: 'Loading exchanges'));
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
      itemCount: exchanges.length,
      itemBuilder: (context, index) {
        final exchange = exchanges[index];
        return _ExchangeRow(
          exchange: exchange,
          onTap: () => _open(exchange),
        );
      },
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
                    text: exchange.failed
                        ? 'ERR'
                        : exchange.statusLabel,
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
            Icon(
              Icons.chevron_right_rounded,
              size: 20,
              color: c.textTertiary,
            ),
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
            formatBytes(stats.totalBytes > 0 ? stats.totalBytes : session.bytesCaptured),
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          const SizedBox(width: HtkSpace.x3),
          Text(
            '${formatCount(controller.exchanges.length)} in view',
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
