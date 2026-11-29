import 'package:material_ui/material_ui.dart';

import '../capture/phone_capture_controller.dart';
import '../design/tokens.dart';
import '../design/widgets.dart';
import '../model/models.dart';
import '../state/companion_controller.dart';
import 'capture_screen.dart';
import 'connection_screen.dart';
import 'live_screen.dart';
import 'sessions_screen.dart';

class HomeScreen extends StatefulWidget {
  const HomeScreen({
    super.key,
    required this.controller,
    required this.capture,
  });

  final CompanionController controller;
  final PhoneCaptureController capture;

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  int _tab = 0;

  Future<void> _openSession(SessionInfo session) async {
    final controller = widget.controller;
    await controller.selectSession(session);
    if (!mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => LiveScreen(controller: controller, session: session),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Material(
      color: c.canvas,
      child: Column(
        children: [
          Expanded(
            child: IndexedStack(
              index: _tab,
              children: [
                SessionsScreen(
                  controller: widget.controller,
                  onOpenSession: _openSession,
                ),
                CaptureScreen(capture: widget.capture),
                ConnectionScreen(controller: widget.controller),
              ],
            ),
          ),
          HtkBottomBar(
            destinations: const [
              (Icons.list_alt_rounded, 'Sessions'),
              (Icons.vpn_key_rounded, 'Capture'),
              (Icons.computer_rounded, 'Desktop'),
            ],
            selected: _tab,
            onSelected: (index) => setState(() => _tab = index),
          ),
        ],
      ),
    );
  }
}
