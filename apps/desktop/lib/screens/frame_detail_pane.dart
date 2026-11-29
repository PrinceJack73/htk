/// Standalone detail view for a single captured WebSocket frame.
///
/// Given a [WebSocketFrame] and a payload loader, this pane shows the frame
/// header, decodes the stored payload as text, JSON or hex, and offers inline
/// copy/save actions. It owns no daemon connection: the caller injects
/// `loadPayload`, which makes the pane usable from the live inspector, a
/// stored-session viewer or tests.
///
/// Design-system widgets only; deliberately no Material.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/tokens.dart';
import '../src/proto/htk.pb.dart';

/// Which representation of the payload is shown.
enum FrameViewMode { text, json, hex }

class FrameDetailPane extends StatefulWidget {
  const FrameDetailPane({
    super.key,
    required this.frame,
    required this.loadPayload,
    this.saveDirectory,
    this.onEditAndSend,
  });

  final WebSocketFrame frame;
  final Future<Uint8List> Function(String blobId) loadPayload;

  /// Defaults to the user's Downloads directory; injectable for tests.
  final String? saveDirectory;

  /// Opens the composer with a copy of this frame. Null while the tunnel is
  /// closed or for frames the composer cannot send (continuations, close).
  final VoidCallback? onEditAndSend;

  @override
  State<FrameDetailPane> createState() => _FrameDetailPaneState();
}

class _FrameDetailPaneState extends State<FrameDetailPane> {
  /// Largest payload slice rendered/copied. Beyond this the pane notes how
  /// much was omitted instead of freezing the UI on a multi-megabyte frame.
  static const int _displayCap = 256 * 1024;

  static const Duration _confirmation = Duration(milliseconds: 1500);

  FrameViewMode _mode = FrameViewMode.text;

  Uint8List? _bytes;
  bool _loading = false;
  String? _loadError;
  int _loadToken = 0;

  String? _text;
  String? _prettyJson;
  String? _hexDump;

  Timer? _copiedTimer;
  bool _copied = false;

  String? _savedPath;
  String? _saveError;

  bool get _hasBlob => widget.frame.payloadBlobId.isNotEmpty;

  bool get _isTruncated =>
      widget.frame.payloadTruncated || widget.frame.truncated;

  /// The frame that owns the complete payload of a reassembled message.
  bool get _isMessageStart =>
      widget.frame.reassembled &&
      widget.frame.messageFirstSequence.toInt() ==
          widget.frame.sequence.toInt();

  /// A continuation frame: metadata/preview only, payload lives on the start.
  bool get _isContinuation => widget.frame.reassembled && !_isMessageStart;

  /// Declared message size, falling back to the frame length for standalone
  /// frames.
  int get _messageBytes {
    final bytes = widget.frame.messageBytes.toInt();
    return bytes > 0 ? bytes : widget.frame.length.toInt();
  }

  @override
  void initState() {
    super.initState();
    if (_hasBlob) unawaited(_load());
  }

  @override
  void didUpdateWidget(FrameDetailPane oldWidget) {
    super.didUpdateWidget(oldWidget);
    final previous = oldWidget.frame;
    final next = widget.frame;
    final changed = previous.payloadBlobId != next.payloadBlobId ||
        previous.sequence != next.sequence ||
        previous.payloadSize != next.payloadSize ||
        previous.messageBytes != next.messageBytes ||
        previous.messageFirstSequence != next.messageFirstSequence ||
        previous.reassembled != next.reassembled;
    if (!changed) return;
    _resetPayload();
    if (_hasBlob) unawaited(_load());
  }

  @override
  void dispose() {
    _copiedTimer?.cancel();
    _loadToken++;
    super.dispose();
  }

  void _resetPayload() {
    _loadToken++;
    _bytes = null;
    _loading = false;
    _loadError = null;
    _text = null;
    _prettyJson = null;
    _hexDump = null;
    _mode = FrameViewMode.text;
    _copied = false;
    _copiedTimer?.cancel();
    _savedPath = null;
    _saveError = null;
  }

