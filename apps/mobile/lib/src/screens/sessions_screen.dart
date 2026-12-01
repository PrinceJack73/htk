import 'package:material_ui/material_ui.dart';

import '../design/brand.dart';
import '../design/tokens.dart';
import '../design/widgets.dart';
import '../model/models.dart';
import '../state/companion_controller.dart';
import '../util/format.dart';
import 'connection_banner.dart';
import 'har_feedback_banner.dart';

class SessionsScreen extends StatefulWidget {
  const SessionsScreen({
    super.key,
    required this.controller,
    required this.onOpenSession,
  });

  final CompanionController controller;
  final ValueChanged<SessionInfo> onOpenSession;

  @override
  State<SessionsScreen> createState() => _SessionsScreenState();
}

class _SessionsScreenState extends State<SessionsScreen> {
  final TextEditingController _filterController = TextEditingController();
  String _filter = '';

  CompanionController get controller => widget.controller;

  @override
  void dispose() {
    _filterController.dispose();
    super.dispose();
  }

  void _onFilterChanged(String value) {
    final next = value.trim().toLowerCase();
    if (next == _filter) return;
    setState(() => _filter = next);
  }

  void _clearFilter() {
    if (_filterController.text.isEmpty && _filter.isEmpty) return;
    _filterController.clear();
    setState(() => _filter = '');
  }

  List<SessionInfo> _visibleSessions() {
    final sessions = controller.sessions;
    if (_filter.isEmpty) return sessions;
    return sessions
        .where((session) => _matchesFilter(session, _filter))
        .toList(growable: false);
  }

  /// Matches the session name, or the start of its state label (`reco…`,
  /// `paus…`, `clos…`), so one field covers both name and state filtering.
  static bool _matchesFilter(SessionInfo session, String query) {
    if (session.name.toLowerCase().contains(query)) return true;
    return session.stateLabel.toLowerCase().startsWith(query);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return HtkPage(
      padded: false,
      child: Column(
        children: [
          _Header(controller: controller),
          ConnectionBanner(controller: controller),
          HarFeedbackBanner(controller: controller),
          if (controller.sessions.isNotEmpty)
            _SessionFilter(
              textController: _filterController,
              active: _filter.isNotEmpty,
              onChanged: _onFilterChanged,
              onClear: _clearFilter,
            ),
          if (controller.sessionsError != null &&
              controller.sessions.isNotEmpty)
            HtkBanner(
              message: controller.sessionsError!,
              color: c.warn,
              icon: Icons.warning_amber_rounded,
              action: HtkIconButton(
                icon: Icons.refresh_rounded,
                label: 'Refresh sessions',
                color: c.warn,
                onPressed: () => controller.refreshSessions(),
              ),
            ),
          Expanded(
            child: RefreshIndicator(
              color: c.signal,
              backgroundColor: c.surface,
              onRefresh: () => controller.refreshSessions(),
              child: _body(context),
            ),
          ),
          _Footer(controller: controller),
        ],
      ),
    );
  }

