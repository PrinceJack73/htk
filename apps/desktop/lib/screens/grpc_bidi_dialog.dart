import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/grpc/grpc_bidi_controller.dart';
import '../src/grpc/grpc_compression.dart';
import '../src/grpc/grpc_stream_controller.dart';
import '../src/grpc/grpc_transport.dart';
import '../src/grpc/htk_grpc_bidi_transport.dart';
import '../src/grpc/proto_schema.dart';
import '../src/grpc/proto_schema_store.dart';
import '../src/proto/htk.pb.dart' as proto;
import 'proto_schema_dialog.dart';

/// Client-streaming and bidirectional gRPC composer.
class GrpcBidiDialog extends StatefulWidget {
  const GrpcBidiDialog({
    super.key,
    required this.bidiSend,
    required this.onClose,
    this.initialUrl = '',
  });

  final Stream<proto.ApiStreamEvent> Function(
    Stream<proto.ApiStreamClientMessage> messages,
  )
  bidiSend;
  final String initialUrl;
  final VoidCallback onClose;

  @override
  State<GrpcBidiDialog> createState() => _GrpcBidiDialogState();
}

class _GrpcBidiDialogState extends State<GrpcBidiDialog> {
  final TextEditingController _url = TextEditingController();
  final TextEditingController _message = TextEditingController();
  final TextEditingController _metadata = TextEditingController();
  final TextEditingController _body = TextEditingController();
  ProtoSchema? _schema;
  String? _sourceName;
  GrpcBidiMode _mode = GrpcBidiMode.bidi;
  GrpcCompression _compression = GrpcCompression.identity;
  GrpcTransport _transport = GrpcTransport.auto;
  GrpcBidiController? _call;
  String? _error;

  @override
  void initState() {
    super.initState();
    _url.text = widget.initialUrl;
    _loadSchema(template: true);
  }

  @override
  void dispose() {
    _call?.dispose();
    _url.dispose();
    _message.dispose();
    _metadata.dispose();
    _body.dispose();
    super.dispose();
  }

  void _loadSchema({bool template = false}) {
    final store = ProtoSchemaStore.instance;
    final schema = store.schema;
    _schema = schema;
    _sourceName = store.sourceName;
    if (schema == null) {
      _message.text = '';
      if (template) _body.text = '{}';
      return;
    }
    _message.text =
        schema.message(store.message)?.fullName ??
        schema.userMessages.firstOrNull?.fullName ??
        '';
    if (template && _message.text.isNotEmpty) {
      _body.text = grpcMessageTemplate(schema, _message.text);
    }
  }

  Future<void> _chooseSchema() async {
    await showProtoSchemaDialog(
      context,
      initialSource: ProtoSchemaStore.instance.source,
      initialTarget: ProtoSchemaStore.instance.target,
    );
    if (!mounted) return;
    setState(() => _loadSchema(template: true));
  }

  void _useTemplate() {
    final schema = _schema;
    final message = _message.text.trim();
    if (schema == null || schema.message(message) == null) return;
    setState(() {
      _body.text = grpcMessageTemplate(schema, message);
      _error = null;
    });
  }

  Map<String, String> _parseMetadata() {
    final metadata = <String, String>{};
    for (final line in _metadata.text.split('\n')) {
      final trimmed = line.trim();
      if (trimmed.isEmpty || trimmed.startsWith('#')) continue;
      final colon = trimmed.indexOf(':');
      if (colon <= 0) {
        throw const GrpcBidiException('Metadata lines must be "key: value".');
      }
      metadata[trimmed.substring(0, colon).trim()] = trimmed
          .substring(colon + 1)
          .trim();
    }
    return metadata;
  }

  void _sendMessage() {
    final schema = _schema;
    final message = _message.text.trim();
    if (schema == null) {
      setState(() => _error = 'Choose or import a .proto schema first.');
      return;
    }
    if (schema.message(message) == null) {
      setState(() => _error = 'Unknown message "$message".');
      return;
    }
    try {
      var call = _call;
      if (call == null) {
        final transport = HtkGrpcBidiTransport(
          start: widget.bidiSend,
          transport: _transport,
        );
        call = GrpcBidiController(
          transport: transport,
          schema: schema,
          messageName: message,
          url: _url.text.trim(),
          metadata: _parseMetadata(),
          mode: _mode,
          compression: _compression,
        );
        final previous = _call;
        previous?.dispose();
        setState(() {
          _call = call;
          _error = null;
        });
        call.open();
      }
      call.sendJson(_body.text);
      setState(() => _error = null);
    } on GrpcBidiException catch (error) {
      setState(() => _error = error.message);
    } on Object catch (error) {
      setState(() => _error = error.toString());
    }
  }

