/// Hand-drawn icon set. 16 px grid, 1.5 px stroke, no icon font, no Material.
library;

import 'dart:math' as math;

import 'package:flutter/widgets.dart';

import 'tokens.dart';

enum HtkIcon {
  logo,
  search,
  filter,
  globe,
  rules,
  pause,
  play,
  settings,
  chevronRight,
  close,
  replay,
  copy,
  certificate,
  device,
  contrast,
  send,
  folder,
  edit,
  trash,
  download,
  info,
  plus,
  http,
  graphql,
  grpc,
  collection,
  stream,
  bidi,
}

class HtkGlyph extends StatelessWidget {
  const HtkGlyph(this.icon, {super.key, this.size = HtkSize.icon, this.color});

  final HtkIcon icon;
  final double size;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final resolved = color ?? HtkTheme.of(context).c.textSecondary;
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: _GlyphPainter(icon, resolved)),
    );
  }
}

class _GlyphPainter extends CustomPainter {
  _GlyphPainter(this.icon, this.color);

  final HtkIcon icon;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final s = size.width / 16.0;
    final p = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.5
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;

    void line(double x1, double y1, double x2, double y2) {
      canvas.drawLine(Offset(x1 * s, y1 * s), Offset(x2 * s, y2 * s), p);
    }

    void circle(double cx, double cy, double r, {bool fill = false}) {
      final paint = fill ? (Paint()..color = color) : p;
      canvas.drawCircle(Offset(cx * s, cy * s), r * s, paint);
    }

