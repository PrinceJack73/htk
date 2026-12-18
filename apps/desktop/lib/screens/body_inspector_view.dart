/// Content-aware body viewer.
///
/// A standalone inspector pane: Pretty / Raw / Hex modes with JSON tree,
/// image preview, multipart, form and gRPC renderers. Design-system primitives
/// only — no Material widgets, no snackbars and no new packages.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/body/body_content.dart';
import '../src/grpc/proto_schema.dart';
import '../src/grpc/proto_schema_store.dart';
import 'proto_schema_dialog.dart';

/// Caps that keep a multi-megabyte body from freezing the UI. Copy and Save
/// always operate on the complete body.
const int _hexRenderLimit = 256 * 1024;
const int _jsonTreeLimit = 256 * 1024;
const int _rawRenderLimit = 1024 * 1024;
const int _partPreviewLimit = 8 * 1024;
const int _grpcPreviewLimit = 16 * 1024;
const int _maxParts = 50;
const int _maxGrpcMessages = 50;
const int _maxJsonChildren = 200;
const int _maxJsonDepth = 64;
const int _maxScalarChars = 400;
const int _maxProtobufDepth = 8;
const int _maxProtobufFields = 512;
const int _maxWireHexBytes = 64;

enum _BodyMode { pretty, raw, hex }

class BodyInspectorView extends StatefulWidget {
  const BodyInspectorView({
    super.key,
    required this.bytes,
    required this.contentType,
    this.contentEncoding,
    this.saveDirectory,
    this.allowSave = true,
  });

  final Uint8List bytes;
  final String? contentType;

  /// `grpc-encoding` for gRPC bodies, used to inflate compressed messages.
  final String? contentEncoding;
  final String? saveDirectory;
  final bool allowSave;

  @override
  State<BodyInspectorView> createState() => _BodyInspectorViewState();
}

class _BodyInspectorViewState extends State<BodyInspectorView> {
  static const Duration _confirmation = Duration(milliseconds: 1500);

  _BodyMode _mode = _BodyMode.pretty;
  Timer? _copiedTimer;
  bool _copied = false;
  String? _savePath;
  String? _saveError;
  int _generation = 0;

  BodyKind? _cachedKind;
  String? _cachedRawText;
  String? _cachedClippedRawText;
  String? _cachedHexRenderDump;
  ({bool valid, Object? value})? _cachedJsonParse;
  _JsonBodyModel? _cachedJsonBody;

  BodyKind get _kind =>
      _cachedKind ??= detectBodyKind(widget.contentType, widget.bytes);

  String get _rawText =>
      _cachedRawText ??= utf8.decode(widget.bytes, allowMalformed: true);

  String get _clippedRawText =>
      _cachedClippedRawText ??= widget.bytes.length > _rawRenderLimit
      ? utf8.decode(
          Uint8List.sublistView(widget.bytes, 0, _rawRenderLimit),
          allowMalformed: true,
        )
      : _rawText;

  String get _hexRenderDump =>
      _cachedHexRenderDump ??= hexDump(widget.bytes, maxBytes: _hexRenderLimit);

  ({bool valid, Object? value}) get _jsonParse =>
      _cachedJsonParse ??= tryDecodeJson(_rawText);

  _JsonBodyModel get _jsonBody => _cachedJsonBody ??= _prepareJsonBody();

  void _resetBodyCaches() {
    _cachedKind = null;
    _cachedRawText = null;
    _cachedClippedRawText = null;
    _cachedHexRenderDump = null;
    _cachedJsonParse = null;
    _cachedJsonBody = null;
  }

