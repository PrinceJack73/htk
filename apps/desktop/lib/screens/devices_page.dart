/// Devices: companion pairing and remote-access control.
///
/// The daemon owns the listener, the one-time pairing offers and the paired
/// device store. This page is a thin, honest view over `PairingService`: it
/// never invents a device and never claims remote access is on when the
/// daemon says otherwise.
library;

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';
import '../src/daemon/pairing_link.dart';
import '../src/proto/htk.pb.dart';

/// Page-level state, exposed so the command palette can ask the visible page
/// to start pairing without duplicating its state.
class DevicesPage extends StatefulWidget {
  const DevicesPage({
    super.key,
    required this.client,
    required this.connected,
    this.now,
  });

  /// Null before the daemon client exists or in embedded previews.
  final CaptureClient? client;

  /// False while the daemon is unreachable; the page stays readable but every
  /// action is disabled.
  final bool connected;

  /// Injectable clock for expiry countdowns and relative times in tests.
  final DateTime Function()? now;

  @override
  State<DevicesPage> createState() => DevicesPageState();
}

class DevicesPageState extends State<DevicesPage> {
  static const Duration _copyConfirmation = Duration(milliseconds: 1500);

  final TextEditingController _listen = TextEditingController(
    text: defaultRemoteListen,
  );

  RemoteStatus? _remote;
  List<PairedDevice> _devices = const [];
  bool _loading = false;
  String? _loadError;
  bool _remoteBusy = false;
  String? _remoteError;
  String? _remoteNotice;
  bool _pendingEnabled = false;

  PairingOffer? _offer;
  PairingLink? _link;
  bool _pairingBusy = false;
  bool _pairAfterLoad = false;
  String? _pairingError;
  Timer? _countdown;
  int _secondsLeft = 0;

  String? _revokingId;
  bool _revokeBusy = false;
  String? _deviceError;
  String? _deviceNotice;
  bool _devicesLoading = false;

  Timer? _copiedTimer;
  String? _copied;

  bool get _editable => widget.connected && widget.client != null;
  bool get _expired =>
      _offer != null &&
      _offer!.expiresAtUnixMs.toInt() > 0 &&
      _secondsLeft <= 0;
  DateTime _now() => (widget.now ?? DateTime.now)();

  @override
  void initState() {
    super.initState();
    _loading = _editable;
    if (_editable) unawaited(_load());
  }

