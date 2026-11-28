import 'package:flutter/widgets.dart';

import 'design/tokens.dart';
import 'screens/live_capture_screen.dart';

void main() {
  runApp(const HtkApp());
}

/// Live app root: reads traffic from the daemon.
///
/// Deliberately a [WidgetsApp] rather than `MaterialApp`: HTK2 has no Material
/// surface anywhere in the product. The static Phase 0 design lives in
/// `lib/design_main.dart` and is used only by the golden test.
class HtkApp extends StatelessWidget {
  const HtkApp({super.key});

  @override
  Widget build(BuildContext context) {
    return WidgetsApp(
      title: 'HTK',
      color: const Color(0xFF0A0B0D),
      debugShowCheckedModeBanner: false,
      builder: (context, child) {
        return HtkThemeScope(
          brightness: Brightness.dark,
          child: DefaultTextStyle(
            style: HtkType.body.copyWith(color: const Color(0xFFE8EAED)),
            child: const LiveCaptureScreen(),
          ),
        );
      },
    );
  }
}
