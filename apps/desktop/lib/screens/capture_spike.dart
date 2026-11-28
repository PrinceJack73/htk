/// Phase 0 design spike: capture list + inspector.
///
/// This screen exists to prove the visual language in
/// `docs/design/ui-direction.md`. It uses no Material widgets and no
/// platform-default chrome.
library;

import 'package:flutter/widgets.dart';

import '../data/capture_sample.dart';
import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';

class CaptureSpikeScreen extends StatelessWidget {
  const CaptureSpikeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ColoredBox(
      color: c.canvas,
      child: Column(
        children: [
          const _CommandBar(),
          const Hairline(),
          const Expanded(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _Rail(),
                Hairline(axis: Axis.vertical),
                Expanded(flex: 61, child: _CaptureList()),
                Hairline(axis: Axis.vertical),
                Expanded(flex: 39, child: _Inspector()),
              ],
            ),
          ),
          const Hairline(),
          const _StatusBar(),
        ],
      ),
    );
  }
}

class _CommandBar extends StatelessWidget {
  const _CommandBar();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: HtkSize.commandBar,
      color: c.surface,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.logo, size: 19, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text('HTK', style: HtkType.bodyMedium.copyWith(color: c.textPrimary, letterSpacing: 0.6)),
          const SizedBox(width: HtkSpace.x3),
          SizedBox(height: 16, child: Hairline(axis: Axis.vertical)),
          const SizedBox(width: HtkSpace.x3),
          Expanded(
            child: Container(
              height: HtkSize.hitTarget,
              constraints: const BoxConstraints(maxWidth: 420),
              padding: const EdgeInsets.symmetric(horizontal: 9),
              decoration: BoxDecoration(
                color: c.canvas,
                borderRadius: const BorderRadius.all(HtkRadius.control),
                border: Border.all(color: c.hairline),
              ),
              child: Row(
                children: [
                  HtkGlyph(HtkIcon.search, size: 14, color: c.textTertiary),
                  const SizedBox(width: 7),
                  Expanded(
                    child: Text(
                      'Search hosts, paths, headers…',
                      style: HtkType.body.copyWith(color: c.textTertiary),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const KeyHint('⌘K'),
                ],
              ),
            ),
          ),
          const Spacer(),
          const _RecordingButton(),
          const SizedBox(width: HtkSpace.x2),
          const HtkButton(
            label: 'iPhone 15',
            icon: HtkIcon.device,
            kind: HtkButtonKind.outline,
          ),
          const SizedBox(width: HtkSpace.x2),
          const RailButton(icon: HtkIcon.settings),
        ],
      ),
    );
  }
}

class _RecordingButton extends StatelessWidget {
  const _RecordingButton();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: HtkSize.hitTarget,
      padding: const EdgeInsets.symmetric(horizontal: 10),
      decoration: BoxDecoration(
        color: c.signalDim,
        borderRadius: const BorderRadius.all(HtkRadius.control),
        border: Border.all(color: c.signal.withValues(alpha: 0.35)),
      ),
      child: Row(
        children: [
          const StatusDot(color: Color(0xFFC8F751)),
          const SizedBox(width: 7),
          Text('Recording', style: HtkType.bodyMedium.copyWith(color: c.signal)),
          const SizedBox(width: 6),
          Text('1,284', style: HtkType.numeric.copyWith(color: c.signal.withValues(alpha: 0.7))),
        ],
      ),
    );
  }
}

class _Rail extends StatelessWidget {
  const _Rail();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      width: HtkSize.rail,
      color: c.surface,
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      child: Column(
        children: const [
          RailButton(icon: HtkIcon.globe, selected: true),
          RailButton(icon: HtkIcon.rules),
          RailButton(icon: HtkIcon.certificate),
          Spacer(),
          RailButton(icon: HtkIcon.device),
          RailButton(icon: HtkIcon.settings),
        ],
      ),
    );
  }
}