    final path = Path();
    switch (icon) {
      case HtkIcon.logo:
        path
          ..moveTo(8 * s, 1.5 * s)
          ..lineTo(14 * s, 5 * s)
          ..lineTo(14 * s, 11 * s)
          ..lineTo(8 * s, 14.5 * s)
          ..lineTo(2 * s, 11 * s)
          ..lineTo(2 * s, 5 * s)
          ..close();
        canvas.drawPath(path, p);
        canvas.drawPath(
          Path()
            ..moveTo(8 * s, 5.5 * s)
            ..lineTo(11 * s, 8 * s)
            ..lineTo(8 * s, 10.5 * s)
            ..lineTo(5 * s, 8 * s)
            ..close(),
          Paint()
            ..color = color
            ..style = PaintingStyle.fill,
        );
      case HtkIcon.search:
        circle(7, 7, 4.2);
        line(10.2, 10.2, 13.6, 13.6);
      case HtkIcon.filter:
        line(2.5, 4.5, 13.5, 4.5);
        line(5, 8, 11, 8);
        line(7, 11.5, 9, 11.5);
      case HtkIcon.globe:
        circle(8, 8, 6);
        canvas.drawOval(
          Rect.fromCenter(
            center: Offset(8 * s, 8 * s),
            width: 6 * s,
            height: 12 * s,
          ),
          p,
        );
        line(2, 8, 14, 8);
      case HtkIcon.rules:
        line(2.5, 4.5, 13.5, 4.5);
        circle(5.5, 4.5, 1.6, fill: true);
        line(2.5, 10.5, 13.5, 10.5);
        circle(10.5, 10.5, 1.6, fill: true);
      case HtkIcon.pause:
        line(6, 3.5, 6, 12.5);
        line(10, 3.5, 10, 12.5);
      case HtkIcon.play:
        path
          ..moveTo(5.5 * s, 3.5 * s)
          ..lineTo(12.5 * s, 8 * s)
          ..lineTo(5.5 * s, 12.5 * s)
          ..close();
        canvas.drawPath(path, Paint()..color = color);
      case HtkIcon.settings:
        circle(8, 8, 2.4);
        circle(8, 8, 5.6);
        for (var i = 0; i < 8; i++) {
          final a = i * math.pi / 4;
          line(
            8 + math.cos(a) * 6.4,
            8 + math.sin(a) * 6.4,
            8 + math.cos(a) * 7.4,
            8 + math.sin(a) * 7.4,
          );
        }
      case HtkIcon.chevronRight:
        line(6, 3.5, 10.5, 8);
        line(10.5, 8, 6, 12.5);
      case HtkIcon.close:
        line(4, 4, 12, 12);
        line(12, 4, 4, 12);
      case HtkIcon.replay:
        canvas.drawArc(
          Rect.fromCircle(center: Offset(8 * s, 8 * s), radius: 5.2 * s),
          -math.pi * 0.35,
          math.pi * 1.75,
          false,
          p,
        );
        line(13.2, 3.4, 13.2, 7.2);
        line(13.2, 3.4, 9.4, 3.4);
      case HtkIcon.copy:
        canvas.drawRRect(
          RRect.fromRectAndRadius(
            Rect.fromLTWH(2.5 * s, 5 * s, 8 * s, 9 * s),
            Radius.circular(1.5 * s),
          ),
          p,
        );
        path
          ..moveTo(5.5 * s, 2.5 * s)
          ..lineTo(12.5 * s, 2.5 * s)
          ..lineTo(12.5 * s, 9.5 * s);
        canvas.drawPath(path, p);
      case HtkIcon.certificate:
        path
          ..moveTo(8 * s, 1.8 * s)
          ..lineTo(13.4 * s, 3.8 * s)
          ..lineTo(13.4 * s, 8.2 * s)
          ..quadraticBezierTo(13.4 * s, 12.4 * s, 8 * s, 14.2 * s)
          ..quadraticBezierTo(2.6 * s, 12.4 * s, 2.6 * s, 8.2 * s)
          ..lineTo(2.6 * s, 3.8 * s)
          ..close();
        canvas.drawPath(path, p);
        line(5.6, 8, 7.4, 9.8);
        line(7.4, 9.8, 10.6, 6);
      case HtkIcon.device:
        canvas.drawRRect(
          RRect.fromRectAndRadius(
            Rect.fromLTWH(4.5 * s, 1.8 * s, 7 * s, 12.4 * s),
            Radius.circular(1.8 * s),
          ),
          p,
        );
        line(7, 12, 9, 12);
      case HtkIcon.download:
        line(8, 2.5, 8, 10);
        line(4.8, 7, 8, 10.2);
        line(11.2, 7, 8, 10.2);
        line(3, 13.2, 13, 13.2);
      case HtkIcon.edit:
        path
          ..moveTo(3 * s, 13 * s)
          ..lineTo(4.2 * s, 9.4 * s)
          ..lineTo(11 * s, 2.6 * s)
          ..lineTo(13.4 * s, 5 * s)
          ..lineTo(6.6 * s, 11.8 * s)
          ..close();
        canvas.drawPath(path, p);
        line(10.6, 3, 13, 5.4);
      case HtkIcon.trash:
        line(3, 4.5, 13, 4.5);
        line(6.5, 2.5, 9.5, 2.5);
        line(6.5, 2.5, 6.2, 4.5);
        line(9.5, 2.5, 9.8, 4.5);
        path
          ..moveTo(4.6 * s, 4.5 * s)
          ..lineTo(5.4 * s, 13.4 * s)
          ..lineTo(10.6 * s, 13.4 * s)
          ..lineTo(11.4 * s, 4.5 * s);
        canvas.drawPath(path, p);
        line(6.9, 7, 6.8, 11.4);
        line(9.1, 7, 9.2, 11.4);
      case HtkIcon.contrast:
        circle(8, 8, 6);
        path
          ..moveTo(8 * s, 2 * s)
          ..arcTo(
            Rect.fromCircle(center: Offset(8 * s, 8 * s), radius: 6 * s),
            -math.pi / 2,
            math.pi,
            false,
          )
          ..close();
        canvas.drawPath(
          path,
          Paint()
            ..color = color
            ..style = PaintingStyle.fill,
        );
      case HtkIcon.send:
        path
          ..moveTo(2.2 * s, 8 * s)
          ..lineTo(13.8 * s, 2.8 * s)
          ..lineTo(10.4 * s, 13.2 * s)
          ..lineTo(7.8 * s, 9.2 * s)
          ..close();
        canvas.drawPath(path, p);
        line(7.8, 9.2, 13.8, 2.8);
      case HtkIcon.folder:
        path
          ..moveTo(2.2 * s, 4 * s)
          ..lineTo(6.4 * s, 4 * s)
          ..lineTo(7.8 * s, 6 * s)
          ..lineTo(13.8 * s, 6 * s)
          ..lineTo(13.8 * s, 12.8 * s)
          ..lineTo(2.2 * s, 12.8 * s)
          ..close();
        canvas.drawPath(path, p);
      case HtkIcon.info:
        circle(8, 8, 6);
        circle(8, 4.9, 0.75, fill: true);
        line(8, 7.2, 8, 11.2);
      case HtkIcon.plus:
        line(8, 3, 8, 13);
        line(3, 8, 13, 8);
      case HtkIcon.http:
        // Request/response arrows: two opposing horizontal arrows.
        line(2.6, 5.4, 13, 5.4);
        line(10.6, 3.1, 13, 5.4);
        line(10.6, 7.7, 13, 5.4);
        line(13.4, 10.6, 3, 10.6);
        line(5.4, 8.3, 3, 10.6);
        line(5.4, 12.9, 3, 10.6);
      case HtkIcon.graphql:
        // Hexagon with an inner operation triangle.
        path
          ..moveTo(8 * s, 1.8 * s)
          ..lineTo(13.4 * s, 4.9 * s)
          ..lineTo(13.4 * s, 11.1 * s)
          ..lineTo(8 * s, 14.2 * s)
          ..lineTo(2.6 * s, 11.1 * s)
          ..lineTo(2.6 * s, 4.9 * s)
          ..close();
        canvas.drawPath(path, p);
        path
          ..moveTo(8 * s, 4.9 * s)
          ..lineTo(11.2 * s, 10.4 * s)
          ..lineTo(4.8 * s, 10.4 * s)
          ..close();
        canvas.drawPath(path, p);
      case HtkIcon.grpc:
        // Two endpoints linked by a call arrow.
        circle(3.8, 8, 1.8);
        circle(12.2, 8, 1.8);
        line(5.8, 8, 10.1, 8);
        line(8.4, 6.4, 10.1, 8);
        line(8.4, 9.6, 10.1, 8);
      case HtkIcon.collection:
        // Stacked layers.
        path
          ..moveTo(8 * s, 2.2 * s)
          ..lineTo(13.8 * s, 5.2 * s)
          ..lineTo(8 * s, 8.2 * s)
          ..lineTo(2.2 * s, 5.2 * s)
          ..close();
        canvas.drawPath(path, p);
        path
          ..moveTo(2.2 * s, 8.1 * s)
          ..lineTo(8 * s, 11.1 * s)
          ..lineTo(13.8 * s, 8.1 * s);
        canvas.drawPath(path, p);
        path
          ..moveTo(2.2 * s, 10.9 * s)
          ..lineTo(8 * s, 13.9 * s)
          ..lineTo(13.8 * s, 10.9 * s);
        canvas.drawPath(path, p);
      case HtkIcon.stream:
        // Server-streamed events.
        circle(3, 3.6, 1.15, fill: true);
        line(6.2, 3.6, 13, 3.6);
        circle(3, 8, 1.15, fill: true);
        line(6.2, 8, 13, 8);
        circle(3, 12.4, 1.15, fill: true);
        line(6.2, 12.4, 13, 12.4);
      case HtkIcon.bidi:
        // Two-way stream arrows.
        line(5.2, 13, 5.2, 3);
        line(3, 5.2, 5.2, 3);
        line(7.4, 5.2, 5.2, 3);
        line(10.8, 3, 10.8, 13);
        line(8.6, 10.8, 10.8, 13);
        line(13, 10.8, 10.8, 13);
    }
  }

  @override
  bool shouldRepaint(_GlyphPainter old) =>
      old.icon != icon || old.color != color;
}
