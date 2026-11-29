import 'package:material_ui/material_ui.dart';

import 'tokens.dart';

/// Placeholder product mark: the signal dot in an obsidian tile.
class HtkMark extends StatelessWidget {
  const HtkMark({super.key, this.size = 40});

  final double size;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: BorderRadius.circular(size * 0.24),
        border: Border.all(color: c.borderStrong),
      ),
      child: Stack(
        alignment: Alignment.center,
        children: [
          Text(
            'H',
            style: HtkType.display.copyWith(
              color: c.textPrimary,
              fontSize: size * 0.46,
              height: 1,
            ),
          ),
          Positioned(
            right: size * 0.2,
            bottom: size * 0.2,
            child: Container(
              width: size * 0.14,
              height: size * 0.14,
              decoration: BoxDecoration(
                color: c.signal,
                shape: BoxShape.circle,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
