/// Reusable capture-list row and column header.
///
/// Shared by the Phase 0 design spike and the S4 performance fixture so both
/// measure exactly the same layout. Built only from product primitives: no
/// Material widgets, no elevation.
library;

import 'package:flutter/widgets.dart';

import '../data/capture_sample.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../design/tooltip.dart';

/// Column widths shared by [CaptureColumnHeader] and [CaptureRow].
///
/// Kept in one place so a header never drifts from the data below it.
abstract final class CaptureColumns {
  static const double time = 94;
  static const double method = 58;

  /// Breathing room between the method pill and the status code.
  static const double methodStatusGap = 8;

  static const double status = 54;
  static const double size = 64;
  static const double duration = 70;

  /// Two-pixel selected-state stripe at the leading edge of a row.
  static const double stripe = 2;
}

/// Sticky column header for a capture list. 28 px, same height as a row.
class CaptureColumnHeader extends StatelessWidget {
  const CaptureColumnHeader({super.key});

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: HtkSize.row,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: const Row(
        children: [
          SizedBox(width: CaptureColumns.time, child: HtkLabel('Time')),
          SizedBox(width: CaptureColumns.method, child: HtkLabel('Method')),
          SizedBox(width: CaptureColumns.methodStatusGap),
          SizedBox(width: CaptureColumns.status, child: HtkLabel('Status')),
          Expanded(child: HtkLabel('Host / Path')),
          SizedBox(
            width: CaptureColumns.size,
            child: Align(
              alignment: Alignment.centerRight,
              child: HtkLabel('Size'),
            ),
          ),
          SizedBox(
            width: CaptureColumns.duration,
            child: Align(
              alignment: Alignment.centerRight,
              child: HtkLabel('Duration'),
            ),
          ),
        ],
      ),
    );
  }
}

/// One captured request. Fixed 28 px height so lists can use a fixed extent.
class CaptureRow extends StatelessWidget {
  const CaptureRow({super.key, required this.exchange, this.selected = false});

  final CapturedExchange exchange;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: HtkSize.row,
      decoration: BoxDecoration(
        color: selected ? c.raised : c.canvas,
        border: Border(
          bottom: BorderSide(color: c.hairline.withValues(alpha: 0.55)),
        ),
      ),
      child: Row(
        children: [
          Container(
            width: CaptureColumns.stripe,
            color: selected ? c.signal : const Color(0x00000000),
          ),
          const SizedBox(width: HtkSpace.x3 - CaptureColumns.stripe),
          SizedBox(
            width: CaptureColumns.time,
            child: Text(
              exchange.time,
              maxLines: 1,
              softWrap: false,
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ),
          SizedBox(
            width: CaptureColumns.method,
            child: MethodPill(exchange.method),
          ),
          const SizedBox(width: CaptureColumns.methodStatusGap),
          SizedBox(
            width: CaptureColumns.status,
            child: StatusCode(exchange.status),
          ),
          Expanded(
            child: Row(
              children: [
                if (exchange.parentExchangeId.isNotEmpty) ...[
                  HtkTooltip(
                    message: 'Pushed by ${exchange.parentExchangeId}',
                    child: Container(
                      margin: const EdgeInsets.only(right: 6),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 4,
                        vertical: 1,
                      ),
                      decoration: BoxDecoration(
                        color: c.info.withValues(alpha: 0.12),
                        border: Border.all(
                          color: c.info.withValues(alpha: 0.3),
                        ),
                        borderRadius: const BorderRadius.all(HtkRadius.pill),
                      ),
                      child: Text(
                        'PUSH',
                        style: HtkType.pill.copyWith(color: c.info),
                      ),
                    ),
                  ),
                ],
                Expanded(
                  child: Text.rich(
                    TextSpan(
                      children: [
                        TextSpan(
                          text: exchange.host,
                          style: HtkType.dataStyle.copyWith(
                            color: c.textSecondary,
                          ),
                        ),
                        TextSpan(
                          text: exchange.path,
                          style: HtkType.dataStyle.copyWith(
                            color: c.textPrimary,
                          ),
                        ),
                      ],
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
            ),
          ),
          SizedBox(
            width: CaptureColumns.size,
            child: Align(
              alignment: Alignment.centerRight,
              child: Text(
                exchange.size,
                maxLines: 1,
                softWrap: false,
                style: HtkType.numeric.copyWith(color: c.textSecondary),
              ),
            ),
          ),
          SizedBox(
            width: CaptureColumns.duration,
            child: Align(
              alignment: Alignment.centerRight,
              child: Text(
                '${exchange.durationMs} ms',
                maxLines: 1,
                softWrap: false,
                style: HtkType.numeric.copyWith(
                  color: exchange.durationMs > 400 ? c.warn : c.textSecondary,
                ),
              ),
            ),
          ),
          const SizedBox(width: HtkSpace.x3),
        ],
      ),
    );
  }
}
