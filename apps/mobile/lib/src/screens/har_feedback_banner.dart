import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';
import '../design/widgets.dart';
import '../state/companion_controller.dart';

/// Progress/success/error strip for HAR export and sharing.
class HarFeedbackBanner extends StatelessWidget {
  const HarFeedbackBanner({super.key, required this.controller});

  final CompanionController controller;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    if (controller.isExportingHar) {
      return HtkBanner(
        message: controller.harProgressLabel ?? 'Building HAR export…',
        color: c.info,
        spinner: true,
      );
    }
    final error = controller.harError;
    if (error != null) {
      return HtkBanner(
        message: error,
        color: c.danger,
        icon: Icons.error_outline_rounded,
        action: HtkIconButton(
          icon: Icons.close_rounded,
          label: 'Dismiss export error',
          color: c.danger,
          onPressed: controller.clearHarFeedback,
        ),
      );
    }
    final notice = controller.harNotice;
    if (notice != null) {
      return HtkBanner(
        message: notice,
        color: c.signal,
        icon: Icons.ios_share_rounded,
        action: HtkIconButton(
          icon: Icons.close_rounded,
          label: 'Dismiss export notice',
          color: c.signal,
          onPressed: controller.clearHarFeedback,
        ),
      );
    }
    return const SizedBox.shrink();
  }
}