  @override
  void didUpdateWidget(BodyInspectorView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.bytes != widget.bytes ||
        oldWidget.contentType != widget.contentType ||
        oldWidget.contentEncoding != widget.contentEncoding) {
      _generation++;
      _resetBodyCaches();
      _copiedTimer?.cancel();
      _copied = false;
      _savePath = null;
      _saveError = null;
    }
  }

  @override
  void dispose() {
    _copiedTimer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      color: c.canvas,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _buildHeader(c),
          const Hairline(),
          Expanded(
            child: HtkSelectableRegion(
              child: ListenableBuilder(
                listenable: ProtoSchemaStore.instance,
                builder: (context, _) => KeyedSubtree(
                  key: ValueKey('body-content-$_generation'),
                  child: _buildContent(c),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildHeader(HtkPalette c) {
    final kind = _kind;
    return Container(
      color: c.surface,
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x3,
        HtkSpace.x2,
        HtkSpace.x3,
        HtkSpace.x2,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              _KindTag(kind: kind, color: _kindColor(kind, c)),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  widget.contentType?.trim().isNotEmpty == true
                      ? widget.contentType!.trim()
                      : 'no content type',
                  key: const ValueKey('body-content-type'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Text(
                describeBytes(widget.bytes.length),
                key: const ValueKey('body-size'),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              _ModeTabs(
                mode: _mode,
                onChanged: (mode) => setState(() => _mode = mode),
              ),
              const Spacer(),
              if (_copied) ...[
                _InlineTag(
                  key: const ValueKey('body-copied'),
                  label: 'Copied',
                  color: c.signal,
                ),
                const SizedBox(width: HtkSpace.x2),
              ],
              HtkButton(
                key: const ValueKey('body-copy'),
                label: 'Copy',
                icon: HtkIcon.copy,
                kind: HtkButtonKind.quiet,
                onPressed: () => unawaited(_copy()),
              ),
              if (widget.allowSave) ...[
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('body-save'),
                  label: 'Save',
                  kind: HtkButtonKind.quiet,
                  onPressed: _save,
                ),
              ],
            ],
          ),
          if (_savePath != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              'Saved to $_savePath',
              key: const ValueKey('body-save-path'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.dataStyle.copyWith(color: c.signal),
            ),
          ],
          if (_saveError != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              _saveError!,
              key: const ValueKey('body-save-error'),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: HtkType.dataStyle.copyWith(color: c.danger),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildContent(HtkPalette c) {
    switch (_mode) {
      case _BodyMode.raw:
        return _buildRaw(c);
      case _BodyMode.hex:
        return _buildHex(c);
      case _BodyMode.pretty:
        return _buildPretty(c);
    }
  }

  // ------------------------------------------------------------------
  // Modes
  // ------------------------------------------------------------------

  Widget _buildRaw(HtkPalette c) {
    if (widget.bytes.isEmpty) return _EmptyBody(c);
    return _BodyScroll(
      children: [
        if (widget.bytes.length > _rawRenderLimit)
          _TruncationNote(
            'Showing the first ${describeBytes(_rawRenderLimit)} of '
            '${describeBytes(widget.bytes.length)}. Copy and Save use the '
            'full body.',
          ),
        Text(
          _clippedRawText,
          key: const ValueKey('body-raw-text'),
          style: HtkType.dataStyle.copyWith(color: c.textPrimary, height: 1.45),
        ),
      ],
    );
  }

  Widget _buildHex(HtkPalette c) {
    if (widget.bytes.isEmpty) return _EmptyBody(c);
    final dump = _hexRenderDump;
    final truncated = widget.bytes.length > _hexRenderLimit;
    return _BodyScroll(
      children: [
        if (truncated)
          _TruncationNote(
            'Hex view limited to ${describeBytes(_hexRenderLimit)} of '
            '${describeBytes(widget.bytes.length)}. Copy and Save use the '
            'full body.',
          ),
        Text(
          dump,
          key: const ValueKey('body-hex-text'),
          style: HtkType.dataStyle.copyWith(
            color: c.textPrimary,
            height: 1.45,
            fontFeatures: const [FontFeature.tabularFigures()],
          ),
        ),
      ],
    );
  }

  Widget _buildPretty(HtkPalette c) {
    switch (_kind) {
      case BodyKind.json:
        return _buildJson(c);
      case BodyKind.image:
        return _buildImage(c);
      case BodyKind.multipart:
        return _buildMultipart(c);
      case BodyKind.form:
        return _buildForm(c);
      case BodyKind.grpc:
        return _buildGrpc(c);
      case BodyKind.protobuf:
        return _buildProtobuf(c);
      case BodyKind.html:
      case BodyKind.xml:
      case BodyKind.text:
        return _buildText(c);
      case BodyKind.binary:
        return _buildBinary(c);
    }
  }

  // ------------------------------------------------------------------
  // Pretty renderers
  // ------------------------------------------------------------------

  _JsonBodyModel _prepareJsonBody() {
    if (widget.bytes.isEmpty) {
      return const _JsonBodyModel(_JsonBodyStatus.empty);
    }
    if (widget.bytes.length > _jsonTreeLimit) {
      final preview = utf8.decode(
        Uint8List.sublistView(widget.bytes, 0, _jsonTreeLimit),
        allowMalformed: true,
      );
      return _JsonBodyModel(_JsonBodyStatus.limited, text: preview);
    }
    final parsed = _jsonParse;
    if (!parsed.valid) {
      return _JsonBodyModel(_JsonBodyStatus.invalid, text: _rawText);
    }
    return _JsonBodyModel(_JsonBodyStatus.tree, value: parsed.value);
  }

  Widget _buildJson(HtkPalette c) {
    final model = _jsonBody;
    switch (model.status) {
      case _JsonBodyStatus.empty:
        return _EmptyBody(c);
      case _JsonBodyStatus.limited:
        return _BodyScroll(
          children: [
            _TruncationNote(
              'JSON tree limited to ${describeBytes(_jsonTreeLimit)} of '
              '${describeBytes(widget.bytes.length)}. Showing plain text; Copy '
              'and Save use the full body.',
            ),
            _PreviewText(model.text ?? '', c: c),
          ],
        );
      case _JsonBodyStatus.invalid:
        return _BodyScroll(
          children: [
            _TruncationNote('Not valid JSON. Showing the raw text instead.'),
            _PreviewText(model.text ?? '', c: c),
          ],
        );
      case _JsonBodyStatus.tree:
        return _JsonTreeView(value: model.value);
    }
  }

  Widget _buildText(HtkPalette c) {
    if (widget.bytes.isEmpty) return _EmptyBody(c);
    return _BodyScroll(
      children: [
        if (widget.bytes.length > _rawRenderLimit)
          _TruncationNote(
            'Showing the first ${describeBytes(_rawRenderLimit)} of '
            '${describeBytes(widget.bytes.length)}. Copy and Save use the '
            'full body.',
          ),
        Text(
          _clippedRawText,
          key: const ValueKey('body-pretty-text'),
          style: HtkType.dataStyle.copyWith(color: c.textPrimary, height: 1.5),
        ),
      ],
    );
  }

  Widget _buildBinary(HtkPalette c) {
    if (widget.bytes.isEmpty) return _EmptyBody(c);
    return _BodyScroll(
      children: [
        Text(
          'Binary body · ${describeBytes(widget.bytes.length)}',
          style: HtkType.bodyMedium.copyWith(color: c.textSecondary),
        ),
        const SizedBox(height: HtkSpace.x2),
        _HexPreview(widget.bytes, c: c),
      ],
    );
  }

  Widget _buildForm(HtkPalette c) {
    if (widget.bytes.isEmpty) return _EmptyBody(c);
    final text = _rawText;
    final pairs = _parseForm(text);
    if (pairs.isEmpty) {
      return _BodyScroll(
        children: [
          Text(
            'Empty form body',
            style: HtkType.dataStyle.copyWith(color: c.textTertiary),
          ),
        ],
      );
    }
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Container(
        decoration: BoxDecoration(
          color: c.surface,
          borderRadius: const BorderRadius.all(HtkRadius.panel),
          border: Border.all(color: c.hairline),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _TableHeaderRow(c: c, first: 'Key', second: 'Value'),
            for (var i = 0; i < pairs.length; i++) ...[
              if (i > 0) const Hairline(),
              _FormRow(
                key: ValueKey('form-row-$i'),
                name: pairs[i].$1,
                value: pairs[i].$2,
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildMultipart(HtkPalette c) {
    final contentType = widget.contentType ?? '';
    final parts = parseMultipart(contentType, widget.bytes);
    if (parts.isEmpty) {
      return _BodyScroll(
        children: [
          _TruncationNote(
            'No multipart parts found. Check the boundary in the content type.',
          ),
          _HexPreview(widget.bytes, c: c),
        ],
      );
    }
    final shown = parts.length > _maxParts ? _maxParts : parts.length;
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (var i = 0; i < shown; i++) ...[
            if (i > 0) const SizedBox(height: HtkSpace.x3),
            _MultipartPartCard(
              key: ValueKey('multipart-part-$i'),
              index: i,
              part: parts[i],
            ),
          ],
          if (parts.length > shown) ...[
            const SizedBox(height: HtkSpace.x2),
            _TruncationNote(
              'Showing $shown of ${parts.length} parts. Copy and Save use the '
              'full body.',
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildProtoSchemaBar(HtkPalette c) {
    final store = ProtoSchemaStore.instance;
    final schema = store.schema;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x3,
        HtkSpace.x2,
        HtkSpace.x3,
        0,
      ),
      child: Container(
        key: const ValueKey('proto-schema-bar'),
        padding: const EdgeInsets.fromLTRB(HtkSpace.x2, 2, HtkSpace.x1, 2),
        decoration: BoxDecoration(
          color: c.surface,
          borderRadius: const BorderRadius.all(HtkRadius.control),
          border: Border.all(color: c.hairline),
        ),
        child: Row(
          children: [
            _InlineTag(
              label: schema == null ? 'generic wire' : 'proto schema',
              color: schema == null ? c.textTertiary : c.signal,
            ),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Text(
                schema == null
                    ? 'Import a .proto file or fetch server reflection to '
                          'decode field names, types and enums. Without a '
                          'schema, field numbers and raw values are shown.'
                    : '${store.sourceName.isEmpty ? 'imported .proto' : store.sourceName}'
                          ' · ${_protoShortName(schema, store.message)}',
                key: const ValueKey('proto-schema-label'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.dataStyle.copyWith(
                  color: schema == null ? c.textTertiary : c.textSecondary,
                ),
              ),
            ),
            if (schema == null)
              HtkButton(
                key: const ValueKey('proto-schema-import'),
                label: 'Load schema',
                icon: HtkIcon.download,
                onPressed: _openProtoDialog,
              )
            else ...[
              HtkButton(
                key: const ValueKey('proto-schema-change'),
                label: 'Change',
                icon: HtkIcon.edit,
                onPressed: _openProtoDialog,
              ),
              HtkButton(
                key: const ValueKey('proto-schema-clear'),
                label: 'Clear',
                icon: HtkIcon.close,
                onPressed: store.clear,
              ),
            ],
          ],
        ),
      ),
    );
  }

  void _openProtoDialog() {
    unawaited(
      showProtoSchemaDialog(
        context,
        initialSource: ProtoSchemaStore.instance.source,
        initialTarget: ProtoSchemaStore.instance.target,
      ),
    );
  }

  static String _protoShortName(ProtoSchema schema, String fullName) {
    final prefix = schema.package.isEmpty ? '' : '${schema.package}.';
    return fullName.startsWith(prefix)
        ? fullName.substring(prefix.length)
        : fullName;
  }

  Widget _buildGrpc(HtkPalette c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildProtoSchemaBar(c),
        const SizedBox(height: HtkSpace.x2),
        Expanded(child: _buildGrpcBody(c)),
      ],
    );
  }

  Widget _buildGrpcBody(HtkPalette c) {
    final store = ProtoSchemaStore.instance;
    final schema = store.schema;
    final protoMessage = store.message.isEmpty ? null : store.message;
    final decoded = decodeGrpcBody(
      widget.contentType,
      widget.bytes,
      encoding: widget.contentEncoding,
    );
    final messages = decoded.messages;

    if (decoded.error != null) {
      return _BodyScroll(
        children: [
          _TruncationNote(decoded.error!),
          const SizedBox(height: HtkSpace.x2),
          if (isProbablyText(widget.bytes))
            _PreviewText(_rawText, c: c)
          else
            _HexPreview(widget.bytes, c: c),
        ],
      );
    }

    if (messages.isEmpty && !decoded.hasTrailerFrame) {
      return _BodyScroll(
        children: [
          Text(
            widget.bytes.isEmpty
                ? 'Empty gRPC body'
                : 'No complete gRPC messages in '
                      '${describeBytes(widget.bytes.length)}.',
            style: HtkType.bodyMedium.copyWith(color: c.textSecondary),
          ),
          if (decoded.trailingBytes > 0) ...[
            const SizedBox(height: HtkSpace.x2),
            _TruncationNote(
              'Ignored ${decoded.trailingBytes} trailing '
              '${decoded.trailingBytes == 1 ? 'byte' : 'bytes'}: the last '
              'gRPC frame is incomplete.',
            ),
          ],
          if (widget.bytes.isNotEmpty) ...[
            const SizedBox(height: HtkSpace.x2),
            _HexPreview(widget.bytes, c: c),
          ],
        ],
      );
    }

    final shown = messages.length > _maxGrpcMessages
        ? _maxGrpcMessages
        : messages.length;
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (decoded.textEncoded) ...[
            Text(
              'gRPC-Web text · base64 decoded · '
              '${describeBytes(widget.bytes.length)} encoded',
              key: const ValueKey('grpc-web-text'),
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
            const SizedBox(height: HtkSpace.x2),
          ],
          if (decoded.decompressed) ...[
            Text(
              'Compressed messages decompressed · '
              'grpc-encoding: ${decoded.encoding}',
              key: const ValueKey('grpc-decompressed'),
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
            const SizedBox(height: HtkSpace.x2),
          ],
          if (decoded.compressionError != null) ...[
            _TruncationNote(decoded.compressionError!),
            const SizedBox(height: HtkSpace.x2),
          ],
          for (var i = 0; i < shown; i++) ...[
            if (i > 0) const SizedBox(height: HtkSpace.x3),
            _GrpcMessageCard(
              key: ValueKey('grpc-message-$i'),
              index: i,
              message: messages[i],
              pathPrefix: 'grpc-$i',
              protoSchema: schema,
              protoMessage: protoMessage,
            ),
          ],
          if (messages.length > shown) ...[
            const SizedBox(height: HtkSpace.x2),
            _TruncationNote(
              'Showing $shown of ${messages.length} messages. Copy and Save use '
              'the full body.',
            ),
          ],
          if (decoded.trailingBytes > 0) ...[
            const SizedBox(height: HtkSpace.x2),
            _TruncationNote(
              'Ignored ${decoded.trailingBytes} trailing '
              '${decoded.trailingBytes == 1 ? 'byte' : 'bytes'}: the last '
              'gRPC frame is incomplete.',
            ),
          ],
          if (decoded.hasTrailerFrame) ...[
            const SizedBox(height: HtkSpace.x3),
            _GrpcTrailersCard(trailers: decoded.trailers),
          ] else ...[
            const SizedBox(height: HtkSpace.x3),
            Text(
              decoded.web
                  ? 'No trailer frame in the body. gRPC-Web trailers '
                        '(grpc-status, grpc-message) are usually in the '
                        'response headers/trailers — see the Headers tab.'
                  : 'gRPC trailers (grpc-status, grpc-message) are not part '
                        'of the captured body — see the response trailers in '
                        'the Headers tab.',
              key: const ValueKey('grpc-trailers-note'),
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildProtobuf(HtkPalette c) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildProtoSchemaBar(c),
        const SizedBox(height: HtkSpace.x2),
        Expanded(child: _buildProtobufBody(c)),
      ],
    );
  }

  Widget _buildProtobufBody(HtkPalette c) {
    if (widget.bytes.isEmpty) return _EmptyBody(c);
    // A declared protobuf body that is actually text (or JSON) stays readable.
    if (isProbablyText(widget.bytes)) {
      if (_jsonParse.valid) return _buildJson(c);
      return _buildText(c);
    }

    final store = ProtoSchemaStore.instance;
    final schema = store.schema;
    final protoMessage = store.message;
    if (schema != null && protoMessage.isNotEmpty) {
      String? transcript;
      String? error;
      try {
        transcript = schema.decodeToString(widget.bytes, protoMessage);
      } on Object catch (failure) {
        error = failure.toString();
      }
      if (transcript != null) {
        return _BodyScroll(
          children: [
            Row(
              children: [
                _InlineTag(label: 'proto', color: c.signal),
                const SizedBox(width: HtkSpace.x2),
                Text(
                  _protoShortName(schema, protoMessage),
                  key: const ValueKey('protobuf-schema-message'),
                  style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                ),
                const Spacer(),
                Text(
                  describeBytes(widget.bytes.length),
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
            const SizedBox(height: HtkSpace.x2),
            Container(
              padding: const EdgeInsets.all(HtkSpace.x2),
              decoration: BoxDecoration(
                color: c.surface,
                borderRadius: const BorderRadius.all(HtkRadius.panel),
                border: Border.all(color: c.hairline),
              ),
              child: Text(
                transcript.isEmpty
                    ? '(empty ${_protoShortName(schema, protoMessage)})'
                    : transcript,
                key: const ValueKey('protobuf-schema-text'),
                style: HtkType.dataStyle.copyWith(
                  color: c.textPrimary,
                  height: 1.4,
                ),
              ),
            ),
          ],
        );
      }
      // A mismatched root message should fall back to the generic wire tree
      // instead of hiding the body.
      if (error != null) {
        return _BodyScroll(
          children: [
            _TruncationNote(
              'Could not decode as ${_protoShortName(schema, protoMessage)}: '
              '$error',
            ),
            const SizedBox(height: HtkSpace.x2),
            _buildGenericProtobuf(c),
          ],
        );
      }
    }

    return _buildGenericProtobuf(c);
  }

  Widget _buildGenericProtobuf(HtkPalette c) {
    final decoded = decodeProtobuf(
      widget.bytes,
      maxDepth: _maxProtobufDepth,
      maxFields: _maxProtobufFields,
    );
    if (decoded.error != null || decoded.fields.isEmpty) {
      return _BodyScroll(
        children: [
          _TruncationNote(
            decoded.error == null
                ? 'No protobuf fields decoded from this body.'
                : 'Malformed protobuf wire data: ${decoded.error}',
          ),
          const SizedBox(height: HtkSpace.x2),
          _HexPreview(widget.bytes, c: c),
        ],
      );
    }

    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              _InlineTag(label: 'wire', color: c.info),
              const SizedBox(width: HtkSpace.x2),
              Text(
                '${decoded.fields.length} '
                '${decoded.fields.length == 1 ? 'field' : 'fields'}',
                key: const ValueKey('protobuf-field-count'),
                style: HtkType.dataStyle.copyWith(color: c.textSecondary),
              ),
              const Spacer(),
              Text(
                describeBytes(widget.bytes.length),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          _WireTree(fields: decoded.fields, path: 'protobuf'),
          if (decoded.truncated) ...[
            const SizedBox(height: HtkSpace.x2),
            _TruncationNote(
              'Wire decoding stopped at the depth or field cap; deeper values '
              'are shown as raw bytes.',
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildImage(HtkPalette c) {
    if (widget.bytes.isEmpty) return _EmptyBody(c);
    final dimensions = _imageDimensions(widget.bytes);
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              if (dimensions != null) ...[
                Text(
                  '${dimensions.width} × ${dimensions.height} px',
                  key: const ValueKey('body-image-dimensions'),
                  style: HtkType.numeric.copyWith(color: c.textSecondary),
                ),
                const SizedBox(width: HtkSpace.x2),
              ],
              Text(
                describeBytes(widget.bytes.length),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          Container(
            padding: const EdgeInsets.all(HtkSpace.x2),
            decoration: BoxDecoration(
              color: c.canvas,
              borderRadius: const BorderRadius.all(HtkRadius.panel),
              border: Border.all(color: c.hairline),
            ),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final maxWidth = constraints.maxWidth.isFinite
                    ? constraints.maxWidth
                    : 800.0;
                return ConstrainedBox(
                  constraints: BoxConstraints(
                    maxWidth: maxWidth,
                    maxHeight: 320,
                  ),
                  child: Image.memory(
                    widget.bytes,
                    key: const ValueKey('body-image'),
                    fit: BoxFit.contain,
                    gaplessPlayback: true,
                    errorBuilder: (context, error, stackTrace) => Text(
                      'Preview unavailable for this image format.',
                      key: const ValueKey('body-image-error'),
                      style: HtkType.body.copyWith(color: c.textTertiary),
                    ),
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------

  String get _copyText {
    switch (_mode) {
      case _BodyMode.raw:
        return _rawText;
      case _BodyMode.hex:
        return hexDump(widget.bytes, maxBytes: widget.bytes.length);
      case _BodyMode.pretty:
        switch (_kind) {
          case BodyKind.json:
            final parsed = _jsonParse;
            return parsed.valid ? prettyJson(parsed.value) : _rawText;
          case BodyKind.text:
          case BodyKind.html:
          case BodyKind.xml:
          case BodyKind.form:
            return _rawText;
          case BodyKind.image:
          case BodyKind.multipart:
          case BodyKind.grpc:
          case BodyKind.binary:
            return hexDump(widget.bytes, maxBytes: widget.bytes.length);
          case BodyKind.protobuf:
            return isProbablyText(widget.bytes)
                ? _rawText
                : hexDump(widget.bytes, maxBytes: widget.bytes.length);
        }
    }
  }

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: _copyText));
    if (!mounted) return;
    _copiedTimer?.cancel();
    setState(() => _copied = true);
    _copiedTimer = Timer(_confirmation, () {
      if (mounted) setState(() => _copied = false);
    });
  }

  void _save() {
    try {
      final directory = _saveTarget();
      Directory(directory).createSync(recursive: true);
      final extension = _extensionFor(_kind, widget.contentType);
      final name = 'body-${DateTime.now().millisecondsSinceEpoch}.$extension';
      final file = File('$directory/$name');
      file.writeAsBytesSync(widget.bytes, flush: true);
      setState(() {
        _savePath = file.path;
        _saveError = null;
      });
    } catch (error) {
      setState(() {
        _savePath = null;
        _saveError = 'Could not save body: $error';
      });
    }
  }

  String _saveTarget() {
    final configured = widget.saveDirectory;
    if (configured != null && configured.isNotEmpty) return configured;

    final environment = Platform.environment;
    final home = environment['HOME'] ?? environment['USERPROFILE'];
    if (home == null || home.isEmpty) return Directory.systemTemp.path;
    final downloads = '$home/Downloads';
    try {
      Directory(downloads).createSync(recursive: true);
      return downloads;
    } catch (_) {
      // Sandboxed or read-only home: save next to the user instead.
      return home;
    }
  }
}

// ---------------------------------------------------------------------------
// Header pieces
// ---------------------------------------------------------------------------

class _KindTag extends StatelessWidget {
  const _KindTag({required this.kind, required this.color});

  final BodyKind kind;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.25)),
      ),
      child: Text(
        kind.name.toUpperCase(),
        key: const ValueKey('body-kind'),
        style: HtkType.pill.copyWith(color: color),
      ),
    );
  }
}

class _ModeTabs extends StatelessWidget {
  const _ModeTabs({required this.mode, required this.onChanged});

  final _BodyMode mode;
  final ValueChanged<_BodyMode> onChanged;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(2),
      decoration: BoxDecoration(
        color: c.raised,
        borderRadius: const BorderRadius.all(HtkRadius.control),
        border: Border.all(color: c.hairline),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final option in _BodyMode.values)
            _ModeTab(
              mode: option,
              selected: option == mode,
              onTap: () => onChanged(option),
            ),
        ],
      ),
    );
  }
}

class _ModeTab extends StatefulWidget {
  const _ModeTab({
    required this.mode,
    required this.selected,
    required this.onTap,
  });

  final _BodyMode mode;
  final bool selected;
  final VoidCallback onTap;

  @override
  State<_ModeTab> createState() => _ModeTabState();
}

class _ModeTabState extends State<_ModeTab> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final color = widget.selected
        ? c.signal
        : _hovered
        ? c.textSecondary
        : c.textTertiary;
    return MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        key: ValueKey('body-mode-${widget.mode.name}'),
        onTap: widget.onTap,
        child: Container(
          height: 22,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: widget.selected ? c.surface : const Color(0x00000000),
            borderRadius: const BorderRadius.all(Radius.circular(4)),
          ),
          child: Center(
            child: Text(
              _modeLabel(widget.mode),
              style: HtkType.pill.copyWith(color: color),
            ),
          ),
        ),
      ),
    );
  }
}

String _modeLabel(_BodyMode mode) => switch (mode) {
  _BodyMode.pretty => 'Pretty',
  _BodyMode.raw => 'Raw',
  _BodyMode.hex => 'Hex',
};

Color _kindColor(BodyKind kind, HtkPalette c) => switch (kind) {
  BodyKind.json => c.signal,
  BodyKind.text => c.textSecondary,
  BodyKind.html || BodyKind.xml => c.info,
  BodyKind.image => c.put,
  BodyKind.form => c.post,
  BodyKind.multipart || BodyKind.grpc => c.patch,
  BodyKind.protobuf => c.info,
  BodyKind.binary => c.warn,
};

// ---------------------------------------------------------------------------
// Shared small widgets
// ---------------------------------------------------------------------------

class _InlineTag extends StatelessWidget {
  const _InlineTag({super.key, required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.25)),
      ),
      child: Text(label, style: HtkType.pill.copyWith(color: color)),
    );
  }
}

class _EmptyBody extends StatelessWidget {
  const _EmptyBody(this.c);

  final HtkPalette c;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Text(
        'Empty body',
        key: const ValueKey('body-empty'),
        style: HtkType.body.copyWith(color: c.textTertiary),
      ),
    );
  }
}

class _TruncationNote extends StatelessWidget {
  const _TruncationNote(this.message);

  final String message;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.only(bottom: HtkSpace.x2),
      child: Text(
        message,
        key: const ValueKey('body-truncated'),
        style: HtkType.dataStyle.copyWith(color: c.warn, height: 1.4),
      ),
    );
  }
}