  @override
  void didUpdateWidget(DevicesPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.client != widget.client ||
        oldWidget.connected != widget.connected) {
      _stopCountdown();
      setState(() {
        _offer = null;
        _link = null;
        _pairingError = null;
        _pairAfterLoad = false;
        _remote = null;
        _devices = const [];
        _loadError = null;
        _loading = _editable;
      });
      if (_editable) unawaited(_load());
    }
  }

  @override
  void dispose() {
    _stopCountdown();
    _copiedTimer?.cancel();
    _listen.dispose();
    super.dispose();
  }

  /// Called by the command palette after it selects the Devices section.
  void requestPairing() {
    if (_pairingBusy) return;
    if (_loading) {
      _pairAfterLoad = true;
      return;
    }
    unawaited(startPairing());
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  Future<void> _load() async {
    final client = widget.client;
    if (client == null || !widget.connected) {
      if (mounted) {
        setState(() {
          _loading = false;
          _devicesLoading = false;
        });
      }
      return;
    }
    setState(() {
      _loading = true;
      _loadError = null;
    });
    try {
      final statusFuture = client.getRemoteStatus();
      final devicesFuture = client.listDevices();
      final status = await statusFuture;
      final devices = await devicesFuture;
      if (!mounted) return;
      setState(() {
        _remote = status;
        _devices = devices;
        _pendingEnabled = status.enabled;
        if (status.listen.trim().isNotEmpty) _listen.text = status.listen;
        _loading = false;
        _devicesLoading = false;
      });
      if (_pairAfterLoad) {
        _pairAfterLoad = false;
        unawaited(startPairing());
      }
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _devicesLoading = false;
        _pairAfterLoad = false;
        _loadError = 'Could not load devices: $exception';
      });
    }
  }

  Future<void> _reloadDevices() async {
    final client = widget.client;
    if (client == null || !widget.connected || _devicesLoading) return;
    setState(() {
      _devicesLoading = true;
      _deviceError = null;
      _deviceNotice = null;
    });
    try {
      final devices = await client.listDevices();
      if (!mounted) return;
      setState(() {
        _devices = devices;
        _devicesLoading = false;
        _revokingId = null;
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _devicesLoading = false;
        _deviceError = 'Could not load paired devices: $exception';
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Remote access
  // ---------------------------------------------------------------------------

  String? _listenProblem(String raw) {
    final text = raw.trim();
    if (text.isEmpty) return 'Enter an address to listen on.';
    final separator = text.lastIndexOf(':');
    if (separator <= 0 || separator == text.length - 1) {
      return 'Use host:port, for example $defaultRemoteListen.';
    }
    final port = int.tryParse(text.substring(separator + 1));
    if (port == null) return 'The port must be a number.';
    if (port < 1 || port > 65535) {
      return 'The port must be between 1 and 65535.';
    }
    return null;
  }

  Future<void> _saveRemote({bool? enabled}) async {
    final client = widget.client;
    if (client == null || !widget.connected) {
      setState(() => _remoteError = 'The daemon is offline.');
      return;
    }
    final listen = _listen.text.trim();
    final problem = _listenProblem(listen);
    if (problem != null) {
      setState(() {
        _remoteError = problem;
        _remoteNotice = null;
      });
      return;
    }
    if (_remoteBusy) return;
    final target = enabled ?? _pendingEnabled;
    setState(() {
      _remoteBusy = true;
      _remoteError = null;
      _remoteNotice = null;
    });
    try {
      final status = await client.setRemoteAccess(
        enabled: target,
        listen: listen,
      );
      if (!mounted) return;
      setState(() {
        _remote = status;
        _pendingEnabled = status.enabled;
        if (status.listen.trim().isNotEmpty) _listen.text = status.listen;
        _remoteBusy = false;
        if (status.error.trim().isNotEmpty) {
          _remoteError = status.error;
        } else {
          _remoteNotice = status.enabled
              ? 'Remote access is listening on ${status.listen}.'
              : 'Remote access is off.';
        }
        if (!status.enabled) _clearOffer();
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _remoteBusy = false;
        _remoteError = 'Could not update remote access: $exception';
      });
    }
  }

  String get _remoteListen {
    final listen = _remote?.listen.trim() ?? '';
    return listen.isEmpty ? _listen.text.trim() : listen;
  }

  List<int> get _remoteFingerprint =>
      _remote?.certificateFingerprint ?? const [];

  // ---------------------------------------------------------------------------
  // Pairing
  // ---------------------------------------------------------------------------

  Future<void> startPairing() async {
    final client = widget.client;
    if (client == null || !widget.connected) {
      setState(() {
        _pairingError = 'The daemon is offline. Start it and try again.';
      });
      return;
    }
    if (_pairingBusy) return;
    final remote = _remote;
    if (remote != null && !remote.enabled) {
      setState(() {
        _pairingError =
            'Remote access is off. Turn it on and save before pairing a '
            'phone.';
      });
      return;
    }
    setState(() {
      _pairingBusy = true;
      _pairingError = null;
    });
    try {
      final offer = await client.beginPairing();
      if (!mounted) return;
      _stopCountdown();
      setState(() {
        _offer = offer;
        _link = _linkFor(offer);
        _pairingBusy = false;
        _secondsLeft = 0;
      });
      _startCountdown();
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _pairingBusy = false;
        _pairingError = 'Could not start pairing: $exception';
      });
    }
  }

  PairingLink? _linkFor(PairingOffer offer) {
    final fingerprint = PairingLink.fingerprintHex(
      offer.hostCertificateFingerprint,
    );
    if (offer.host.trim().isEmpty ||
        offer.port <= 0 ||
        offer.pairingId.trim().isEmpty ||
        offer.code.trim().isEmpty ||
        !PairingLink.isValidFingerprint(fingerprint)) {
      return null;
    }
    return PairingLink(
      host: offer.host.trim(),
      port: offer.port,
      pairingId: offer.pairingId.trim(),
      code: offer.code.trim(),
      fingerprint: fingerprint,
    );
  }

  void _startCountdown() {
    final offer = _offer;
    if (offer == null || offer.expiresAtUnixMs.toInt() <= 0) return;
    _tickCountdown();
    if (_secondsLeft > 0) {
      _countdown = Timer.periodic(
        const Duration(seconds: 1),
        (_) => _tickCountdown(),
      );
    }
  }

  void _tickCountdown() {
    final offer = _offer;
    if (offer == null) return;
    final expires = offer.expiresAtUnixMs.toInt();
    if (expires <= 0) return;
    final remaining = expires - _now().millisecondsSinceEpoch;
    final seconds = remaining <= 0 ? 0 : (remaining / 1000).ceil();
    if (seconds <= 0) _stopCountdown();
    if (!mounted) return;
    setState(() => _secondsLeft = seconds);
  }

  void _stopCountdown() {
    _countdown?.cancel();
    _countdown = null;
  }

  void _clearOffer() {
    _stopCountdown();
    _offer = null;
    _link = null;
    _pairingError = null;
    _secondsLeft = 0;
  }

  // ---------------------------------------------------------------------------
  // Devices
  // ---------------------------------------------------------------------------

  Future<void> _revoke(PairedDevice device) async {
    final client = widget.client;
    if (client == null || !widget.connected || _revokeBusy) return;
    setState(() {
      _revokeBusy = true;
      _deviceError = null;
      _deviceNotice = null;
    });
    final label = _deviceName(device);
    try {
      await client.revokeDevice(device.id);
      if (!mounted) return;
      setState(() {
        _devices = [
          for (final candidate in _devices)
            if (candidate.id != device.id) candidate,
        ];
        _revokeBusy = false;
        _revokingId = null;
        _deviceNotice = 'Revoked $label. It must pair again to reconnect.';
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _revokeBusy = false;
        _deviceError = 'Could not revoke $label: $exception';
      });
    }
  }

  String _deviceName(PairedDevice device) {
    final name = device.name.trim();
    if (name.isNotEmpty) return name;
    final id = device.id.trim();
    return id.isEmpty ? 'this device' : id;
  }

  String _relativeTime(int unixMs) {
    if (unixMs <= 0) return 'never';
    final delta = _now().millisecondsSinceEpoch - unixMs;
    if (delta < 0) return 'just now';
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (delta < minute) return 'just now';
    if (delta < hour) return '${delta ~/ minute}m ago';
    if (delta < day) return '${delta ~/ hour}h ago';
    if (delta < 7 * day) return '${delta ~/ day}d ago';
    final date = DateTime.fromMillisecondsSinceEpoch(unixMs).toLocal();
    String two(int value) => value.toString().padLeft(2, '0');
    return 'on ${date.year}-${two(date.month)}-${two(date.day)}';
  }

  // ---------------------------------------------------------------------------
  // Clipboard
  // ---------------------------------------------------------------------------

  Future<void> _copy(String field, String text) async {
    if (text.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    _copiedTimer?.cancel();
    setState(() => _copied = field);
    _copiedTimer = Timer(_copyConfirmation, () {
      if (mounted) setState(() => _copied = null);
    });
  }

  // ---------------------------------------------------------------------------
  // Build
  // ---------------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ColoredBox(
      key: const ValueKey('devices-page'),
      color: c.canvas,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const _DevicesHeader(),
          const Hairline(),
          Expanded(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(HtkSpace.x5),
              child: Align(
                alignment: Alignment.topLeft,
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 820),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (!_editable) ...[
                        _offlineNotice(c),
                        const SizedBox(height: HtkSpace.x3),
                      ],
                      if (_loadError != null) ...[
                        _loadErrorCard(c),
                        const SizedBox(height: HtkSpace.x3),
                      ],
                      _remoteCard(c),
                      const SizedBox(height: HtkSpace.x3),
                      _pairingCard(c),
                      const SizedBox(height: HtkSpace.x3),
                      _devicesCard(c),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _offlineNotice(HtkPalette c) {
    return Container(
      key: const ValueKey('devices-offline'),
      padding: const EdgeInsets.all(HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.warn.withValues(alpha: 0.5)),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          HtkGlyph(HtkIcon.device, size: 16, color: c.warn),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              'Daemon offline. Device management needs a running daemon; '
              'start it from Capture or System setup and try again.',
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          ),
        ],
      ),
    );
  }

  Widget _loadErrorCard(HtkPalette c) {
    return _Card(
      children: [
        Row(
          key: const ValueKey('devices-load-error'),
          children: [
            HtkGlyph(HtkIcon.device, size: 16, color: c.danger),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Text(
                _loadError!,
                style: HtkType.body.copyWith(color: c.danger),
              ),
            ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              key: const ValueKey('devices-retry'),
              label: 'Retry',
              icon: HtkIcon.replay,
              kind: HtkButtonKind.outline,
              onPressed: _editable ? () => unawaited(_load()) : null,
            ),
          ],
        ),
      ],
    );
  }

  Widget _remoteCard(HtkPalette c) {
    final fingerprint = PairingLink.displayFingerprint(
      PairingLink.fingerprintHex(_remoteFingerprint),
    );
    final status = _remote;
    final statusColor = !_editable
        ? c.textTertiary
        : status == null
        ? c.textTertiary
        : status.error.trim().isNotEmpty
        ? c.danger
        : status.enabled
        ? c.signal
        : c.textTertiary;
    final statusText = !_editable
        ? 'Offline'
        : status == null
        ? 'Unknown'
        : status.error.trim().isNotEmpty
        ? 'Listener error: ${status.error}'
        : status.enabled
        ? 'Listening on $_remoteListen'
        : 'Off — phones cannot connect';
    final count = _devices.length;
    final countText = _loading
        ? 'Loading…'
        : '$count paired ${count == 1 ? 'device' : 'devices'}';

    return _Card(
      children: [
        Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Remote access',
                    style: HtkType.title.copyWith(color: c.textPrimary),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    'Let paired phones reach this daemon over TLS. Off by '
                    'default; nothing listens until you enable it.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
            const SizedBox(width: HtkSpace.x3),
            HtkToggle(
              key: const ValueKey('remote-toggle'),
              value: _pendingEnabled,
              semanticLabel: 'Remote access',
              onChanged: !_editable || _remoteBusy
                  ? null
                  : (value) => setState(() => _pendingEnabled = value),
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x3),
        const HtkLabel('Listen address'),
        const SizedBox(height: HtkSpace.x1),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Container(
                decoration: BoxDecoration(
                  color: c.canvas,
                  border: Border.all(color: c.borderStrong),
                  borderRadius: const BorderRadius.all(HtkRadius.control),
                ),
                child: HtkTextField(
                  key: const ValueKey('remote-listen'),
                  controller: _listen,
                  readOnly: !_editable,
                  placeholder: defaultRemoteListen,
                  style: HtkType.dataStyle,
                ),
              ),
            ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              key: const ValueKey('remote-save'),
              label: _remoteBusy ? 'Saving…' : 'Save',
              kind: HtkButtonKind.outline,
              onPressed: _editable && !_remoteBusy
                  ? () => unawaited(_saveRemote())
                  : null,
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        Row(
          key: const ValueKey('remote-status'),
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: StatusDot(color: statusColor),
            ),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                statusText,
                style: HtkType.numeric.copyWith(color: statusColor),
              ),
            ),
            const SizedBox(width: HtkSpace.x2),
            Text(
              countText,
              key: const ValueKey('remote-paired-count'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ],
        ),
        if (_remoteError != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            _remoteError!,
            key: const ValueKey('remote-error'),
            style: HtkType.body.copyWith(color: c.danger),
          ),
        ],
        if (_remoteNotice != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            _remoteNotice!,
            key: const ValueKey('remote-notice'),
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
        ],
        const SizedBox(height: HtkSpace.x3),
        const Hairline(),
        const SizedBox(height: HtkSpace.x3),
        const HtkLabel('TLS fingerprint'),
        const SizedBox(height: HtkSpace.x1),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Text(
                fingerprint.isEmpty ? 'Not reported' : fingerprint,
                key: const ValueKey('remote-fingerprint'),
                style: HtkType.numeric.copyWith(
                  color: fingerprint.isEmpty ? c.textTertiary : c.textSecondary,
                  height: 1.5,
                ),
              ),
            ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              key: const ValueKey('remote-copy-fingerprint'),
              label: _copied == 'remote-fp' ? 'Copied' : 'Copy',
              icon: HtkIcon.copy,
              onPressed: fingerprint.isEmpty
                  ? null
                  : () => unawaited(_copy('remote-fp', fingerprint)),
            ),
          ],
        ),
      ],
    );
  }

  Widget _pairingCard(HtkPalette c) {
    final offer = _offer;
    final remoteOff = _remote != null && !_remote!.enabled;
    return _Card(
      children: [
        Text(
          'Pair a phone',
          style: HtkType.title.copyWith(color: c.textPrimary),
        ),
        const SizedBox(height: 2),
        Text(
          'Scan the QR code with the HTK companion, or enter the host, code '
          'and fingerprint by hand. Codes are single-use and expire.',
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
        if (remoteOff) ...[
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              HtkGlyph(HtkIcon.certificate, size: 14, color: c.warn),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'Remote access is off. Enable it above before pairing.',
                  style: HtkType.body.copyWith(color: c.warn),
                ),
              ),
              HtkButton(
                key: const ValueKey('pair-enable-remote'),
                label: 'Enable',
                kind: HtkButtonKind.outline,
                onPressed: _editable && !_remoteBusy
                    ? () => unawaited(_saveRemote(enabled: true))
                    : null,
              ),
            ],
          ),
        ],
        const SizedBox(height: HtkSpace.x3),
        if (offer == null) _pairingIdle(c) else _pairingOffer(c, offer),
      ],
    );
  }

  Widget _pairingIdle(HtkPalette c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            HtkButton(
              key: const ValueKey('pair-start'),
              label: _pairingBusy ? 'Starting…' : 'Start pairing',
              icon: HtkIcon.device,
              kind: HtkButtonKind.signal,
              onPressed: _editable && !_pairingBusy
                  ? () => unawaited(startPairing())
                  : null,
            ),
            if (_pairingBusy) ...[
              const SizedBox(width: HtkSpace.x2),
              const HtkSpinner(size: 12),
            ],
          ],
        ),
        if (_pairingError != null) ...[
          const SizedBox(height: HtkSpace.x2),
          Text(
            _pairingError!,
            key: const ValueKey('pair-error'),
            style: HtkType.body.copyWith(color: c.danger),
          ),
        ],
      ],
    );
  }

  Widget _pairingOffer(HtkPalette c, PairingOffer offer) {
    final fingerprint = PairingLink.displayFingerprint(
      PairingLink.fingerprintHex(offer.hostCertificateFingerprint),
    );
    final endpoint = offer.host.trim().isEmpty
        ? 'Host not reported'
        : PairingLink.formatHostPort(offer.host.trim(), offer.port);
    final expiry = offer.expiresAtUnixMs.toInt() <= 0
        ? 'No expiry reported'
        : _expired
        ? 'Expired — refresh for a new code'
        : 'Expires in ${_formatCountdown(_secondsLeft)}';
    final expiryColor = _expired
        ? c.danger
        : _secondsLeft > 0 && _secondsLeft <= 60
        ? c.warn
        : c.textSecondary;
    final link = _link;

    final qr = Container(
      key: const ValueKey('pairing-qr'),
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: const Color(0xFFFFFFFF),
        border: Border.all(color: c.borderStrong),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Opacity(
        opacity: _expired ? 0.3 : 1,
        child: link == null
            ? SizedBox(
                width: 164,
                height: 164,
                child: Center(
                  child: Text(
                    'QR unavailable',
                    style: HtkType.body.copyWith(
                      color: const Color(0xFF10131A),
                    ),
                  ),
                ),
              )
            : QrImageView(
                data: link.encode(),
                size: 164,
                padding: EdgeInsets.zero,
                backgroundColor: const Color(0xFFFFFFFF),
                semanticsLabel: 'Pairing QR code',
                errorStateBuilder: (context, error) => SizedBox(
                  width: 164,
                  height: 164,
                  child: Center(
                    child: Text(
                      'QR unavailable',
                      style: HtkType.body.copyWith(
                        color: const Color(0xFF10131A),
                      ),
                    ),
                  ),
                ),
              ),
      ),
    );

    final details = Column(
      key: const ValueKey('pairing-offer'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const HtkLabel('Pairing code'),
        Text(
          offer.code.trim().isEmpty ? '—' : offer.code,
          key: const ValueKey('pairing-code'),
          style: HtkType.display.copyWith(
            color: c.textPrimary,
            letterSpacing: 3,
          ),
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('Host'),
        Text(
          endpoint,
          key: const ValueKey('pairing-endpoint'),
          style: HtkType.dataStyle.copyWith(color: c.textSecondary),
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('TLS fingerprint'),
        Text(
          fingerprint.isEmpty ? 'Not reported' : fingerprint,
          key: const ValueKey('pairing-fingerprint'),
          style: HtkType.numeric.copyWith(color: c.textSecondary, height: 1.5),
        ),
        const SizedBox(height: HtkSpace.x2),
        Text(
          expiry,
          key: const ValueKey('pairing-expiry'),
          style: HtkType.numeric.copyWith(color: expiryColor),
        ),
        const SizedBox(height: HtkSpace.x3),
        const HtkLabel('Pairing link'),
        if (link == null)
          Text(
            'Link unavailable: the daemon did not report a complete host, '
            'port and fingerprint.',
            key: const ValueKey('pairing-link-unavailable'),
            style: HtkType.body.copyWith(color: c.danger),
          )
        else
          Text(
            link.encode(),
            key: const ValueKey('pairing-link'),
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: HtkType.dataStyle.copyWith(color: c.textTertiary),
          ),
        const SizedBox(height: HtkSpace.x3),
        Wrap(
          spacing: HtkSpace.x2,
          runSpacing: HtkSpace.x1,
          children: [
            HtkButton(
              key: const ValueKey('pair-refresh'),
              label: _pairingBusy ? 'Refreshing…' : 'Refresh code',
              icon: HtkIcon.replay,
              kind: HtkButtonKind.outline,
              onPressed: _editable && !_pairingBusy
                  ? () => unawaited(startPairing())
                  : null,
            ),
            HtkButton(
              key: const ValueKey('pairing-copy-link'),
              label: _copied == 'pair-link' ? 'Copied' : 'Copy link',
              icon: HtkIcon.copy,
              onPressed: link == null
                  ? null
                  : () => unawaited(_copy('pair-link', link.encode())),
            ),
            HtkButton(
              key: const ValueKey('pairing-copy-fingerprint'),
              label: _copied == 'pair-fp' ? 'Copied' : 'Copy fingerprint',
              icon: HtkIcon.copy,
              onPressed: fingerprint.isEmpty
                  ? null
                  : () => unawaited(_copy('pair-fp', fingerprint)),
            ),
            HtkButton(
              key: const ValueKey('pair-cancel'),
              label: 'Cancel',
              onPressed: _pairingBusy ? null : () => setState(_clearOffer),
            ),
          ],
        ),
        if (_pairingError != null) ...[
          const SizedBox(height: HtkSpace.x2),
          Text(
            _pairingError!,
            key: const ValueKey('pair-error'),
            style: HtkType.body.copyWith(color: c.danger),
          ),
        ],
      ],
    );

    return LayoutBuilder(
      builder: (context, constraints) {
        if (constraints.maxWidth < 520) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              qr,
              const SizedBox(height: HtkSpace.x3),
              details,
            ],
          );
        }
        return Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            qr,
            const SizedBox(width: HtkSpace.x4),
            Expanded(child: details),
          ],
        );
      },
    );
  }

  Widget _devicesCard(HtkPalette c) {
    final count = _devices.length;
    return _Card(
      children: [
        Row(
          children: [
            Text(
              'Paired devices',
              style: HtkType.title.copyWith(color: c.textPrimary),
            ),
            const SizedBox(width: HtkSpace.x2),
            Text(
              '$count',
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
            const Spacer(),
            if (_devicesLoading)
              const HtkSpinner(size: 12)
            else
              HtkButton(
                key: const ValueKey('devices-refresh'),
                label: 'Refresh',
                icon: HtkIcon.replay,
                onPressed: _editable ? () => unawaited(_reloadDevices()) : null,
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        if (_loading)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: HtkSpace.x3),
            child: Row(
              children: [
                const HtkSpinner(size: 12),
                const SizedBox(width: HtkSpace.x2),
                Text(
                  'Loading devices…',
                  style: HtkType.body.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          )
        else if (_loadError != null)
          Text(
            'Devices could not be loaded.',
            style: HtkType.body.copyWith(color: c.textTertiary),
          )
        else if (_devices.isEmpty)
          _devicesEmpty(c)
        else
          Column(
            key: const ValueKey('devices-list'),
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var i = 0; i < _devices.length; i++) ...[
                if (i > 0) const Hairline(),
                _deviceRow(c, _devices[i]),
              ],
            ],
          ),
        if (_deviceError != null) ...[
          const SizedBox(height: HtkSpace.x2),
          Text(
            _deviceError!,
            key: const ValueKey('device-error'),
            style: HtkType.body.copyWith(color: c.danger),
          ),
        ],
        if (_deviceNotice != null) ...[
          const SizedBox(height: HtkSpace.x2),
          Text(
            _deviceNotice!,
            key: const ValueKey('device-notice'),
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
        ],
      ],
    );
  }

  Widget _devicesEmpty(HtkPalette c) {
    return Padding(
      key: const ValueKey('devices-empty'),
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x4),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.device, size: 22, color: c.textTertiary),
          const SizedBox(width: HtkSpace.x3),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'No paired devices',
                  style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: 2),
                Text(
                  'Pair a phone above to let it stream its capture here.',
                  style: HtkType.body.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _deviceRow(HtkPalette c, PairedDevice device) {
    final name = _deviceName(device);
    final kind = device.kind.trim().isEmpty
        ? 'device'
        : device.kind.trim().toUpperCase();
    final paired = device.createdAtUnixMs.toInt() <= 0
        ? 'Paired at an unknown time'
        : 'Paired ${_relativeTime(device.createdAtUnixMs.toInt())}';
    final seen = device.lastSeenUnixMs.toInt() <= 0
        ? 'never seen'
        : 'last seen ${_relativeTime(device.lastSeenUnixMs.toInt())}';
    final confirming = _revokingId == device.id;

    return Padding(
      key: ValueKey('device-row-${device.id}'),
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: HtkGlyph(HtkIcon.device, size: 16, color: c.signal),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Wrap(
                      spacing: HtkSpace.x1,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        Text(
                          name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.bodyMedium.copyWith(
                            color: c.textPrimary,
                          ),
                        ),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 5,
                            vertical: 1,
                          ),
                          decoration: BoxDecoration(
                            border: Border.all(color: c.hairline),
                            borderRadius: const BorderRadius.all(
                              HtkRadius.pill,
                            ),
                          ),
                          child: Text(
                            kind,
                            style: HtkType.pill.copyWith(color: c.textTertiary),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '$paired · $seen',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              if (!confirming)
                HtkButton(
                  key: ValueKey('device-revoke-${device.id}'),
                  label: 'Revoke',
                  kind: HtkButtonKind.outline,
                  onPressed: _editable
                      ? () => setState(() {
                          _revokingId = device.id;
                          _deviceError = null;
                          _deviceNotice = null;
                        })
                      : null,
                ),
            ],
          ),
          if (confirming) ...[
            const SizedBox(height: HtkSpace.x2),
            Container(
              key: const ValueKey('device-revoke-confirm'),
              padding: const EdgeInsets.all(HtkSpace.x2),
              decoration: BoxDecoration(
                color: c.raised,
                border: Border.all(color: c.danger.withValues(alpha: 0.4)),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      'Revoke $name? It must pair again to reconnect.',
                      style: HtkType.body.copyWith(color: c.textSecondary),
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  HtkButton(
                    key: const ValueKey('device-revoke-cancel'),
                    label: 'Cancel',
                    onPressed: _revokeBusy
                        ? null
                        : () => setState(() => _revokingId = null),
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('device-revoke-confirm-button'),
                    label: _revokeBusy ? 'Revoking…' : 'Revoke',
                    kind: HtkButtonKind.danger,
                    onPressed: _revokeBusy
                        ? null
                        : () => unawaited(_revoke(device)),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }
}

String _formatCountdown(int seconds) {
  final safe = seconds < 0 ? 0 : seconds;
  final hours = safe ~/ 3600;
  final minutes = (safe % 3600) ~/ 60;
  final rest = safe % 60;
  String two(int value) => value.toString().padLeft(2, '0');
  if (hours > 0) return '$hours:${two(minutes)}:${two(rest)}';
  return '$minutes:${two(rest)}';
}

class _DevicesHeader extends StatelessWidget {
  const _DevicesHeader();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      color: c.surface,
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.device, size: 15, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text(
            'Devices',
            style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              'Companion pairing and remote access',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ),
        ],
      ),
    );
  }
}

class _Card extends StatelessWidget {
  const _Card({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x4),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: children,
      ),
    );
  }
}
