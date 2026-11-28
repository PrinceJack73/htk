/// Request breakpoints: paused requests waiting for a decision.
///
/// A matching `pause_request` rule holds the request until Continue (with
/// optional header/body edits) or Abort is sent here, or the daemon's 120 s
/// timeout continues it unchanged.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';
import '../src/proto/htk.pb.dart';
import '../src/rules/rules_model.dart';

class PausedOverlay extends StatefulWidget {
  const PausedOverlay({super.key, required this.client, required this.onClose});

  final CaptureClient client;
  final VoidCallback onClose;

  @override
  State<PausedOverlay> createState() => _PausedOverlayState();
}

class _PausedOverlayState extends State<PausedOverlay> {
  final _headers = TextEditingController();
  final _body = TextEditingController();

  List<PausedRequest> _paused = [];
  String? _selected;
  String _loadedBody = '';
  bool _loading = true;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _headers.dispose();
    _body.dispose();
    super.dispose();
  }

  PausedRequest? get _current {
    for (final request in _paused) {
      if (request.id == _selected) return request;
    }
    return null;
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final paused = await widget.client.listPaused();
      if (!mounted) return;
      setState(() {
        _paused = paused;
        _loading = false;
        if (!paused.any((request) => request.id == _selected)) {
          _selected = paused.isEmpty ? null : paused.first.id;
        }
      });
      _populate();
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _error = '$exception';
        _loading = false;
      });
    }
  }

  void _populate() {
    final request = _current;
    if (request == null) {
      _headers.text = '';
      _body.text = '';
      _loadedBody = '';
      return;
    }
    _headers.text = headerBlock([
      for (final header in request.headers)
        RuleHeader(header.name, header.value),
    ]);
    _body.text = utf8.decode(request.body, allowMalformed: true);
    _loadedBody = _body.text;
  }

  void _select(String id) {
    setState(() => _selected = id);
    _populate();
  }

  Future<void> _resolve({required bool continueRequest}) async {
    final request = _current;
    if (request == null || _busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      // An unedited truncated preview must not replace the real body with the
      // preview: send no body override in that case.
      final bodyChanged = _body.text != _loadedBody;
      final body = !continueRequest || (request.bodyTruncated && !bodyChanged)
          ? null
          : Uint8List.fromList(utf8.encode(_body.text));
      await widget.client.resolvePaused(
        request.id,
        continueRequest: continueRequest,
        headers: continueRequest
            ? [
                for (final header in parseHeaderBlock(_headers.text))
                  (header.name, header.value),
              ]
            : const [],
        body: body,
      );
      if (!mounted) return;
      setState(() => _busy = false);
      await _load();
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _error = '$exception';
        _busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.86),
        child: Center(
          child: Container(
            constraints: const BoxConstraints(maxWidth: 860, maxHeight: 600),
            margin: const EdgeInsets.all(HtkSpace.x5),
            decoration: BoxDecoration(
              color: c.surface,
              border: Border.all(color: c.hairline),
              borderRadius: const BorderRadius.all(HtkRadius.panel),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _header(),
                const Hairline(),
                Expanded(
                  child: _loading
                      ? const _PausedEmpty(
                          title: 'Loading paused requests',
                          detail: '',
                        )
                      : Row(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            SizedBox(width: 280, child: _list()),
                            const Hairline(axis: Axis.vertical),
                            Expanded(child: _editor()),
                          ],
                        ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _header() {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.pause, size: 15, color: c.warn),
          const SizedBox(width: HtkSpace.x2),
          Text(
            'Paused requests',
            style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              'Continue edits and releases the request · Abort answers 403',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ),
          if (_error != null)
            Flexible(
              child: Text(
                _error!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(color: c.danger),
              ),
            ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            label: 'Refresh',
            icon: HtkIcon.replay,
            kind: HtkButtonKind.quiet,
            onPressed: _loading || _busy ? null : _load,
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            label: 'Close',
            kind: HtkButtonKind.quiet,
            onPressed: widget.onClose,
          ),
        ],
      ),
    );
  }

  Widget _list() {
    final c = HtkTheme.of(context).c;
    return _paused.isEmpty
        ? const _PausedEmpty(
            title: 'Nothing paused',
            detail: 'Add a rule with pause_request to hold a request here.',
          )
        : ListView.builder(
            padding: EdgeInsets.zero,
            itemCount: _paused.length,
            itemBuilder: (context, index) {
              final request = _paused[index];
              final selected = request.id == _selected;
              return GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () => _select(request.id),
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x2,
                    vertical: HtkSpace.x1,
                  ),
                  color: selected ? c.warn.withValues(alpha: 0.10) : null,
                  child: Row(
                    children: [
                      MethodPill(request.method),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              request.url,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: HtkType.body.copyWith(
                                color: selected
                                    ? c.textPrimary
                                    : c.textSecondary,
                              ),
                            ),
                            Text(
                              '${request.ruleName} · ${request.bodyBytes} B',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: HtkType.numeric.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              );
            },
          );
  }

  Widget _editor() {
    final request = _current;
    if (request == null) {
      return const _PausedEmpty(
        title: 'Select a paused request',
        detail: 'Refresh to pick up new breakpoints.',
      );
    }
    final c = HtkTheme.of(context).c;
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            '${request.method} ${request.url}',
            style: HtkType.body.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: 2),
          Text(
            request.bodyTruncated
                ? 'Rule ${request.ruleName} · body preview truncated to '
                      '${request.body.length} of ${request.bodyBytes} B'
                : 'Rule ${request.ruleName} · ${request.bodyBytes} B body',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          const SizedBox(height: HtkSpace.x3),
          const HtkLabel('Request headers'),
          const SizedBox(height: HtkSpace.x1),
          _field(
            'Name: value per line (non-empty replaces all headers)',
            _headers,
            key: 'pause-headers',
            lines: 5,
          ),
          const SizedBox(height: HtkSpace.x2),
          const HtkLabel('Request body (UTF-8 text)'),
          const SizedBox(height: HtkSpace.x1),
          _field('Body', _body, key: 'pause-body', lines: 6),
          const SizedBox(height: HtkSpace.x3),
          Row(
            children: [
              HtkButton(
                label: _busy ? 'Working…' : 'Continue',
                icon: HtkIcon.play,
                kind: HtkButtonKind.signal,
                onPressed: _busy
                    ? null
                    : () => _resolve(continueRequest: true),
              ),
              const SizedBox(width: HtkSpace.x1),
              HtkButton(
                label: 'Abort',
                kind: HtkButtonKind.outline,
                onPressed: _busy
                    ? null
                    : () => _resolve(continueRequest: false),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _field(
    String placeholder,
    TextEditingController controller, {
    required String key,
    int lines = 1,
  }) {
    final c = HtkTheme.of(context).c;
    return Container(
      decoration: BoxDecoration(
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: HtkTextField(
        key: ValueKey(key),
        controller: controller,
        placeholder: placeholder,
        maxLines: lines,
        minHeight: 24.0 * lines,
      ),
    );
  }
}

class _PausedEmpty extends StatelessWidget {
  const _PausedEmpty({required this.title, required this.detail});

  final String title;
  final String detail;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(HtkSpace.x4),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              title,
              style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
            ),
            if (detail.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                detail,
                textAlign: TextAlign.center,
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