class _BodyScroll extends StatelessWidget {
  const _BodyScroll({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: children,
      ),
    );
  }
}

class _PreviewText extends StatelessWidget {
  const _PreviewText(this.text, {required this.c});

  final String text;
  final HtkPalette c;

  @override
  Widget build(BuildContext context) {
    final clipped = text.length > 6000
        ? '${text.substring(0, 6000)}\n… preview truncated'
        : text;
    return Text(
      clipped,
      style: HtkType.dataStyle.copyWith(color: c.textPrimary, height: 1.45),
    );
  }
}

class _HexPreview extends StatelessWidget {
  const _HexPreview(this.bytes, {required this.c});

  final Uint8List bytes;
  final HtkPalette c;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: c.hairline),
      ),
      child: Text(
        hexDump(bytes, maxBytes: 512),
        style: HtkType.dataStyle.copyWith(color: c.textSecondary, height: 1.4),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// JSON tree
// ---------------------------------------------------------------------------

enum _JsonBodyStatus { empty, limited, invalid, tree }

class _JsonBodyModel {
  const _JsonBodyModel(this.status, {this.text, this.value});

  final _JsonBodyStatus status;
  final String? text;
  final Object? value;
}

enum _JsonRowKind { node, more, close }

class _JsonRow {
  const _JsonRow.node({
    required this.depth,
    required this.id,
    required this.path,
    required this.value,
    required this.length,
    required this.canExpand,
    required this.expanded,
    this.label,
  }) : kind = _JsonRowKind.node,
       hidden = 0,
       closeText = null;

  const _JsonRow.more({required this.depth, required this.hidden})
    : kind = _JsonRowKind.more,
      id = '',
      path = '',
      value = null,
      length = 0,
      canExpand = false,
      expanded = false,
      label = null,
      closeText = null;

  const _JsonRow.close({required this.depth, required String text})
    : kind = _JsonRowKind.close,
      id = '',
      path = '',
      value = null,
      length = 0,
      canExpand = false,
      expanded = false,
      label = null,
      hidden = 0,
      closeText = text;

  final _JsonRowKind kind;
  final int depth;
  final String id;
  final String path;
  final Object? value;
  final String? label;
  final int length;
  final bool canExpand;
  final bool expanded;
  final int hidden;
  final String? closeText;
}

class _JsonTreeView extends StatefulWidget {
  const _JsonTreeView({required this.value});

  final Object? value;

  @override
  State<_JsonTreeView> createState() => _JsonTreeViewState();
}

class _JsonTreeViewState extends State<_JsonTreeView> {
  final Set<String> _expanded = {'root'};
  List<_JsonRow>? _rows;

  @override
  void didUpdateWidget(_JsonTreeView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.value, widget.value)) {
      _expanded
        ..clear()
        ..add('root');
      _rows = null;
    }
  }

  void _toggle(String id) {
    setState(() {
      if (!_expanded.remove(id)) _expanded.add(id);
      _rows = null;
    });
  }

  List<_JsonRow> _flatten() {
    final rows = <_JsonRow>[];
    _flattenNode(
      value: widget.value,
      id: 'root',
      path: 'root',
      depth: 0,
      label: null,
      rows: rows,
    );
    return rows;
  }

  void _flattenNode({
    required Object? value,
    required String id,
    required String path,
    required int depth,
    required String? label,
    required List<_JsonRow> rows,
  }) {
    final isMap = value is Map;
    final isList = value is List;
    final length = isMap
        ? value.length
        : isList
        ? value.length
        : 0;
    final expanded = _expanded.contains(id);
    final canExpand = (isMap || isList) && length > 0 && depth < _maxJsonDepth;
    rows.add(
      _JsonRow.node(
        depth: depth,
        id: id,
        path: path,
        value: value,
        label: label,
        length: length,
        canExpand: canExpand,
        expanded: expanded,
      ),
    );
    if (!canExpand || !expanded) return;

    final shown = length > _maxJsonChildren ? _maxJsonChildren : length;
    var index = 0;
    if (value is Map) {
      for (final entry in value.entries) {
        if (index >= shown) break;
        final key = '${entry.key}';
        _flattenNode(
          value: entry.value,
          id: '$id|k${key.length}:$key',
          path: '$path/$key',
          depth: depth + 1,
          label: key,
          rows: rows,
        );
        index++;
      }
    } else if (value is List) {
      for (final item in value) {
        if (index >= shown) break;
        final key = '$index';
        _flattenNode(
          value: item,
          id: '$id|i${key.length}:$key',
          path: '$path/$key',
          depth: depth + 1,
          label: key,
          rows: rows,
        );
        index++;
      }
    }

    if (length > shown) {
      rows.add(_JsonRow.more(depth: depth + 1, hidden: length - shown));
    }
    rows.add(_JsonRow.close(depth: depth + 1, text: isMap ? '}' : ']'));
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final rows = _rows ??= _flatten();
    return ListView.builder(
      padding: const EdgeInsets.all(HtkSpace.x3),
      itemCount: rows.length,
      itemBuilder: (context, index) => _buildRow(rows[index], c),
    );
  }

  Widget _buildRow(_JsonRow row, HtkPalette c) {
    final indent = Padding(
      padding: EdgeInsets.only(left: 14.0 * row.depth),
      child: _buildRowContent(row, c),
    );
    return indent;
  }

  Widget _buildRowContent(_JsonRow row, HtkPalette c) {
    switch (row.kind) {
      case _JsonRowKind.more:
        return Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Text(
            '… ${row.hidden} more',
            style: HtkType.dataStyle.copyWith(color: c.textTertiary),
          ),
        );
      case _JsonRowKind.close:
        return Text(
          row.closeText ?? '',
          style: HtkType.dataStyle.copyWith(color: c.textTertiary),
        );
      case _JsonRowKind.node:
        break;
    }

    final value = row.value;
    final isMap = value is Map;
    final isList = value is List;
    final isCollection = isMap || isList;
    final canExpand = row.canExpand;
    return MouseRegion(
      cursor: canExpand ? SystemMouseCursors.click : SystemMouseCursors.basic,
      child: GestureDetector(
        key: canExpand ? ValueKey('json-toggle-${row.path}') : null,
        behavior: HitTestBehavior.opaque,
        onTap: canExpand ? () => _toggle(row.id) : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: 14,
                child: Text(
                  canExpand ? (row.expanded ? '▾' : '▸') : ' ',
                  style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                ),
              ),
              if (row.label != null) ...[
                Text(
                  jsonEncode(row.label),
                  style: HtkType.dataStyle.copyWith(
                    color: c.info,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                Text(
                  ': ',
                  style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                ),
              ],
              if (isCollection)
                Expanded(
                  child: Text(
                    _collectionSummary(value, row.length, row.expanded),
                    style: HtkType.dataStyle.copyWith(
                      color: c.textSecondary,
                      height: 1.4,
                    ),
                  ),
                )
              else
                Expanded(
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Flexible(
                        child: Text(
                          _scalarValue(value),
                          style: HtkType.dataStyle.copyWith(
                            color: c.textPrimary,
                            height: 1.4,
                          ),
                        ),
                      ),
                      Text(
                        '  ${_typeName(value)}',
                        style: HtkType.dataStyle.copyWith(
                          color: c.textTertiary,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

String _collectionSummary(Object? value, int length, bool expanded) {
  if (value is Map) {
    final summary = 'object · $length ${length == 1 ? 'key' : 'keys'}';
    return expanded ? '{$summary' : '{$summary}';
  }
  final summary = 'array · $length ${length == 1 ? 'item' : 'items'}';
  return expanded ? '[$summary' : '[$summary]';
}

String _scalarValue(Object? value) {
  if (value == null) return 'null';
  if (value is String) {
    final clipped = value.length > _maxScalarChars
        ? '${value.substring(0, _maxScalarChars)}…'
        : value;
    return jsonEncode(clipped);
  }
  if (value is bool) return value ? 'true' : 'false';
  if (value is num) return '$value';
  return '$value';
}

String _typeName(Object? value) {
  if (value == null) return 'null';
  if (value is String) return 'string';
  if (value is bool) return 'boolean';
  if (value is num) return 'number';
  if (value is List) return 'array';
  if (value is Map) return 'object';
  return value.runtimeType.toString();
}

// ---------------------------------------------------------------------------
// Form
// ---------------------------------------------------------------------------

class _TableHeaderRow extends StatelessWidget {
  const _TableHeaderRow({
    required this.c,
    required this.first,
    required this.second,
  });

  final HtkPalette c;
  final String first;
  final String second;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      child: Row(
        children: [
          SizedBox(width: 180, child: HtkLabel(first, color: c.textTertiary)),
          HtkLabel(second, color: c.textTertiary),
        ],
      ),
    );
  }
}

class _FormRow extends StatelessWidget {
  const _FormRow({super.key, required this.name, required this.value});

  final String name;
  final String value;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 180,
            child: Text(
              name,
              style: HtkType.dataStyle.copyWith(
                color: c.textSecondary,
                height: 1.4,
              ),
            ),
          ),
          Expanded(
            child: Text(
              value,
              style: HtkType.dataStyle.copyWith(
                color: c.textPrimary,
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

List<(String, String)> _parseForm(String body) {
  final pairs = <(String, String)>[];
  for (final pair in body.split('&')) {
    if (pair.isEmpty) continue;
    final equals = pair.indexOf('=');
    final key = equals < 0 ? pair : pair.substring(0, equals);
    final value = equals < 0 ? '' : pair.substring(equals + 1);
    pairs.add((_decodeForm(key), _decodeForm(value)));
  }
  return pairs;
}

String _decodeForm(String value) {
  try {
    return Uri.decodeQueryComponent(value);
  } catch (_) {
    return value;
  }
}

// ---------------------------------------------------------------------------
// Multipart
// ---------------------------------------------------------------------------

class _MultipartPartCard extends StatelessWidget {
  const _MultipartPartCard({
    super.key,
    required this.index,
    required this.part,
  });

  final int index;
  final MultipartPart part;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final preview = isProbablyText(part.body) ? _textPreview(part.body) : null;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: c.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Text(
                part.name.isEmpty ? '(unnamed)' : part.name,
                style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
              ),
              if (part.filename != null) ...[
                const SizedBox(width: HtkSpace.x2),
                Flexible(
                  child: Text(
                    part.filename!,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(color: c.info),
                  ),
                ),
              ],
              const SizedBox(width: HtkSpace.x2),
              if (part.contentType != null)
                Flexible(
                  child: Text(
                    part.contentType!,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                  ),
                ),
              const SizedBox(width: HtkSpace.x2),
              Text(
                describeBytes(part.body.length),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ),
          if (part.headers.isNotEmpty) ...[
            const SizedBox(height: HtkSpace.x2),
            for (final entry in part.headers.entries)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 1),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    SizedBox(
                      width: 150,
                      child: Text(
                        entry.key,
                        style: HtkType.dataStyle.copyWith(
                          color: c.textTertiary,
                        ),
                      ),
                    ),
                    Expanded(
                      child: Text(
                        entry.value,
                        style: HtkType.dataStyle.copyWith(
                          color: c.textSecondary,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
          ],
          const SizedBox(height: HtkSpace.x2),
          if (preview != null)
            Container(
              padding: const EdgeInsets.all(HtkSpace.x2),
              decoration: BoxDecoration(
                color: c.canvas,
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Text(
                preview,
                style: HtkType.dataStyle.copyWith(
                  color: c.textPrimary,
                  height: 1.4,
                ),
              ),
            )
          else
            Container(
              padding: const EdgeInsets.all(HtkSpace.x2),
              decoration: BoxDecoration(
                color: c.canvas,
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(
                    'binary · ${describeBytes(part.body.length)}',
                    style: HtkType.dataStyle.copyWith(color: c.warn),
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    hexDump(part.body, maxBytes: 256),
                    style: HtkType.dataStyle.copyWith(
                      color: c.textSecondary,
                      height: 1.4,
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

String _textPreview(Uint8List bytes) {
  if (bytes.isEmpty) return '(empty part)';
  final text = utf8.decode(
    bytes.length > _partPreviewLimit
        ? Uint8List.sublistView(bytes, 0, _partPreviewLimit)
        : bytes,
    allowMalformed: true,
  );
  return bytes.length > _partPreviewLimit
      ? '$text\n… preview limited to ${describeBytes(_partPreviewLimit)}'
      : text;
}

// ---------------------------------------------------------------------------
// gRPC
// ---------------------------------------------------------------------------

class _GrpcMessageCard extends StatelessWidget {
  const _GrpcMessageCard({
    super.key,
    required this.index,
    required this.message,
    this.pathPrefix,
    this.protoSchema,
    this.protoMessage,
  });

  final int index;
  final GrpcMessage message;
  final String? pathPrefix;
  final ProtoSchema? protoSchema;
  final String? protoMessage;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final body = message.payload;
    final looksText = isProbablyText(body);
    final text = looksText
        ? utf8.decode(
            body.length > _grpcPreviewLimit
                ? Uint8List.sublistView(body, 0, _grpcPreviewLimit)
                : body,
            allowMalformed: true,
          )
        : null;
    final decodedJson = text == null ? null : tryDecodeJson(text);
    final isJsonPayload = decodedJson?.valid ?? false;
    final pretty = isJsonPayload ? prettyJson(decodedJson!.value) : null;

    ProtobufDecode? protobuf;
    final decompressedOrPlain = !message.compressed || message.decompressed;
    String? transcript;
    String? schemaError;
    final schema = protoSchema;
    final schemaMessage = protoMessage;
    if (schema != null && schemaMessage != null && decompressedOrPlain) {
      try {
        transcript = schema.decodeToString(body, schemaMessage);
      } on Object catch (failure) {
        schemaError = failure.toString();
      }
    }
    if (transcript == null &&
        pretty == null &&
        text == null &&
        decompressedOrPlain) {
      final decoded = decodeProtobuf(
        body,
        maxDepth: _maxProtobufDepth,
        maxFields: _maxProtobufFields,
      );
      if (decoded.error == null && decoded.fields.isNotEmpty) {
        protobuf = decoded;
      }
    }

    final preview = pretty ?? text;
    final schemaLabel = schema == null || schemaMessage == null
        ? null
        : _BodyInspectorViewState._protoShortName(schema, schemaMessage);
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: c.hairline),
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
              if (schemaLabel != null) ...[
                _InlineTag(label: schemaLabel, color: c.signal),
                const SizedBox(width: HtkSpace.x2),
              ],
              _InlineTag(
                label: message.decompressed
                    ? 'decompressed'
                    : message.compressed
                    ? 'compressed'
                    : 'uncompressed',
                color: message.decompressionError != null
                    ? c.danger
                    : message.compressed && !message.decompressed
                    ? c.warn
                    : c.textTertiary,
              ),
              const SizedBox(width: HtkSpace.x2),
              Text(
                describeBytes(body.length),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
              const Spacer(),
              HtkLabel(
                transcript != null
                    ? 'proto'
                    : isJsonPayload
                    ? 'json'
                    : text != null
                    ? 'utf-8'
                    : protobuf != null
                    ? 'wire'
                    : 'hex',
                color: transcript != null ? c.signal : c.textTertiary,
              ),
            ],
          ),
          if (message.decompressionError != null) ...[
            _TruncationNote(message.decompressionError!),
            const SizedBox(height: HtkSpace.x2),
          ],
          if (schemaError != null) ...[
            _TruncationNote(
              'Could not decode as ${schemaLabel ?? 'the selected message'}: '
              '$schemaError',
            ),
            const SizedBox(height: HtkSpace.x2),
          ],
          Container(
            padding: const EdgeInsets.all(HtkSpace.x2),
            decoration: BoxDecoration(
              color: c.canvas,
              borderRadius: const BorderRadius.all(HtkRadius.control),
            ),
            child: transcript != null
                ? Text(
                    transcript.isEmpty
                        ? '(empty ${schemaLabel ?? 'message'})'
                        : transcript,
                    key: const ValueKey('grpc-schema-text'),
                    style: HtkType.dataStyle.copyWith(
                      color: c.textPrimary,
                      height: 1.4,
                    ),
                  )
                : protobuf != null
                ? _WireTree(
                    fields: protobuf.fields,
                    path: pathPrefix ?? 'grpc-$index',
                  )
                : Text(
                    preview ?? hexDump(body, maxBytes: _grpcPreviewLimit),
                    style: HtkType.dataStyle.copyWith(
                      color: c.textPrimary,
                      height: 1.4,
                    ),
                  ),
          ),
          if (body.length > _grpcPreviewLimit && text != null) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              'Preview limited to ${describeBytes(_grpcPreviewLimit)}.',
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
          ],
          if (protobuf?.truncated == true) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              'Wire decoding stopped at the depth or field cap.',
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
          ],
        ],
      ),
    );
  }
}

class _GrpcTrailersCard extends StatelessWidget {
  const _GrpcTrailersCard({required this.trailers});

  final Map<String, String> trailers;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      key: const ValueKey('grpc-trailers'),
      padding: const EdgeInsets.all(HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: c.hairline),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Text(
                'Trailers',
                style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
              ),
              const SizedBox(width: HtkSpace.x2),
              _InlineTag(label: 'trailer frame', color: c.patch),
              const Spacer(),
              Text(
                '${trailers.length} ${trailers.length == 1 ? 'field' : 'fields'}',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          for (final entry in trailers.entries)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 1),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 160,
                    child: Text(
                      entry.key,
                      style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                    ),
                  ),
                  Expanded(
                    child: Text(
                      entry.value,
                      style: HtkType.dataStyle.copyWith(
                        color: c.textPrimary,
                        height: 1.4,
                      ),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Protobuf wire tree
// ---------------------------------------------------------------------------

class _WireTree extends StatelessWidget {
  const _WireTree({required this.fields, required this.path});

  final List<ProtobufField> fields;
  final String path;

  @override
  Widget build(BuildContext context) {
    final shown = fields.length > _maxJsonChildren
        ? _maxJsonChildren
        : fields.length;
    final c = HtkTheme.of(context).c;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < shown; i++)
          _WireFieldNode(field: fields[i], path: '$path/$i'),
        if (fields.length > shown) ...[
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 2),
            child: Text(
              '… ${fields.length - shown} more fields',
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
          ),
        ],
      ],
    );
  }
}

class _WireFieldNode extends StatefulWidget {
  const _WireFieldNode({required this.field, required this.path});

  final ProtobufField field;
  final String path;

  @override
  State<_WireFieldNode> createState() => _WireFieldNodeState();
}

class _WireFieldNodeState extends State<_WireFieldNode> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final field = widget.field;
    final nested = field.message;
    final canExpand = nested != null && nested.isNotEmpty;

    final row = MouseRegion(
      cursor: canExpand ? SystemMouseCursors.click : SystemMouseCursors.basic,
      child: GestureDetector(
        key: canExpand ? ValueKey('wire-toggle-${widget.path}') : null,
        behavior: HitTestBehavior.opaque,
        onTap: canExpand ? () => setState(() => _expanded = !_expanded) : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: 14,
                child: Text(
                  canExpand ? (_expanded ? '▾' : '▸') : ' ',
                  style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                ),
              ),
              SizedBox(
                width: 72,
                child: Text(
                  'field ${field.number}',
                  style: HtkType.dataStyle.copyWith(
                    color: c.info,
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ),
              SizedBox(
                width: 118,
                child: Text(
                  '${protobufWireTypeLabel(field.wireType)} · '
                  'wire ${field.wireType}',
                  style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                ),
              ),
              Expanded(child: _wireValue(field, c)),
            ],
          ),
        ),
      ),
    );

    if (!canExpand || !_expanded) return row;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        row,
        Padding(
          padding: const EdgeInsets.only(left: 14),
          child: _WireTree(fields: nested, path: widget.path),
        ),
      ],
    );
  }

  Widget _wireValue(ProtobufField field, HtkPalette c) {
    final style = HtkType.dataStyle.copyWith(color: c.textPrimary, height: 1.4);
    if (field.varint != null) {
      return Text(
        '${_unsignedDecimal(field.varint!, 64)}'
        '  ${_unsignedHex(field.varint!, 64)}',
        style: style,
      );
    }
    if (field.fixed != null) {
      final bits = field.wireType == 1 ? 64 : 32;
      return Text(
        '${_unsignedHex(field.fixed!, bits)}'
        '  ${_unsignedDecimal(field.fixed!, bits)}',
        style: style,
      );
    }
    if (field.text != null) {
      final text = field.text!;
      final clipped = text.length > _maxScalarChars
          ? '${text.substring(0, _maxScalarChars)}…'
          : text;
      return Text(jsonEncode(clipped), style: style);
    }
    if (field.message != null) {
      final count = field.message!.length;
      return Text(
        'message · $count ${count == 1 ? 'field' : 'fields'}'
        '${field.truncated ? ' · truncated' : ''}',
        style: HtkType.dataStyle.copyWith(color: c.textSecondary, height: 1.4),
      );
    }
    final bytes = field.bytes ?? Uint8List(0);
    return Text(
      bytes.isEmpty
          ? '(empty)'
          : '${_compactHex(bytes)}${field.truncated ? ' · truncated' : ''}',
      style: HtkType.dataStyle.copyWith(color: c.textSecondary, height: 1.4),
    );
  }
}

