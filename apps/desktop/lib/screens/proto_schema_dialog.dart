import 'dart:io';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/grpc/proto_schema.dart';
import '../src/grpc/proto_schema_store.dart';

/// Push the `.proto` import dialog above the current screen.
///
/// The app deliberately avoids Material, so this uses a custom translucent
/// route rather than `showDialog`, and re-provides the active palette because
/// the root navigator sits above the theme host.
Future<void> showProtoSchemaDialog(
  BuildContext context, {
  String initialSource = '',
}) {
  final theme = HtkTheme.of(context);
  final brightness = theme.brightness;
  final palette = HtkPalettes.of(brightness);
  return Navigator.of(context, rootNavigator: true).push<void>(
    PageRouteBuilder<void>(
      opaque: false,
      barrierColor: const Color(0x00000000),
      transitionDuration: const Duration(milliseconds: 120),
      reverseTransitionDuration: const Duration(milliseconds: 90),
      pageBuilder: (routeContext, _, _) => HtkThemeScope(
        brightness: brightness,
        child: DefaultTextStyle(
          style: HtkType.body.copyWith(color: palette.textPrimary),
          child: ProtoSchemaDialog(
            initialSource: initialSource,
            onClose: () => Navigator.of(routeContext).pop(),
          ),
        ),
      ),
      transitionsBuilder: (_, animation, _, child) =>
          FadeTransition(opacity: animation, child: child),
    ),
  );
}

/// Paste a `.proto` file (or its path) and choose the root message used to
/// decode gRPC/protobuf bodies.
class ProtoSchemaDialog extends StatefulWidget {
  const ProtoSchemaDialog({
    super.key,
    required this.onClose,
    this.initialSource = '',
  });

  final String initialSource;
  final VoidCallback onClose;

  @override
  State<ProtoSchemaDialog> createState() => _ProtoSchemaDialogState();
}

