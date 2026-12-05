/// Breakpoints: paused requests and responses waiting for a decision.
///
/// A matching `pause_request`/`pause_response` rule holds the exchange until
/// Continue (with optional status/header/body edits) or Abort is sent here, or
/// the daemon's configured pause timeout continues it unchanged.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';
import '../src/proto/htk.pb.dart';
import '../src/rules/rules_model.dart';

class PausedOverlay extends StatefulWidget {
  const PausedOverlay({
    super.key,
    required this.client,
    required this.onClose,
    this.onChanged,
    this.embedded = false,
    this.pauseConditions = const {},
  });

  final CaptureClient client;
  final VoidCallback onClose;

  /// Reports each freshly loaded list so the rail badge can update immediately
  /// (for example right after a resolve).
  final ValueChanged<List<PausedRequest>>? onChanged;

  /// Desktop-side conditions keyed by rule name, shown with the paused
  /// exchange. The daemon itself does not evaluate them.
  final Map<String, PauseConditions> pauseConditions;

  /// Fills the content area as a page (no scrim or panel chrome). The header
  /// keeps Refresh and offers "Back to capture" in place of Close.
  final bool embedded;

  @override
  State<PausedOverlay> createState() => _PausedOverlayState();
}

class _PausedOverlayState extends State<PausedOverlay> {
  final _headers = TextEditingController();
  final _body = TextEditingController();
  final _status = TextEditingController();