String _compactHex(Uint8List bytes, {int maxBytes = _maxWireHexBytes}) {
  final shown = bytes.length <= maxBytes ? bytes.length : maxBytes;
  final parts = <String>[
    for (var i = 0; i < shown; i++) bytes[i].toRadixString(16).padLeft(2, '0'),
  ];
  final hex = parts.join(' ');
  return bytes.length > maxBytes ? '$hex … (${bytes.length} B)' : hex;
}

BigInt _unsigned(int value, int bits) =>
    BigInt.from(value) & ((BigInt.one << bits) - BigInt.one);

String _unsignedDecimal(int value, int bits) =>
    _unsigned(value, bits).toString();

String _unsignedHex(int value, int bits) {
  final digits = bits ~/ 4;
  return '0x${_unsigned(value, bits).toRadixString(16).padLeft(digits, '0')}';
}

// ---------------------------------------------------------------------------
// Image dimension sniffing (synchronous, no image decode required)
// ---------------------------------------------------------------------------

({int width, int height})? _imageDimensions(Uint8List bytes) {
  try {
    if (bytes.length >= 24 &&
        bytes[0] == 0x89 &&
        bytes[1] == 0x50 &&
        bytes[2] == 0x4E &&
        bytes[3] == 0x47) {
      final width = _u32be(bytes, 16);
      final height = _u32be(bytes, 20);
      if (width > 0 && height > 0) return (width: width, height: height);
    }
    if (bytes.length >= 10 && _ascii(bytes, 0, 3) == 'GIF') {
      final width = _u16le(bytes, 6);
      final height = _u16le(bytes, 8);
      if (width > 0 && height > 0) return (width: width, height: height);
    }
    if (bytes.length >= 26 && _ascii(bytes, 0, 2) == 'BM') {
      final width = _u32le(bytes, 18);
      final height = _u32le(bytes, 22).abs();
      if (width > 0 && height > 0) return (width: width, height: height);
    }
    if (bytes.length >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8) {
      final jpeg = _jpegDimensions(bytes);
      if (jpeg != null) return jpeg;
    }
    if (bytes.length >= 30 &&
        _ascii(bytes, 0, 4) == 'RIFF' &&
        _ascii(bytes, 8, 4) == 'WEBP') {
      final chunk = _ascii(bytes, 12, 4);
      if (chunk == 'VP8X') {
        final width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        final height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return (width: width, height: height);
      }
      if (chunk == 'VP8L' && bytes[20] == 0x2F && bytes.length >= 25) {
        final bits =
            bytes[21] |
            (bytes[22] << 8) |
            (bytes[23] << 16) |
            (bytes[24] << 24);
        final width = (bits & 0x3FFF) + 1;
        final height = ((bits >> 14) & 0x3FFF) + 1;
        return (width: width, height: height);
      }
      if (chunk == 'VP8 ') {
        final width = _u16le(bytes, 26) & 0x3FFF;
        final height = _u16le(bytes, 28) & 0x3FFF;
        if (width > 0 && height > 0) return (width: width, height: height);
      }
    }
    final text = utf8.decode(bytes, allowMalformed: true);
    if (text.trimLeft().startsWith('<svg')) {
      final width = RegExp(
        r'''\bwidth\s*=\s*["']\s*([0-9.]+)''',
        caseSensitive: false,
      ).firstMatch(text);
      final height = RegExp(
        r'''\bheight\s*=\s*["']\s*([0-9.]+)''',
        caseSensitive: false,
      ).firstMatch(text);
      if (width != null && height != null) {
        final w = double.tryParse(width.group(1)!);
        final h = double.tryParse(height.group(1)!);
        if (w != null && h != null && w > 0 && h > 0) {
          return (width: w.round(), height: h.round());
        }
      }
      final viewBox = RegExp(
        r'''\bviewBox\s*=\s*["']\s*[0-9.+-]+\s+[0-9.+-]+\s+([0-9.]+)\s+([0-9.]+)''',
        caseSensitive: false,
      ).firstMatch(text);
      if (viewBox != null) {
        final w = double.tryParse(viewBox.group(1)!);
        final h = double.tryParse(viewBox.group(2)!);
        if (w != null && h != null && w > 0 && h > 0) {
          return (width: w.round(), height: h.round());
        }
      }
    }
  } catch (_) {
    // Unknown or malformed image: dimensions are optional metadata.
  }
  return null;
}

