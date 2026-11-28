import 'package:flutter/widgets.dart';

import 'design/tokens.dart';
import 'screens/live_capture_screen.dart';

void main() {
  runApp(const HtkLiveApp());
}

/// Live app root. Same rules as `main.dart`: WidgetsApp, no Material surface.
class HtkLiveApp extends StatelessWidget {
  const HtkLiveApp({super.key});

  @override
  Widget build(BuildContext context) {
    return WidgetsApp(
      title: 'HTK Live',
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