class _CaptureList extends StatelessWidget {
  const _CaptureList();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Column(
      children: [
        Container(
          height: 28,
          padding: const EdgeInsets.only(left: HtkSpace.x3, right: HtkSpace.x3),
          decoration: BoxDecoration(
            color: c.surface,
            border: Border(bottom: BorderSide(color: c.hairline)),
          ),
          child: Row(
            children: const [
              SizedBox(width: 94, child: HtkLabel('Time')),
              SizedBox(width: 58, child: HtkLabel('Method')),
              SizedBox(width: 54, child: HtkLabel('Status')),
              Expanded(child: HtkLabel('Host / Path')),
              SizedBox(width: 64, child: Align(alignment: Alignment.centerRight, child: HtkLabel('Size'))),
              SizedBox(width: 70, child: Align(alignment: Alignment.centerRight, child: HtkLabel('Duration'))),
            ],
          ),
        ),
        Expanded(
          child: ListView.builder(
            padding: EdgeInsets.zero,
            itemCount: sampleCapture.length,
            itemBuilder: (context, index) =>
                _CaptureRow(exchange: sampleCapture[index], selected: index == 0),
          ),
        ),
      ],
    );
  }
}

class _CaptureRow extends StatelessWidget {
  const _CaptureRow({required this.exchange, required this.selected});

