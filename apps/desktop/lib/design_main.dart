import 'package:flutter/widgets.dart';

import 'design/tokens.dart';
import 'screens/capture_spike.dart';

/// Static design spike, kept for the golden test and visual reference.
///
/// `lib/main.dart` is the live app; this entrypoint is only used by
/// `flutter run -t lib/design_main.dart` and the golden tests.
void main() {
  runApp(const HtkDesignApp());
}

class HtkDesignApp extends StatelessWidget {
  const HtkDesignApp({super.key});

  @override
  Widget build(BuildContext context) {
    return WidgetsApp(
      title: 'HTK Design',
      color: const Color(0xFF0A0B0D),
      debugShowCheckedModeBanner: false,
      builder: (context, child) {
        return HtkThemeScope(
          brightness: Brightness.dark,
          child: DefaultTextStyle(
            style: HtkType.body,
            child: const CaptureSpikeScreen(),
          ),
        );
      },
    );
  }
}
