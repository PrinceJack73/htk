import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';

import '../design/brand.dart';
import '../design/tokens.dart';
import '../design/widgets.dart';
import '../pairing/pairing_link.dart';
import '../state/companion_controller.dart';
import 'scan_screen.dart';

class PairScreen extends StatefulWidget {
  const PairScreen({
    super.key,
    required this.controller,
    this.initialLink,
    this.scanLink = scanPairingLink,
  });

  final CompanionController controller;

  /// A `htk://pair?...` link opened from outside the app. Prefills the paste
  /// form but never submits automatically: the user still confirms.
  final String? initialLink;

  /// Opens the QR scanner. Replaced in tests, which have no camera.
  final Future<String?> Function(BuildContext context) scanLink;

  @override
  State<PairScreen> createState() => _PairScreenState();
}

class _PairScreenState extends State<PairScreen> {
  final _link = TextEditingController();
  final _host = TextEditingController();
  final _port = TextEditingController(text: '8091');
  final _pairingId = TextEditingController();
  final _code = TextEditingController();
  final _fingerprint = TextEditingController();

  int _mode = 0;
  String? _localError;
  Map<String, String> _fieldErrors = const {};
  String? _appliedLink;

  @override
  void initState() {
    super.initState();
    _applyLink(widget.initialLink);
  }