({int width, int height})? _jpegDimensions(Uint8List bytes) {
  var index = 2;
  while (index + 9 < bytes.length) {
    if (bytes[index] != 0xFF) {
      index++;
      continue;
    }
    var marker = bytes[index + 1];
    while (marker == 0xFF) {
      index++;
      if (index + 1 >= bytes.length) return null;
      marker = bytes[index + 1];
    }
    if (marker == 0xD8 || marker == 0xD9) {
      index += 2;
      continue;
    }
    if (index + 4 > bytes.length) return null;
    final segmentLength = _u16be(bytes, index + 2);
    if (segmentLength < 2) return null;
    if ((marker >= 0xC0 && marker <= 0xC3) ||
        (marker >= 0xC5 && marker <= 0xC7) ||
        (marker >= 0xC9 && marker <= 0xCB) ||
        (marker >= 0xCD && marker <= 0xCF)) {
      if (index + 9 > bytes.length) return null;
      final height = _u16be(bytes, index + 5);
      final width = _u16be(bytes, index + 7);
      if (width > 0 && height > 0) return (width: width, height: height);
      return null;
    }
    index += 2 + segmentLength;
  }
  return null;
}

int _u16be(Uint8List bytes, int offset) =>
    (bytes[offset] << 8) | bytes[offset + 1];

