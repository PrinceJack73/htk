/// Compose or edit a WebSocket frame and inject it into a live tunnel.
///
/// Design-system widgets only (no Material). The composer never mutates the
/// stored capture: sending appends the frame the daemon captured back to the
/// list, and "Edit & send" only copies a captured frame into the editor.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';
import '../src/proto/htk.pb.dart';

/// Frame kinds the composer can send. Control frames are always text payloads.
enum FrameComposeKind {
  text('Text', 1),
  binary('Binary (base64)', 2),
  ping('Ping', 9),
  pong('Pong', 10);

  const FrameComposeKind(this.label, this.opcode);

  final String label;
  final int opcode;
}

/// One composed frame (or one fragmented message), ready for the daemon.
class FrameDraft {
  const FrameDraft({
    required this.clientToServer,
    required this.opcode,
    required this.payload,
    required this.fin,
    required this.masked,
    this.fragments,
  });

  final bool clientToServer;
  final int opcode;
  final Uint8List payload;
  final bool fin;

  /// Advisory: the daemon applies what the transport requires.
  final bool masked;

  /// When non-empty, the daemon sends these frames as one atomic message and
  /// ignores [opcode]/[fin] (which still describe the single-frame view).
  final List<WsFrameSpec>? fragments;
}

/// Largest control-frame payload (RFC 6455 §5.5).
const int maxControlPayloadBytes = 125;

/// Largest fragment count the composer offers. The daemon accepts up to 4096;
/// the UI keeps the field small enough to stay legible.
const int maxComposerFragments = 256;

/// Split [payload] into [count] frames carrying exactly one message: the first
/// keeps [opcode], the rest are continuations, and only the last sets FIN.
/// Empty payloads still produce one empty frame per requested fragment.
List<WsFrameSpec> splitMessage({
  required int opcode,
  required Uint8List payload,
  required int count,
}) {
  final total = count < 1 ? 1 : count;
  final frames = <WsFrameSpec>[];
  var offset = 0;
  for (var index = 0; index < total; index += 1) {
    final remaining = payload.length - offset;
    final left = total - index;
    final size = remaining <= 0 ? 0 : (remaining / left).ceil();
    final end = size == 0 ? offset : (offset + size).clamp(0, payload.length);
    frames.add(
      WsFrameSpec(
        opcode: index == 0 ? opcode : 0,
        payload: Uint8List.sublistView(payload, offset, end),
        fin: index == total - 1,
      ),
    );
    offset = end;
  }
  return frames;
}

/// Payload bytes decode from the binary editor, or an error for the user.
({Uint8List? bytes, String? error}) decodeBase64Payload(String raw) {
  final compact = raw.replaceAll(RegExp(r'\s+'), '');
  if (compact.isEmpty) return (bytes: Uint8List(0), error: null);
  try {
    return (bytes: Uint8List.fromList(base64Decode(compact)), error: null);
  } on FormatException {
    return (bytes: null, error: 'Invalid base64 payload');
  }
}

/// The compose panel shown above the Frames detail pane.
class FrameComposer extends StatefulWidget {
  const FrameComposer({
    super.key,
    required this.live,
    required this.maxPayloadBytes,
    required this.onSend,
    required this.onClose,
    this.seed,
    this.loadPayload,
  });

  /// True while the exchange's tunnel is open; sends are disabled otherwise.
  final bool live;

  /// Daemon-side cap for one frame payload.
  final int maxPayloadBytes;

  /// Sends one draft, resolving to the captured injected frame (or null when
  /// the daemon deferred it behind an in-flight message).
  final Future<WebSocketFrame?> Function(FrameDraft draft) onSend;

  final VoidCallback onClose;

  /// Captured frame to edit and re-send. Changing its sequence reloads the
  /// editor; the stored frame is never modified.
  final WebSocketFrame? seed;

  /// Loads a seed frame's payload blob, when one is stored.
  final Future<Uint8List> Function(String blobId)? loadPayload;

  @override
  State<FrameComposer> createState() => FrameComposerState();
}

