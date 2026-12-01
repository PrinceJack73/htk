import 'dart:io';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/grpc/proto_schema.dart';
import '../src/grpc/proto_schema_store.dart';
import '../src/grpc/reflection.dart';

typedef GrpcReflectionFetcher = Future<GrpcReflectionResult> Function(
  String target,
  bool secure,
  Map<String, String> metadata,
);

/// Push the `.proto` import dialog above the current screen.
///
/// The app deliberately avoids Material, so this uses a custom translucent
/// route rather than `showDialog`, and re-provides the active palette because
/// the root navigator sits above the theme host.
Future<void> showProtoSchemaDialog(
  BuildContext context, {
  String initialSource = '',
  String initialTarget = '',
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
            initialTarget: initialTarget,
            onClose: () => Navigator.of(routeContext).pop(),
          ),
        ),
      ),
      transitionsBuilder: (_, animation, _, child) =>
          FadeTransition(opacity: animation, child: child),
    ),
  );
}

enum _SchemaMode { paste, reflection }

/// Load a `.proto` file (paste or path) or fetch descriptors from a server's
/// gRPC reflection service, then choose the root message used for decoding.
class ProtoSchemaDialog extends StatefulWidget {
  const ProtoSchemaDialog({
    super.key,
    required this.onClose,
    this.initialSource = '',
    this.initialTarget = '',
    this.reflectionFetcher,
  });

  final String initialSource;
  final String initialTarget;
  final VoidCallback onClose;

  /// Test seam; defaults to [GrpcReflectionClient.fetch].
  final GrpcReflectionFetcher? reflectionFetcher;

  @override
  State<ProtoSchemaDialog> createState() => _ProtoSchemaDialogState();
}

class _ProtoSchemaDialogState extends State<ProtoSchemaDialog> {
  late final TextEditingController _source = TextEditingController(
    text: widget.initialSource,
  );
  late final TextEditingController _target = TextEditingController(
    text: widget.initialTarget,
  );
  late final TextEditingController _metadata = TextEditingController();
  late _SchemaMode _mode =
      widget.initialSource.trim().isEmpty &&
          widget.initialTarget.trim().isNotEmpty
      ? _SchemaMode.reflection
      : _SchemaMode.paste;
  ProtoSchema? _schema;
  String? _selected;
  String? _sourceName;
  String? _error;
  bool _busy = false;
  bool _fetching = false;
  bool _secure = true;
  GrpcReflectionResult? _reflection;

  @override
  void dispose() {
    _source.dispose();
    _target.dispose();
    _metadata.dispose();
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

  Future<void> _fetchReflection() async {
    if (_fetching) return;
    final target = _target.text.trim();
    if (target.isEmpty) {
      setState(
        () => _error = 'Enter a gRPC target, for example localhost:50051.',
      );
      return;
    }
    final Map<String, String> metadata;
    try {
      metadata = _parseMetadata(_metadata.text);
    } on GrpcReflectionException catch (error) {
      setState(() => _error = error.message);
      return;
    }
    setState(() {
      _fetching = true;
      _error = null;
    });
    try {
      final fetch =
          widget.reflectionFetcher ??
          (target, secure, metadata) => GrpcReflectionClient.fetch(
            target: target,
            secure: secure,
            metadata: metadata,
          );
      final result = await fetch(target, _secure, metadata);
      if (!mounted) return;
      final preferred = _firstMethodInput(result);
      final selected =
          preferred != null && result.schema.message(preferred) != null
          ? result.schema.message(preferred)!.fullName
          : _firstTopLevel(result.schema);
      setState(() {
        _schema = result.schema;
        _selected = selected;
        _reflection = result;
        _sourceName = 'reflection · ${result.target}';
        _fetching = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _fetching = false;
        _error = _describe(error);
      });
    }
  }

  static String? _firstMethodInput(GrpcReflectionResult result) {
    for (final service in result.services) {
      for (final method in service.methods) {
        final message = result.schema.message(method.inputType);
        if (message != null) return message.fullName;
      }
    }
    return null;
  }

  static Map<String, String> _parseMetadata(String text) {
    final metadata = <String, String>{};
    for (final line in text.split('\n')) {
      final trimmed = line.trim();
      if (trimmed.isEmpty || trimmed.startsWith('#')) continue;
      final colon = trimmed.indexOf(':');
      if (colon <= 0) {
        throw const GrpcReflectionException(
          'Metadata lines must be "key: value".',
        );
      }
      metadata[trimmed.substring(0, colon).trim()] = trimmed
          .substring(colon + 1)
          .trim();
    }
    return metadata;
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
      if (message.parent.isEmpty) return message.fullName;
    }
    return schema.userMessages.first.fullName;
  }