class _ProtoSchemaDialogState extends State<ProtoSchemaDialog> {
  late final TextEditingController _source = TextEditingController(
    text: widget.initialSource,
  );
  ProtoSchema? _schema;
  String? _selected;
  String? _sourceName;
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _source.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final text = _source.text.trim();
    if (text.isEmpty) {
      setState(() => _error = 'Paste a .proto file or enter its path.');
      return;
    }
    if (!_looksLikeProto(text) && !_looksLikePath(text)) {
      setState(
        () => _error = 'Paste a .proto document or a path ending in .proto.',
      );
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final (source, label) = await _readSource(text);
      final schema = ProtoSchema.parse(source);
      if (!mounted) return;
      final previous = _selected;
      final selected = previous != null && schema.message(previous) != null
          ? schema.message(previous)!.fullName
          : _firstTopLevel(schema);
      setState(() {
        _schema = schema;
        _selected = selected;
        _sourceName = label;
        _busy = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _describe(error);
      });
    }
  }

  Future<(String, String)> _readSource(String text) async {
    if (_looksLikeProto(text)) {
      return (text, 'pasted .proto');
    }
    final file = File(text);
    if (!await file.exists()) {
      throw const ProtoSchemaException(
        'That path does not exist, and the input does not look like a .proto '
        'document.',
      );
    }
    return (await file.readAsString(), file.path);
  }

  static bool _looksLikeProto(String text) {
    if (RegExp(r'\bmessage\s+[A-Za-z_]').hasMatch(text)) return true;
    if (text.contains('syntax') && text.contains('=')) return true;
    return text.contains('\n');
  }

  static bool _looksLikePath(String text) {
    if (text.contains('\n')) return false;
    if (text.endsWith('.proto')) return true;
    return text.startsWith('/') ||
        text.startsWith('~') ||
        text.startsWith('./') ||
        text.startsWith('../');
  }

  static String _firstTopLevel(ProtoSchema schema) {
    for (final message in schema.userMessages) {
      if (_isTopLevel(schema, message.fullName)) return message.fullName;
    }
    return schema.userMessages.first.fullName;
  }

  static bool _isTopLevel(ProtoSchema schema, String fullName) {
    final prefix = schema.package.isEmpty ? '' : '${schema.package}.';
    final name = fullName.startsWith(prefix)
        ? fullName.substring(prefix.length)
        : fullName;
    return !name.contains('.');
  }

  static String _describe(Object error) {
    final text = error.toString();
    for (final prefix in const ['Exception: ', 'FormatException: ']) {
      if (text.startsWith(prefix)) return text.substring(prefix.length);
    }
    return text;
  }

  void _apply() {
    final schema = _schema;
    final selected = _selected;
    if (schema == null || selected == null) return;
    ProtoSchemaStore.instance.apply(
      schema,
      selected,
      sourceName: _sourceName ?? '',
      source: _source.text.trim(),
    );
    widget.onClose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 960 ? size.width - 48 : 920.0;
    final height = size.height < 820 ? size.height - 56 : 700.0;
    final schema = _schema;
    final messages = schema == null
        ? const <String>[]
        : (schema.userMessages.map((message) => message.fullName).toList()
            ..sort());
    final topLevel = schema == null
        ? const <String>[]
        : messages.where((name) => _isTopLevel(schema, name)).toList();
    final nested = schema == null
        ? const <String>[]
        : messages.where((name) => !_isTopLevel(schema, name)).toList();

    return Stack(
      key: const ValueKey('proto-schema-dialog'),
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: widget.onClose,
            child: ColoredBox(color: c.canvas.withValues(alpha: 0.78)),
          ),
        ),
        Center(
          child: SizedBox(
            width: width,
            height: height,
            child: Container(
              padding: const EdgeInsets.all(HtkSpace.x5),
              decoration: BoxDecoration(
                color: c.overlay,
                borderRadius: const BorderRadius.all(HtkRadius.panel),
                border: Border.all(color: c.hairline),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      HtkGlyph(HtkIcon.rules, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'gRPC .proto schema',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      if (schema != null)
                        Text(
                          '${schema.package.isEmpty ? 'no package' : schema.package} · '
                          '${schema.userMessages.length} messages · '
                          '${schema.userEnums.length} enums',
                          key: const ValueKey('proto-schema-summary'),
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('proto-schema-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close proto import',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Paste a .proto file or a path to one. Imported schemas are '
                    'local to this session and decode gRPC/protobuf bodies by '
                    'field name, type, enum labels and nested messages. This is '
                    'not live server reflection.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Expanded(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Expanded(
                          flex: 3,
                          child: Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: HtkSpace.x2,
                              vertical: HtkSpace.x1,
                            ),
                            decoration: BoxDecoration(
                              color: c.canvas,
                              border: Border.all(color: c.hairline),
                              borderRadius: const BorderRadius.all(
                                HtkRadius.control,
                              ),
                            ),
                            child: HtkTextField(
                              key: const ValueKey('proto-schema-source'),
                              controller: _source,
                              placeholder:
                                  'syntax = "proto3";\n\nmessage User {\n  '
                                  'string id = 1;\n}\n\nor /path/to/service.proto',
                              maxLines: 24,
                              minHeight: 360,
                              style: HtkType.dataStyle.copyWith(
                                color: c.textPrimary,
                                fontSize: 11.5,
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(width: HtkSpace.x3),
                        SizedBox(
                          width: 300,
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              Row(
                                children: [
                                  const HtkLabel('Root message'),
                                  const Spacer(),
                                  if (schema != null)
                                    Text(
                                      '${schema.userMessages.length}',
                                      style: HtkType.numeric.copyWith(
                                        color: c.textTertiary,
                                      ),
                                    ),
                                ],
                              ),
                              const SizedBox(height: HtkSpace.x1),
                              Expanded(
                                child: Container(
                                  decoration: BoxDecoration(
                                    color: c.canvas,
                                    border: Border.all(color: c.hairline),
                                    borderRadius: const BorderRadius.all(
                                      HtkRadius.control,
                                    ),
                                  ),
                                  child: schema == null
                                      ? Center(
                                          child: Padding(
                                            padding: const EdgeInsets.all(
                                              HtkSpace.x3,
                                            ),
                                            child: Text(
                                              'Load a schema to choose the '
                                              'message used for decoding.',
                                              textAlign: TextAlign.center,
                                              style: HtkType.body.copyWith(
                                                color: c.textTertiary,
                                              ),
                                            ),
                                          ),
                                        )
                                      : ListView(
                                          padding: const EdgeInsets.symmetric(
                                            vertical: HtkSpace.x1,
                                          ),
                                          children: [
                                            if (topLevel.isNotEmpty)
                                              const _SectionLabel('Top level'),
                                            for (final name in topLevel)
                                              _MessageRow(
                                                name: name,
                                                shortName: _shortName(
                                                  schema,
                                                  name,
                                                ),
                                                selected: name == _selected,
                                                onTap: () => setState(
                                                  () => _selected = name,
                                                ),
                                              ),
                                            if (nested.isNotEmpty)
                                              const _SectionLabel('Nested'),
                                            for (final name in nested)
                                              _MessageRow(
                                                name: name,
                                                shortName: _shortName(
                                                  schema,
                                                  name,
                                                ),
                                                selected: name == _selected,
                                                nested: true,
                                                onTap: () => setState(
                                                  () => _selected = name,
                                                ),
                                              ),
                                          ],
                                        ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Row(
                    children: [
                      HtkButton(
                        key: const ValueKey('proto-schema-load'),
                        label: _busy ? 'Parsing…' : 'Parse',
                        icon: HtkIcon.play,
                        onPressed: _busy ? null : _load,
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      HtkButton(
                        key: const ValueKey('proto-schema-apply'),
                        label: 'Apply',
                        icon: HtkIcon.certificate,
                        kind: HtkButtonKind.signal,
                        onPressed: _schema == null || _busy ? null : _apply,
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Expanded(
                        child: _error != null
                            ? Text(
                                _error!,
                                key: const ValueKey('proto-schema-error'),
                                style: HtkType.body.copyWith(color: c.danger),
                              )
                            : Text(
                                schema == null
                                    ? 'No schema loaded yet.'
                                    : _selected == null
                                    ? 'Choose a root message.'
                                    : 'Decode as ${_shortName(schema, _selected!)}',
                                key: const ValueKey('proto-schema-status'),
                                style: HtkType.body.copyWith(
                                  color: schema == null
                                      ? c.textTertiary
                                      : c.signal,
                                ),
                              ),
                      ),
                      HtkButton(
                        key: const ValueKey('proto-schema-cancel'),
                        label: 'Cancel',
                        onPressed: widget.onClose,
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }

  static String _shortName(ProtoSchema schema, String fullName) {
    final prefix = schema.package.isEmpty ? '' : '${schema.package}.';
    return fullName.startsWith(prefix)
        ? fullName.substring(prefix.length)
        : fullName;
  }
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel(this.label);

  final String label;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x2,
        HtkSpace.x1,
        HtkSpace.x2,
        3,
      ),
      child: Text(
        label.toUpperCase(),
        style: HtkType.label.copyWith(color: c.textTertiary),
      ),
    );
  }
}

class _MessageRow extends StatelessWidget {
  const _MessageRow({
    required this.name,
    required this.shortName,
    required this.selected,
    required this.onTap,
    this.nested = false,
  });

  final String name;
  final String shortName;
  final bool selected;
  final VoidCallback onTap;
  final bool nested;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return GestureDetector(
      key: ValueKey('proto-schema-message-$name'),
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        color: selected ? c.raised : const Color(0x00000000),
        padding: EdgeInsets.fromLTRB(
          nested ? HtkSpace.x4 : HtkSpace.x2,
          6,
          HtkSpace.x2,
          6,
        ),
        child: Row(
          children: [
            Container(
              width: 7,
              height: 7,
              decoration: BoxDecoration(
                color: selected ? c.signal : c.hairline,
                shape: BoxShape.circle,
              ),
            ),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Text(
                shortName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.dataStyle.copyWith(
                  color: selected ? c.textPrimary : c.textSecondary,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
