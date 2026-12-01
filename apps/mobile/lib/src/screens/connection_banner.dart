import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';
import '../design/widgets.dart';
import '../state/companion_controller.dart';

/// Status strip shown above session/stream content while the link is not
/// healthy. Hidden when connected.
class ConnectionBanner extends StatelessWidget {
  const ConnectionBanner({super.key, required this.controller});

  final CompanionController controller;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    switch (controller.status) {
      case CompanionStatus.connected:
        return const SizedBox.shrink();
      case CompanionStatus.connecting:
        return HtkBanner(
          message: 'Connecting to ${controller.desktopAuthority}…',
          color: c.info,
          spinner: true,
        );
      case CompanionStatus.reconnecting:
        return HtkBanner(
          message: _reconnectMessage(),
          color: c.warn,
          spinner: true,
          action: HtkIconButton(
            icon: Icons.refresh_rounded,
            label: 'Retry now',
            color: c.warn,
            onPressed: controller.retryNow,
          ),
        );
      case CompanionStatus.offline:
        return HtkBanner(
          message:
              controller.lastError ?? 'Offline. The desktop is unreachable.',
          color: c.danger,
          icon: Icons.cloud_off_rounded,
          action: HtkIconButton(
            icon: Icons.refresh_rounded,
            label: 'Retry now',
            color: c.danger,
            onPressed: controller.retryNow,
          ),
        );
      case CompanionStatus.unpaired:
      case CompanionStatus.revoked:
      case CompanionStatus.pairing:
      case CompanionStatus.starting:
        return const SizedBox.shrink();
    }
  }

  String _reconnectMessage() {
    final attempt = controller.reconnectAttempt;
    final suffix = attempt > 0 ? ' (attempt $attempt)' : '';
    final reason = controller.lastError;
    final base = 'Reconnecting to the desktop$suffix…';
    if (reason == null || reason.isEmpty) return base;
    return '$base $reason';
  }
}

/// Small status pill used in headers.
class ConnectionChip extends StatelessWidget {
  const ConnectionChip({super.key, required this.controller});

  final CompanionController controller;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final (label, color) = switch (controller.status) {
      CompanionStatus.connected => ('LIVE', c.signal),
      CompanionStatus.connecting => ('CONNECTING', c.info),
      CompanionStatus.reconnecting => ('RECONNECTING', c.warn),
      CompanionStatus.offline => ('OFFLINE', c.danger),
      CompanionStatus.pairing => ('PAIRING', c.info),
      CompanionStatus.revoked => ('PAIR AGAIN', c.danger),
      CompanionStatus.unpaired => ('UNPAIRED', c.textTertiary),
      CompanionStatus.starting => ('STARTING', c.textTertiary),
    };
    return HtkBadge(text: label, color: color, filled: true);
  }
}
