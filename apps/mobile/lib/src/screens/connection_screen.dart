import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';
import '../design/widgets.dart';
import '../pairing/fingerprint.dart';
import '../state/companion_controller.dart';
import '../util/format.dart';
import '../version.dart';
import 'connection_banner.dart';

class ConnectionScreen extends StatelessWidget {
  const ConnectionScreen({super.key, required this.controller});

  final CompanionController controller;

  Future<void> _confirmDisconnect(BuildContext context) async {
    final c = HtkTheme.of(context).c;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) {
        return Dialog(
          backgroundColor: c.overlay,
          insetPadding: const EdgeInsets.all(HtkSpace.x5),
          shape: const RoundedRectangleBorder(
            borderRadius: BorderRadius.all(HtkRadius.panel),
            side: BorderSide(color: Color(0xFF333941)),
          ),
          child: Padding(
            padding: const EdgeInsets.all(HtkSpace.x5),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Disconnect this device?',
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x2),
                Text(
                  'The access token is removed from secure storage. This '
                  'device must pair again before it can view captures.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x5),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    HtkButton(
                      label: 'Cancel',
                      variant: HtkButtonVariant.ghost,
                      onPressed: () => Navigator.of(dialogContext).pop(false),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    HtkButton(
                      label: 'Disconnect',
                      variant: HtkButtonVariant.danger,
                      onPressed: () => Navigator.of(dialogContext).pop(true),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
    if (confirmed == true) {
      await controller.disconnect();
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final companion = controller.companion;
    if (companion == null) {
      return HtkPage(
        child: HtkEmptyState(
          icon: Icons.link_off_rounded,
          title: 'Not paired',
          message: 'Pair with a desktop to view remote captures.',
          action: HtkButton(
            label: 'Pair again',
            icon: Icons.lock_outline_rounded,
            variant: HtkButtonVariant.primary,
            onPressed: controller.disconnect,
          ),
        ),
      );
    }
    final fingerprint = Fingerprint.isValid(companion.fingerprint)
        ? Fingerprint.format(companion.fingerprint)
        : companion.fingerprint;
    return HtkPage(
      padded: false,
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x4,
              HtkSpace.x3,
              HtkSpace.x4,
              HtkSpace.x3,
            ),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    'Desktop',
                    style: HtkType.title.copyWith(color: c.textPrimary),
                  ),
                ),
                ConnectionChip(controller: controller),
              ],
            ),
          ),
          ConnectionBanner(controller: controller),
          Expanded(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(
                HtkSpace.x4,
                HtkSpace.x2,
                HtkSpace.x4,
                HtkSpace.x6,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  HtkPanel(
                    padding: const EdgeInsets.symmetric(
                      horizontal: HtkSpace.x4,
                    ),
                    child: Column(
                      children: [
                        HtkKvRow(
                          label: 'Address',
                          value: companion.authority,
                          mono: true,
                        ),
                        HtkDivider(),
                        HtkKvRow(
                          label: 'Paired',
                          value: formatDateTime(companion.pairedAt),
                        ),
                        HtkDivider(),
                        HtkKvRow(
                          label: 'Device ID',
                          value: companion.deviceId.isEmpty
                              ? '—'
                              : companion.deviceId,
                          mono: true,
                        ),
                        HtkDivider(),
                        HtkKvRow(
                          label: 'Certificate',
                          value: fingerprint,
                          mono: true,
                          valueColor: c.textSecondary,
                        ),
                      ],
                    ),
                  ),
                  const HtkSectionHeader(title: 'Security'),
                  HtkPanel(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        _bullet(
                          c,
                          Icons.verified_user_outlined,
                          'Pinned TLS',
                          'The connection trusts only the desktop certificate '
                              'whose SHA-256 matches the pairing fingerprint. A '
                              'different certificate aborts the handshake.',
                        ),
                        const SizedBox(height: HtkSpace.x4),
                        _bullet(
                          c,
                          Icons.key_outlined,
                          'Token in secure storage',
                          'The bearer token is kept in the iOS Keychain or '
                              'Android Keystore-backed storage. It is never '
                              'written to preferences or logs.',
                        ),
                        const SizedBox(height: HtkSpace.x4),
                        _bullet(
                          c,
                          Icons.visibility_off_outlined,
                          'Redacted at source',
                          'Headers marked sensitive are redacted by the desktop '
                              'before the event is streamed to this device.',
                        ),
                        const SizedBox(height: HtkSpace.x4),
                        _bullet(
                          c,
                          Icons.lock_clock_outlined,
                          'Read-only v1',
                          'No rules, replay, breakpoints or on-device VPN/'
                              'Network Extension capture yet.',
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x5),
                  Row(
                    children: [
                      if (!controller.isConnected)
                        Expanded(
                          child: HtkButton(
                            label: 'Reconnect',
                            icon: Icons.refresh_rounded,
                            onPressed: controller.retryNow,
                            expand: true,
                          ),
                        ),
                      if (!controller.isConnected)
                        const SizedBox(width: HtkSpace.x2),
                      Expanded(
                        child: HtkButton(
                          label: 'Disconnect',
                          icon: Icons.link_off_rounded,
                          variant: HtkButtonVariant.danger,
                          onPressed: () => _confirmDisconnect(context),
                          expand: true,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x5),
                  Center(
                    child: Text(
                      'HTK Companion $companionVersion ($companionBuild)',
                      style: HtkType.label.copyWith(color: c.textTertiary),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _bullet(HtkPalette c, IconData icon, String title, String body) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 18, color: c.signal),
        const SizedBox(width: HtkSpace.x3),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                title,
                style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
              ),
              const SizedBox(height: 2),
              Text(body, style: HtkType.body.copyWith(color: c.textSecondary)),
            ],
          ),
        ),
      ],
    );
  }
}