  @override
  void didUpdateWidget(covariant PairScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.initialLink != oldWidget.initialLink) {
      _applyLink(widget.initialLink);
    }
  }

  void _applyLink(String? link) {
    final value = link?.trim();
    if (value == null || value.isEmpty || value == _appliedLink) return;
    _appliedLink = value;
    _mode = 0;
    _link.text = value;
    _localError = null;
    _fieldErrors = const {};
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _link.dispose();
    _host.dispose();
    _port.dispose();
    _pairingId.dispose();
    _code.dispose();
    _fingerprint.dispose();
    super.dispose();
  }

  Future<void> _pasteLink() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    final text = data?.text?.trim();
    if (text == null || text.isEmpty || !mounted) return;
    setState(() {
      _link.text = text;
      _localError = null;
    });
  }

  /// Scanning is a deliberate action, so a valid code pairs right away.
  Future<void> _scan() async {
    FocusScope.of(context).unfocus();
    final link = await widget.scanLink(context);
    if (link == null || !mounted) return;
    setState(() {
      _mode = 0;
      _link.text = link;
    });
    await _submit();
  }

  Future<void> _submit() async {
    FocusScope.of(context).unfocus();
    setState(() {
      _localError = null;
      _fieldErrors = const {};
    });
    try {
      final target = _mode == 0
          ? PairingTarget.parseLink(_link.text)
          : PairingTarget.fromFields(
              host: _host.text,
              port: _port.text,
              pairingId: _pairingId.text,
              code: _code.text,
              fingerprint: _fingerprint.text,
            );
      await widget.controller.pair(target);
    } on PairingException catch (error) {
      if (!mounted) return;
      setState(() {
        if (error.field != null) {
          _fieldErrors = {error.field!: error.message};
        } else {
          _localError = error.message;
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final controller = widget.controller;
    final busy = controller.status == CompanionStatus.pairing;
    final message = _localError ?? controller.pairError;
    return HtkPage(
      child: SingleChildScrollView(
        padding: const EdgeInsets.only(top: HtkSpace.x5, bottom: HtkSpace.x6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                const HtkMark(size: 40),
                const SizedBox(width: HtkSpace.x3),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'HTK Companion',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      Text(
                        'REMOTE CAPTURE',
                        style: HtkType.label.copyWith(color: c.signal),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: HtkSpace.x6),
            Text(
              'Pair with desktop',
              style: HtkType.display.copyWith(color: c.textPrimary),
            ),
            const SizedBox(height: HtkSpace.x2),
            Text(
              'Scan or paste the pairing link shown on your desktop, or enter '
              'the offer manually. The connection is pinned to the desktop '
              'certificate before any code is sent.',
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
            const SizedBox(height: HtkSpace.x5),
            if (controller.status == CompanionStatus.revoked &&
                controller.pairError != null) ...[
              HtkBanner(
                message: controller.pairError!,
                color: c.danger,
                icon: Icons.link_off_rounded,
              ),
              const SizedBox(height: HtkSpace.x4),
            ],
            HtkButton(
              label: 'Scan QR code',
              icon: Icons.qr_code_scanner_rounded,
              expand: true,
              onPressed: busy ? null : _scan,
            ),
            const SizedBox(height: HtkSpace.x4),
            HtkSegmented(
              values: const ['Paste link', 'Manual'],
              selected: _mode,
              onSelected: (index) => setState(() {
                _mode = index;
                _localError = null;
                _fieldErrors = const {};
              }),
            ),
            const SizedBox(height: HtkSpace.x4),
            if (_mode == 0) ..._linkFields() else ..._manualFields(),
            if (message != null) ...[
              const SizedBox(height: HtkSpace.x4),
              _ErrorBanner(message: message),
            ],
            const SizedBox(height: HtkSpace.x5),
            HtkButton(
              label: busy ? 'Pairing…' : 'Pair with desktop',
              icon: Icons.lock_outline_rounded,
              variant: HtkButtonVariant.primary,
              expand: true,
              busy: busy,
              onPressed: busy ? null : _submit,
            ),
            const SizedBox(height: HtkSpace.x6),
            _DesktopHelp(),
          ],
        ),
      ),
    );
  }

  List<Widget> _linkFields() {
    return [
      HtkTextField(
        label: 'Pairing link',
        controller: _link,
        hint: 'htk://pair?host=…&port=…&id=…&code=…&fp=…',
        keyboardType: TextInputType.url,
        maxLines: 3,
        autocorrect: false,
        error: _fieldErrors['link'],
        helper:
            'The link contains the pairing ID, one-time code and '
            'certificate fingerprint.',
      ),
      const SizedBox(height: HtkSpace.x3),
      Row(
        children: [
          HtkButton(
            label: 'Paste from clipboard',
            icon: Icons.content_paste_rounded,
            variant: HtkButtonVariant.ghost,
            onPressed: _pasteLink,
          ),
        ],
      ),
    ];
  }

  List<Widget> _manualFields() {
    return [
      HtkTextField(
        label: 'Host',
        controller: _host,
        hint: '192.168.1.20 or mac.local',
        keyboardType: TextInputType.url,
        autocorrect: false,
        error: _fieldErrors['host'],
      ),
      const SizedBox(height: HtkSpace.x3),
      HtkTextField(
        label: 'Port',
        controller: _port,
        hint: '8091',
        keyboardType: TextInputType.number,
        error: _fieldErrors['port'],
      ),
      const SizedBox(height: HtkSpace.x3),
      HtkTextField(
        label: 'Pairing ID',
        controller: _pairingId,
        hint: 'From the desktop pairing sheet',
        keyboardType: TextInputType.text,
        autocorrect: false,
        error: _fieldErrors['id'],
      ),
      const SizedBox(height: HtkSpace.x3),
      HtkTextField(
        label: 'Pairing code',
        controller: _code,
        hint: 'One-time code',
        keyboardType: TextInputType.text,
        autocorrect: false,
        error: _fieldErrors['code'],
      ),
      const SizedBox(height: HtkSpace.x3),
      HtkTextField(
        label: 'Certificate fingerprint',
        controller: _fingerprint,
        hint: 'SHA-256, 64 hex characters',
        keyboardType: TextInputType.text,
        maxLines: 2,
        autocorrect: false,
        error: _fieldErrors['fingerprint'],
        helper:
            'Colons and uppercase are accepted. Compare it with the '
            'fingerprint on the desktop before pairing.',
      ),
    ];
  }
}

class _ErrorBanner extends StatelessWidget {
  const _ErrorBanner({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.danger.withValues(alpha: 0.1),
        border: Border.all(color: c.danger.withValues(alpha: 0.45)),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(Icons.error_outline_rounded, size: 18, color: c.danger),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              message,
              style: HtkType.body.copyWith(color: c.textPrimary),
            ),
          ),
        ],
      ),
    );
  }
}

class _DesktopHelp extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return HtkPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'ON THE DESKTOP',
            style: HtkType.label.copyWith(color: c.textTertiary),
          ),
          const SizedBox(height: HtkSpace.x3),
          _step(c, '1', 'Open Devices in the desktop app.'),
          _step(c, '2', 'Enable remote access and confirm the listen address.'),
          _step(
            c,
            '3',
            'Choose Pair a phone, then scan the QR code with this phone. '
                'The code expires quickly.',
          ),
          const SizedBox(height: HtkSpace.x2),
          Text(
            'Verify the fingerprint shown here matches the desktop before '
            'approving the device.',
            style: HtkType.label.copyWith(
              color: c.textTertiary,
              letterSpacing: 0,
            ),
          ),
        ],
      ),
    );
  }

  Widget _step(HtkPalette c, String number, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: HtkSpace.x2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 20,
            height: 20,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: c.signalDim,
              borderRadius: BorderRadius.circular(4),
            ),
            child: Text(number, style: HtkType.pill.copyWith(color: c.signal)),
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              text,
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          ),
        ],
      ),
    );
  }
}