  Future<void> _closeSend() async {
    await _call?.closeSend();
    if (mounted) setState(() {});
  }

  Future<void> _cancel() async {
    await _call?.cancel();
    if (mounted) setState(() {});
  }

  void _clear() {
    _call?.dispose();
    setState(() {
      _call = null;
      _error = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 1200 ? size.width - 24 : 1160.0;
    final height = size.height < 900 ? size.height - 32 : 820.0;
    return Stack(
      key: const ValueKey('grpc-bidi-dialog'),
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: widget.onClose,
            child: ColoredBox(color: c.canvas.withValues(alpha: 0.80)),
          ),
        ),
        Center(
          child: SizedBox(
            width: width,
            height: height,
            child: Container(
              padding: const EdgeInsets.all(HtkSpace.x3),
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
                      HtkGlyph(HtkIcon.send, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'gRPC bidi',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      _Tag(
                        label: '${_transport.label} · client / bidirectional',
                        color: c.info,
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      Text(
                        _sourceName == null || _sourceName!.isEmpty
                            ? 'no schema'
                            : _sourceName!,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: HtkType.dataStyle.copyWith(
                          color: c.textTertiary,
                        ),
                      ),
                      const Spacer(),
                      HtkButton(
                        key: const ValueKey('grpc-bidi-close'),
                        label: 'Close',
                        icon: HtkIcon.close,
                        onPressed: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Expanded(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        SizedBox(width: 430, child: _buildComposer(c)),
                        const SizedBox(width: HtkSpace.x3),
                        Expanded(child: _buildStream(c)),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildComposer(HtkPalette c) {
    final running = _call?.running ?? false;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            const HtkLabel('Mode'),
            const SizedBox(width: HtkSpace.x2),
            for (final mode in const [
              GrpcBidiMode.clientStreaming,
              GrpcBidiMode.bidi,
            ]) ...[
              HtkButton(
                key: ValueKey('grpc-bidi-mode-${mode.name}'),
                label: mode == GrpcBidiMode.clientStreaming
                    ? 'Client stream'
                    : 'Bidi',
                kind: _mode == mode
                    ? HtkButtonKind.signal
                    : HtkButtonKind.outline,
                onPressed: running ? null : () => setState(() => _mode = mode),
              ),
              if (mode != GrpcBidiMode.bidi) const SizedBox(width: HtkSpace.x1),
            ],
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        Row(
          children: [
            const HtkLabel('Schema'),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Text(
                _schema == null
                    ? 'No schema loaded'
                    : '${_schema!.userMessages.length} messages',
                key: const ValueKey('grpc-bidi-schema'),
                style: HtkType.dataStyle.copyWith(color: c.textSecondary),
              ),
            ),
            HtkButton(
              key: const ValueKey('grpc-bidi-choose-schema'),
              label: 'Choose',
              icon: HtkIcon.download,
              onPressed: running ? null : () => unawaited(_chooseSchema()),
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('URL'),
        const SizedBox(height: HtkSpace.x1),
        _field(
          key: const ValueKey('grpc-bidi-url'),
          controller: _url,
          placeholder: 'https://api.example.com/pkg.Service/Chat',
        ),
        const SizedBox(height: HtkSpace.x2),
        Row(
          children: [
            const HtkLabel('Message type'),
            const Spacer(),
            HtkButton(
              key: const ValueKey('grpc-bidi-template'),
              label: 'Template',
              icon: HtkIcon.edit,
              onPressed: _schema == null ? null : _useTemplate,
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x1),
        _field(
          key: const ValueKey('grpc-bidi-message'),
          controller: _message,
          placeholder: 'package.Message',
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('Metadata (optional, key: value per line)'),
        const SizedBox(height: HtkSpace.x1),
        Container(
          height: 48,
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: HtkTextField(
            key: const ValueKey('grpc-bidi-metadata'),
            controller: _metadata,
            placeholder: 'authorization: Bearer …',
            maxLines: 3,
            minHeight: 40,
            style: HtkType.dataStyle.copyWith(color: c.textPrimary),
          ),
        ),
        const SizedBox(height: HtkSpace.x2),
        Wrap(
          spacing: HtkSpace.x1,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            const HtkLabel('Compression'),
            for (final compression in GrpcCompression.values)
              HtkButton(
                key: ValueKey('grpc-bidi-compression-${compression.wireName}'),
                label: compression.label,
                kind: _compression == compression
                    ? HtkButtonKind.signal
                    : HtkButtonKind.outline,
                onPressed: running
                    ? null
                    : () => setState(() => _compression = compression),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        Wrap(
          spacing: HtkSpace.x1,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            const HtkLabel('Transport'),
            for (final transport in GrpcTransport.values)
              HtkButton(
                key: ValueKey('grpc-bidi-transport-${transport.wireName}'),
                label: transport.label,
                kind: _transport == transport
                    ? HtkButtonKind.signal
                    : HtkButtonKind.outline,
                onPressed: running
                    ? null
                    : () => setState(() => _transport = transport),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('Message JSON'),
        const SizedBox(height: HtkSpace.x1),
        Expanded(
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
            decoration: BoxDecoration(
              color: c.canvas,
              border: Border.all(color: c.hairline),
              borderRadius: const BorderRadius.all(HtkRadius.control),
            ),
            child: HtkTextField(
              key: const ValueKey('grpc-bidi-body'),
              controller: _body,
              placeholder: '{\n  "field": "value"\n}',
              maxLines: 20,
              minHeight: 130,
              style: HtkType.dataStyle.copyWith(
                color: c.textPrimary,
                fontSize: 11.5,
              ),
            ),
          ),
        ),
        if (_error != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            _error!,
            key: const ValueKey('grpc-bidi-error'),
            style: HtkType.body.copyWith(color: c.danger),
          ),
        ],
        const SizedBox(height: HtkSpace.x2),
        Wrap(
          spacing: HtkSpace.x2,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            HtkButton(
              key: const ValueKey('grpc-bidi-send'),
              label: 'Send message',
              icon: HtkIcon.send,
              kind: HtkButtonKind.signal,
              onPressed: (_call?.done ?? false) ? null : _sendMessage,
            ),
            if (_call != null && !_call!.sendClosed)
              HtkButton(
                key: const ValueKey('grpc-bidi-close-send'),
                label: 'Close send',
                icon: HtkIcon.close,
                onPressed: () => unawaited(_closeSend()),
              ),
            if (_call?.running ?? false)
              HtkButton(
                key: const ValueKey('grpc-bidi-cancel'),
                label: 'Cancel',
                icon: HtkIcon.close,
                onPressed: () => unawaited(_cancel()),
              ),
            if (_call != null && !_call!.running)
              HtkButton(
                key: const ValueKey('grpc-bidi-clear'),
                label: 'Clear',
                onPressed: _clear,
              ),
            Text(
              'https required · auto prefers h3',
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildStream(HtkPalette c) {
    final call = _call;
    if (call == null) {
      return Container(
        decoration: BoxDecoration(
          color: c.canvas,
          border: Border.all(color: c.hairline),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        alignment: Alignment.center,
        child: Text(
          'Send a message to open the stream. Client-streaming and bidi calls '
          'stay open until Close send.',
          textAlign: TextAlign.center,
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
      );
    }
    return ListenableBuilder(
      listenable: call,
      builder: (context, _) => Container(
        decoration: BoxDecoration(
          color: c.canvas,
          border: Border.all(color: c.hairline),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _buildStatus(c, call),
            const Hairline(),
            if (call.headers.isNotEmpty)
              _buildHeaders(c, 'Headers', call.headers),
            Expanded(child: _buildMessages(c, call)),
            if (call.trailers.isNotEmpty) ...[
              const Hairline(),
              _buildHeaders(c, 'Trailers', call.trailers),
            ],
            if (call.error != null)
              Padding(
                padding: const EdgeInsets.all(HtkSpace.x2),
                child: Text(
                  call.error!,
                  key: const ValueKey('grpc-bidi-call-error'),
                  style: HtkType.body.copyWith(color: c.danger),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildStatus(HtkPalette c, GrpcBidiController call) {
    final grpcFailed = call.grpcStatus != null && !call.grpcOk;
    return Padding(
      padding: const EdgeInsets.all(HtkSpace.x2),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              _Tag(
                label: call.running
                    ? 'open'
                    : call.error != null || grpcFailed
                    ? 'failed'
                    : 'complete',
                color: call.running
                    ? c.info
                    : call.error != null || grpcFailed
                    ? c.danger
                    : c.signal,
              ),
              const SizedBox(width: HtkSpace.x2),
              Text(
                call.status == null
                    ? 'awaiting headers'
                    : 'HTTP ${call.status}',
                key: const ValueKey('grpc-bidi-status'),
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              ),
              if (call.protocol != null) ...[
                const SizedBox(width: HtkSpace.x2),
                Text(
                  call.protocol!,
                  style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                ),
              ],
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  '${call.sentMessages.length} sent · ${call.messages.length} received'
                  ' · ${call.sentBytes + call.receivedBytes} bytes · '
                  '${call.durationMs} ms',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: TextAlign.right,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ),
            ],
          ),
          if (call.grpcStatus != null) ...[
            const SizedBox(height: 4),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _Tag(
                  label: call.grpcOk ? 'gRPC OK' : 'gRPC ${call.grpcStatus}',
                  color: call.grpcOk ? c.signal : c.danger,
                ),
                if (call.grpcMessage != null &&
                    call.grpcMessage!.isNotEmpty) ...[
                  const SizedBox(width: HtkSpace.x2),
                  Expanded(
                    child: Text(
                      call.grpcMessage!,
                      key: const ValueKey('grpc-bidi-grpc-message'),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.body.copyWith(
                        color: call.grpcOk ? c.textSecondary : c.danger,
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildHeaders(HtkPalette c, String title, Map<String, String> values) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2, vertical: 6),
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            title.toUpperCase(),
            style: HtkType.label.copyWith(color: c.textTertiary),
          ),
          const SizedBox(height: 2),
          for (final entry in values.entries)
            Row(
              children: [
                SizedBox(
                  width: 180,
                  child: Text(
                    entry.key,
                    style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                  ),
                ),
                Expanded(
                  child: HtkSelectableText(
                    entry.value,
                    maxLines: 1,
                    style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                  ),
                ),
              ],
            ),
        ],
      ),
    );
  }

  Widget _buildMessages(HtkPalette c, GrpcBidiController call) {
    if (call.messages.isEmpty) {
      return Center(
        child: Text(
          call.running
              ? 'Waiting for response messages…'
              : 'No response messages.',
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.all(HtkSpace.x2),
      itemCount: call.messages.length,
      itemBuilder: (context, index) {
        final message = call.messages[index];
        return Container(
          key: ValueKey('grpc-bidi-message-$index'),
          margin: const EdgeInsets.only(bottom: HtkSpace.x2),
          padding: const EdgeInsets.all(HtkSpace.x2),
          decoration: BoxDecoration(
            color: c.surface,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Text(
                    'Received $index',
                    style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  Text(
                    '${message.byteCount} B',
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                  if (message.compressed) ...[
                    const SizedBox(width: HtkSpace.x2),
                    _Tag(label: 'compressed', color: c.warn),
                  ],
                ],
              ),
              const SizedBox(height: 4),
              HtkSelectableText(
                message.json ?? '(decode failed: ${message.decodeError})',
                style: HtkType.dataStyle.copyWith(
                  color: c.textPrimary,
                  height: 1.4,
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  Widget _field({
    required Key key,
    required TextEditingController controller,
    required String placeholder,
  }) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: HtkTextField(
        key: key,
        controller: controller,
        placeholder: placeholder,
        style: HtkType.dataStyle.copyWith(color: c.textPrimary),
        padding: EdgeInsets.zero,
        minHeight: 26,
      ),
    );
  }
}

class _Tag extends StatelessWidget {
  const _Tag({required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.12),
        border: Border.all(color: color.withValues(alpha: 0.35)),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
      ),
      child: Text(label, style: HtkType.pill.copyWith(color: color)),
    );
  }
}