  Widget _body(BuildContext context) {
    final sessions = _visibleSessions();
    if (sessions.isEmpty) {
      final all = controller.sessions;
      if (all.isEmpty) {
        if (controller.sessionsLoading) {
          return _scrollable(const HtkLoading(label: 'Loading sessions'));
        }
        if (controller.status == CompanionStatus.reconnecting) {
          return _scrollable(
            const HtkLoading(label: 'Reconnecting to the desktop'),
          );
        }
        if (controller.status == CompanionStatus.offline ||
            (!controller.isConnected &&
                controller.status != CompanionStatus.connecting)) {
          return _scrollable(
            HtkErrorState(
              title: 'Desktop offline',
              message:
                  controller.lastError ??
                  'The companion cannot reach the desktop. Check remote '
                      'access and that both devices are on the same network.',
              onRetry: controller.retryNow,
            ),
          );
        }
        if (controller.sessionsError != null) {
          return _scrollable(
            HtkErrorState(
              title: 'Could not load sessions',
              message: controller.sessionsError!,
              onRetry: () => controller.refreshSessions(),
            ),
          );
        }
        return _scrollable(
          const HtkEmptyState(
            icon: Icons.list_alt_rounded,
            title: 'No sessions yet',
            message:
                'Start a capture in the desktop app. New sessions '
                'appear here automatically.',
          ),
        );
      }
      return _scrollable(
        HtkEmptyState(
          icon: Icons.filter_alt_off_rounded,
          title: 'No sessions match',
          message:
              'No session name or state matches the current filter. Clear '
              'it to see every session again.',
          action: HtkButton(
            label: 'Clear filter',
            icon: Icons.close_rounded,
            onPressed: _clearFilter,
          ),
        ),
      );
    }

    return ListView.builder(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: EdgeInsets.zero,
      itemCount: sessions.length,
      itemBuilder: (context, index) {
        final session = sessions[index];
        return _SessionRow(
          session: session,
          onTap: () => widget.onOpenSession(session),
          onShareHar: () => controller.shareSessionHar(session),
          sharing: controller.exportingSessionId == session.id,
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

class _SessionFilter extends StatelessWidget {
  const _SessionFilter({
    required this.textController,
    required this.active,
    required this.onChanged,
    required this.onClear,
  });

  final TextEditingController textController;
  final bool active;
  final ValueChanged<String> onChanged;
  final VoidCallback onClear;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x4,
        0,
        HtkSpace.x4,
        HtkSpace.x2,
      ),
      child: Container(
        constraints: const BoxConstraints(minHeight: 40),
        padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
        decoration: BoxDecoration(
          color: c.surface,
          borderRadius: const BorderRadius.all(HtkRadius.control),
          border: Border.all(color: active ? c.borderStrong : c.hairline),
        ),
        child: Row(
          children: [
            Icon(Icons.filter_alt_rounded, size: 18, color: c.textTertiary),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: TextField(
                key: const Key('sessions-filter-field'),
                controller: textController,
                onChanged: onChanged,
                textInputAction: TextInputAction.search,
                autocorrect: false,
                enableSuggestions: false,
                style: HtkType.body.copyWith(color: c.textPrimary),
                cursorColor: c.signal,
                decoration: InputDecoration(
                  isDense: true,
                  border: InputBorder.none,
                  hintText: 'Filter by name or state',
                  hintStyle: HtkType.body.copyWith(color: c.textTertiary),
                  contentPadding: const EdgeInsets.symmetric(
                    vertical: HtkSpace.x2,
                  ),
                ),
              ),
            ),
            if (active)
              HtkIconButton(
                icon: Icons.close_rounded,
                label: 'Clear session filter',
                onPressed: onClear,
              ),
          ],
        ),
      ),
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({required this.controller});

  final CompanionController controller;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x4,
        HtkSpace.x3,
        HtkSpace.x2,
        HtkSpace.x3,
      ),
      child: Row(
        children: [
          const HtkMark(size: 36),
          const SizedBox(width: HtkSpace.x3),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Sessions',
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                Text(
                  controller.desktopAuthority.isEmpty
                      ? 'HTK Companion'
                      : controller.desktopAuthority,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.label.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          ConnectionChip(controller: controller),
          HtkIconButton(
            icon: Icons.refresh_rounded,
            label: 'Refresh sessions',
            onPressed: () => controller.refreshSessions(),
          ),
        ],
      ),
    );
  }
}

class _SessionRow extends StatelessWidget {
  const _SessionRow({
    required this.session,
    required this.onTap,
    required this.onShareHar,
    required this.sharing,
  });

  final SessionInfo session;
  final VoidCallback onTap;
  final VoidCallback onShareHar;
  final bool sharing;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final stateColor = switch (session.phase) {
      SessionPhase.recording => c.signal,
      SessionPhase.paused => c.warn,
      SessionPhase.closed => c.textTertiary,
      SessionPhase.unspecified => c.textTertiary,
    };
    return Container(
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: HtkInkRow(
        onTap: onTap,
        child: Row(
          children: [
            Container(
              width: 8,
              height: 8,
              margin: const EdgeInsets.only(right: HtkSpace.x3),
              decoration: BoxDecoration(
                color: stateColor,
                shape: BoxShape.circle,
              ),
            ),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          session.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.bodyMedium.copyWith(
                            color: c.textPrimary,
                          ),
                        ),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      HtkBadge(
                        text: session.stateLabel.toUpperCase(),
                        color: stateColor,
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    '${formatRelative(session.startedAt)} · '
                    '${formatCount(session.requestCount)} requests · '
                    '${formatBytes(session.bytesCaptured)}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.label.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
            const SizedBox(width: HtkSpace.x2),
            if (sharing)
              Padding(
                padding: const EdgeInsets.all(HtkSpace.x2),
                child: SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: c.signal,
                  ),
                ),
              )
            else
              PopupMenuButton<String>(
                tooltip: 'Session actions',
                onSelected: (value) {
                  if (value == 'share-har') onShareHar();
                },
                itemBuilder: (context) => [
                  PopupMenuItem<String>(
                    value: 'share-har',
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.ios_share_rounded,
                          size: 18,
                          color: c.textSecondary,
                        ),
                        const SizedBox(width: HtkSpace.x2),
                        Text(
                          'Share HAR',
                          style: HtkType.body.copyWith(color: c.textPrimary),
                        ),
                      ],
                    ),
                  ),
                ],
                icon: Icon(
                  Icons.more_vert_rounded,
                  color: c.textTertiary,
                  size: 20,
                ),
              ),
            Icon(Icons.chevron_right_rounded, color: c.textTertiary, size: 22),
          ],
        ),
      ),
    );
  }
}

class _Footer extends StatelessWidget {
  const _Footer({required this.controller});

  final CompanionController controller;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final sessions = controller.sessions;
    final recording = sessions.where((session) => session.isRecording).length;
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
          Icon(
            recording > 0 ? Icons.fiber_manual_record : Icons.schedule_rounded,
            size: 12,
            color: recording > 0 ? c.signal : c.textTertiary,
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              recording > 0
                  ? '$recording session${recording == 1 ? '' : 's'} recording'
                  : 'No session recording',
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
          ),
          Text(
            'PINNED TLS',
            style: HtkType.label.copyWith(color: c.textTertiary),
          ),
          const SizedBox(width: HtkSpace.x1),
          Icon(Icons.lock_outline_rounded, size: 13, color: c.signal),
        ],
      ),
    );
  }
}