  static bool _isTopLevel(ProtoSchema schema, String fullName) {
    final message = schema.message(fullName);
    if (message != null) return message.parent.isEmpty;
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
      target: _target.text.trim(),
    );
    widget.onClose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 1000 ? size.width - 48 : 980.0;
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
                        'gRPC schema',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      if (schema != null)
                        Flexible(
                          child: Text(
                            '${schema.package.isEmpty ? 'no package' : schema.package} · '
                            '${schema.userMessages.length} messages · '
                            '${schema.userEnums.length} enums'
                            '${_reflection == null ? '' : ' · ${_reflection!.services.length} services'}',
                            key: const ValueKey('proto-schema-summary'),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: HtkType.body.copyWith(color: c.textTertiary),
                          ),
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
                    'Paste a .proto file, or fetch descriptors from a server '
                    'that exposes gRPC reflection. Schemas are local to this '
                    'session and decode bodies by field name, type, enum labels '
                    'and nested messages.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Row(
                    children: [
                      HtkTab(
                        key: const ValueKey('proto-schema-tab-paste'),
                        label: 'Paste / path',
                        selected: _mode == _SchemaMode.paste,
                        onTap: () => setState(() {
                          _mode = _SchemaMode.paste;
                          _error = null;
                        }),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      HtkTab(
                        key: const ValueKey('proto-schema-tab-reflection'),
                        label: 'Server reflection',
                        selected: _mode == _SchemaMode.reflection,
                        onTap: () => setState(() {
                          _mode = _SchemaMode.reflection;
                          _error = null;
                        }),
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Expanded(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Expanded(
                          flex: 3,
                          child: Container(
                            padding: _mode == _SchemaMode.paste
                                ? const EdgeInsets.symmetric(
                                    horizontal: HtkSpace.x2,
                                    vertical: HtkSpace.x1,
                                  )
                                : EdgeInsets.zero,
                            decoration: BoxDecoration(
                              color: c.canvas,
                              border: Border.all(color: c.hairline),
                              borderRadius: const BorderRadius.all(
                                HtkRadius.control,
                              ),
                            ),
                            child: _mode == _SchemaMode.paste
                                ? HtkTextField(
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
                                  )
                                : _buildReflectionPane(c),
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
                      if (_mode == _SchemaMode.paste)
                        HtkButton(
                          key: const ValueKey('proto-schema-load'),
                          label: _busy ? 'Parsing…' : 'Parse',
                          icon: HtkIcon.play,
                          onPressed: _busy ? null : _load,
                        )
                      else
                        HtkButton(
                          key: const ValueKey('proto-schema-fetch'),
                          label: _fetching ? 'Fetching…' : 'Fetch schema',
                          icon: HtkIcon.download,
                          kind: HtkButtonKind.signal,
                          onPressed: _fetching ? null : _fetchReflection,
                        ),
                      const SizedBox(width: HtkSpace.x2),
                      HtkButton(
                        key: const ValueKey('proto-schema-apply'),
                        label: 'Apply',
                        icon: HtkIcon.certificate,
                        kind: HtkButtonKind.signal,
                        onPressed: _schema == null || _busy || _fetching
                            ? null
                            : _apply,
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

  Widget _buildReflectionPane(HtkPalette c) {
    final reflection = _reflection;
    return Padding(
      padding: const EdgeInsets.all(HtkSpace.x2),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: HtkTextField(
                  key: const ValueKey('proto-reflect-target'),
                  controller: _target,
                  placeholder: 'localhost:50051',
                  onSubmitted: (_) => _fetchReflection(),
                  style: HtkType.dataStyle.copyWith(
                    color: c.textPrimary,
                    fontSize: 11.5,
                  ),
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Text('TLS', style: HtkType.body.copyWith(color: c.textSecondary)),
              const SizedBox(width: 4),
              HtkToggle(
                key: const ValueKey('proto-reflect-tls'),
                value: _secure,
                semanticLabel: 'Use TLS for reflection',
                onChanged: (value) => setState(() => _secure = value),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          Container(
            height: 52,
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x1,
              vertical: 2,
            ),
            decoration: BoxDecoration(
              color: c.surface,
              border: Border.all(color: c.hairline),
              borderRadius: const BorderRadius.all(HtkRadius.control),
            ),
            child: HtkTextField(
              key: const ValueKey('proto-reflect-metadata'),
              controller: _metadata,
              placeholder:
                  'Optional metadata, one per line:\nauthorization: Bearer …',
              maxLines: 3,
              minHeight: 44,
              style: HtkType.dataStyle.copyWith(
                color: c.textPrimary,
                fontSize: 11,
              ),
            ),
          ),
          const SizedBox(height: HtkSpace.x2),
          Text(
            'Connects directly to the target, outside the capture proxy. '
            'Reflection must be enabled on the server.',
            style: HtkType.body.copyWith(color: c.textTertiary),
          ),
          const SizedBox(height: HtkSpace.x2),
          Expanded(
            child: reflection == null
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(HtkSpace.x3),
                      child: Text(
                        'Enter a target and fetch its schema. Services and '
                        'methods appear here; tap an input or output type to '
                        'decode as that message.',
                        textAlign: TextAlign.center,
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                    ),
                  )
                : _buildReflectionResults(c, reflection),
          ),
        ],
      ),
    );
  }

  Widget _buildReflectionResults(
    HtkPalette c,
    GrpcReflectionResult reflection,
  ) {
    return ListView(
      padding: const EdgeInsets.only(bottom: HtkSpace.x1),
      children: [
        for (final service in reflection.services) ...[
          Padding(
            padding: const EdgeInsets.fromLTRB(2, HtkSpace.x1, 2, 3),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    service.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(color: c.signal),
                  ),
                ),
                Text(
                  '${service.methods.length}',
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          for (final method in service.methods)
            _ReflectionMethodRow(
              serviceName: service.name,
              method: method,
              shortInput: _shortType(reflection.schema, method.inputType),
              shortOutput: _shortType(reflection.schema, method.outputType),
              inputSelected:
                  _selected ==
                  reflection.schema.message(method.inputType)?.fullName,
              outputSelected:
                  _selected ==
                  reflection.schema.message(method.outputType)?.fullName,
              onInput: () => _selectType(reflection.schema, method.inputType),
              onOutput: () => _selectType(reflection.schema, method.outputType),
            ),
          const SizedBox(height: HtkSpace.x2),
        ],
      ],
    );
  }

  void _selectType(ProtoSchema schema, String type) {
    final message = schema.message(type);
    if (message == null) return;
    setState(() => _selected = message.fullName);
  }

  static String _shortType(ProtoSchema schema, String fullName) {
    final short = _shortName(schema, fullName);
    final dot = short.lastIndexOf('.');
    return dot < 0 ? short : short.substring(dot + 1);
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

class _ReflectionMethodRow extends StatelessWidget {
  const _ReflectionMethodRow({
    required this.serviceName,
    required this.method,
    required this.shortInput,
    required this.shortOutput,
    required this.inputSelected,
    required this.outputSelected,
    required this.onInput,
    required this.onOutput,
  });

  final String serviceName;
  final GrpcMethodInfo method;
  final String shortInput;
  final String shortOutput;
  final bool inputSelected;
  final bool outputSelected;
  final VoidCallback onInput;
  final VoidCallback onOutput;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 3),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              method.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.dataStyle.copyWith(color: c.textSecondary),
            ),
          ),
          Text(
            method.streamingLabel,
            style: HtkType.label.copyWith(color: c.textTertiary),
          ),
          const SizedBox(width: HtkSpace.x2),
          _TypeChip(
            key: ValueKey('proto-reflect-input-$serviceName-${method.name}'),
            label: shortInput,
            selected: inputSelected,
            onTap: onInput,
          ),
          Text(' → ', style: HtkType.dataStyle.copyWith(color: c.textTertiary)),
          _TypeChip(
            key: ValueKey('proto-reflect-output-$serviceName-${method.name}'),
            label: shortOutput,
            selected: outputSelected,
            onTap: onOutput,
          ),
        ],
      ),
    );
  }
}

class _TypeChip extends StatelessWidget {
  const _TypeChip({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
        decoration: BoxDecoration(
          color: selected ? c.signal.withValues(alpha: 0.12) : c.raised,
          border: Border.all(color: selected ? c.signal : c.hairline),
          borderRadius: const BorderRadius.all(HtkRadius.pill),
        ),
        child: Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: HtkType.dataStyle.copyWith(
            color: selected ? c.signal : c.textSecondary,
            fontSize: 11,
          ),
        ),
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
