import 'package:flutter/widgets.dart';

import 'design/tokens.dart';
import 'src/editor/monaco_pane.dart';

/// S5 probe: load a 2 MB JSON document into Monaco and report timings.
///
/// Run with `flutter run -d macos -t lib/monaco_probe.dart`; timings are
/// printed with `debugPrint` (visible in the terminal).
void main() {
  runApp(const MonacoProbeApp());
}

class MonacoProbeApp extends StatelessWidget {
  const MonacoProbeApp({super.key});

  @override
  Widget build(BuildContext context) {
    return WidgetsApp(
      title: 'Monaco probe',
      color: const Color(0xFF0A0B0D),
      debugShowCheckedModeBanner: false,
      builder: (context, child) {
        return HtkThemeScope(
          brightness: Brightness.dark,
          child: DefaultTextStyle(
            style: HtkType.body.copyWith(color: const Color(0xFFE8EAED)),
            child: const MonacoProbe(),
          ),
        );
      },
    );
  }
}

class MonacoProbe extends StatefulWidget {
  const MonacoProbe({super.key});

  @override
  State<MonacoProbe> createState() => _MonacoProbeState();
}

class _MonacoProbeState extends State<MonacoProbe> {
  final MonacoController _controller = MonacoController();
  final String _document = _buildDocument();
  final DateTime _created = DateTime.now();
  String _status = 'loading…';

  static String _buildDocument() {
    final buffer = StringBuffer('{"items":[');
    var index = 0;
    while (buffer.length < 2 * 1024 * 1024) {
      if (index > 0) buffer.write(',');
      buffer.write('{"id":$index,"name":"item-$index","ok":true}');
      index++;
    }
    buffer.write(']}');
    return buffer.toString();
  }

  Future<void> _onReady() async {
    final readyMs = DateTime.now().difference(_created).inMilliseconds;
    final started = DateTime.now();
    final value = await _controller.getValue();
    final readMs = DateTime.now().difference(started).inMilliseconds;
    final message =
        'MONACO_READY load_ms=$readyMs read_ms=$readMs length=${value.length}';
    debugPrint(message);
    if (!mounted) return;
    setState(() => _status = message);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ColoredBox(
      color: c.canvas,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            height: 32,
            color: c.surface,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            alignment: Alignment.centerLeft,
            child: Text(
              _status,
              style: HtkType.numeric.copyWith(color: c.textSecondary),
            ),
          ),
          Expanded(
            child: MonacoPane(
              text: _document,
              language: 'json',
              controller: _controller,
              onReady: _onReady,
            ),
          ),
        ],
      ),
    );
  }
}
