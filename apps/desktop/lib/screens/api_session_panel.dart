/// Collection session status and token-adoption panel.
///
/// Shows the active session metadata for the selected collection, lets the
/// user clear it, and offers ranked token candidates detected in the latest
/// response. Tokens are never rendered or copied into warnings; only a fixed
/// mask is ever shown.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import '../design/primitives.dart';
import '../design/tokens.dart';
import '../src/api/api_history.dart';
import '../src/api/api_models.dart';
import '../src/api/api_session.dart';
import '../src/api/api_variables.dart';
import '../src/api/api_workspace.dart';

/// Fixed replacement shown wherever a session token would otherwise appear.
const String apiSessionTokenMask = '••••••••';

class ApiSessionPanel extends StatefulWidget {
  const ApiSessionPanel({super.key, required this.controller});

  final ApiWorkspaceController controller;

  @override
  State<ApiSessionPanel> createState() => _ApiSessionPanelState();
}

class _ApiSessionPanelState extends State<ApiSessionPanel> {
  ApiSession? _session;
  bool _loading = false;
  bool _clearing = false;
  int? _applyingIndex;
  int _sessionGeneration = 0;

  String? _observedCollectionId;
  String? _observedRequestId;
  ApiResponseView? _observedResponse;
  bool _observedSending = false;

  List<String> _loadWarnings = const [];
  List<String> _actionWarnings = const [];
  String? _status;

  List<ApiSessionCandidate> _candidates = const [];
  String? _candidateOrigin;

  @override
  void initState() {
    super.initState();
    final controller = widget.controller;
    _observedCollectionId = controller.selectedCollection?.id;
    _observedRequestId = controller.selectedDraft?.id;
    _observedResponse = controller.response;
    _observedSending = controller.sending;
    controller.addListener(_onControllerChanged);
    unawaited(_loadSession(keepCurrent: true, fromInit: true));
  }

