/// First-run / offline connection panel: start the daemon, trust the CA and
/// route the system proxy, without leaving the capture view.
library;

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../src/platform/platform_labels.dart';

class DaemonConnectPanel extends StatelessWidget {
  const DaemonConnectPanel({
    super.key,
    required this.connected,
    this.reconnecting = false,
    required this.busy,
    required this.starting,
    required this.trusted,
    required this.proxyEnabled,
    required this.service,
    required this.daemonLabel,
    required this.error,
    required this.onStartDaemon,
    required this.onRetry,
    required this.onTrust,
    required this.onProxy,
    required this.onOpenSetup,
    required this.onDismiss,
  });

  final bool connected;
  final bool reconnecting;
  final bool busy;
  final bool starting;
  final bool? trusted;
  final bool proxyEnabled;
  final String? service;
  final String daemonLabel;
  final String? error;
  final VoidCallback onStartDaemon;
  final VoidCallback onRetry;
  final VoidCallback? onTrust;
  final VoidCallback? onProxy;
  final VoidCallback onOpenSetup;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(HtkSpace.x5),
        child: Container(
          constraints: const BoxConstraints(maxWidth: 560),
          padding: const EdgeInsets.all(HtkSpace.x5),
          decoration: BoxDecoration(
            color: c.surface,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.panel),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  HtkGlyph(HtkIcon.logo, size: 20, color: c.signal),
                  const SizedBox(width: HtkSpace.x2),
                  Text(
                    connected
                        ? 'Finish setting up'
                        : reconnecting
                        ? busy
                              ? 'Connecting'
                              : 'Reconnecting'
                        : 'Connect HTK',
                    style: HtkType.title.copyWith(color: c.textPrimary),
                  ),
                  if (!connected && busy) ...[
                    const SizedBox(width: HtkSpace.x2),
                    const HtkSpinner(
                      key: ValueKey('daemon-connecting'),
                      size: 12,
                    ),
                  ],
                ],
              ),
              const SizedBox(height: 4),
              Text(
                connected
                    ? service == null
                          ? 'Enable the proxy to start capturing system traffic.'
                          : 'Trust the CA and route traffic through the proxy.'
                    : reconnecting
                    ? busy
                          ? 'Waiting for the daemon to become ready…'
                          : 'The daemon connection dropped. Retrying automatically…'
                    : 'Start the daemon, then trust the CA and route traffic.',
                style: HtkType.body.copyWith(color: c.textSecondary),
              ),
              const SizedBox(height: HtkSpace.x4),
              _Step(
                number: 1,
                title: 'Daemon',
                detail: connected
                    ? 'Connected to $daemonLabel'
                    : starting
                    ? 'Starting htk daemon…'
                    : reconnecting
                    ? 'Connecting to $daemonLabel…'
                    : 'Not running',
                done: connected,
                action: connected
                    ? null
                    : HtkButton(
                        label: starting
                            ? 'Starting…'
                            : reconnecting && busy
                            ? 'Connecting…'
                            : 'Start daemon',
                        icon: HtkIcon.play,
                        kind: HtkButtonKind.signal,
                        onPressed: busy ? null : onStartDaemon,
                      ),
                secondary: connected
                    ? null
                    : HtkButton(
                        label: 'Retry',
                        kind: HtkButtonKind.quiet,
                        onPressed: busy ? null : onRetry,
                      ),
              ),
              const SizedBox(height: HtkSpace.x2),
              _Step(
                number: 2,
                title: 'HTTPS certificate',
                detail: !connected
                    ? 'Available once the daemon is running'
                    : trusted == null
                    ? 'Checking…'
                    : trusted!
                    ? 'Trusted in $credentialStoreLabel'
                    : 'Not trusted — HTTPS sites will fail',
                done: connected && trusted == true,
                action: connected
                    ? HtkButton(
                        label: trusted == true
                            ? 'Remove trust'
                            : 'Trust certificate',
                        kind: trusted == true
                            ? HtkButtonKind.quiet
                            : HtkButtonKind.outline,
                        onPressed: busy ? null : onTrust,
                      )
                    : null,
              ),
              const SizedBox(height: HtkSpace.x2),
              _Step(
                number: 3,
                title: 'System proxy',
                detail: !connected
                    ? 'Available once the daemon is running'
                    : service == null
                    ? 'No primary network service found'
                    : proxyEnabled
                    ? 'Routing $service through HTK'
                    : 'Off — apps are not being captured',
                done: connected && proxyEnabled,
                action: connected && service != null
                    ? HtkButton(
                        label: proxyEnabled ? 'Disable proxy' : 'Enable proxy',
                        kind: proxyEnabled
                            ? HtkButtonKind.quiet
                            : HtkButtonKind.outline,
                        onPressed: busy ? null : onProxy,
                      )
                    : null,
              ),
              if (error != null) ...[
                const SizedBox(height: HtkSpace.x3),
                Text(error!, style: HtkType.numeric.copyWith(color: c.danger)),
              ],
              const SizedBox(height: HtkSpace.x4),
              Row(
                children: [
                  HtkButton(
                    key: const ValueKey('daemon-open-setup'),
                    label: 'System settings',
                    icon: HtkIcon.settings,
                    kind: HtkButtonKind.quiet,
                    onPressed: onOpenSetup,
                  ),
                  const Spacer(),
                  HtkButton(
                    label: connected ? 'Skip' : 'Dismiss',
                    kind: HtkButtonKind.quiet,
                    onPressed: onDismiss,
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _Step extends StatelessWidget {
  const _Step({
    required this.number,
    required this.title,
    required this.detail,
    required this.done,
    this.action,
    this.secondary,
  });

  final int number;
  final String title;
  final String detail;
  final bool done;
  final Widget? action;
  final Widget? secondary;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Row(
        children: [
          SizedBox(
            width: 22,
            child: Text(
              '$number',
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ),
          StatusDot(color: done ? c.signal : c.textTertiary),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                ),
                Text(
                  detail,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          ?secondary,
          if (secondary != null) const SizedBox(width: 4),
          ?action,
        ],
      ),
    );
  }
}
