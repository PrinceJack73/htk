/// Interception rules editor. Opened from the rail; rules are stored by the
/// daemon and applied live, so Save takes effect on the next request.
///
/// [RulesOverlay.embedded] renders the same editor as a page that fills its
/// parent instead of a centered modal with a scrim.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';
import '../src/rules/pause_condition_store.dart';
import '../src/rules/rules_match.dart';
import '../src/rules/rules_model.dart';

class RulesOverlay extends StatefulWidget {
  const RulesOverlay({
    super.key,
    required this.client,
    required this.onClose,
    this.embedded = false,
    this.pauseConditionStore,
  });

  final CaptureClient client;
  final VoidCallback onClose;

  /// Fills the content area as a page (no scrim or panel chrome). The header
  /// keeps Reload/Save and offers "Back to capture" in place of Close.
  final bool embedded;

  /// Desktop-only breakpoint conditions, kept out of `rules.json` because the
  /// daemon drops unknown rule fields. Tests inject an in-memory store.
  final PauseConditionStore? pauseConditionStore;

  @override
  State<RulesOverlay> createState() => _RulesOverlayState();
}

class _RulesOverlayState extends State<RulesOverlay> {
  final _name = TextEditingController();
  final _host = TextEditingController();
  final _hostRegex = TextEditingController();
  final _method = TextEditingController();
  final _path = TextEditingController();
  final _pathRegex = TextEditingController();
  final _delay = TextEditingController();
  final _setRequest = TextEditingController();
  final _removeRequest = TextEditingController();
  final _requestBody = TextEditingController();
  final _redirect = TextEditingController();
  final _mockStatus = TextEditingController();
  final _mockBody = TextEditingController();
  final _wsSubprotocol = TextEditingController();
  final _setResponse = TextEditingController();
  final _removeResponse = TextEditingController();
  final _responseStatus = TextEditingController();
  final _responseBody = TextEditingController();
  final _responseBodyBase64 = TextEditingController();
  final _pauseUrl = TextEditingController();
  final _pauseRequestHeaders = TextEditingController();
  final _pauseRequestBody = TextEditingController();
  final _pauseResponseHeaders = TextEditingController();
  final _pauseResponseBody = TextEditingController();
  final _pauseStatusMin = TextEditingController();
  final _pauseStatusMax = TextEditingController();
  final _import = TextEditingController();
  final _testMethod = TextEditingController();
  final _testHost = TextEditingController();
  final _testPath = TextEditingController();

  late final PauseConditionStore _pauseConditionStore =
      widget.pauseConditionStore ?? PauseConditionStore();

  List<CaptureRule> _rules = [];
  List<_FrameDraft> _wsFrames = [];
  List<_MockDraft> _mockSequence = [];
  int _selected = -1;
  bool _enabled = true;
  bool _hasMock = false;
  bool _hasWebSocketMock = false;
  bool _wsCloseAfter = false;
  bool _requestBodyBase64Mode = false;
  bool _responseBodyBase64Mode = false;
  bool _pauseRequest = false;
  bool _pauseResponse = false;
  bool _showImport = false;
  bool _showTester = false;
  bool _copied = false;
  bool _loading = true;
  bool _saving = false;
  String? _frameError;
  String? _importError;
  String? _error;
  String? _status;

