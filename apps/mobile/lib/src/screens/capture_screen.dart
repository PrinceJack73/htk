import 'package:material_ui/material_ui.dart';

import '../capture/capture_platform.dart';
import '../capture/phone_capture_controller.dart';
import '../design/tokens.dart';
import '../design/widgets.dart';

/// Android on-device capture: proxy-only VPN, local HTTP proxy, user CA.
class CaptureScreen extends StatelessWidget {
  const CaptureScreen({super.key, required this.capture});

  final PhoneCaptureController capture;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: capture,
      builder: (context, _) {
        final c = HtkTheme.of(context).c;
        final (label, color) = _status(capture, c);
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
                        'Capture phone traffic',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                    ),
                    HtkBadge(text: label, color: color, filled: true),
                  ],
                ),
              ),
              if (capture.lastError != null)
                HtkBanner(
                  message: capture.lastError!,
                  color: c.danger,
                  icon: Icons.error_outline_rounded,
                )
              else if (capture.notice != null)
                HtkBanner(
                  message: capture.notice!,
                  color: c.info,
                  icon: Icons.info_outline_rounded,
                ),
              Expanded(
                child: SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(
                    HtkSpace.x4,
                    HtkSpace.x2,
                    HtkSpace.x4,
                    HtkSpace.x6,
                  ),
                  child: _body(context, c),
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  Future<void> _showManualCaHelp(BuildContext context) async {
    final c = HtkTheme.of(context).c;
    await showDialog<void>(
      context: context,
      builder: (dialogContext) {
        return Dialog(
          backgroundColor: c.overlay,
          insetPadding: const EdgeInsets.all(HtkSpace.x5),
          shape: RoundedRectangleBorder(
            borderRadius: const BorderRadius.all(HtkRadius.panel),
            side: BorderSide(color: c.hairline),
          ),
          child: Padding(
            padding: const EdgeInsets.all(HtkSpace.x5),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Install the CA on Android 11+',
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x3),
                Text(
                  'Android does not let apps open the CA installer directly. '
                  'The certificate is saved to Downloads; finish the install '
                  'in Settings:',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                Text(
                  '1. Security & privacy → More security & privacy\n'
                  '2. Encryption & credentials → Install a certificate\n'
                  '3. CA certificate → Install anyway\n'
                  '4. Pick ${capture.caFileName ?? 'the htk-ca file'} from '
                  'Downloads',
                  style: HtkType.body.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x2),
                Text(
                  'Menu names vary by OEM. Android stores it as a user CA, '
                  'and it stays trusted until you remove it.',
                  style: HtkType.body.copyWith(color: c.textTertiary),
                ),
                const SizedBox(height: HtkSpace.x5),
                Align(
                  alignment: Alignment.centerRight,
                  child: HtkButton(
                    label: 'Got it',
                    variant: HtkButtonVariant.ghost,
                    onPressed: () => Navigator.of(dialogContext).pop(),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _body(BuildContext context, HtkPalette c) {
    if (capture.isChecking) {
      return const Padding(
        padding: EdgeInsets.only(top: HtkSpace.x7),
        child: HtkLoading(label: 'Checking Android capture support'),
      );
    }
    if (!capture.isAndroid) {
      return HtkEmptyState(
        icon: Icons.phone_iphone_rounded,
        title: 'Android only for now',
        message:
            'On-device capture uses Android VpnService and a user-installed '
            'CA certificate. iOS needs a Network Extension, which is not part '
            'of this build. Remote capture and the live session view keep '
            'working on iOS.',
      );
    }
    if (!capture.isSupported) {
      return HtkEmptyState(
        icon: Icons.vpn_key_off_rounded,
        title: 'Capture is unavailable',
        message:
            capture.notice ??
            'On-device capture needs Android 10 (API 29) or newer.',
      );
    }

    final c = HtkTheme.of(context).c;
    final connected = capture.desktopConnected;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        HtkPanel(
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x4),
          child: Column(
            children: [
              HtkKvRow(
                label: 'Desktop',
                value: connected ? 'Connected' : 'Offline',
                valueColor: connected ? c.signal : c.danger,
              ),
              HtkDivider(),
              HtkKvRow(
                label: 'VPN',
                value: _vpnLabel(capture),
                valueColor: capture.vpnActive ? c.signal : c.textSecondary,
              ),
              HtkDivider(),
              HtkKvRow(
                label: 'Local proxy',
                value: capture.proxyRunning
                    ? 'Running on ${capture.proxyAddress}'
                    : 'Stopped',
                mono: true,
                valueColor: capture.proxyRunning ? c.signal : c.textSecondary,
              ),
              HtkDivider(),
              HtkKvRow(
                label: 'Tunnels',
                value: '${capture.activeTunnels} active',
              ),
            ],
          ),
        ),
        const SizedBox(height: HtkSpace.x4),
        if (!connected && !capture.isActive)
          Padding(
            padding: const EdgeInsets.only(bottom: HtkSpace.x2),
            child: Text(
              'Pair with the desktop and keep its remote access running before '
              'enabling phone capture.',
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          ),
        if (capture.isActive)
          HtkButton(
            label: 'Disable phone capture',
            icon: Icons.vpn_key_off_rounded,
            variant: HtkButtonVariant.danger,
            busy: capture.isBusy,
            expand: true,
            onPressed: capture.isBusy ? null : capture.disable,
          )
        else
          HtkButton(
            label: 'Enable phone capture',
            icon: Icons.vpn_key_rounded,
            variant: HtkButtonVariant.primary,
            busy: capture.phase == CapturePhase.starting,
            expand: true,
            onPressed: capture.canEnable ? capture.enable : null,
          ),
        if (capture.isActive && capture.caState != CaptureCaState.installed)
          Padding(
            padding: const EdgeInsets.only(top: HtkSpace.x3),
            child: Text(
              'HTTPS cannot be read yet: this phone does not trust the desktop '
              'certificate. Install it below.',
              style: HtkType.body.copyWith(color: c.warn),
            ),
          ),
        const HtkSectionHeader(title: 'Certificate'),
        HtkPanel(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                capture.manualCaInstall
                    ? 'Android 11+ only installs CA certificates from Settings. '
                          'Save the desktop CA below, install it from Downloads '
                          'as a user CA, then reload HTTPS pages.'
                    : 'Android must trust the desktop CA to decrypt HTTPS. Fetch '
                          'it from the paired desktop, then confirm the Android '
                          'installer.',
                style: HtkType.body.copyWith(color: c.textSecondary),
              ),
              const SizedBox(height: HtkSpace.x2),
              Text(
                'HTTPS pages show a certificate warning until this CA is '
                'trusted.',
                style: HtkType.body.copyWith(color: c.textTertiary),
              ),
              const SizedBox(height: HtkSpace.x3),
              _caStatus(c),
              if (capture.caFingerprint != null) ...[
                const SizedBox(height: HtkSpace.x2),
                SelectableText(
                  capture.caFingerprint!,
                  style: HtkType.dataStyle.copyWith(
                    color: c.textTertiary,
                    fontSize: 11,
                  ),
                ),
              ],
              const SizedBox(height: HtkSpace.x3),
              HtkButton(
                label: switch (capture.caState) {
                  CaptureCaState.promptOpened ||
                  CaptureCaState.installed => 'Install again',
                  CaptureCaState.manualInstall =>
                    'Save CA & open Settings again',
                  _ =>
                    capture.manualCaInstall
                        ? 'Save CA certificate'
                        : 'Install CA certificate',
                },
                icon: Icons.verified_user_outlined,
                busy: capture.caState == CaptureCaState.fetching,
                expand: true,
                onPressed:
                    connected && capture.caState != CaptureCaState.fetching
                    ? capture.installCaCertificate
                    : null,
              ),
              if (capture.manualCaInstall) ...[
                const SizedBox(height: HtkSpace.x2),
                HtkButton(
                  label: 'Android 11+ install steps',
                  icon: Icons.help_outline_rounded,
                  variant: HtkButtonVariant.ghost,
                  expand: true,
                  onPressed: () => _showManualCaHelp(context),
                ),
                if (capture.caState == CaptureCaState.manualInstall) ...[
                  const SizedBox(height: HtkSpace.x2),
                  HtkButton(
                    label: 'Open Settings again',
                    icon: Icons.settings_rounded,
                    expand: true,
                    onPressed: capture.openCaSettings,
                  ),
                ],
              ],
            ],
          ),
        ),
        const HtkSectionHeader(title: 'How capture works'),
        HtkPanel(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _step(
                c,
                '1',
                'Pair and connect',
                'Enable remote access on the desktop and pair this phone. '
                    'Phone capture tunnels over that authenticated TLS '
                    'connection; it does not need the desktop on the same LAN '
                    'beyond that link.',
              ),
              const SizedBox(height: HtkSpace.x3),
              _step(
                c,
                '2',
                'Install the CA',
                capture.manualCaInstall
                    ? 'Android 11+ requires CA certificates to be installed '
                          'from Settings. Save the CA, then choose Encryption & '
                          'credentials → Install a certificate → CA certificate '
                          'and pick the saved file. Android shows a warning '
                          'because user CAs can inspect traffic — that is '
                          'exactly what this feature does.'
                    : 'The desktop CA is installed as an Android user CA. '
                          'Android shows a warning because user CAs can be used '
                          'to inspect traffic — that is exactly what this '
                          'feature does.',
              ),
              const SizedBox(height: HtkSpace.x3),
              _step(
                c,
                '3',
                'Enable capture',
                'The app starts a proxy on 127.0.0.1, then asks Android for a '
                    'proxy-only VPN. No tun reader or routes are used, so all '
                    'traffic still flows over the phone\'s normal network.',
              ),
              const SizedBox(height: HtkSpace.x3),
              _step(
                c,
                '4',
                'Open an app',
                'HTTP proxy requests and CONNECT tunnels are relayed raw to '
                    'the desktop proxy through one gRPC stream per client '
                    'socket. Captured exchanges appear in Sessions.',
              ),
              const SizedBox(height: HtkSpace.x3),
              _step(
                c,
                '5',
                'Clean up',
                'Disable capture when done. Removing the user CA later is '
                    'recommended; capture stops automatically if the desktop '
                    'connection closes.',
              ),
            ],
          ),
        ),
        const HtkSectionHeader(title: 'Limits'),
        HtkPanel(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _bullet(
                c,
                Icons.push_pin_outlined,
                'Most apps are not decrypted',
                'Android apps ignore user certificates unless their developer '
                    'allows them. Browsers such as Chrome and your own debug '
                    'builds can be read. Other apps keep working, and their '
                    'connections are listed without contents.',
              ),
              const SizedBox(height: HtkSpace.x3),
              _bullet(
                c,
                Icons.lan_outlined,
                'Proxy-aware traffic only',
                'A proxy-only VPN covers apps that honour the system HTTP '
                    'proxy. Raw sockets, QUIC/HTTP/3 and apps with their own '
                    'networking stack may bypass it.',
              ),
              const SizedBox(height: HtkSpace.x3),
              _bullet(
                c,
                Icons.phonelink_lock_rounded,
                'Tunnels are authenticated',
                'Each tunnel uses the paired device token over pinned TLS. '
                    'Payload bytes are never logged; tokens stay in secure '
                    'storage.',
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _caStatus(HtkPalette c) {
    final (text, color) = switch (capture.caState) {
      CaptureCaState.unknown => (
        'Not installed on this phone yet.',
        c.textTertiary,
      ),
      CaptureCaState.installed => (
        'Installed. Android trusts this desktop CA.',
        c.signal,
      ),
      CaptureCaState.fetching => ('Fetching the desktop CA…', c.info),
      CaptureCaState.promptOpened => (
        'Installer opened. Confirm it in Android Settings if it is not '
            'already trusted.',
        c.signal,
      ),
      CaptureCaState.manualInstall => (
        'Saved to Downloads. Finish installing it from Settings, then reload '
            'the page.',
        c.signal,
      ),
      CaptureCaState.error => (
        capture.lastError ?? 'Could not install the CA.',
        c.danger,
      ),
    };
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(Icons.workspace_premium_outlined, size: 16, color: color),
        const SizedBox(width: HtkSpace.x2),
        Expanded(
          child: Text(text, style: HtkType.body.copyWith(color: color)),
        ),
      ],
    );
  }

  Widget _step(HtkPalette c, String number, String title, String body) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Container(
          width: 22,
          height: 22,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: c.signalDim,
            borderRadius: const BorderRadius.all(HtkRadius.pill),
          ),
          child: Text(number, style: HtkType.numeric.copyWith(color: c.signal)),
        ),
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

  String _vpnLabel(PhoneCaptureController capture) {
    return switch (capture.vpnState) {
      VpnRuntimeState.active => 'Active (proxy-only)',
      VpnRuntimeState.starting => 'Starting…',
      VpnRuntimeState.error => 'Error',
      VpnRuntimeState.unsupported => 'Unsupported',
      VpnRuntimeState.disabled =>
        capture.isActive ? 'Waiting for Android…' : 'Off',
    };
  }

  (String, Color) _status(PhoneCaptureController capture, HtkPalette c) {
    return switch (capture.phase) {
      CapturePhase.probing => ('CHECKING', c.info),
      CapturePhase.unsupported => ('UNAVAILABLE', c.textTertiary),
      CapturePhase.idle => ('OFF', c.textTertiary),
      CapturePhase.starting => ('STARTING', c.info),
      CapturePhase.active => ('CAPTURING', c.signal),
      CapturePhase.stopping => ('STOPPING', c.warn),
      CapturePhase.error => ('ERROR', c.danger),
    };
  }
}