  Future<void> _load() async {
    final blobId = widget.frame.payloadBlobId;
    if (blobId.isEmpty) return;
    final token = ++_loadToken;
    setState(() {
      _loading = true;
      _loadError = null;
      _bytes = null;
      _savedPath = null;
      _saveError = null;
    });
    try {
      final bytes = await widget.loadPayload(blobId);
      if (!mounted || token != _loadToken) return;
      _decode(bytes);
      setState(() {
        _loading = false;
      });
    } catch (error) {
      if (!mounted || token != _loadToken) return;
      setState(() {
        _loading = false;
        _loadError = '$error';
      });
    }
  }

  void _decode(Uint8List bytes) {
    _bytes = bytes;
    final text = utf8.decode(bytes, allowMalformed: true);
    _text = text;
    _prettyJson = _prettyPrintJson(text);
    final shown = bytes.length > _displayCap
        ? Uint8List.sublistView(bytes, 0, _displayCap)
        : bytes;
    _hexDump = _buildHexDump(shown);
  }

  static String? _prettyPrintJson(String text) {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return null;
    try {
      final value = jsonDecode(trimmed);
      if (value is! Map && value is! List) return null;
      return const JsonEncoder.withIndent('  ').convert(value);
    } on FormatException {
      return null;
    }
  }

