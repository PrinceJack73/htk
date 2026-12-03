import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/auth/cookie_jar.dart';

/// Edit the persisted cookie jar and import cookies from a captured exchange.
///
/// Cookie values are shown in this dialog only; they are not copied into
/// diagnostics or logs. "Copy Cookie header" is the bridge to the API client.
class CookieJarDialog extends StatefulWidget {
  const CookieJarDialog({
    super.key,
    required this.store,
    this.host = '',
    this.requestHeaders = const {},
    this.responseHeaders = const {},
    required this.onClose,
  });

  final CookieJarStore store;

  /// Selected exchange host; empty when the palette opened with no selection.
  final String host;
  final Map<String, String> requestHeaders;
  final Map<String, String> responseHeaders;
  final VoidCallback onClose;

  @override
  State<CookieJarDialog> createState() => _CookieJarDialogState();
}

class _CookieJarDialogState extends State<CookieJarDialog> {
  final TextEditingController _host = TextEditingController();
  final TextEditingController _name = TextEditingController();
  final TextEditingController _value = TextEditingController();
  final TextEditingController _path = TextEditingController(text: '/');
  final TextEditingController _domain = TextEditingController();
  final TextEditingController _sameSite = TextEditingController();
  final TextEditingController _expires = TextEditingController();

  List<JarCookie> _cookies = const [];
  bool _loading = true;
  bool _busy = false;
  bool _allHosts = false;
  bool _formOpen = false;
  bool _secure = false;
  bool _httpOnly = false;
  String? _editingKey;
  String? _error;
  String? _status;

  @override
  void initState() {
    super.initState();
    _allHosts = widget.host.trim().isEmpty;
    unawaited(_load());
  }

