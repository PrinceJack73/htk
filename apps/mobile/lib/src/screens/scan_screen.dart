import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../design/tokens.dart';
import '../design/widgets.dart';
import '../pairing/pairing_link.dart';

/// Opens the camera and returns a valid `htk://pair` link, or null when the
/// user closes the scanner.
Future<String?> scanPairingLink(BuildContext context) =>
    Navigator.of(context)
        .push<String>(MaterialPageRoute(builder: (_) => const ScanScreen()));

/// The pairing link in [values], or a message explaining why none is usable.
/// Both are null when nothing readable was detected.
({String? link, String? error}) pairingLinkFromScan(Iterable<String?> values) {
  String? error;
  for (final value in values) {
    if (value == null || value.trim().isEmpty) continue;
    try {
      PairingTarget.parseLink(value);
      return (link: value.trim(), error: null);
    } on PairingException {
      error =
          'That is not an HTK pairing code. Scan the QR code shown under '
          'Devices → Pair a phone.';
    }
  }
  return (link: null, error: error);
}

class ScanScreen extends StatefulWidget {
  const ScanScreen({super.key});

  @override
  State<ScanScreen> createState() => _ScanScreenState();
}

class _ScanScreenState extends State<ScanScreen> {
  final _camera = MobileScannerController(
    formats: const [BarcodeFormat.qrCode],
  );
  String? _error;
  bool _done = false;

  @override
  void dispose() {
    _camera.dispose();
    super.dispose();
  }

  void _onDetect(BarcodeCapture capture) {
    if (_done || !mounted) return;
    final result = pairingLinkFromScan(
      capture.barcodes.map((barcode) => barcode.rawValue),
    );
    if (result.link != null) {
      _done = true;
      Navigator.of(context).pop(result.link);
    } else if (result.error != null && result.error != _error) {
      setState(() => _error = result.error);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return HtkPage(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const SizedBox(height: HtkSpace.x5),
          Text(
            'Scan pairing code',
            style: HtkType.title.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: HtkSpace.x2),
          Text(
            'On the desktop open Devices, choose Pair a phone, then point the '
            'camera at the QR code.',
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
          const SizedBox(height: HtkSpace.x4),
          Expanded(
            child: ClipRRect(
              borderRadius: const BorderRadius.all(HtkRadius.panel),
              child: MobileScanner(
                controller: _camera,
                onDetect: _onDetect,
                errorBuilder: (_, error) => _CameraError(error: error),
              ),
            ),
          ),
          if (_error != null) ...[
            const SizedBox(height: HtkSpace.x3),
            HtkBanner(
              message: _error!,
              color: c.danger,
              icon: Icons.error_outline_rounded,
            ),
          ],
          const SizedBox(height: HtkSpace.x4),
          HtkButton(
            label: 'Cancel',
            expand: true,
            onPressed: () => Navigator.of(context).pop(),
          ),
          const SizedBox(height: HtkSpace.x5),
        ],
      ),
    );
  }
}

class _CameraError extends StatelessWidget {
  const _CameraError({required this.error});

  final MobileScannerException error;

  @override
  Widget build(BuildContext context) {
    final denied = error.errorCode == MobileScannerErrorCode.permissionDenied;
    return ColoredBox(
      color: HtkTheme.of(context).c.surface,
      child: HtkEmptyState(
        icon: Icons.no_photography_outlined,
        title: denied ? 'Camera access is off' : 'Camera unavailable',
        message: denied
            ? 'Allow the camera for HTK Companion in your phone settings, or '
                  'go back and paste the pairing link instead.'
            : 'The camera could not be opened. Go back and paste the pairing '
                  'link instead.',
      ),
    );
  }
}