  bool get _dirty => _selected >= 0 && _selected < _rules.length;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    for (final controller in _controllers) {
      controller.dispose();
    }
    for (final frame in _wsFrames) {
      frame.dispose();
    }
    for (final response in _mockSequence) {
      response.dispose();
    }
    super.dispose();
  }

  List<TextEditingController> get _controllers => [
    _name,
    _host,
    _hostRegex,
    _method,
    _path,
    _pathRegex,
    _delay,
    _setRequest,
    _removeRequest,
    _requestBody,
    _redirect,
    _mockStatus,
    _mockBody,
    _wsSubprotocol,
    _setResponse,
    _removeResponse,
    _responseStatus,
    _responseBody,
    _responseBodyBase64,
    _pauseUrl,
    _pauseRequestHeaders,
    _pauseRequestBody,
    _pauseResponseHeaders,
    _pauseResponseBody,
    _pauseStatusMin,
    _pauseStatusMax,
    _import,
    _testMethod,
    _testHost,
    _testPath,
  ];

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
      _status = null;
    });
    try {
      final json = await widget.client.getRules();
      final rules = parseRules(json);
      final stored = await _pauseConditionStore.load();
      for (final rule in rules) {
        final conditions = stored[pauseConditionKey(rule.name)];
        if (conditions != null && conditions.isNotEmpty) {
          rule.pauseConditions = conditions;
        }
      }
      if (!mounted) return;
      setState(() {
        _rules = rules;
        _selected = rules.isEmpty ? -1 : 0;
        _loading = false;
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
    _frameError = null;
    if (!_dirty) {
      for (final controller in _controllers) {
        controller.text = '';
      }
      _replaceFrames(const []);
      _replaceMockSequence(const []);
      setState(() {
        _enabled = true;
        _hasMock = false;
        _hasWebSocketMock = false;
        _wsCloseAfter = false;
        _requestBodyBase64Mode = false;
        _responseBodyBase64Mode = false;
        _pauseRequest = false;
        _pauseResponse = false;
      });
      return;
    }
    final rule = _rules[_selected];
    _name.text = rule.name;
    _host.text = rule.host;
    _hostRegex.text = rule.hostRegex;
    _method.text = rule.method;
    _path.text = rule.pathContains;
    _pathRegex.text = rule.pathRegex;
    _delay.text = rule.delayMs > 0 ? '${rule.delayMs}' : '';
    _setRequest.text = headerBlock(rule.setRequestHeaders);
    _removeRequest.text = nameBlock(rule.removeRequestHeaders);
    _requestBodyBase64Mode = rule.requestBodyBase64.isNotEmpty;
    _requestBody.text = _requestBodyBase64Mode
        ? rule.requestBodyBase64
        : rule.requestBody;
    _redirect.text = rule.redirect;
    _mockStatus.text = rule.mock == null ? '' : '${rule.mock!.status}';
    _mockBody.text = rule.mock?.body ?? '';
    _replaceMockSequence(rule.mockSequence);
    _wsSubprotocol.text = rule.webSocketMock?.subprotocol ?? '';
    _replaceFrames(rule.webSocketMock?.frames ?? const []);
    _setResponse.text = headerBlock(rule.setResponseHeaders);
    _removeResponse.text = nameBlock(rule.removeResponseHeaders);
    _responseStatus.text = rule.responseStatus == null
        ? ''
        : '${rule.responseStatus}';
    _responseBodyBase64Mode = rule.responseBodyBase64.isNotEmpty;
    _responseBody.text = rule.responseBody;
    _responseBodyBase64.text = rule.responseBodyBase64;
    final conditions = rule.effectivePauseConditions;
    _pauseUrl.text = conditions.urlContains;
    _pauseRequestHeaders.text = headerBlock(conditions.requestHeaders);
    _pauseRequestBody.text = conditions.requestBodyContains;
    _pauseResponseHeaders.text = headerBlock(conditions.responseHeaders);
    _pauseResponseBody.text = conditions.responseBodyContains;
    _pauseStatusMin.text = conditions.statusMin == null
        ? ''
        : '${conditions.statusMin}';
    _pauseStatusMax.text = conditions.statusMax == null
        ? ''
        : '${conditions.statusMax}';
    setState(() {
      _enabled = rule.enabled;
      _hasMock = rule.mock != null;
      _hasWebSocketMock = rule.webSocketMock != null;
      _wsCloseAfter = rule.webSocketMock?.closeAfter ?? false;
      _responseBodyBase64Mode = rule.responseBodyBase64.isNotEmpty;
      _pauseRequest = rule.pauseRequest;
      _pauseResponse = rule.pauseResponse;
    });
  }

  void _replaceFrames(List<RuleWebSocketFrame> frames) {
    for (final frame in _wsFrames) {
      frame.dispose();
    }
    _wsFrames = [
      for (final frame in frames)
        _FrameDraft(
          text: frame.binary ? frame.binaryBase64 : frame.text,
          binary: frame.binary,
        ),
    ];
  }

  void _replaceMockSequence(List<RuleMock> responses) {
    for (final response in _mockSequence) {
      response.dispose();
    }
    _mockSequence = [
      for (final response in responses)
        _MockDraft(
          status: response.status,
          headers: response.headers,
          body: response.body,
        ),
    ];
  }

  PauseConditions _pauseConditionsDraft() => PauseConditions(
    urlContains: _pauseUrl.text.trim(),
    requestHeaders: parseHeaderBlock(_pauseRequestHeaders.text),
    requestBodyContains: _pauseRequestBody.text.trim(),
    responseHeaders: parseHeaderBlock(_pauseResponseHeaders.text),
    responseBodyContains: _pauseResponseBody.text.trim(),
    statusMin: int.tryParse(_pauseStatusMin.text.trim()),
    statusMax: int.tryParse(_pauseStatusMax.text.trim()),
  );

  /// The selected rule as currently typed, without touching the saved list.
  CaptureRule _draft(CaptureRule existing) => CaptureRule(
    id: existing.id,
    name: _name.text.trim(),
    enabled: _enabled,
    host: _host.text.trim(),
    hostRegex: _hostRegex.text.trim(),
    method: _method.text.trim(),
    pathContains: _path.text.trim(),
    pathRegex: _pathRegex.text.trim(),
    delayMs: int.tryParse(_delay.text.trim()) ?? 0,
    setRequestHeaders: parseHeaderBlock(_setRequest.text),
    removeRequestHeaders: parseNameBlock(_removeRequest.text),
    requestBody: _requestBodyBase64Mode ? '' : _requestBody.text,
    requestBodyBase64: _requestBodyBase64Mode ? _requestBody.text.trim() : '',
    redirect: _redirect.text.trim(),
    mock: _hasMock
        ? RuleMock(
            status: int.tryParse(_mockStatus.text.trim()) ?? 200,
            headers: existing.mock?.headers ?? const [],
            body: _mockBody.text,
          )
        : null,
    mockSequence: [for (final response in _mockSequence) response.toMock()],
    webSocketMock: _hasWebSocketMock
        ? RuleWebSocketMock(
            subprotocol: _wsSubprotocol.text.trim(),
            frames: [
              for (final frame in _wsFrames)
                if (frame.controller.text.isNotEmpty)
                  frame.binary
                      ? RuleWebSocketFrame(
                          binaryBase64: frame.controller.text.trim(),
                        )
                      : RuleWebSocketFrame(text: frame.controller.text),
            ],
            closeAfter: _wsCloseAfter,
          )
        : null,
    setResponseHeaders: parseHeaderBlock(_setResponse.text),
    removeResponseHeaders: parseNameBlock(_removeResponse.text),
    responseStatus: int.tryParse(_responseStatus.text.trim()),
    responseBody: _responseBodyBase64Mode ? '' : _responseBody.text,
    responseBodyBase64: _responseBodyBase64Mode
        ? _responseBodyBase64.text.trim()
        : '',
    pauseRequest: _pauseRequest,
    pauseResponse: _pauseResponse,
    pauseConditions: _pauseConditionsDraft().isEmpty
        ? null
        : _pauseConditionsDraft(),
  );

  /// Saved rules with the in-progress rule folded in, for the match tester.
  List<CaptureRule> get _effectiveRules {
    if (!_dirty) return _rules;
    final rules = List<CaptureRule>.of(_rules);
    rules[_selected] = _draft(rules[_selected]);
    return rules;
  }

  void _commit() {
    if (!_dirty) return;
    final existing = _rules[_selected];
    _rules[_selected] = _draft(existing);
  }

  void _select(int index) {
    if (index == _selected) return;
    _commit();
    setState(() => _selected = index);
    _populate();
  }

  void _add() {
    _commit();
    setState(() {
      _rules.add(CaptureRule(name: 'New rule'));
      _selected = _rules.length - 1;
      _copied = false;
    });
    _populate();
  }

  void _delete() {
    if (!_dirty) return;
    setState(() {
      _rules.removeAt(_selected);
      _selected = _rules.isEmpty ? -1 : _selected.clamp(0, _rules.length - 1);
    });
    _populate();
  }

  void _moveRule(int index, int offset) {
    final target = index + offset;
    if (target < 0 || target >= _rules.length) return;
    _commit();
    setState(() {
      final rule = _rules.removeAt(index);
      _rules.insert(target, rule);
      if (_selected == index) {
        _selected = target;
      } else if (_selected == target) {
        _selected = index;
      }
      _copied = false;
    });
    _populate();
  }

  Future<void> _export() async {
    _commit();
    await Clipboard.setData(ClipboardData(text: encodeRules(_rules)));
    if (!mounted) return;
    setState(() => _copied = true);
  }

  void _applyImport() {
    final result = parseRulesDocument(_import.text);
    if (!result.ok) {
      setState(() => _importError = result.problems.join('\n'));
      return;
    }
    setState(() {
      _rules = result.rules;
      _selected = _rules.isEmpty ? -1 : 0;
      _importError = null;
      _showImport = false;
      _copied = false;
      _error = null;
      _status =
          'Imported ${_rules.length} rule${_rules.length == 1 ? '' : 's'} · Save to apply';
    });
    _populate();
  }

  void _setRequestBodyBase64(bool value) {
    if (value == _requestBodyBase64Mode) return;
    if (value) {
      _requestBody.text = base64Encode(utf8.encode(_requestBody.text));
    } else {
      final bytes = decodeStandardBase64(_requestBody.text);
      if (_requestBody.text.trim().isNotEmpty && bytes == null) {
        setState(() => _error = 'Request body is not valid base64');
        return;
      }
      _requestBody.text = bytes == null
          ? ''
          : utf8.decode(bytes, allowMalformed: true);
    }
    setState(() {
      _requestBodyBase64Mode = value;
      _error = null;
    });
  }

  void _setResponseBodyBase64(bool value) {
    if (value == _responseBodyBase64Mode) return;
    if (value) {
      _responseBodyBase64.text = base64Encode(utf8.encode(_responseBody.text));
    } else {
      final bytes = decodeStandardBase64(_responseBodyBase64.text);
      if (_responseBodyBase64.text.trim().isNotEmpty && bytes == null) {
        setState(() => _error = 'Response body is not valid base64');
        return;
      }
      _responseBody.text = bytes == null
          ? ''
          : utf8.decode(bytes, allowMalformed: true);
    }
    setState(() {
      _responseBodyBase64Mode = value;
      _error = null;
    });
  }

  void _addMockSequenceResponse() {
    setState(() {
      _mockSequence.add(_MockDraft());
    });
  }

  void _removeMockSequenceResponse(int index) {
    setState(() {
      _mockSequence.removeAt(index).dispose();
    });
  }

  void _moveMockSequenceResponse(int index, int offset) {
    final target = index + offset;
    if (target < 0 || target >= _mockSequence.length) return;
    setState(() {
      final response = _mockSequence.removeAt(index);
      _mockSequence.insert(target, response);
    });
  }

  void _addFrame() {
    setState(() {
      _wsFrames.add(_FrameDraft());
      _frameError = null;
    });
  }

  void _removeFrame(int index) {
    setState(() {
      _wsFrames.removeAt(index).dispose();
      _frameError = null;
    });
  }

  void _setFrameBinary(int index, bool value) {
    final frame = _wsFrames[index];
    if (value == frame.binary) return;
    if (value) {
      frame.controller.text = base64Encode(utf8.encode(frame.controller.text));
    } else {
      final bytes = decodeStandardBase64(frame.controller.text);
      if (frame.controller.text.trim().isNotEmpty && bytes == null) {
        setState(() => _frameError = 'Frame ${index + 1} is not valid base64');
        return;
      }
      frame.controller.text = bytes == null
          ? ''
          : utf8.decode(bytes, allowMalformed: true);
    }
    setState(() {
      frame.binary = value;
      _frameError = null;
    });
  }

  Future<void> _save() async {
    _commit();
    final problems = <String>[
      for (var index = 0; index < _rules.length; index++)
        for (final problem in validateRule(_rules[index]))
          'Rule ${index + 1}'
              '${_rules[index].name.isEmpty ? '' : ' (${_rules[index].name})'}: '
              '$problem',
    ];
    if (problems.isNotEmpty) {
      setState(() {
        _error = problems.first;
        _status = null;
      });
      return;
    }
    final conditionsByName = <String, PauseConditions>{
      for (final rule in _rules)
        if (rule.effectivePauseConditions.isNotEmpty)
          pauseConditionKey(rule.name): rule.effectivePauseConditions.copy(),
    };
    setState(() {
      _saving = true;
      _error = null;
      _status = null;
    });
    try {
      final document = encodeRules(_rules);
      final saved = await widget.client.setRules(document);
      if (!mounted) return;
      final rules = parseRules(saved);
      // The daemon drops `pause_conditions`; put the desktop copy back.
      for (final rule in rules) {
        final conditions = conditionsByName[pauseConditionKey(rule.name)];
        if (conditions != null) rule.pauseConditions = conditions;
      }
      String? storeError;
      try {
        await _pauseConditionStore.save(conditionsByName);
      } catch (exception) {
        storeError =
            'Rules saved, but pause conditions were not stored: '
            '$exception';
      }
      if (!mounted) return;
      setState(() {
        _rules = rules;
        _selected = rules.isEmpty ? -1 : _selected.clamp(0, rules.length - 1);
        _saving = false;
        _copied = false;
        _error = storeError;
        _status = 'Saved · ${rules.length} rule${rules.length == 1 ? '' : 's'}';
      });
      _populate();
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _error = '$exception';
        _saving = false;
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
              ? const _RulesEmpty(title: 'Loading rules', detail: '')
              : _error != null && _rules.isEmpty
              ? _RulesEmpty(title: 'Could not load rules', detail: _error!)
              : Row(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    SizedBox(width: 260, child: _list()),
                    const Hairline(axis: Axis.vertical),
                    Expanded(child: _editor()),
                  ],
                ),
        ),
        if (_showTester) ...[const Hairline(), _testerPanel()],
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
            constraints: const BoxConstraints(maxWidth: 980, maxHeight: 680),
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
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.rules, size: 15, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text(
            'Interception rules',
            style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
          ),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              'All matches apply in order; first mock wins',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ),
          if (_status != null)
            Flexible(
              child: Text(
                _status!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(color: c.signal),
              ),
            ),
          if (_error != null)
            Flexible(
              child: Text(
                '  $_error',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(color: c.danger),
              ),
            ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            label: 'Reload',
            icon: HtkIcon.replay,
            kind: HtkButtonKind.quiet,
            onPressed: _loading ? null : _load,
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            label: _saving ? 'Saving…' : 'Save',
            kind: HtkButtonKind.signal,
            onPressed: _saving ? null : _save,
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            key: const ValueKey('rules-back'),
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
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(
          child: _rules.isEmpty
              ? const _RulesEmpty(
                  title: 'No rules yet',
                  detail: 'Add one to rewrite or mock traffic.',
                )
              : ListView.builder(
                  padding: EdgeInsets.zero,
                  itemCount: _rules.length,
                  itemBuilder: (context, index) => _listRow(index),
                ),
        ),
        const Hairline(),
        Padding(
          padding: const EdgeInsets.all(HtkSpace.x2),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  HtkButton(
                    label: 'Add rule',
                    kind: HtkButtonKind.outline,
                    onPressed: _add,
                  ),
                  HtkButton(
                    key: const ValueKey('rules-tester-toggle'),
                    label: 'Test',
                    kind: _showTester
                        ? HtkButtonKind.signal
                        : HtkButtonKind.quiet,
                    onPressed: () {
                      _commit();
                      setState(() {
                        _showTester = !_showTester;
                        _showImport = false;
                      });
                    },
                  ),
                ],
              ),
              const SizedBox(height: HtkSpace.x1),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  HtkButton(
                    key: const ValueKey('rules-export'),
                    label: _copied ? 'Copied' : 'Export',
                    kind: _copied ? HtkButtonKind.signal : HtkButtonKind.quiet,
                    onPressed: _export,
                  ),
                  HtkButton(
                    key: const ValueKey('rules-import'),
                    label: 'Import',
                    kind: HtkButtonKind.quiet,
                    onPressed: () => setState(() {
                      _showImport = !_showImport;
                      _showTester = false;
                      _importError = null;
                    }),
                  ),
                ],
              ),
              if (_showImport) ...[
                const SizedBox(height: HtkSpace.x2),
                Container(
                  decoration: BoxDecoration(
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  child: HtkTextField(
                    key: const ValueKey('rules-import-text'),
                    controller: _import,
                    placeholder: 'Paste rules JSON ({ "rules": [ … ] })',
                    maxLines: 4,
                    minHeight: 64,
                  ),
                ),
                if (_importError != null) ...[
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    _importError!,
                    maxLines: 4,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.numeric.copyWith(color: c.danger),
                  ),
                ],
                const SizedBox(height: HtkSpace.x1),
                HtkButton(
                  key: const ValueKey('rules-import-apply'),
                  label: 'Apply',
                  kind: HtkButtonKind.signal,
                  onPressed: _applyImport,
                ),
                const SizedBox(height: HtkSpace.x1),
                Text(
                  'Replaces the list in memory only; Save writes it.',
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _listRow(int index) {
    final c = HtkTheme.of(context).c;
    final rule = _rules[index];
    final selected = index == _selected;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => _select(index),
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x2,
          vertical: HtkSpace.x1,
        ),
        color: selected ? c.signal.withValues(alpha: 0.08) : null,
        child: Row(
          children: [
            SizedBox(
              width: 16,
              child: Text(
                '${index + 1}',
                key: ValueKey('rules-position-$index'),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ),
            StatusDot(color: rule.enabled ? c.signal : c.textTertiary),
            const SizedBox(width: 6),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    rule.name.isEmpty ? 'Untitled rule' : rule.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.body.copyWith(
                      color: selected ? c.textPrimary : c.textSecondary,
                    ),
                  ),
                  Text(
                    _summary(rule),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
            HtkButton(
              key: ValueKey('rules-move-up-$index'),
              label: '↑',
              kind: HtkButtonKind.quiet,
              onPressed: index == 0 ? null : () => _moveRule(index, -1),
            ),
            HtkButton(
              key: ValueKey('rules-move-down-$index'),
              label: '↓',
              kind: HtkButtonKind.quiet,
              onPressed: index == _rules.length - 1
                  ? null
                  : () => _moveRule(index, 1),
            ),
          ],
        ),
      ),
    );
  }

  static String _summary(CaptureRule rule) {
    final parts = [
      if (rule.method.isNotEmpty) rule.method,
      if (rule.host.isNotEmpty) rule.host,
      if (rule.hostRegex.isNotEmpty) 'host~${rule.hostRegex}',
      if (rule.pathContains.isNotEmpty) rule.pathContains,
      if (rule.pathRegex.isNotEmpty) 'path~${rule.pathRegex}',
      if (rule.requestBody.isNotEmpty || rule.requestBodyBase64.isNotEmpty)
        'req body',
      if (rule.mockSequence.isNotEmpty)
        'seq mock ${rule.mockSequence.length}'
      else if (rule.mock != null)
        'mock ${rule.mock!.status}',
      if (rule.webSocketMock != null) 'ws mock',
      if (rule.redirect.isNotEmpty) 'redirect',
      if (rule.effectivePauseConditions.isNotEmpty) 'conditional pause',
    ];
    return parts.isEmpty ? 'everything' : parts.join(' · ');
  }

  Widget _testerPanel() {
    final c = HtkTheme.of(context).c;
    final rules = _effectiveRules;
    final matches = matchRules(
      rules,
      method: _testMethod.text.trim(),
      host: _testHost.text.trim(),
      path: _testPath.text.trim(),
    );
    final patternProblems = <String>[
      for (final rule in rules)
        if (rule.enabled)
          for (final problem in ruleMatchProblems(rule))
            '${rule.name.isEmpty ? 'Untitled rule' : rule.name}: $problem',
    ];
    return Padding(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              const HtkLabel('Match tester'),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: HtkSelectableText(
                  patternProblems.isEmpty
                      ? '${matches.length} matching rule'
                            '${matches.length == 1 ? '' : 's'}'
                      : patternProblems.first,
                  maxLines: 1,
                  style: HtkType.numeric.copyWith(
                    color: patternProblems.isEmpty ? c.textTertiary : c.danger,
                  ),
                ),
              ),
              HtkButton(
                key: const ValueKey('rules-tester-close'),
                label: 'Close',
                kind: HtkButtonKind.quiet,
                onPressed: () => setState(() => _showTester = false),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          Row(
            children: [
              SizedBox(
                width: 84,
                child: _field(
                  'Method',
                  _testMethod,
                  key: 'rules-tester-method',
                  onChanged: (_) => setState(() {}),
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              SizedBox(
                width: 210,
                child: _field(
                  'Host (e.g. api.example.com)',
                  _testHost,
                  key: 'rules-tester-host',
                  onChanged: (_) => setState(() {}),
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: _field(
                  'Path (e.g. /v1/items?q=1)',
                  _testPath,
                  key: 'rules-tester-path',
                  onChanged: (_) => setState(() {}),
                ),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          if (matches.isEmpty)
            Text(
              'No rules match this request',
              key: const ValueKey('rules-tester-empty'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            )
          else
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 132),
              child: ListView.builder(
                shrinkWrap: true,
                padding: EdgeInsets.zero,
                itemCount: matches.length,
                itemBuilder: (context, index) {
                  final match = matches[index];
                  final active = match.applies;
                  return Padding(
                    key: ValueKey('rules-tester-result-${match.position}'),
                    padding: const EdgeInsets.symmetric(vertical: 2),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        SizedBox(
                          width: 22,
                          child: Text(
                            '${match.position}',
                            style: HtkType.numeric.copyWith(
                              color: c.textTertiary,
                            ),
                          ),
                        ),
                        StatusDot(color: active ? c.signal : c.textTertiary),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              HtkSelectableText(
                                match.rule.name.isEmpty
                                    ? 'Untitled rule'
                                    : match.rule.name,
                                maxLines: 1,
                                style: HtkType.body.copyWith(
                                  color: active
                                      ? c.textPrimary
                                      : c.textTertiary,
                                ),
                              ),
                              HtkSelectableText(
                                '${match.status} · ${match.actions}',
                                maxLines: 2,
                                style: HtkType.numeric.copyWith(
                                  color: active
                                      ? c.textSecondary
                                      : c.textTertiary,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
        ],
      ),
    );
  }

  Widget _editor() {
    if (!_dirty) {
      return const _RulesEmpty(
        title: 'Select a rule',
        detail: 'Or add a new one on the left.',
      );
    }
    final requestBodyProblem = _requestBodyBase64Mode
        ? bodyPairProblem('', _requestBody.text)
        : bodyPairProblem(_requestBody.text, '');
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(child: _field('Name', _name, key: 'rules-name')),
              const SizedBox(width: HtkSpace.x2),
              _toggle(
                'Enabled',
                _enabled,
                (value) => setState(() => _enabled = value),
              ),
              const SizedBox(width: HtkSpace.x1),
              HtkButton(
                label: 'Delete',
                kind: HtkButtonKind.quiet,
                onPressed: _delete,
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x3),
          const HtkLabel('Match'),
          const SizedBox(height: HtkSpace.x1),
          Row(
            children: [
              Expanded(
                child: _field(
                  'Host (exact, *.suffix, *)',
                  _host,
                  key: 'rules-host',
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              SizedBox(
                width: 90,
                child: _field('Method', _method, key: 'rules-method'),
              ),
              const SizedBox(width: HtkSpace.x2),
              SizedBox(
                width: 100,
                child: _field('Delay ms', _delay, key: 'rules-delay'),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              Expanded(
                child: _field(
                  'Host regex',
                  _hostRegex,
                  key: 'rules-host-regex',
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: _field(
                  'Path regex',
                  _pathRegex,
                  key: 'rules-path-regex',
                ),
              ),
            ],
          ),
          _note(
            regexProblem(_hostRegex.text.trim()) ??
                regexProblem(_pathRegex.text.trim()),
            hint:
                'Regexes must compile and also match any exact filters above.',
          ),
          const SizedBox(height: HtkSpace.x2),
          _field('Path contains', _path, key: 'rules-path'),
          const SizedBox(height: HtkSpace.x3),
          const HtkLabel('Request actions'),
          const SizedBox(height: HtkSpace.x1),
          _field(
            'Set headers (Name: value per line)',
            _setRequest,
            key: 'rules-set-request',
            lines: 3,
          ),
          const SizedBox(height: HtkSpace.x2),
          _field(
            'Remove headers (one name per line)',
            _removeRequest,
            key: 'rules-remove-request',
            lines: 2,
          ),
          const SizedBox(height: HtkSpace.x2),
          _field('Redirect to URL', _redirect, key: 'rules-redirect'),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              const HtkLabel('Request body'),
              const SizedBox(width: HtkSpace.x2),
              HtkButton(
                key: const ValueKey('rules-request-body-base64'),
                label: _requestBodyBase64Mode ? 'Base64 on' : 'Base64 off',
                kind: _requestBodyBase64Mode
                    ? HtkButtonKind.signal
                    : HtkButtonKind.outline,
                onPressed: () => _setRequestBodyBase64(!_requestBodyBase64Mode),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  _requestBodyBase64Mode
                      ? 'Binary body (base64) · overrides the captured request body'
                      : 'UTF-8 text · overrides the captured request body',
                  maxLines: 2,
                  style: HtkType.numeric.copyWith(
                    color: HtkTheme.of(context).c.textTertiary,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          _field(
            _requestBodyBase64Mode
                ? 'Request body (base64)'
                : 'Request body (UTF-8 text)',
            _requestBody,
            key: 'rules-request-body',
            lines: 3,
          ),
          if (requestBodyProblem != null) _note(requestBodyProblem),
          const SizedBox(height: HtkSpace.x1),
          Row(
            children: [
              _toggle(
                'Pause request (breakpoint)',
                _pauseRequest,
                (value) => setState(() => _pauseRequest = value),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  'Holds the request until the breakpoint panel continues or aborts it.',
                  maxLines: 2,
                  style: HtkType.numeric.copyWith(
                    color: HtkTheme.of(context).c.textTertiary,
                  ),
                ),
              ),
            ],
          ),
          if (_pauseRequest) ...[
            const SizedBox(height: HtkSpace.x2),
            _field(
              'Request headers to match (Name: value per line)',
              _pauseRequestHeaders,
              key: 'rules-pause-request-headers',
              lines: 2,
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: HtkSpace.x2),
            _field(
              'Request body contains (UTF-8 text)',
              _pauseRequestBody,
              key: 'rules-pause-request-body',
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: HtkSpace.x1),
            Row(
              children: [
                HtkButton(
                  key: const ValueKey('rules-pause-clear-request'),
                  label: 'Clear request conditions',
                  kind: HtkButtonKind.quiet,
                  onPressed: () => setState(() {
                    _pauseRequestHeaders.text = '';
                    _pauseRequestBody.text = '';
                  }),
                ),
                const SizedBox(width: HtkSpace.x2),
                Expanded(
                  child: Text(
                    'Request conditions apply only to request pauses.',
                    maxLines: 2,
                    style: HtkType.numeric.copyWith(
                      color: HtkTheme.of(context).c.textTertiary,
                    ),
                  ),
                ),
              ],
            ),
          ],
          const SizedBox(height: HtkSpace.x3),
          Row(
            children: [
              const HtkLabel('Mock response (fallback)'),
              const SizedBox(width: HtkSpace.x2),
              _toggle(
                'Mock',
                _hasMock,
                (value) => setState(() => _hasMock = value),
              ),
              if (_hasMock) ...[
                const SizedBox(width: HtkSpace.x2),
                SizedBox(
                  width: 80,
                  child: _field(
                    'Status',
                    _mockStatus,
                    key: 'rules-mock-status',
                  ),
                ),
              ],
            ],
          ),
          if (_hasMock) ...[
            const SizedBox(height: HtkSpace.x2),
            _field('Body', _mockBody, key: 'rules-mock-body', lines: 3),
          ],
          if (_hasMock && _mockSequence.isNotEmpty)
            _note(
              null,
              hint:
                  'The single mock is the fallback; the sequence below answers '
                  'matches while it has responses.',
            ),
          const SizedBox(height: HtkSpace.x3),
          Row(
            children: [
              const HtkLabel('Response sequence'),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  'Cycles in order on each match; overrides the single mock.',
                  maxLines: 2,
                  style: HtkType.numeric.copyWith(
                    color: HtkTheme.of(context).c.textTertiary,
                  ),
                ),
              ),
              HtkButton(
                key: const ValueKey('rules-mock-sequence-add'),
                label: 'Add response',
                kind: HtkButtonKind.outline,
                onPressed: _addMockSequenceResponse,
              ),
            ],
          ),
          if (_mockSequence.isEmpty)
            _note(
              null,
              hint: 'No sequence responses: matches use the single mock above.',
            )
          else
            for (var index = 0; index < _mockSequence.length; index++)
              Padding(
                padding: const EdgeInsets.only(top: HtkSpace.x2),
                child: _mockSequenceRow(index),
              ),
          const SizedBox(height: HtkSpace.x3),
          Row(
            children: [
              const HtkLabel('WebSocket mock'),
              const SizedBox(width: HtkSpace.x2),
              _toggle(
                'Mock WebSocket',
                _hasWebSocketMock,
                (value) => setState(() => _hasWebSocketMock = value),
              ),
            ],
          ),
          if (_hasWebSocketMock) ...[
            const SizedBox(height: HtkSpace.x2),
            Row(
              children: [
                Expanded(
                  child: _field(
                    'Subprotocol (optional, e.g. graphql-ws)',
                    _wsSubprotocol,
                    key: 'rules-ws-subprotocol',
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                _toggle(
                  'Close after frames',
                  _wsCloseAfter,
                  (value) => setState(() => _wsCloseAfter = value),
                ),
              ],
            ),
            const SizedBox(height: HtkSpace.x2),
            Row(
              children: [
                const HtkLabel('Frames'),
                const SizedBox(width: HtkSpace.x2),
                Expanded(
                  child: Text(
                    'Sent after the upgrade; text or base64 per frame.',
                    maxLines: 2,
                    style: HtkType.numeric.copyWith(
                      color: HtkTheme.of(context).c.textTertiary,
                    ),
                  ),
                ),
                HtkButton(
                  key: const ValueKey('rules-ws-add-frame'),
                  label: 'Add frame',
                  kind: HtkButtonKind.outline,
                  onPressed: _addFrame,
                ),
              ],
            ),
            const SizedBox(height: HtkSpace.x1),
            for (var index = 0; index < _wsFrames.length; index++)
              Padding(
                padding: const EdgeInsets.only(bottom: HtkSpace.x1),
                child: _frameRow(index),
              ),
            if (_frameError != null) _note(_frameError),
          ],
          const SizedBox(height: HtkSpace.x3),
          const HtkLabel('Response actions'),
          const SizedBox(height: HtkSpace.x1),
          _field(
            'Set headers (also applied to mocks)',
            _setResponse,
            key: 'rules-set-response',
            lines: 3,
          ),
          const SizedBox(height: HtkSpace.x2),
          _field(
            'Remove headers (one name per line)',
            _removeResponse,
            key: 'rules-remove-response',
            lines: 2,
          ),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              SizedBox(
                width: 90,
                child: _field(
                  'Status',
                  _responseStatus,
                  key: 'rules-response-status',
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              const HtkLabel('Response body'),
              const SizedBox(width: HtkSpace.x2),
              HtkButton(
                key: const ValueKey('rules-response-body-base64-toggle'),
                label: _responseBodyBase64Mode ? 'Base64 on' : 'Base64 off',
                kind: _responseBodyBase64Mode
                    ? HtkButtonKind.signal
                    : HtkButtonKind.outline,
                onPressed: () =>
                    _setResponseBodyBase64(!_responseBodyBase64Mode),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  _responseBodyBase64Mode
                      ? 'Binary replacement (base64) · overrides the upstream body'
                      : 'UTF-8 replacement · overrides the upstream body',
                  maxLines: 2,
                  style: HtkType.numeric.copyWith(
                    color: HtkTheme.of(context).c.textTertiary,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          if (_responseBodyBase64Mode)
            _field(
              'Replacement body (base64)',
              _responseBodyBase64,
              key: 'rules-response-body-base64',
              lines: 3,
            )
          else
            _field(
              'Replacement body (UTF-8 text)',
              _responseBody,
              key: 'rules-response-body',
              lines: 3,
            ),
          const SizedBox(height: HtkSpace.x1),
          Row(
            children: [
              _toggle(
                'Pause response (breakpoint)',
                _pauseResponse,
                (value) => setState(() => _pauseResponse = value),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  'Holds the buffered response after rules apply; the panel can '
                  'edit or abort it.',
                  maxLines: 2,
                  style: HtkType.numeric.copyWith(
                    color: HtkTheme.of(context).c.textTertiary,
                  ),
                ),
              ),
            ],
          ),
          if (_pauseResponse) ...[
            const SizedBox(height: HtkSpace.x2),
            _field(
              'Response headers to match (Name: value per line)',
              _pauseResponseHeaders,
              key: 'rules-pause-response-headers',
              lines: 2,
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: HtkSpace.x2),
            _field(
              'Response body contains (UTF-8 text)',
              _pauseResponseBody,
              key: 'rules-pause-response-body',
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: HtkSpace.x2),
            Row(
              children: [
                SizedBox(
                  width: 110,
                  child: _field(
                    'Status min',
                    _pauseStatusMin,
                    key: 'rules-pause-status-min',
                    onChanged: (_) => setState(() {}),
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                SizedBox(
                  width: 110,
                  child: _field(
                    'Status max',
                    _pauseStatusMax,
                    key: 'rules-pause-status-max',
                    onChanged: (_) => setState(() {}),
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                Expanded(
                  child: Text(
                    'Inclusive 100..599; blank means unbounded. Response '
                    'conditions apply only to response pauses.',
                    maxLines: 2,
                    style: HtkType.numeric.copyWith(
                      color: HtkTheme.of(context).c.textTertiary,
                    ),
                  ),
                ),
              ],
            ),
            _note(
              _pauseStatusProblem(),
              hint: _pauseStatusProblem() == null
                  ? 'Status bounds are inclusive.'
                  : null,
            ),
            const SizedBox(height: HtkSpace.x1),
            HtkButton(
              key: const ValueKey('rules-pause-clear-response'),
              label: 'Clear response conditions',
              kind: HtkButtonKind.quiet,
              onPressed: () => setState(() {
                _pauseResponseHeaders.text = '';
                _pauseResponseBody.text = '';
                _pauseStatusMin.text = '';
                _pauseStatusMax.text = '';
              }),
            ),
          ],
          if (_pauseRequest || _pauseResponse) ...[
            const SizedBox(height: HtkSpace.x3),
            const HtkLabel('Pause conditions (desktop)'),
            const SizedBox(height: HtkSpace.x1),
            Row(
              children: [
                Expanded(
                  child: _field(
                    'URL contains (request and response pauses)',
                    _pauseUrl,
                    key: 'rules-pause-url',
                    onChanged: (_) => setState(() {}),
                  ),
                ),
                const SizedBox(width: HtkSpace.x1),
                HtkButton(
                  key: const ValueKey('rules-pause-conditions-clear'),
                  label: 'Clear all',
                  kind: HtkButtonKind.quiet,
                  onPressed: _clearPauseConditions,
                ),
              ],
            ),
            _note(
              null,
              hint:
                  'The daemon pauses first; the desktop keeps the pause only '
                  'when every condition matches. Header names are exact '
                  '(case-insensitive), values/bodies/URLs are case-insensitive '
                  'contains, and empty conditions always pause.',
            ),
            const SizedBox(height: HtkSpace.x1),
            HtkSelectableText(
              _pauseConditionSummary(),
              key: const ValueKey('rules-pause-summary'),
              maxLines: 3,
              style: HtkType.numeric.copyWith(
                color: HtkTheme.of(context).c.textTertiary,
              ),
            ),
          ],
          const SizedBox(height: HtkSpace.x5),
        ],
      ),
    );
  }

  Widget _mockSequenceRow(int index) {
    final c = HtkTheme.of(context).c;
    final response = _mockSequence[index];
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              HtkLabel('Response ${index + 1} of ${_mockSequence.length}'),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  'Position ${index + 1} in the cycle.',
                  maxLines: 2,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ),
              HtkButton(
                key: ValueKey('rules-mock-sequence-up-$index'),
                label: '↑',
                kind: HtkButtonKind.quiet,
                onPressed: index == 0
                    ? null
                    : () => _moveMockSequenceResponse(index, -1),
              ),
              HtkButton(
                key: ValueKey('rules-mock-sequence-down-$index'),
                label: '↓',
                kind: HtkButtonKind.quiet,
                onPressed: index == _mockSequence.length - 1
                    ? null
                    : () => _moveMockSequenceResponse(index, 1),
              ),
              HtkButton(
                key: ValueKey('rules-mock-sequence-remove-$index'),
                label: 'Remove',
                kind: HtkButtonKind.quiet,
                onPressed: () => _removeMockSequenceResponse(index),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          Row(
            children: [
              SizedBox(
                width: 90,
                child: _field(
                  'Status',
                  response.status,
                  key: 'rules-mock-sequence-status-$index',
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  'Each response carries its own status, headers and body.',
                  maxLines: 2,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          _field(
            'Headers (Name: value, one per line)',
            response.headers,
            key: 'rules-mock-sequence-headers-$index',
            lines: 2,
          ),
          const SizedBox(height: HtkSpace.x2),
          _field(
            'Body (UTF-8 text)',
            response.body,
            key: 'rules-mock-sequence-body-$index',
            lines: 3,
          ),
        ],
      ),
    );
  }

  void _clearPauseConditions() {
    setState(() {
      _pauseUrl.text = '';
      _pauseRequestHeaders.text = '';
      _pauseRequestBody.text = '';
      _pauseResponseHeaders.text = '';
      _pauseResponseBody.text = '';
      _pauseStatusMin.text = '';
      _pauseStatusMax.text = '';
    });
  }

  String _pauseConditionSummary() {
    final conditions = _pauseConditionsDraft();
    if (conditions.isEmpty) return 'No conditions — breakpoints always pause.';
    final parts = <String>[];
    final request = conditions.describeFor(response: false);
    final response = conditions.describeFor(response: true);
    if (request.isNotEmpty) parts.add('Request: $request');
    if (response.isNotEmpty) parts.add('Response: $response');
    return parts.join(' · ');
  }

  String? _pauseStatusProblem() {
    final minText = _pauseStatusMin.text.trim();
    final maxText = _pauseStatusMax.text.trim();
    final min = int.tryParse(minText);
    final max = int.tryParse(maxText);
    if (minText.isNotEmpty && min == null) return 'Status min must be a number';
    if (maxText.isNotEmpty && max == null) return 'Status max must be a number';
    if (min != null && (min < 100 || min > 599)) {
      return 'Status min must be 100..599';
    }
    if (max != null && (max < 100 || max > 599)) {
      return 'Status max must be 100..599';
    }
    if (min != null && max != null && min > max) {
      return 'Status min must not exceed max';
    }
    return null;
  }

  Widget _frameRow(int index) {
    final frame = _wsFrames[index];
    return Row(
      children: [
        Expanded(
          child: _field(
            frame.binary ? 'Binary frame (base64)' : 'Text frame',
            frame.controller,
            key: 'rules-ws-frame-$index',
          ),
        ),
        const SizedBox(width: HtkSpace.x1),
        HtkButton(
          key: ValueKey('rules-ws-frame-type-$index'),
          label: frame.binary ? 'Base64' : 'Text',
          kind: HtkButtonKind.outline,
          onPressed: () => _setFrameBinary(index, !frame.binary),
        ),
        const SizedBox(width: HtkSpace.x1),
        HtkButton(
          key: ValueKey('rules-ws-frame-remove-$index'),
          label: 'Remove',
          kind: HtkButtonKind.quiet,
          onPressed: () => _removeFrame(index),
        ),
      ],
    );
  }

  Widget _note(String? problem, {String? hint}) {
    final c = HtkTheme.of(context).c;
    final text = problem ?? hint;
    if (text == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: HtkSpace.x1),
      child: HtkSelectableText(
        text,
        maxLines: 2,
        style: HtkType.numeric.copyWith(
          color: problem != null ? c.danger : c.textTertiary,
        ),
      ),
    );
  }

  Widget _field(
    String placeholder,
    TextEditingController controller, {
    required String key,
    int lines = 1,
    ValueChanged<String>? onChanged,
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
        minHeight: lines > 1 ? 24.0 * lines : HtkSize.hitTarget,
        onChanged: onChanged,
      ),
    );
  }

  Widget _toggle(String label, bool value, ValueChanged<bool> onChanged) {
    return HtkButton(
      label: value ? label : '$label off',
      kind: value ? HtkButtonKind.signal : HtkButtonKind.outline,
      onPressed: () => onChanged(!value),
      trailing: StatusDot(
        color: value
            ? HtkTheme.of(context).c.signal
            : HtkTheme.of(context).c.textTertiary,
      ),
    );
  }
}

class _MockDraft {
  _MockDraft({
    int status = 200,
    List<RuleHeader> headers = const [],
    String body = '',
  }) : status = TextEditingController(text: '$status'),
       headers = TextEditingController(text: headerBlock(headers)),
       body = TextEditingController(text: body);

  final TextEditingController status;
  final TextEditingController headers;
  final TextEditingController body;

  RuleMock toMock() => RuleMock(
    status: int.tryParse(status.text.trim()) ?? 200,
    headers: parseHeaderBlock(headers.text),
    body: body.text,
  );

  void dispose() {
    status.dispose();
    headers.dispose();
    body.dispose();
  }
}

class _FrameDraft {
  _FrameDraft({String text = '', this.binary = false})
    : controller = TextEditingController(text: text);

  final TextEditingController controller;
  bool binary;

  void dispose() => controller.dispose();
}

class _RulesEmpty extends StatelessWidget {
  const _RulesEmpty({required this.title, required this.detail});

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