int _u32be(Uint8List bytes, int offset) =>
    (bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3];

int _u16le(Uint8List bytes, int offset) =>
    bytes[offset] | (bytes[offset + 1] << 8);

int _u32le(Uint8List bytes, int offset) =>
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24);

String _ascii(Uint8List bytes, int offset, int length) =>
    String.fromCharCodes(bytes, offset, offset + length);

// ---------------------------------------------------------------------------
// Save naming
// ---------------------------------------------------------------------------

String _extensionFor(BodyKind kind, String? contentType) {
  switch (kind) {
    case BodyKind.json:
      return 'json';
    case BodyKind.text:
    case BodyKind.form:
      return 'txt';
    case BodyKind.html:
      return 'html';
    case BodyKind.xml:
      return 'xml';
    case BodyKind.image:
      return _imageExtension(contentType);
    case BodyKind.multipart:
    case BodyKind.grpc:
    case BodyKind.binary:
      return 'bin';
    case BodyKind.protobuf:
      return 'pb';
  }
}

String _imageExtension(String? contentType) {
  final raw = contentType ?? '';
  final semicolon = raw.indexOf(';');
  final essence = (semicolon < 0 ? raw : raw.substring(0, semicolon))
      .trim()
      .toLowerCase();
  final slash = essence.indexOf('/');
  var subtype = slash < 0 ? essence : essence.substring(slash + 1);
  subtype = subtype.split('+').first;
  if (subtype == 'jpeg') return 'jpg';
  if (subtype == 'svg' || (contentType ?? '').toLowerCase().contains('svg')) {
    return 'svg';
  }
  if (subtype == 'x-icon' || subtype == 'vnd.microsoft.icon') return 'ico';
  final cleaned = subtype.replaceAll(RegExp(r'[^a-z0-9]'), '');
  return cleaned.isEmpty ? 'img' : cleaned;
}