  List<PausedRequest> _paused = [];
  String? _selected;
  String _loadedBody = '';
  bool _bodyBase64 = false;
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
    _status.dispose();
    super.dispose();
  }

  PausedRequest? get _current {
    for (final request in _paused) {
      if (request.id == _selected) return request;
    }
    return null;
  }

  static bool _isResponse(PausedRequest request) =>
      request.direction == PauseDirection.PAUSE_DIRECTION_RESPONSE;

  String? _conditionSummary(PausedRequest request, bool response) {
    final conditions = widget.pauseConditions[request.ruleName];
    if (conditions == null || !conditions.isNotEmpty) return null;
    final summary = conditions.describeFor(response: response);
    return summary.isEmpty ? null : summary;
  }

  static bool _validUtf8(List<int> bytes) {
    try {
      utf8.decode(bytes);
      return true;
    } on FormatException {
      return false;
    }
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final paused = await widget.client.listPaused();
      if (!mounted) return;
      widget.onChanged?.call(paused);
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
      _status.text = '';
      _loadedBody = '';
      _bodyBase64 = false;
      return;
    }
    final response = _isResponse(request);
    _headers.text = headerBlock([
      for (final header in request.headers)
        RuleHeader(header.name, header.value),
    ]);
    _status.text = response && request.status > 0 ? '${request.status}' : '';
    _bodyBase64 = response && !_validUtf8(request.body);
    _body.text = _bodyBase64
        ? base64Encode(request.body)
        : utf8.decode(request.body, allowMalformed: true);
    _loadedBody = _body.text;
  }

  void _setBase64(bool value) {
    if (value == _bodyBase64) return;
    if (value) {
      _body.text = base64Encode(utf8.encode(_body.text));
    } else {
      try {
        _body.text = utf8.decode(
          base64Decode(_body.text),
          allowMalformed: true,
        );
      } on FormatException {
        setState(() => _error = 'Body is not valid base64');
        return;
      }
    }
    setState(() => _bodyBase64 = value);
  }

  void _select(String id) {
    setState(() => _selected = id);
    _populate();
  }

  Future<void> _resolve({required bool continueRequest}) async {
    final request = _current;
    if (request == null || _busy) return;
    final response = _isResponse(request);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      // The daemon already holds the paused body. Send an override only when
      // the user actually edited it, so an unchanged (or truncated preview)
      // body is not re-buffered/replaced on Continue.
      final bodyChanged = _body.text != _loadedBody;
      final Uint8List? body;
      if (!continueRequest || !bodyChanged) {
        body = null;
      } else if (_bodyBase64) {
        body = Uint8List.fromList(base64Decode(_body.text.trim()));
      } else {
        body = Uint8List.fromList(utf8.encode(_body.text));
      }
      int? status;
      if (continueRequest && response && _status.text.trim().isNotEmpty) {
        status = int.tryParse(_status.text.trim());
        if (status == null || status < 100 || status > 599) {
          throw const FormatException('Status must be 100..599');
        }
      }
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
        status: status,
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
    final panel = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _header(),
        const Hairline(),
        Expanded(
          child: _loading
              ? const _PausedEmpty(title: 'Loading paused requests', detail: '')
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
    );

    if (widget.embedded) {
      return ColoredBox(color: c.surface, child: panel);
    }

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
            child: panel,
          ),
        ),
      ),
    );
  }

  Widget _header() {
    final c = HtkTheme.of(context).c;
    final current = _current;
    final response = current != null && _isResponse(current);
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
            'Paused exchanges',
            style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              response ? 'Continue sends the response · Abort answers 502' : 'Continue edits and releases the request · Abort answers 403',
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
            key: const ValueKey('paused-back'),
            label: widget.embedded ? 'Back to capture' : 'Close',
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
            detail:
                'Add a rule with pause_request or pause_response to hold an '
                'exchange here.',
          )
        : ListView.builder(
            padding: EdgeInsets.zero,
            itemCount: _paused.length,
            itemBuilder: (context, index) {
              final request = _paused[index];
              final selected = request.id == _selected;
              final response = _isResponse(request);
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
                              '${response ? 'response' : 'request'}'
                              '${response && request.status > 0 ? ' ${request.status}' : ''}'
                              ' · ${request.ruleName} · ${request.bodyBytes} B',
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
        title: 'Select a paused exchange',
        detail: 'Refresh to pick up new breakpoints.',
      );
    }
    final response = _isResponse(request);
    final c = HtkTheme.of(context).c;
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          HtkSelectableText(
            '${request.method} ${request.url}',
            style: HtkType.body.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: 2),
          HtkSelectableText(
            response
                ? request.bodyTruncated
                      ? 'Response breakpoint · rule ${request.ruleName} · '
                            'status ${request.status} · body truncated to '
                            '${request.body.length} of ${request.bodyBytes} B'
                            '${request.bodyLimitBytes > 0 ? ' (pause_body_limit_bytes ${request.bodyLimitBytes})' : ''}'
                      : 'Response breakpoint · rule ${request.ruleName} · '
                            'status ${request.status} · ${request.bodyBytes} B body'
                : request.bodyTruncated
                ? 'Request breakpoint · rule ${request.ruleName} · body '
                      'preview truncated to ${request.body.length} of '
                      '${request.bodyBytes} B'
                : 'Request breakpoint · rule ${request.ruleName} · '
                      '${request.bodyBytes} B body',
            key: const ValueKey('pause-body-note'),
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          if (_conditionSummary(request, response) case final summary?) ...[
            const SizedBox(height: 2),
            HtkSelectableText(
              'Conditions (desktop): $summary',
              key: const ValueKey('pause-conditions-note'),
              maxLines: 2,
              style: HtkType.numeric.copyWith(color: c.warn),
            ),
          ],
          if (response) ...[
            const SizedBox(height: HtkSpace.x3),
            const HtkLabel('Response status'),
            const SizedBox(height: HtkSpace.x1),
            SizedBox(
              width: 110,
              child: _field('Status', _status, key: 'pause-status', lines: 1),
            ),
          ],
          const SizedBox(height: HtkSpace.x3),
          HtkLabel(response ? 'Response headers' : 'Request headers'),
          const SizedBox(height: HtkSpace.x1),
          _field(
            'Name: value per line (non-empty replaces all headers)',
            _headers,
            key: 'pause-headers',
            lines: 5,
          ),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              HtkLabel(
                response ? 'Response body' : 'Request body (UTF-8 text)',
              ),
              if (response) ...[
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  label: _bodyBase64 ? 'Base64 on' : 'Base64 off',
                  kind: _bodyBase64
                      ? HtkButtonKind.signal
                      : HtkButtonKind.outline,
                  onPressed: _busy ? null : () => _setBase64(!_bodyBase64),
                ),
              ],
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          _field(
            response && _bodyBase64 ? 'Body (base64)' : 'Body',
            _body,
            key: 'pause-body',
            lines: 6,
          ),
          const SizedBox(height: HtkSpace.x3),
          Row(
            children: [
              HtkButton(
                label: _busy ? 'Working…' : 'Continue',
                icon: HtkIcon.play,
                kind: HtkButtonKind.signal,
                onPressed: _busy ? null : () => _resolve(continueRequest: true),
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