  static String _buildHexDump(Uint8List bytes) {
    final out = StringBuffer();
    for (var offset = 0; offset < bytes.length; offset += 16) {
      final end = offset + 16 < bytes.length ? offset + 16 : bytes.length;
      out.write(offset.toRadixString(16).padLeft(8, '0'));
      out.write('  ');
      for (var i = 0; i < 16; i++) {
        if (offset + i < end) {
          out.write(bytes[offset + i].toRadixString(16).padLeft(2, '0'));
        } else {
          out.write('  ');
        }
        if (i == 7) {
          out.write('  ');
        } else {
          out.write(' ');
        }
      }
      out.write(' |');
      for (var i = offset; i < end; i++) {
        final byte = bytes[i];
        out.write(byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.');
      }
      out.write('|');
      if (end < bytes.length) out.write('\n');
    }
    return out.toString();
  }

  static String _opcodeLabel(int opcode) => switch (opcode) {
        0 => 'Continuation',
        1 => 'Text',
        2 => 'Binary',
        8 => 'Close',
        9 => 'Ping',
        10 => 'Pong',
        final other => '0x${other.toRadixString(16)}',
      };

  static String _timeLabel(WebSocketFrame frame) {
    if (!frame.hasTimestampMs() || frame.timestampMs == 0) return '—';
    final time = DateTime.fromMillisecondsSinceEpoch(
      frame.timestampMs.toInt(),
    ).toLocal();
    String two(int value) => value.toString().padLeft(2, '0');
    return '${two(time.hour)}:${two(time.minute)}:${two(time.second)}'
        '.${time.millisecond.toString().padLeft(3, '0')}';
  }

  static String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) {
      final kib = bytes / 1024;
      return '${kib.toStringAsFixed(kib >= 100 ? 0 : 1)} KiB';
    }
    final mib = bytes / (1024 * 1024);
    return '${mib.toStringAsFixed(mib >= 100 ? 0 : 1)} MiB';
  }

  Future<void> _copy(String text) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    _copiedTimer?.cancel();
    setState(() => _copied = true);
    _copiedTimer = Timer(_confirmation, () {
      if (mounted) setState(() => _copied = false);
    });
  }

  String get _copyText {
    final bytes = _bytes;
    if (bytes == null) return '';
    return switch (_mode) {
      FrameViewMode.text => _text ?? '',
      FrameViewMode.json => _prettyJson ?? _text ?? '',
      FrameViewMode.hex => _hexString(bytes),
    };
  }

  static String _hexString(Uint8List bytes) {
    final shown = bytes.length > _displayCap
        ? Uint8List.sublistView(bytes, 0, _displayCap)
        : bytes;
    return shown
        .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
        .join(' ');
  }

  String get _saveExtension => switch (_mode) {
        FrameViewMode.text => 'txt',
        FrameViewMode.json => 'json',
        FrameViewMode.hex => 'bin',
      };

  void _save() {
    final bytes = _bytes;
    if (bytes == null) return;
    setState(() {
      _savedPath = null;
      _saveError = null;
    });
    try {
      final directory = widget.saveDirectory ?? _defaultSaveDirectory();
      final file = File(
        '$directory${Platform.pathSeparator}'
        'ws-frame-${widget.frame.sequence.toInt()}.$_saveExtension',
      );
      file.parent.createSync(recursive: true);
      final data = switch (_mode) {
        FrameViewMode.text =>
          Uint8List.fromList(utf8.encode(_text ?? '')),
        FrameViewMode.json =>
          Uint8List.fromList(utf8.encode(_prettyJson ?? _text ?? '')),
        FrameViewMode.hex => bytes,
      };
      // Synchronous so the click-to-confirmation path has no partially
      // written window; the pane caps what it renders, and saves are explicit.
      file.writeAsBytesSync(data, flush: true);
      if (!mounted) return;
      setState(() {
        _savedPath = file.path;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _saveError = '$error';
      });
    }
  }

  static String _defaultSaveDirectory() {
    final home = Platform.environment['HOME'];
    if (home == null || home.isEmpty) return Directory.current.path;
    final downloads = '$home${Platform.pathSeparator}Downloads';
    try {
      Directory(downloads).createSync(recursive: true);
      return downloads;
    } catch (_) {
      return home;
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      color: c.canvas,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _header(c),
          const Hairline(),
          Expanded(child: _body(c)),
        ],
      ),
    );
  }

  Widget _header(HtkPalette c) {
    final frame = widget.frame;
    final direction = frame.clientToServer
        ? 'Client → Server'
        : 'Server → Client';
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      color: c.surface,
      child: Wrap(
        spacing: HtkSpace.x4,
        runSpacing: HtkSpace.x1,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(
            direction,
            key: const ValueKey('frame-direction'),
            style: HtkType.bodyMedium.copyWith(color: c.signal),
          ),
          Text(
            _opcodeLabel(frame.opcode),
            key: const ValueKey('frame-opcode'),
            style: HtkType.numeric.copyWith(color: c.textPrimary),
          ),
          Text(
            '${frame.length.toInt()} B',
            key: const ValueKey('frame-length'),
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          if (frame.reassembled)
            Text(
              _isMessageStart
                  ? 'message ${_formatBytes(_messageBytes)}'
                  : 'message #${frame.messageFirstSequence} · '
                        '${_formatBytes(_messageBytes)}',
              key: const ValueKey('frame-message-bytes'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          Text(
            _timeLabel(frame),
            key: const ValueKey('frame-time'),
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          if (frame.hasPayloadSize())
            Text(
              'payload ${_formatBytes(frame.payloadSize.toInt())}',
              key: const ValueKey('frame-payload-size'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          if (_isMessageStart) _Tag(label: 'reassembled', color: c.info),
          if (_isContinuation)
            _Tag(label: 'fragment #${frame.messageFirstSequence}', color: c.info),
          if (frame.injected) _Tag(label: 'injected', color: c.warn),
          if (widget.onEditAndSend != null)
            HtkButton(
              key: const ValueKey('frame-edit-and-send'),
              label: 'Edit & send',
              icon: HtkIcon.play,
              kind: HtkButtonKind.outline,
              onPressed: widget.onEditAndSend,
            ),
        ],
      ),
    );
  }

  Widget _body(HtkPalette c) {
    if (!_hasBlob) return _preview(c);
    if (_loading) {
      return _status(
        child: Text(
          'Loading payload…',
          key: const ValueKey('frame-loading'),
          style: HtkType.body.copyWith(color: c.textSecondary),
        ),
      );
    }
    final error = _loadError;
    if (error != null) {
      return _status(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'Could not load payload',
              key: const ValueKey('frame-load-error'),
              style: HtkType.bodyMedium.copyWith(color: c.danger),
            ),
            const SizedBox(height: HtkSpace.x1),
            Text(
              error,
              style: HtkType.dataStyle.copyWith(color: c.textTertiary),
            ),
            const SizedBox(height: HtkSpace.x3),
            HtkButton(
              key: const ValueKey('frame-retry'),
              label: 'Retry',
              kind: HtkButtonKind.outline,
              onPressed: () => unawaited(_load()),
            ),
          ],
        ),
      );
    }
    return _payload(c);
  }

  Widget _status({required Widget child}) {
    return Padding(
      padding: const EdgeInsets.all(HtkSpace.x4),
      child: Align(alignment: Alignment.topLeft, child: child),
    );
  }

  Widget _preview(HtkPalette c) {
    final frame = widget.frame;
    final preview = Uint8List.fromList(frame.preview);
    final note = _isContinuation
        ? 'Continuation fragment'
        : _isTruncated
        ? 'Payload truncated at capture'
        : 'Payload not captured';
    final detail = _isContinuation
        ? 'This fragment is part of message #${frame.messageFirstSequence}; the '
              'complete ${_formatBytes(_messageBytes)} payload is stored on its '
              'first frame.'
        : _isTruncated
        ? 'Only the first ${preview.length} B were retained; the rest was '
            'dropped by the capture budget.'
        : 'The daemon did not store this frame body; the preview below is all '
            'that was retained.';
    final previewText = frame.opcode == 2
        ? (preview.isEmpty ? 'No preview available' : _hexString(preview))
        : (preview.isEmpty
              ? 'No preview available'
              : utf8.decode(preview, allowMalformed: true));
    return Padding(
      padding: const EdgeInsets.all(HtkSpace.x4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            note,
            key: const ValueKey('frame-preview-note'),
            style: HtkType.bodyMedium.copyWith(
              color: _isTruncated ? c.warn : c.textSecondary,
            ),
          ),
          const SizedBox(height: HtkSpace.x1),
          Text(
            detail,
            style: HtkType.body.copyWith(color: c.textTertiary),
          ),
          const SizedBox(height: HtkSpace.x3),
          Expanded(
            child: _scrollingText(
              c,
              previewText,
              style: _dataStyle(c, frame.opcode == 2),
            ),
          ),
        ],
      ),
    );
  }

  Widget _payload(HtkPalette c) {
    final bytes = _bytes!;
    final hasJson = _prettyJson != null;
    final truncated = _isTruncated;
    final overCap = bytes.length > _displayCap;
    final notes = <Widget>[
      if (truncated)
        Text(
          'Stored first ${_formatBytes(widget.frame.hasPayloadSize() ? widget.frame.payloadSize.toInt() : bytes.length)} '
          'of ${_formatBytes(_isMessageStart ? _messageBytes : widget.frame.length.toInt())} '
          '— capture truncated',
          key: const ValueKey('frame-truncated-note'),
          style: HtkType.body.copyWith(color: c.warn),
        ),
      if (overCap)
        Text(
          'Showing first ${_formatBytes(_displayCap)} of '
          '${_formatBytes(bytes.length)}',
          key: const ValueKey('frame-display-cap-note'),
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
    ];
    final content = switch (_mode) {
      FrameViewMode.text => _scrollingText(
          c,
          _text ?? '',
          style: _dataStyle(c, false),
        ),
      FrameViewMode.json => _scrollingText(
          c,
          _prettyJson ?? '',
          style: _dataStyle(c, false),
        ),
      FrameViewMode.hex => _scrollingText(
          c,
          _hexDump ?? '',
          style: _dataStyle(c, true),
          hex: true,
        ),
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          padding: const EdgeInsets.symmetric(
            horizontal: HtkSpace.x3,
            vertical: HtkSpace.x1,
          ),
          color: c.surface,
          child: Wrap(
            spacing: HtkSpace.x3,
            runSpacing: HtkSpace.x1,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  HtkTab(
                    key: const ValueKey('frame-tab-text'),
                    label: 'Text',
                    selected: _mode == FrameViewMode.text,
                    onTap: () => setState(() => _mode = FrameViewMode.text),
                  ),
                  if (hasJson) ...[
                    const SizedBox(width: HtkSpace.x3),
                    HtkTab(
                      key: const ValueKey('frame-tab-json'),
                      label: 'JSON',
                      selected: _mode == FrameViewMode.json,
                      onTap: () => setState(() => _mode = FrameViewMode.json),
                    ),
                  ],
                  const SizedBox(width: HtkSpace.x3),
                  HtkTab(
                    key: const ValueKey('frame-tab-hex'),
                    label: 'Hex',
                    selected: _mode == FrameViewMode.hex,
                    onTap: () => setState(() => _mode = FrameViewMode.hex),
                  ),
                ],
              ),
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  HtkButton(
                    key: const ValueKey('frame-copy'),
                    label: 'Copy',
                    icon: HtkIcon.copy,
                    kind: HtkButtonKind.quiet,
                    onPressed: () => unawaited(_copy(_copyText)),
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('frame-save'),
                    label: 'Save',
                    kind: HtkButtonKind.quiet,
                    onPressed: _save,
                  ),
                  if (_copied) ...[
                    const SizedBox(width: HtkSpace.x2),
                    _Tag(label: 'Copied', color: c.signal),
                  ],
                ],
              ),
            ],
          ),
        ),
        const Hairline(),
        if (notes.isNotEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x4,
              vertical: HtkSpace.x2,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                for (final note in notes)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 2),
                    child: note,
                  ),
              ],
            ),
          ),
        if (_savedPath != null)
          Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x4,
              vertical: HtkSpace.x1,
            ),
            child: Text(
              'Saved to ${_savedPath!}',
              key: const ValueKey('frame-saved-path'),
              style: HtkType.dataStyle.copyWith(color: c.signal),
            ),
          ),
        if (_saveError != null)
          Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x4,
              vertical: HtkSpace.x1,
            ),
            child: Text(
              'Save failed: $_saveError',
              key: const ValueKey('frame-save-error'),
              style: HtkType.dataStyle.copyWith(color: c.danger),
            ),
          ),
        Expanded(child: content),
      ],
    );
  }

  TextStyle _dataStyle(HtkPalette c, bool monoGutter) => HtkType.dataStyle
      .copyWith(color: monoGutter ? c.textSecondary : c.textPrimary);

  Widget _scrollingText(
    HtkPalette c,
    String text, {
    required TextStyle style,
    bool hex = false,
  }) {
    return _SelectablePayload(
      text: text,
      style: style,
      selectionColor: c.signal.withValues(alpha: 0.25),
      hex: hex,
    );
  }
}