  @override
  void didUpdateWidget(ApiSessionPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onControllerChanged);
      widget.controller.addListener(_onControllerChanged);
      final controller = widget.controller;
      _observedCollectionId = controller.selectedCollection?.id;
      _observedRequestId = controller.selectedDraft?.id;
      _observedResponse = controller.response;
      _observedSending = controller.sending;
      _session = null;
      _loading = false;
      _clearing = false;
      _applyingIndex = null;
      _loadWarnings = const [];
      _actionWarnings = const [];
      _status = null;
      _clearCandidates();
      unawaited(_loadSession(keepCurrent: true));
    }
  }

  @override
  void dispose() {
    _sessionGeneration++;
    widget.controller.removeListener(_onControllerChanged);
    super.dispose();
  }

  void _onControllerChanged() {
    if (!mounted) return;
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    final request = controller.selectedDraft;
    final response = controller.response;
    final sending = controller.sending;

    final collectionChanged = collection?.id != _observedCollectionId;
    final requestChanged = request?.id != _observedRequestId;
    final responseChanged = !identical(response, _observedResponse);
    final sendingFinished = _observedSending && !sending;

    _observedCollectionId = collection?.id;
    _observedRequestId = request?.id;
    _observedResponse = response;
    _observedSending = sending;

    if (collectionChanged) {
      _clearCandidates();
      _applyingIndex = null;
      _clearing = false;
      unawaited(_loadSession(resetFeedback: true));
      return;
    }
    if (requestChanged) {
      _clearCandidates();
      _applyingIndex = null;
      setState(() {});
      return;
    }
    if (responseChanged) {
      _detectCandidates(response, collection, request);
      if (!sending &&
          collection != null &&
          !_clearing &&
          _applyingIndex == null) {
        unawaited(_loadSession(keepCurrent: true));
      }
      setState(() {});
      return;
    }
    if (sendingFinished &&
        collection != null &&
        !_clearing &&
        _applyingIndex == null) {
      unawaited(_loadSession(keepCurrent: true));
    }
    setState(() {});
  }

  Future<void> _loadSession({
    bool keepCurrent = false,
    bool fromInit = false,
    bool resetFeedback = false,
  }) async {
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    final generation = ++_sessionGeneration;
    if (resetFeedback) {
      _actionWarnings = const [];
      _status = null;
      _loadWarnings = const [];
    }
    if (collection == null) {
      _loading = false;
      _session = null;
      _loadWarnings = const [];
      if (!fromInit && mounted) setState(() {});
      return;
    }
    if (fromInit) {
      _loading = true;
      _session = null;
    } else if (keepCurrent) {
      _loading = false;
    } else if (mounted) {
      setState(() {
        _loading = true;
        _session = null;
        _loadWarnings = const [];
      });
    }
    final warnings = <String>[];
    ApiSession? loaded;
    try {
      loaded = await controller.loadCollectionSession(
        collection,
        warnings: warnings,
      );
    } on Object catch (error) {
      warnings.add('Could not load the collection session: $error');
    }
    if (!mounted ||
        generation != _sessionGeneration ||
        controller.selectedCollection?.id != collection.id) {
      return;
    }
    setState(() {
      _loading = false;
      _session = loaded;
      _loadWarnings = List.unmodifiable(warnings);
    });
  }

  Future<void> _clearSession() async {
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    if (collection == null || _clearing || _applyingIndex != null) return;
    final generation = ++_sessionGeneration;
    final warnings = <String>[];
    setState(() {
      _clearing = true;
      _actionWarnings = const [];
      _status = null;
    });
    var ok = false;
    try {
      ok = await controller.clearCollectionSession(
        collection,
        warnings: warnings,
      );
    } on Object catch (error) {
      warnings.add('Could not clear the collection session: $error');
    }
    if (!mounted ||
        generation != _sessionGeneration ||
        controller.selectedCollection?.id != collection.id) {
      return;
    }
    setState(() {
      _clearing = false;
      _session = null;
      _loadWarnings = const [];
      _actionWarnings = List.unmodifiable(warnings);
      _status = ok ? 'Session cleared.' : 'Session cleared with warnings.';
      _clearCandidates();
    });
  }

  Future<void> _applyCandidate(int index) async {
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    final request = controller.selectedDraft;
    if (collection == null ||
        index < 0 ||
        index >= _candidates.length ||
        _clearing ||
        _applyingIndex != null) {
      return;
    }
    final candidate = _candidates[index];
    final origin = _candidateOrigin;
    if (origin == null) {
      setState(() {
        _actionWarnings = const [
          'Cannot adopt this token because the response URL has no allowed '
              'HTTP(S) origin.',
        ];
        _status = null;
      });
      return;
    }
    final generation = ++_sessionGeneration;
    final requestId = request?.id;
    final warnings = <String>[];
    final session = ApiSession.fromCandidate(
      collectionId: collection.id,
      candidate: candidate,
      originUrl: origin,
    );
    setState(() {
      _applyingIndex = index;
      _actionWarnings = const [];
      _status = null;
    });
    var saved = false;
    try {
      saved = await controller.saveCollectionSession(
        session,
        warnings: warnings,
      );
    } on Object catch (error) {
      warnings.add('Could not save the collection session: $error');
    }
    if (!mounted ||
        generation != _sessionGeneration ||
        controller.selectedCollection?.id != collection.id) {
      return;
    }
    if (controller.selectedDraft?.id != requestId) {
      if (mounted) setState(() => _applyingIndex = null);
      return;
    }
    setState(() {
      _applyingIndex = null;
      _actionWarnings = List.unmodifiable(warnings);
      if (saved) {
        _session = session;
        _loadWarnings = const [];
        _status =
            'Session adopted from ${_kindLabel(candidate.kind)} '
            '${candidate.path}.';
        _clearCandidates();
      } else {
        _status = 'Could not adopt the detected token.';
      }
    });
  }

  void _clearCandidates() {
    _candidates = const [];
    _candidateOrigin = null;
  }

  void _detectCandidates(
    ApiResponseView? response,
    ApiCollection? collection,
    ApiRequest? request,
  ) {
    _clearCandidates();
    if (response == null ||
        response.isError ||
        response.status < 200 ||
        response.status >= 300 ||
        collection == null) {
      return;
    }
    List<ApiSessionCandidate> detected;
    try {
      detected = detectApiSessionTokens(response);
    } on Object {
      return;
    }
    if (detected.isEmpty) return;
    _candidates = detected;
    _candidateOrigin = _originForResponse(response, request);
  }

  String? _originForResponse(ApiResponseView response, ApiRequest? request) {
    final fromResponse = apiOriginOfUrl(response.finalUrl);
    if (fromResponse != null) return fromResponse;
    final rawUrl = request?.spec.url.trim() ?? '';
    if (rawUrl.isEmpty) return null;
    final resolved = _resolveUrlVariables(
      rawUrl,
      widget.controller.previewVariables(),
    );
    return apiOriginOfUrl(resolved) ?? apiOriginOfUrl(rawUrl);
  }

  static String _resolveUrlVariables(
    String input,
    Map<String, ApiVariablePreview> variables,
  ) {
    if (!input.contains('{{')) return input;
    return input.replaceAllMapped(apiVariablePattern, (match) {
      final name = match.group(2)!.trim();
      if (match.group(1) != null) return '{{$name}}';
      final preview = variables[name];
      if (preview == null || preview.secret) return match.group(0)!;
      return preview.displayValue;
    });
  }

  List<String> _visibleWarnings(ApiWorkspaceController controller) {
    final seen = <String>{};
    final result = <String>[];
    for (final warning in [
      ..._loadWarnings,
      ..._actionWarnings,
      ...controller.sessionWarnings,
    ]) {
      var text = controller.redactSecret(warning.trim());
      final token = _session?.token;
      if (token != null && token.length >= 4) {
        text = text.replaceAll(token, apiSessionTokenMask);
      }
      for (final candidate in _candidates) {
        if (candidate.token.length >= 4) {
          text = text.replaceAll(candidate.token, apiSessionTokenMask);
        }
      }
      if (text.isNotEmpty && seen.add(text)) result.add(text);
    }
    return result;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    final session = _session;
    final warnings = _visibleWarnings(controller);
    final persistent = controller.secretStore.persistent;
    final busy = _clearing || _applyingIndex != null;

    return Container(
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      constraints: const BoxConstraints(maxHeight: 320),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(
          HtkSpace.x3,
          HtkSpace.x2,
          HtkSpace.x3,
          HtkSpace.x2,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Wrap(
              spacing: HtkSpace.x2,
              runSpacing: 2,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                const HtkLabel('Collection session'),
                Text(
                  persistent
                      ? 'Secure storage: persistent'
                      : 'Secure storage: memory-only',
                  key: const ValueKey('api-session-storage'),
                  style: HtkType.numeric.copyWith(
                    color: persistent ? c.textTertiary : c.warn,
                    fontSize: 11,
                  ),
                ),
              ],
            ),
            const SizedBox(height: HtkSpace.x1),
            if (collection == null)
              Text(
                'Select a collection to view its active session.',
                key: const ValueKey('api-session-empty'),
                style: HtkType.body.copyWith(
                  color: c.textTertiary,
                  fontSize: 12,
                ),
              )
            else if (_loading)
              Text(
                'Loading session…',
                key: const ValueKey('api-session-loading'),
                style: HtkType.body.copyWith(
                  color: c.textTertiary,
                  fontSize: 12,
                ),
              )
            else if (session == null)
              Text(
                'No active session for ${collection.name}.',
                key: const ValueKey('api-session-empty'),
                style: HtkType.body.copyWith(
                  color: c.textSecondary,
                  fontSize: 12,
                ),
              )
            else
              _activeSession(c, session, busy),
            if (_status != null) ...[
              const SizedBox(height: HtkSpace.x1),
              Text(
                _status!,
                key: const ValueKey('api-session-status'),
                style: HtkType.body.copyWith(color: c.info, fontSize: 11),
              ),
            ],
            if (warnings.isNotEmpty) ...[
              const SizedBox(height: HtkSpace.x1),
              Column(
                key: const ValueKey('api-session-warnings'),
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var i = 0; i < warnings.length; i++)
                    Padding(
                      padding: EdgeInsets.only(
                        top: i == 0 ? 0 : HtkSpace.x1 / 2,
                      ),
                      child: Text(
                        warnings[i],
                        key: ValueKey('api-session-warning-$i'),
                        style: HtkType.body.copyWith(
                          color: c.warn,
                          fontSize: 11,
                        ),
                      ),
                    ),
                ],
              ),
            ],
            if (_candidates.isNotEmpty && collection != null) ...[
              const SizedBox(height: HtkSpace.x2),
              const Hairline(),
              const SizedBox(height: HtkSpace.x2),
              Column(
                key: const ValueKey('api-session-candidates'),
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const HtkLabel('Detected tokens'),
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    'Detected in the last response. Nothing is saved until you '
                    'apply a candidate.',
                    key: const ValueKey('api-session-candidates-note'),
                    style: HtkType.body.copyWith(
                      color: c.textTertiary,
                      fontSize: 11,
                    ),
                  ),
                  for (var i = 0; i < _candidates.length; i++)
                    _candidateCard(c, _candidates[i], i, busy),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _activeSession(HtkPalette c, ApiSession session, bool busy) {
    final expired = session.isExpired;
    return Container(
      key: const ValueKey('api-session-active'),
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(
          color: expired ? c.danger.withValues(alpha: 0.5) : c.hairline,
        ),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              StatusDot(color: expired ? c.danger : c.signal),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  expired ? 'Active session (expired)' : 'Active session',
                  key: const ValueKey('api-session-active-label'),
                  style: HtkType.bodyMedium.copyWith(
                    color: expired ? c.danger : c.textPrimary,
                  ),
                ),
              ),
              HtkButton(
                key: const ValueKey('api-session-clear'),
                label: _clearing ? 'Clearing…' : 'Clear session',
                kind: HtkButtonKind.danger,
                onPressed: busy ? null : () => unawaited(_clearSession()),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          Text(
            'Token: $apiSessionTokenMask',
            key: const ValueKey('api-session-token'),
            style: HtkType.dataStyle.copyWith(color: c.textSecondary),
          ),
          const SizedBox(height: 2),
          Text(
            'Kind: ${_kindLabel(session.kind)}',
            key: const ValueKey('api-session-kind'),
            style: HtkType.body.copyWith(color: c.textSecondary, fontSize: 12),
          ),
          Text(
            'Source: ${session.path}',
            key: const ValueKey('api-session-source'),
            style: HtkType.body.copyWith(color: c.textSecondary, fontSize: 12),
          ),
          Text(
            _sessionExpiryLabel(session),
            key: const ValueKey('api-session-expiry'),
            style: HtkType.body.copyWith(
              color: expired ? c.danger : c.textSecondary,
              fontSize: 12,
            ),
          ),
          Text(
            'Allowed origins: ${session.allowedOrigins.join(', ')}',
            key: const ValueKey('api-session-origins'),
            style: HtkType.body.copyWith(color: c.textSecondary, fontSize: 12),
          ),
        ],
      ),
    );
  }

  Widget _candidateCard(
    HtkPalette c,
    ApiSessionCandidate candidate,
    int index,
    bool busy,
  ) {
    final origin = _candidateOrigin;
    return Container(
      key: ValueKey('api-session-candidate-$index'),
      margin: const EdgeInsets.only(top: HtkSpace.x1),
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '#${index + 1} ${_kindLabel(candidate.kind)} · '
                  '${candidate.path}',
                  key: ValueKey('api-session-candidate-source-$index'),
                  style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: 2),
                Text(
                  _candidateExpiryLabel(candidate),
                  key: ValueKey('api-session-candidate-expiry-$index'),
                  style: HtkType.body.copyWith(
                    color: _candidateExpired(candidate)
                        ? c.danger
                        : c.textSecondary,
                    fontSize: 11,
                  ),
                ),
                if (origin != null)
                  Text(
                    'Origin: $origin',
                    key: ValueKey('api-session-candidate-origin-$index'),
                    style: HtkType.body.copyWith(
                      color: c.textTertiary,
                      fontSize: 11,
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(width: HtkSpace.x1),
          HtkButton(
            key: ValueKey('api-session-apply-$index'),
            label: _applyingIndex == index ? 'Applying…' : 'Apply',
            kind: HtkButtonKind.outline,
            onPressed: busy ? null : () => unawaited(_applyCandidate(index)),
          ),
        ],
      ),
    );
  }

  static String _kindLabel(ApiSessionTokenKind kind) =>
      kind == ApiSessionTokenKind.body ? 'body' : 'cookie';

  static bool _candidateExpired(ApiSessionCandidate candidate) {
    final expiry = candidate.expiresAt;
    return expiry != null && !expiry.isAfter(DateTime.now().toUtc());
  }

  static String? _expirySourceLabel(ApiSessionExpirySource? source) =>
      switch (source) {
        ApiSessionExpirySource.jwt => 'JWT',
        ApiSessionExpirySource.body => 'body',
        ApiSessionExpirySource.cookie => 'cookie',
        null => null,
      };

  static String _sessionExpiryLabel(ApiSession session) {
    final expiry = session.expiresAt;
    if (expiry == null) return 'Expiry: none';
    final source = _expirySourceLabel(session.expirySource);
    final from = source == null ? '' : ' · from $source';
    if (session.isExpired) {
      return 'Expired: ${_formatTime(expiry)}$from';
    }
    return 'Expires: ${_formatTime(expiry)}$from';
  }

  static String _candidateExpiryLabel(ApiSessionCandidate candidate) {
    final expiry = candidate.expiresAt;
    if (expiry == null) return 'Expiry: none';
    final source = _expirySourceLabel(candidate.expirySource);
    final from = source == null ? '' : ' · from $source';
    if (_candidateExpired(candidate)) {
      return 'Expired: ${_formatTime(expiry)}$from';
    }
    return 'Expires: ${_formatTime(expiry)}$from';
  }

  static String _formatTime(DateTime time) {
    final local = time.toLocal();
    String two(int value) => value.toString().padLeft(2, '0');
    return '${local.year}-${two(local.month)}-${two(local.day)} '
        '${two(local.hour)}:${two(local.minute)}';
  }
}