  final CapturedExchange exchange;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: HtkSize.row,
      decoration: BoxDecoration(
        color: selected ? c.raised : c.canvas,
        border: Border(bottom: BorderSide(color: c.hairline.withValues(alpha: 0.55))),
      ),
      child: Row(
        children: [
          Container(width: 2, color: selected ? c.signal : const Color(0x00000000)),
          const SizedBox(width: HtkSpace.x3 - 2),
          SizedBox(
            width: 94,
            child: Text(
              exchange.time,
              maxLines: 1,
              softWrap: false,
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ),
          SizedBox(width: 58, child: MethodPill(exchange.method)),
          SizedBox(width: 54, child: StatusCode(exchange.status)),
          Expanded(
            child: Text.rich(
              TextSpan(
                children: [
                  TextSpan(
                    text: exchange.host,
                    style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                  ),
                  TextSpan(
                    text: exchange.path,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ],
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          SizedBox(
            width: 64,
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
            width: 70,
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

class _Inspector extends StatelessWidget {
  const _Inspector();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final ex = selectedExchange;
    return Container(
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(HtkSpace.x3, HtkSpace.x3, HtkSpace.x3, HtkSpace.x2),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    MethodPill(ex.method),
                    const SizedBox(width: HtkSpace.x2),
                    Expanded(
                      child: Text(
                        '${ex.host}${ex.path}',
                        style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    StatusCode(ex.status),
                  ],
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Text('HTTP/2', style: HtkType.numeric.copyWith(color: c.textTertiary)),
                    const SizedBox(width: HtkSpace.x2),
                    Container(width: 3, height: 3, decoration: BoxDecoration(color: c.textTertiary, shape: BoxShape.circle)),
                    const SizedBox(width: HtkSpace.x2),
                    Text('${ex.durationMs} ms', style: HtkType.numeric.copyWith(color: c.textTertiary)),
                    const SizedBox(width: HtkSpace.x2),
                    Container(width: 3, height: 3, decoration: BoxDecoration(color: c.textTertiary, shape: BoxShape.circle)),
                    const SizedBox(width: HtkSpace.x2),
                    Text(ex.size, style: HtkType.numeric.copyWith(color: c.textTertiary)),
                  ],
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            child: Row(
              children: const [
                HtkTab(label: 'Overview', selected: false),
                SizedBox(width: HtkSpace.x4),
                HtkTab(label: 'Headers', selected: false, count: 5),
                SizedBox(width: HtkSpace.x4),
                HtkTab(label: 'Body', selected: true),
                SizedBox(width: HtkSpace.x4),
                HtkTab(label: 'Timing', selected: false),
              ],
            ),
          ),
          const Hairline(),
          Padding(
            padding: const EdgeInsets.fromLTRB(HtkSpace.x3, HtkSpace.x2, HtkSpace.x2, HtkSpace.x2),
            child: Row(
              children: [
                Text('Response body', style: HtkType.bodyMedium.copyWith(color: c.textPrimary)),
                const SizedBox(width: HtkSpace.x2),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
                  decoration: BoxDecoration(
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.pill),
                  ),
                  child: Text('JSON', style: HtkType.pill.copyWith(color: c.textTertiary)),
                ),
                const Spacer(),
                const HtkButton(label: 'Copy', icon: HtkIcon.copy),
                const SizedBox(width: HtkSpace.x1),
                const HtkButton(label: 'Pretty', kind: HtkButtonKind.outline),
              ],
            ),
          ),
          Expanded(
            child: Container(
              margin: const EdgeInsets.fromLTRB(HtkSpace.x3, 0, HtkSpace.x3, HtkSpace.x2),
              decoration: BoxDecoration(
                color: c.canvas,
                borderRadius: const BorderRadius.all(HtkRadius.panel),
                border: Border.all(color: c.hairline),
              ),
              child: const ClipRRect(
                borderRadius: BorderRadius.all(HtkRadius.panel),
                child: _JsonBody(),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(HtkSpace.x3, 0, HtkSpace.x3, HtkSpace.x3),
            child: Row(
              children: [
                Text('4.2 kB', style: HtkType.numeric.copyWith(color: c.textTertiary)),
                const SizedBox(width: HtkSpace.x2),
                Text('gzip', style: HtkType.numeric.copyWith(color: c.textTertiary)),
                const SizedBox(width: HtkSpace.x2),
                Text('utf-8', style: HtkType.numeric.copyWith(color: c.textTertiary)),
                const Spacer(),
                Text('193 ms total', style: HtkType.numeric.copyWith(color: c.textTertiary)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

const _bodyLines = <String>[
  '{',
  '  "data": {',
  '    "viewer": {',
  '      "id": "u_91f2",',
  '      "name": "Zari",',
  '      "timezone": "Europe/London",',
  '      "teams": [',
  '        {',
  '          "id": "t_01",',
  '          "key": "ENG",',
  '          "issueCount": 142,',
  '          "active": true',
  '        }',
  '      ]',
  '    }',
  '  },',
  '  "extensions": {',
  '    "cached": false,',
  '    "latencyMs": 41',
  '  }',
  '}',
];

class _JsonBody extends StatelessWidget {
  const _JsonBody();

  @override
  Widget build(BuildContext context) {
    return ListView.builder(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      itemCount: _bodyLines.length,
      itemBuilder: (context, index) => _JsonLine(number: index + 1, text: _bodyLines[index]),
    );
  }
}

class _JsonLine extends StatelessWidget {
  const _JsonLine({required this.number, required this.text});

  final int number;
  final String text;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2, vertical: 1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 26,
            child: Text(
              '$number',
              textAlign: TextAlign.right,
              style: HtkType.numeric.copyWith(color: c.textTertiary.withValues(alpha: 0.6)),
            ),
          ),
          const SizedBox(width: HtkSpace.x3),
          Expanded(
            child: Text.rich(
              TextSpan(children: _highlight(text, c)),
              style: HtkType.dataStyle.copyWith(color: c.textPrimary, height: 1.45),
            ),
          ),
        ],
      ),
    );
  }

  static List<TextSpan> _highlight(String line, HtkPalette c) {
    final spans = <TextSpan>[];
    final pattern = RegExp(r'("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?)|(true|false|null)');
    var cursor = 0;
    for (final match in pattern.allMatches(line)) {
      if (match.start > cursor) {
        spans.add(TextSpan(text: line.substring(cursor, match.start)));
      }
      final isKey = match.group(2) != null;
      final color = isKey
          ? c.info
          : match.group(4) != null
              ? c.patch
              : match.group(3) != null
                  ? c.warn
                  : c.textPrimary;
      spans.add(TextSpan(text: match.group(0), style: TextStyle(color: color)));
      cursor = match.end;
    }
    if (cursor < line.length) {
      spans.add(TextSpan(text: line.substring(cursor)));
    }
    return spans;
  }
}

class _StatusBar extends StatelessWidget {
  const _StatusBar();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: HtkSize.statusBar,
      color: c.surface,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          const StatusDot(color: Color(0xFFC8F751)),
          const SizedBox(width: 6),
          Text('Capturing on 127.0.0.1:8081', style: HtkType.numeric.copyWith(color: c.textSecondary)),
          const SizedBox(width: HtkSpace.x3),
          SizedBox(height: 10, child: Hairline(axis: Axis.vertical)),
          const SizedBox(width: HtkSpace.x3),
          Text('3 rules active', style: HtkType.numeric.copyWith(color: c.textTertiary)),
          const Spacer(),
          Text('1,284 requests', style: HtkType.numeric.copyWith(color: c.textTertiary)),
          const SizedBox(width: HtkSpace.x3),
          Text('84.2 MB', style: HtkType.numeric.copyWith(color: c.textTertiary)),
          const SizedBox(width: HtkSpace.x3),
          Text('CPU 4%', style: HtkType.numeric.copyWith(color: c.textTertiary)),
        ],
      ),
    );
  }
}