/// Read-only selectable text built directly on [EditableText].
///
/// `SelectableText`/`SelectionArea` live in Material, so this pane cannot use
/// them. [EditableText] is a widgets-layer primitive: no ink, no theme, no
/// Material localisations. Hex content is laid out on one line per row so the
/// offset/hex/ASCII columns stay aligned.
class _SelectablePayload extends StatefulWidget {
  const _SelectablePayload({
    required this.text,
    required this.style,
    required this.selectionColor,
    required this.hex,
  });

  final String text;
  final TextStyle style;
  final Color selectionColor;
  final bool hex;

  @override
  State<_SelectablePayload> createState() => _SelectablePayloadState();
}

class _SelectablePayloadState extends State<_SelectablePayload> {
  late final TextEditingController _controller =
      TextEditingController(text: widget.text);
  late final FocusNode _focusNode = FocusNode(
    debugLabel: 'frame-payload',
    skipTraversal: true,
  );

  @override
  void didUpdateWidget(_SelectablePayload oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text) {
      _controller.text = widget.text;
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    _focusNode.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        // Longest line × a slightly generous mono advance. JetBrains Mono at
        // 12.5 px is ~7.5 px per glyph; the extra room avoids clipping.
        var width = constraints.maxWidth;
        if (widget.hex) {
          var longest = 0;
          for (final line in widget.text.split('\n')) {
            if (line.length > longest) longest = line.length;
          }
          width = math.max(width, longest * 7.6 + 32);
        }
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: SizedBox(
            width: width,
            height: constraints.maxHeight,
            child: Padding(
              padding: const EdgeInsets.all(HtkSpace.x3),
              child: EditableText(
                controller: _controller,
                focusNode: _focusNode,
                readOnly: true,
                showCursor: false,
                maxLines: null,
                style: widget.style,
                cursorColor: const Color(0x00000000),
                backgroundCursorColor: const Color(0x00000000),
                selectionColor: widget.selectionColor,
                enableInteractiveSelection: true,
              ),
            ),
          ),
        );
      },
    );
  }
}

/// 3 px inline tag, used for the transient "Copied" confirmation.
class _Tag extends StatelessWidget {
  const _Tag({required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.22)),
      ),
      child: Text(label, style: HtkType.pill.copyWith(color: color)),
    );
  }
}
