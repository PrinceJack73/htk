/// Interception rules editor. Opened from the rail; rules are stored by the
/// daemon and applied live, so Save takes effect on the next request.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/daemon/htk_client.dart';
import '../src/rules/rules_model.dart';

class RulesOverlay extends StatefulWidget {
  const RulesOverlay({super.key, required this.client, required this.onClose});

  final CaptureClient client;
  final VoidCallback onClose;

  @override
  State<RulesOverlay> createState() => _RulesOverlayState();
}

class _RulesOverlayState extends State<RulesOverlay> {
  final _name = TextEditingController();
  final _host = TextEditingController();
  final _method = TextEditingController();
  final _path = TextEditingController();
  final _delay = TextEditingController();
  final _setRequest = TextEditingController();
  final _removeRequest = TextEditingController();
  final _redirect = TextEditingController();
  final _mockStatus = TextEditingController();
  final _mockBody = TextEditingController();
  final _setResponse = TextEditingController();
  final _removeResponse = TextEditingController();
  final _responseStatus = TextEditingController();
  final _responseBody = TextEditingController();
  final _responseBodyBase64 = TextEditingController();

  List<CaptureRule> _rules = [];
  int _selected = -1;
  bool _enabled = true;
  bool _hasMock = false;
  bool _pauseRequest = false;
  bool _pauseResponse = false;
  bool _loading = true;
  bool _saving = false;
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
    super.dispose();
  }

  List<TextEditingController> get _controllers => [
    _name,
    _host,
    _method,
    _path,
    _delay,
    _setRequest,
    _removeRequest,
    _redirect,
    _mockStatus,
    _mockBody,
    _setResponse,
    _removeResponse,
    _responseStatus,
    _responseBody,
    _responseBodyBase64,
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
    if (!_dirty) {
      for (final controller in _controllers) {
        controller.text = '';
      }
      return;
    }
    final rule = _rules[_selected];
    _name.text = rule.name;
    _host.text = rule.host;
    _method.text = rule.method;
    _path.text = rule.pathContains;
    _delay.text = rule.delayMs > 0 ? '${rule.delayMs}' : '';
    _setRequest.text = headerBlock(rule.setRequestHeaders);
    _removeRequest.text = nameBlock(rule.removeRequestHeaders);
    _redirect.text = rule.redirect;
    _mockStatus.text = rule.mock == null ? '' : '${rule.mock!.status}';
    _mockBody.text = rule.mock?.body ?? '';
    _setResponse.text = headerBlock(rule.setResponseHeaders);
    _removeResponse.text = nameBlock(rule.removeResponseHeaders);
    _responseStatus.text = rule.responseStatus == null
        ? ''
        : '${rule.responseStatus}';
    _responseBody.text = rule.responseBody;
    _responseBodyBase64.text = rule.responseBodyBase64;
    setState(() {
      _enabled = rule.enabled;
      _hasMock = rule.mock != null;
      _pauseRequest = rule.pauseRequest;
      _pauseResponse = rule.pauseResponse;
    });
  }

  void _commit() {
    if (!_dirty) return;
    final existing = _rules[_selected];
    _rules[_selected] = CaptureRule(
      id: existing.id,
      name: _name.text.trim(),
      enabled: _enabled,
      host: _host.text.trim(),
      method: _method.text.trim(),
      pathContains: _path.text.trim(),
      delayMs: int.tryParse(_delay.text.trim()) ?? 0,
      setRequestHeaders: parseHeaderBlock(_setRequest.text),
      removeRequestHeaders: parseNameBlock(_removeRequest.text),
      redirect: _redirect.text.trim(),
      mock: _hasMock
          ? RuleMock(
              status: int.tryParse(_mockStatus.text.trim()) ?? 200,
              headers: existing.mock?.headers ?? const [],
              body: _mockBody.text,
            )
          : null,
      setResponseHeaders: parseHeaderBlock(_setResponse.text),
      removeResponseHeaders: parseNameBlock(_removeResponse.text),
      responseStatus: int.tryParse(_responseStatus.text.trim()),
      responseBody: _responseBody.text,
      responseBodyBase64: _responseBodyBase64.text.trim(),
      pauseRequest: _pauseRequest,
      pauseResponse: _pauseResponse,
    );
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

  Future<void> _save() async {
    _commit();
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
      setState(() {
        _rules = rules;
        _selected = rules.isEmpty ? -1 : _selected.clamp(0, rules.length - 1);
        _saving = false;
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
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _header(),
                const Hairline(),
                Expanded(
                  child: _loading
                      ? const _RulesEmpty(title: 'Loading rules', detail: '')
                      : _error != null && _rules.isEmpty
                      ? _RulesEmpty(
                          title: 'Could not load rules',
                          detail: _error!,
                        )
                      : Row(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            SizedBox(width: 260, child: _list()),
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
                  itemBuilder: (context, index) {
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
                        color: selected
                            ? c.signal.withValues(alpha: 0.08)
                            : null,
                        child: Row(
                          children: [
                            StatusDot(
                              color: rule.enabled ? c.signal : c.textTertiary,
                            ),
                            const SizedBox(width: 6),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    rule.name.isEmpty
                                        ? 'Untitled rule'
                                        : rule.name,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: HtkType.body.copyWith(
                                      color: selected
                                          ? c.textPrimary
                                          : c.textSecondary,
                                    ),
                                  ),
                                  Text(
                                    _summary(rule),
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
                ),
        ),
        const Hairline(),
        Padding(
          padding: const EdgeInsets.all(HtkSpace.x2),
          child: HtkButton(
            label: 'Add rule',
            kind: HtkButtonKind.outline,
            onPressed: _add,
          ),
        ),
      ],
    );
  }

  static String _summary(CaptureRule rule) {
    final parts = [
      if (rule.method.isNotEmpty) rule.method,
      if (rule.host.isNotEmpty) rule.host,
      if (rule.pathContains.isNotEmpty) rule.pathContains,
      if (rule.mock != null) 'mock ${rule.mock!.status}',
      if (rule.redirect.isNotEmpty) 'redirect',
    ];
    return parts.isEmpty ? 'everything' : parts.join(' · ');
  }

  Widget _editor() {
    if (!_dirty) {
      return const _RulesEmpty(
        title: 'Select a rule',
        detail: 'Or add a new one on the left.',
      );
    }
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
          const SizedBox(height: HtkSpace.x2),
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
          const SizedBox(height: HtkSpace.x3),
          Row(
            children: [
              const HtkLabel('Mock response'),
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
              Expanded(
                child: _field(
                  'Replacement body (UTF-8 text, optional)',
                  _responseBody,
                  key: 'rules-response-body',
                  lines: 3,
                ),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          _field(
            'Replacement body (base64, overrides the text body)',
            _responseBodyBase64,
            key: 'rules-response-body-base64',
            lines: 2,
          ),
          const SizedBox(height: HtkSpace.x5),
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
        minHeight: lines > 1 ? 24.0 * lines : HtkSize.hitTarget,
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