  @override
  void dispose() {
    _host.dispose();
    _name.dispose();
    _value.dispose();
    _path.dispose();
    _domain.dispose();
    _sameSite.dispose();
    _expires.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final cookies = await widget.store.load();
      if (!mounted) return;
      setState(() {
        _cookies = cookies;
        _loading = false;
        _error = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = 'Could not read the cookie jar: $error';
      });
    }
  }

  List<JarCookie> get _visible {
    final host = widget.host.trim();
    if (_allHosts || host.isEmpty) return _cookies;
    return [
      for (final cookie in _cookies)
        if (cookie.matchesHost(host)) cookie,
    ];
  }

  Future<bool> _persist(List<JarCookie> next, String status) async {
    setState(() {
      _busy = true;
      _error = null;
      _status = null;
    });
    try {
      await widget.store.save(next);
      if (!mounted) return false;
      setState(() {
        _cookies = next;
        _busy = false;
        _status = status;
      });
      return true;
    } catch (error) {
      if (!mounted) return false;
      setState(() {
        _busy = false;
        _error = 'Could not save the cookie jar: $error';
      });
      return false;
    }
  }

  void _startAdd() {
    setState(() {
      _formOpen = true;
      _editingKey = null;
      _host.text = widget.host.trim();
      _name.clear();
      _value.clear();
      _path.text = '/';
      _domain.clear();
      _sameSite.clear();
      _expires.clear();
      _secure = false;
      _httpOnly = false;
      _error = null;
      _status = null;
    });
  }

  void _startEdit(JarCookie cookie) {
    setState(() {
      _formOpen = true;
      _editingKey = cookie.key;
      _host.text = cookie.host;
      _name.text = cookie.name;
      _value.text = cookie.value;
      _path.text = cookie.path.isEmpty ? '/' : cookie.path;
      _domain.text = cookie.domain;
      _sameSite.text = cookie.sameSite;
      _expires.text = cookie.expires?.toUtc().toIso8601String() ?? '';
      _secure = cookie.secure;
      _httpOnly = cookie.httpOnly;
      _error = null;
      _status = null;
    });
  }

  void _cancelForm() {
    setState(() {
      _formOpen = false;
      _editingKey = null;
      _error = null;
    });
  }

  Future<void> _commitForm() async {
    final host = _host.text.trim();
    final name = _name.text.trim();
    if (host.isEmpty || name.isEmpty) {
      setState(() => _error = 'Host and name are required.');
      return;
    }
    final expiryText = _expires.text.trim();
    final expires = expiryText.isEmpty ? null : parseCookieExpiry(expiryText);
    if (expiryText.isNotEmpty && expires == null) {
      setState(
        () => _error = 'Expiry must be an ISO-8601 date or epoch milliseconds.',
      );
      return;
    }
    final cookie = JarCookie(
      host: host,
      name: name,
      value: _value.text,
      path: _path.text.trim().isEmpty ? '/' : _path.text.trim(),
      domain: _domain.text.trim(),
      secure: _secure,
      httpOnly: _httpOnly,
      sameSite: _sameSite.text.trim(),
      expires: expires,
    );
    final next = upsertJarCookies(
      [
        for (final existing in _cookies)
          if (_editingKey == null || existing.key != _editingKey) existing,
      ],
      [cookie],
    );
    if (await _persist(next, 'Saved ${cookie.name}.')) {
      if (!mounted) return;
      setState(() {
        _formOpen = false;
        _editingKey = null;
      });
    }
  }

  Future<void> _delete(JarCookie cookie) async {
    final next = [
      for (final existing in _cookies)
        if (existing.key != cookie.key) existing,
    ];
    await _persist(next, 'Deleted ${cookie.name}.');
  }

  Future<void> _clear({required bool hostOnly}) async {
    final host = widget.host.trim();
    final next = hostOnly && host.isNotEmpty
        ? [
            for (final cookie in _cookies)
              if (!cookie.matchesHost(host)) cookie,
          ]
        : <JarCookie>[];
    await _persist(
      next,
      hostOnly ? 'Cleared cookies for $host.' : 'Cleared the whole jar.',
    );
  }

  Future<void> _importRequest() async {
    final host = widget.host.trim();
    if (host.isEmpty) {
      setState(() => _error = 'Select an exchange first to import cookies.');
      return;
    }
    final additions = jarCookiesFromRequest(host, widget.requestHeaders);
    if (additions.isEmpty) {
      setState(() => _status = 'No Cookie header on the selected request.');
      return;
    }
    await _persist(
      upsertJarCookies(_cookies, additions),
      'Imported ${additions.length} request cookie(s).',
    );
  }

  Future<void> _importResponse() async {
    final host = widget.host.trim();
    if (host.isEmpty) {
      setState(() => _error = 'Select an exchange first to import cookies.');
      return;
    }
    final additions = jarCookiesFromResponse(host, widget.responseHeaders);
    if (additions.isEmpty) {
      setState(
        () => _status = 'No Set-Cookie header on the selected response.',
      );
      return;
    }
    await _persist(
      upsertJarCookies(_cookies, additions),
      'Imported ${additions.length} response cookie(s).',
    );
  }

  Future<void> _copyHeader() async {
    final host = widget.host.trim();
    if (host.isEmpty) {
      setState(
        () => _error = 'Select a host before copying its Cookie header.',
      );
      return;
    }
    final active = activeJarCookies(_cookies, host);
    if (active.isEmpty) {
      setState(() => _status = 'No active cookies for $host.');
      return;
    }
    await Clipboard.setData(ClipboardData(text: cookieHeaderValue(active)));
    if (!mounted) return;
    setState(() => _status = 'Copied ${active.length} cookie(s) for $host.');
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 1000 ? size.width - 32 : 900.0;
    final height = size.height < 800 ? size.height - 40 : 720.0;
    final host = widget.host.trim();
    final requestCount = jarCookiesFromRequest(
      host,
      widget.requestHeaders,
    ).length;
    final responseCount = jarCookiesFromResponse(
      host,
      widget.responseHeaders,
    ).length;
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: widget.onClose,
            child: ColoredBox(color: c.canvas.withValues(alpha: 0.78)),
          ),
        ),
        Center(
          child: SizedBox(
            width: width,
            height: height,
            child: Container(
              padding: const EdgeInsets.all(HtkSpace.x5),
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
                      HtkGlyph(HtkIcon.globe, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'Cookie jar',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        host.isEmpty ? 'all hosts' : host,
                        key: const ValueKey('cookie-jar-host'),
                        style: HtkType.label.copyWith(color: c.textTertiary),
                      ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('cookie-jar-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close cookie jar',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Cookies persist in ~/.htk/cookies.json. Values are only '
                    'shown here and are never written to diagnostics or logs.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  if (_error != null) ...[
                    const SizedBox(height: HtkSpace.x2),
                    Text(
                      _error!,
                      key: const ValueKey('cookie-jar-error'),
                      style: HtkType.body.copyWith(color: c.danger),
                    ),
                  ] else if (_status != null) ...[
                    const SizedBox(height: HtkSpace.x2),
                    Text(
                      _status!,
                      key: const ValueKey('cookie-jar-status'),
                      style: HtkType.body.copyWith(color: c.signal),
                    ),
                  ],
                  const SizedBox(height: HtkSpace.x2),
                  Wrap(
                    spacing: HtkSpace.x1,
                    runSpacing: HtkSpace.x1,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      HtkButton(
                        key: const ValueKey('cookie-jar-scope-host'),
                        label: 'This host',
                        kind: _allHosts
                            ? HtkButtonKind.quiet
                            : HtkButtonKind.outline,
                        onPressed: host.isEmpty
                            ? null
                            : () => setState(() => _allHosts = false),
                      ),
                      HtkButton(
                        key: const ValueKey('cookie-jar-scope-all'),
                        label: 'All hosts',
                        kind: _allHosts
                            ? HtkButtonKind.outline
                            : HtkButtonKind.quiet,
                        onPressed: () => setState(() => _allHosts = true),
                      ),
                      HtkButton(
                        key: const ValueKey('cookie-jar-add'),
                        label: 'Add cookie',
                        icon: HtkIcon.edit,
                        kind: HtkButtonKind.outline,
                        onPressed: _busy ? null : _startAdd,
                      ),
                      if (requestCount > 0)
                        HtkButton(
                          key: const ValueKey('cookie-jar-import-request'),
                          label: 'Import request ($requestCount)',
                          icon: HtkIcon.download,
                          kind: HtkButtonKind.quiet,
                          onPressed: _busy
                              ? null
                              : () => unawaited(_importRequest()),
                        ),
                      if (responseCount > 0)
                        HtkButton(
                          key: const ValueKey('cookie-jar-import-response'),
                          label: 'Import response ($responseCount)',
                          icon: HtkIcon.download,
                          kind: HtkButtonKind.quiet,
                          onPressed: _busy
                              ? null
                              : () => unawaited(_importResponse()),
                        ),
                      HtkButton(
                        key: const ValueKey('cookie-jar-copy-header'),
                        label: 'Copy Cookie header',
                        icon: HtkIcon.copy,
                        kind: HtkButtonKind.quiet,
                        onPressed: _busy || host.isEmpty
                            ? null
                            : () => unawaited(_copyHeader()),
                      ),
                      HtkButton(
                        key: const ValueKey('cookie-jar-clear-host'),
                        label: 'Clear host',
                        kind: HtkButtonKind.quiet,
                        onPressed: _busy || host.isEmpty
                            ? null
                            : () => unawaited(_clear(hostOnly: true)),
                      ),
                      HtkButton(
                        key: const ValueKey('cookie-jar-clear-all'),
                        label: 'Clear all',
                        kind: HtkButtonKind.quiet,
                        onPressed: _busy
                            ? null
                            : () => unawaited(_clear(hostOnly: false)),
                      ),
                    ],
                  ),
                  if (_formOpen) ...[
                    const SizedBox(height: HtkSpace.x2),
                    _Editor(
                      host: _host,
                      name: _name,
                      value: _value,
                      path: _path,
                      domain: _domain,
                      sameSite: _sameSite,
                      expires: _expires,
                      secure: _secure,
                      httpOnly: _httpOnly,
                      editing: _editingKey != null,
                      busy: _busy,
                      onSecure: (value) => setState(() => _secure = value),
                      onHttpOnly: (value) => setState(() => _httpOnly = value),
                      onSave: () => unawaited(_commitForm()),
                      onCancel: _cancelForm,
                    ),
                  ],
                  const SizedBox(height: HtkSpace.x2),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x1),
                  Expanded(
                    child: _loading
                        ? Center(
                            child: Text(
                              'Loading cookies…',
                              style: HtkType.body.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                          )
                        : _visible.isEmpty
                        ? Center(
                            child: Text(
                              host.isEmpty || _allHosts
                                  ? 'The jar is empty.'
                                  : 'No jar cookies for $host.',
                              key: const ValueKey('cookie-jar-empty'),
                              style: HtkType.body.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                          )
                        : ListView.builder(
                            key: const ValueKey('cookie-jar-list'),
                            itemCount: _visible.length,
                            itemBuilder: (context, index) => _CookieRow(
                              key: ValueKey('cookie-row-$index'),
                              cookie: _visible[index],
                              busy: _busy,
                              onEdit: () => _startEdit(_visible[index]),
                              onDelete: () =>
                                  unawaited(_delete(_visible[index])),
                              editKey: ValueKey('cookie-edit-$index'),
                              deleteKey: ValueKey('cookie-delete-$index'),
                            ),
                          ),
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    'Copy Cookie header builds it from active, unexpired '
                    'cookies for the selected host. Expired cookies stay '
                    'listed so they can be deleted.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _Editor extends StatelessWidget {
  const _Editor({
    required this.host,
    required this.name,
    required this.value,
    required this.path,
    required this.domain,
    required this.sameSite,
    required this.expires,
    required this.secure,
    required this.httpOnly,
    required this.editing,
    required this.busy,
    required this.onSecure,
    required this.onHttpOnly,
    required this.onSave,
    required this.onCancel,
  });

  final TextEditingController host;
  final TextEditingController name;
  final TextEditingController value;
  final TextEditingController path;
  final TextEditingController domain;
  final TextEditingController sameSite;
  final TextEditingController expires;
  final bool secure;
  final bool httpOnly;
  final bool editing;
  final bool busy;
  final ValueChanged<bool> onSecure;
  final ValueChanged<bool> onHttpOnly;
  final VoidCallback onSave;
  final VoidCallback onCancel;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            spacing: HtkSpace.x2,
            runSpacing: HtkSpace.x1,
            children: [
              _field('Host', host, key: 'cookie-form-host', width: 190),
              _field('Name', name, key: 'cookie-form-name', width: 170),
              _field('Value', value, key: 'cookie-form-value', width: 210),
              _field('Path', path, key: 'cookie-form-path', width: 90),
              _field('Domain', domain, key: 'cookie-form-domain', width: 150),
              _field(
                'SameSite',
                sameSite,
                key: 'cookie-form-samesite',
                width: 110,
              ),
              _field(
                'Expires (ISO or epoch ms)',
                expires,
                key: 'cookie-form-expires',
                width: 210,
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          Row(
            children: [
              HtkCheckbox(
                key: const ValueKey('cookie-form-secure'),
                value: secure,
                semanticLabel: 'Secure cookie',
                onChanged: onSecure,
              ),
              const SizedBox(width: 4),
              Text(
                'Secure',
                style: HtkType.body.copyWith(color: c.textSecondary),
              ),
              const SizedBox(width: HtkSpace.x3),
              HtkCheckbox(
                key: const ValueKey('cookie-form-httponly'),
                value: httpOnly,
                semanticLabel: 'HttpOnly cookie',
                onChanged: onHttpOnly,
              ),
              const SizedBox(width: 4),
              Text(
                'HttpOnly',
                style: HtkType.body.copyWith(color: c.textSecondary),
              ),
              const Spacer(),
              HtkButton(
                key: const ValueKey('cookie-form-cancel'),
                label: 'Cancel',
                kind: HtkButtonKind.quiet,
                onPressed: busy ? null : onCancel,
              ),
              const SizedBox(width: HtkSpace.x1),
              HtkButton(
                key: const ValueKey('cookie-form-save'),
                label: busy ? 'Saving…' : (editing ? 'Update' : 'Add'),
                icon: HtkIcon.edit,
                kind: HtkButtonKind.signal,
                onPressed: busy ? null : onSave,
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _field(
    String label,
    TextEditingController controller, {
    required String key,
    required double width,
  }) {
    return SizedBox(
      width: width,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          HtkLabel(label),
          const SizedBox(height: HtkSpace.x1),
          HtkTextField(
            key: ValueKey(key),
            controller: controller,
            placeholder: label,
          ),
        ],
      ),
    );
  }
}

class _CookieRow extends StatelessWidget {
  const _CookieRow({
    super.key,
    required this.cookie,
    required this.busy,
    required this.onEdit,
    required this.onDelete,
    required this.editKey,
    required this.deleteKey,
  });

  final JarCookie cookie;
  final bool busy;
  final VoidCallback onEdit;
  final VoidCallback onDelete;
  final Key editKey;
  final Key deleteKey;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final now = DateTime.now();
    final expired = cookie.isExpiredAt(now);
    return Container(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        cookie.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: HtkType.bodyMedium.copyWith(
                          color: expired ? c.danger : c.textPrimary,
                        ),
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      cookie.host,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.dataStyle.copyWith(
                        color: c.textTertiary,
                        fontSize: 11,
                      ),
                    ),
                    if (expired) ...[
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'EXPIRED',
                        style: HtkType.pill.copyWith(color: c.danger),
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  cookie.value.isEmpty ? '(empty)' : cookie.value,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.dataStyle.copyWith(
                    color: c.textSecondary,
                    fontSize: 11,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  [
                    ...cookie.attributes,
                    _expiryLabel(cookie.expires, now),
                  ].join(' · '),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.label.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            key: editKey,
            label: 'Edit',
            kind: HtkButtonKind.quiet,
            onPressed: busy ? null : onEdit,
          ),
          HtkButton(
            key: deleteKey,
            label: 'Delete',
            kind: HtkButtonKind.quiet,
            onPressed: busy ? null : onDelete,
          ),
        ],
      ),
    );
  }

  static String _expiryLabel(DateTime? expires, DateTime now) {
    if (expires == null) return 'session cookie';
    final at = expires.toUtc().toIso8601String();
    return expires.isAfter(now) ? 'expires $at' : 'expired $at';
  }
}
