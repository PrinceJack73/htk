import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/proto/htk.pb.dart';
import '../src/grpc/grpc_compression.dart';
import '../src/grpc/grpc_stream_controller.dart';
import '../src/grpc/grpc_transport.dart';
import '../src/grpc/proto_schema.dart';
import '../src/grpc/proto_schema_store.dart';
import 'proto_schema_dialog.dart';

/// Server-streaming gRPC composer over the daemon's stream API.
class GrpcStreamDialog extends StatefulWidget {
  const GrpcStreamDialog({
    super.key,
    required this.send,
    required this.onClose,
    this.initialUrl = '',
  });

  final Stream<ApiStreamEvent> Function(String document) send;
  final String initialUrl;
  final VoidCallback onClose;

  @override
  State<GrpcStreamDialog> createState() => _GrpcStreamDialogState();
}

class _GrpcStreamDialogState extends State<GrpcStreamDialog> {
  final TextEditingController _url = TextEditingController();
  final TextEditingController _message = TextEditingController();
  final TextEditingController _metadata = TextEditingController();
  final TextEditingController _body = TextEditingController();
  ProtoSchema? _schema;
  String? _sourceName;
  GrpcCompression _compression = GrpcCompression.identity;
  GrpcTransport _transport = GrpcTransport.auto;
  GrpcStreamController? _call;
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
    final preferred = schema.message(store.message)?.fullName;
    _message.text =
        preferred ?? schema.userMessages.firstOrNull?.fullName ?? '';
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
        throw const GrpcStreamException('Metadata lines must be "key: value".');
      }
      metadata[trimmed.substring(0, colon).trim()] = trimmed
          .substring(colon + 1)
          .trim();
    }
    return metadata;
  }

  void _send() {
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
    final Map<String, String> metadata;
    try {
      metadata = _parseMetadata();
    } on GrpcStreamException catch (error) {
      setState(() => _error = error.message);
      return;
    }
    final previous = _call;
    final controller = GrpcStreamController(
      send: widget.send,
      schema: schema,
      messageName: message,
      url: _url.text.trim(),
      messageJson: _body.text,
      metadata: metadata,
      compression: _compression,
      transport: _transport,
    );
    previous?.dispose();
    setState(() {
      _error = null;
      _call = controller;
    });
    controller.start();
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
      key: const ValueKey('grpc-stream-dialog'),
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
                        'gRPC stream',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      _Tag(
                        label: '${_transport.label} · server streaming',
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
                        key: const ValueKey('grpc-stream-close'),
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
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            const HtkLabel('Schema'),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Text(
                _schema == null
                    ? 'No schema loaded'
                    : '${_schema!.userMessages.length} messages',
                key: const ValueKey('grpc-stream-schema'),
                style: HtkType.dataStyle.copyWith(color: c.textSecondary),
              ),
            ),
            HtkButton(
              key: const ValueKey('grpc-stream-choose-schema'),
              label: 'Choose',
              icon: HtkIcon.download,
              onPressed: () => unawaited(_chooseSchema()),
            ),
          ],
        ),
        if (_schema == null)
          Text(
            'Load a .proto or fetch reflection first; the composer needs the '
            'request message definition.',
            style: HtkType.body.copyWith(color: c.warn),
          ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('URL'),
        const SizedBox(height: HtkSpace.x1),
        _field(
          key: const ValueKey('grpc-stream-url'),
          controller: _url,
          placeholder: 'https://api.example.com/pkg.Service/Method',
        ),
        const SizedBox(height: HtkSpace.x2),
        Row(
          children: [
            const HtkLabel('Request message'),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Text(
                _schema == null ? '—' : 'schema-aware JSON',
                style: HtkType.dataStyle.copyWith(color: c.textTertiary),
              ),
            ),
            HtkButton(
              key: const ValueKey('grpc-stream-template'),
              label: 'Template',
              icon: HtkIcon.edit,
              onPressed: _schema == null ? null : _useTemplate,
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x1),
        _field(
          key: const ValueKey('grpc-stream-message'),
          controller: _message,
          placeholder: 'package.Message',
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('Metadata (optional, key: value per line)'),
        const SizedBox(height: HtkSpace.x1),
        Container(
          height: 54,
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: HtkTextField(
            key: const ValueKey('grpc-stream-metadata'),
            controller: _metadata,
            placeholder: 'authorization: Bearer …\nx-tenant: demo',
            maxLines: 3,
            minHeight: 46,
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
                key: ValueKey(
                  'grpc-stream-compression-${compression.wireName}',
                ),
                label: compression.label,
                kind: _compression == compression
                    ? HtkButtonKind.signal
                    : HtkButtonKind.outline,
                onPressed: (_call?.running ?? false)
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
                key: ValueKey('grpc-stream-transport-${transport.wireName}'),
                label: transport.label,
                kind: _transport == transport
                    ? HtkButtonKind.signal
                    : HtkButtonKind.outline,
                onPressed: (_call?.running ?? false)
                    ? null
                    : () => setState(() => _transport = transport),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        Row(
          children: [
            const HtkLabel('Message JSON'),
            const Spacer(),
            Flexible(
              child: Text(
                'framed · application/grpc+proto',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.dataStyle.copyWith(color: c.textTertiary),
              ),
            ),
          ],
        ),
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
              key: const ValueKey('grpc-stream-body'),
              controller: _body,
              placeholder: '{\n  "field": "value"\n}',
              maxLines: 20,
              minHeight: 140,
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
            key: const ValueKey('grpc-stream-error'),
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
              key: const ValueKey('grpc-stream-send'),
              label: (_call?.running ?? false) ? 'Streaming…' : 'Send stream',
              icon: HtkIcon.send,
              kind: HtkButtonKind.signal,
              onPressed: (_call?.running ?? false) ? null : _send,
            ),
            if (_call?.running ?? false)
              HtkButton(
                key: const ValueKey('grpc-stream-cancel'),
                label: 'Cancel',
                icon: HtkIcon.close,
                onPressed: () => unawaited(_cancel()),
              ),
            if (_call != null && !_call!.running)
              HtkButton(
                key: const ValueKey('grpc-stream-clear'),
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
          'Send a request to watch response headers, messages and trailers.',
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
                  key: const ValueKey('grpc-stream-call-error'),
                  style: HtkType.body.copyWith(color: c.danger),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildStatus(HtkPalette c, GrpcStreamController call) {
    final status = call.status;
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
                    ? 'streaming'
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
                status == null ? 'awaiting headers' : 'HTTP $status',
                key: const ValueKey('grpc-stream-status'),
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              ),
              const SizedBox(width: HtkSpace.x2),
              if (call.protocol != null)
                Text(
                  call.protocol!,
                  style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                ),
              const Spacer(),
              Text(
                '${call.messages.length} messages · '
                '${call.receivedBytes} bytes · ${call.durationMs} ms',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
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
                      key: const ValueKey('grpc-stream-grpc-message'),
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

  Widget _buildMessages(HtkPalette c, GrpcStreamController call) {
    if (call.messages.isEmpty) {
      return Center(
        child: Text(
          call.running
              ? 'Waiting for response messages…'
              : 'No gRPC messages in the response.',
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
          key: ValueKey('grpc-stream-message-$index'),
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
                    'Message $index',
                    style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  Text(
                    '${message.bytes.length} B',
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                  if (message.compressed) ...[
                    const SizedBox(width: HtkSpace.x2),
                    _Tag(label: 'compressed', color: c.warn),
                  ],
                  const Spacer(),
                  Text(
                    '${message.receivedAt.difference(call.messages.first.receivedAt).inMilliseconds} ms',
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              HtkSelectableText(
                message.decoded ?? '(no decoded value)',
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
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: HtkTheme.of(context).c.canvas,
        border: Border.all(color: HtkTheme.of(context).c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: HtkTextField(
        key: key,
        controller: controller,
        placeholder: placeholder,
        style: HtkType.dataStyle.copyWith(
          color: HtkTheme.of(context).c.textPrimary,
        ),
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