class FrameComposerState extends State<FrameComposer> {
  final TextEditingController _payload = TextEditingController();
  final FocusNode _payloadFocus = FocusNode(debugLabel: 'ws-compose-payload');
  final TextEditingController _fragmentCount = TextEditingController(
    text: '2',
  );
  final FocusNode _fragmentFocus = FocusNode(debugLabel: 'ws-compose-fragments');

  bool _clientToServer = true;
  FrameComposeKind _kind = FrameComposeKind.text;
  bool _fragments = false;
  bool _sending = false;
  bool _sent = false;
  String? _error;
  int _seedSequence = -1;

  String get _payloadText => _payload.text;

  @override
  void initState() {
    super.initState();
    _loadSeed();
  }

  @override
  void didUpdateWidget(FrameComposer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.seed?.sequence != oldWidget.seed?.sequence) {
      _loadSeed();
    }
  }

  @override
  void dispose() {
    _payload.dispose();
    _payloadFocus.dispose();
    _fragmentCount.dispose();
    _fragmentFocus.dispose();
    super.dispose();
  }

  void _loadSeed() {
    final seed = widget.seed;
    if (seed == null) return;
    _seedSequence = seed.sequence.toInt();
    _clientToServer = seed.clientToServer;
    _kind = switch (seed.opcode) {
      2 => FrameComposeKind.binary,
      9 => FrameComposeKind.ping,
      10 => FrameComposeKind.pong,
      _ => FrameComposeKind.text,
    };
    _error = null;
    _sent = false;
    final preview = Uint8List.fromList(seed.preview);
    _setPayload(_decodeSeed(seed, preview));
    final blobId = seed.payloadBlobId;
    if (blobId.isNotEmpty && widget.loadPayload != null) {
      unawaited(_loadSeedPayload(seed, blobId));
    }
  }

  String _decodeSeed(WebSocketFrame seed, Uint8List bytes) {
    if (seed.opcode == 2) return base64Encode(bytes);
    return utf8.decode(bytes, allowMalformed: true);
  }

  Future<void> _loadSeedPayload(WebSocketFrame seed, String blobId) async {
    try {
      final bytes = await widget.loadPayload!(blobId);
      if (!mounted || _seedSequence != seed.sequence.toInt()) return;
      _setPayload(_decodeSeed(seed, bytes));
    } catch (_) {
      // Keep the preview text; the user can still edit and send it.
    }
  }

  void _setPayload(String text) {
    _payload.text = text;
    _payload.selection = TextSelection.collapsed(offset: text.length);
    if (mounted) setState(() {});
  }

  bool get _isControl =>
      _kind == FrameComposeKind.ping || _kind == FrameComposeKind.pong;

  /// Resolve the draft, or return the inline validation error.
  FrameDraft? _draft() {
    Uint8List bytes;
    if (_kind == FrameComposeKind.binary) {
      final decoded = decodeBase64Payload(_payloadText);
      if (decoded.bytes == null) {
        _error = decoded.error;
        return null;
      }
      bytes = decoded.bytes!;
    } else {
      bytes = Uint8List.fromList(utf8.encode(_payloadText));
    }
    if (bytes.length > widget.maxPayloadBytes) {
      _error =
          'Payload is ${bytes.length} B; the limit is ${widget.maxPayloadBytes} B';
      return null;
    }
    if (_isControl && bytes.length > maxControlPayloadBytes) {
      _error = 'Control frames carry at most $maxControlPayloadBytes B';
      return null;
    }
    List<WsFrameSpec>? fragments;
    if (_fragments) {
      if (_isControl) {
        _error = 'Control frames cannot be fragmented';
        return null;
      }
      final count = int.tryParse(_fragmentCount.text.trim());
      if (count == null || count < 2 || count > maxComposerFragments) {
        _error =
            'Fragments must be between 2 and $maxComposerFragments frames';
        return null;
      }
      fragments = splitMessage(
        opcode: _kind.opcode,
        payload: bytes,
        count: count,
      );
    }
    return FrameDraft(
      clientToServer: _clientToServer,
      opcode: _kind.opcode,
      payload: bytes,
      fin: true,
      // Only the transport can decide; h1 origins require masking.
      masked: _clientToServer,
      fragments: fragments,
    );
  }

  Future<void> _send() async {
    if (_sending || !widget.live) return;
    setState(() {
      _error = null;
      _sent = false;
    });
    final draft = _draft();
    if (draft == null) {
      setState(() {});
      return;
    }
    setState(() => _sending = true);
    try {
      await widget.onSend(draft);
      if (!mounted) return;
      setState(() {
        _sending = false;
        _sent = true;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _sending = false;
        _error = _message(error);
      });
    }
  }

  static String _message(Object error) {
    final text = error.toString();
    return text.startsWith('Exception: ') ? text.substring(11) : text;
  }

  KeyEventResult _onKey(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent) return KeyEventResult.ignored;
    final keyboard = HardwareKeyboard.instance;
    final submit =
        event.logicalKey == LogicalKeyboardKey.enter ||
        event.logicalKey == LogicalKeyboardKey.numpadEnter;
    if (submit && (keyboard.isMetaPressed || keyboard.isControlPressed)) {
      unawaited(_send());
      return KeyEventResult.handled;
    }
    if (event.logicalKey == LogicalKeyboardKey.escape) {
      widget.onClose();
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.live;
    return Container(
      key: const ValueKey('ws-composer'),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border(top: BorderSide(color: c.hairline)),
      ),
      child: Focus(
        onKeyEvent: _onKey,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            _header(c, enabled),
            const Hairline(),
            Padding(
              padding: const EdgeInsets.fromLTRB(
                HtkSpace.x3,
                HtkSpace.x1,
                HtkSpace.x3,
                HtkSpace.x2,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _directionRow(c),
                  const SizedBox(height: HtkSpace.x1),
                  _kindRow(c),
                  const SizedBox(height: HtkSpace.x1),
                  _editor(c, enabled),
                  if (_fragments) ...[
                    const SizedBox(height: HtkSpace.x1),
                    _fragmentRow(c, enabled),
                  ],
                  if (_error != null) ...[
                    const SizedBox(height: HtkSpace.x1),
                    Text(
                      _error!,
                      key: const ValueKey('ws-composer-error'),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.numeric.copyWith(color: c.danger),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _header(HtkPalette c, bool enabled) {
    return Container(
      height: 28,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          Text(
            'Compose frame',
            style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
          ),
          const SizedBox(width: HtkSpace.x2),
          if (!enabled)
            Text(
              'socket closed — sending is disabled',
              key: const ValueKey('ws-composer-closed'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            )
          else
            Text(
              'live',
              key: const ValueKey('ws-composer-live'),
              style: HtkType.numeric.copyWith(color: c.signal),
            ),
          const Spacer(),
          if (_sent)
            Text(
              'Sent',
              key: const ValueKey('ws-composer-sent'),
              style: HtkType.numeric.copyWith(color: c.signal),
            ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            key: const ValueKey('ws-composer-send'),
            label: _sending ? 'Sending…' : 'Send',
            kind: HtkButtonKind.signal,
            shortcut: '⌘↵',
            onPressed: enabled && !_sending ? () => unawaited(_send()) : null,
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            key: const ValueKey('ws-composer-close'),
            label: 'Close',
            kind: HtkButtonKind.quiet,
            onPressed: widget.onClose,
          ),
        ],
      ),
    );
  }

  Widget _directionRow(HtkPalette c) {
    return SizedBox(
      height: 20,
      child: Row(
        children: [
          _ComposerChip(
            key: const ValueKey('ws-composer-direction-client'),
            label: 'Client→Server',
            selected: _clientToServer,
            onTap: () => setState(() => _clientToServer = true),
          ),
          const SizedBox(width: HtkSpace.x1),
          _ComposerChip(
            key: const ValueKey('ws-composer-direction-server'),
            label: 'Server→Client',
            selected: !_clientToServer,
            onTap: () => setState(() => _clientToServer = false),
          ),
        ],
      ),
    );
  }

  Widget _kindRow(HtkPalette c) {
    return SizedBox(
      height: 20,
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Row(
          children: [
            for (final kind in FrameComposeKind.values)
              Padding(
                padding: const EdgeInsets.only(right: HtkSpace.x1),
                child: _ComposerChip(
                  key: ValueKey('ws-composer-kind-${kind.name}'),
                  label: kind.label,
                  selected: _kind == kind,
                  onTap: () => setState(() {
                    _kind = kind;
                    _error = null;
                    _sent = false;
                  }),
                ),
              ),
            const SizedBox(width: HtkSpace.x1),
            _ComposerChip(
              key: const ValueKey('ws-composer-fragments'),
              label: 'Fragments',
              selected: _fragments,
              onTap: () => setState(() {
                _fragments = !_fragments;
                _error = null;
                _sent = false;
              }),
            ),
          ],
        ),
      ),
    );
  }

  Widget _fragmentRow(HtkPalette c, bool enabled) {
    return SizedBox(
      height: 24,
      child: Row(
        children: [
          Text(
            'frames',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          const SizedBox(width: HtkSpace.x1),
          SizedBox(
            width: 56,
            child: Container(
              height: 24,
              padding: const EdgeInsets.symmetric(horizontal: 6),
              decoration: BoxDecoration(
                color: enabled ? c.canvas : c.canvas.withValues(alpha: 0.5),
                border: Border.all(color: c.hairline),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: HtkTextField(
                key: const ValueKey('ws-composer-fragment-count'),
                controller: _fragmentCount,
                focusNode: _fragmentFocus,
                readOnly: !enabled,
                placeholder: '2',
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                padding: EdgeInsets.zero,
                minHeight: 20,
                onChanged: (_) {
                  if (_error != null || _sent) {
                    setState(() {
                      _error = null;
                      _sent = false;
                    });
                  }
                },
              ),
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              _isControl
                  ? 'control frames cannot be split'
                  : 'sent as one atomic fragmented message',
              key: const ValueKey('ws-composer-fragments-note'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.numeric.copyWith(
                color: _isControl ? c.danger : c.textTertiary,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _editor(HtkPalette c, bool enabled) {
    return Container(
      height: 24,
      padding: const EdgeInsets.symmetric(horizontal: 6),
      decoration: BoxDecoration(
        color: enabled ? c.canvas : c.canvas.withValues(alpha: 0.5),
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.chevronRight, size: 11, color: c.textTertiary),
          const SizedBox(width: 5),
          Expanded(
            child: HtkTextField(
              key: const ValueKey('ws-composer-payload'),
              controller: _payload,
              focusNode: _payloadFocus,
              readOnly: !enabled,
              placeholder: _kind == FrameComposeKind.binary
                  ? 'base64 payload…'
                  : 'payload…',
              style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              padding: EdgeInsets.zero,
              minHeight: 20,
              onChanged: (_) {
                if (_error != null || _sent) {
                  setState(() {
                    _error = null;
                    _sent = false;
                  });
                }
              },
            ),
          ),
        ],
      ),
    );
  }
}

class _ComposerChip extends StatelessWidget {
  const _ComposerChip({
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
    return Semantics(
      button: true,
      selected: selected,
      label: '$label composer option',
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: onTap,
          child: AnimatedContainer(
            duration: HtkMotion.hover,
            curve: HtkMotion.curve,
            height: 20,
            padding: const EdgeInsets.symmetric(horizontal: 5),
            decoration: BoxDecoration(
              color: selected ? c.signal.withValues(alpha: 0.12) : null,
              borderRadius: const BorderRadius.all(HtkRadius.pill),
              border: Border.all(
                color: selected
                    ? c.signal.withValues(alpha: 0.42)
                    : c.hairline.withValues(alpha: 0.75),
              ),
            ),
            child: Center(
              child: Text(
                label,
                maxLines: 1,
                style: HtkType.pill.copyWith(
                  color: selected ? c.signal : c.textTertiary,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
