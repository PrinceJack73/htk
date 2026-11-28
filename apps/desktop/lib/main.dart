import 'package:flutter/widgets.dart';

import 'design/tokens.dart';
import 'screens/capture_spike.dart';

void main() {
  runApp(const HtkApp());
}

/// The app root. Deliberately a [WidgetsApp] rather than `MaterialApp`:
/// HTK2 has no Material surface anywhere in the product.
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
            style: HtkType.body,
            child: const CaptureSpikeScreen(),
          ),
        );
      },
    );
  }
}
