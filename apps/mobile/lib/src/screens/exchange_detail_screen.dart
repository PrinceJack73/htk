import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';
import '../design/widgets.dart';
import '../model/models.dart';
import '../state/companion_controller.dart';
import '../util/body_render.dart';
import '../util/format.dart';
import 'connection_banner.dart';

class ExchangeDetailScreen extends StatefulWidget {
  const ExchangeDetailScreen({
    super.key,
    required this.controller,
    required this.exchangeId,
  });

  final CompanionController controller;
  final String exchangeId;

  @override
  State<ExchangeDetailScreen> createState() => _ExchangeDetailScreenState();
}

class _ExchangeDetailScreenState extends State<ExchangeDetailScreen> {
  int _tab = 0;
  int _headerSide = 1;
  int _bodySide = 1;

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final exchange = controller.exchangeById(widget.exchangeId);
        if (exchange == null) {
          return HtkPage(
            child: Column(
              children: [
                HtkTopBar(
                  title: 'Exchange',
                  onBack: () => Navigator.of(context).maybePop(),
                ),
                const Expanded(
                  child: HtkEmptyState(
                    icon: Icons.search_off_rounded,
                    title: 'Exchange unavailable',
                    message:
                        'It is no longer in the live window. Refresh the '
                        'session to load stored exchanges again.',
                  ),
                ),
              ],
            ),
          );
        }
        final c = HtkTheme.of(context).c;
        return HtkPage(
          padded: false,
          child: Column(
            children: [
              HtkTopBar(
                title: exchange.host.isEmpty ? 'Exchange' : exchange.host,
                subtitle: exchange.path,
                onBack: () => Navigator.of(context).maybePop(),
                actions: [
                  HtkCopyButton(text: exchange.url, label: 'URL'),
                ],
              ),
              ConnectionBanner(controller: controller),
              Padding(
                padding: const EdgeInsets.all(HtkSpace.x3),
                child: HtkSegmented(
                  values: const ['Overview', 'Headers', 'Body'],
                  selected: _tab,
                  onSelected: (index) => setState(() => _tab = index),
                ),
              ),
              Expanded(
                child: switch (_tab) {
                  0 => _Overview(exchange: exchange),
                  1 => _HeadersTab(
                      exchange: exchange,
                      side: _headerSide,
                      onSide: (value) => setState(() => _headerSide = value),
                    ),
                  _ => _BodyTab(
                      controller: controller,
                      exchange: exchange,
                      side: _bodySide,
                      onSide: (value) => setState(() => _bodySide = value),
                    ),
                },
              ),
              if (exchange.failed && exchange.error != null)
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x4,
                    vertical: HtkSpace.x2,
                  ),
                  decoration: BoxDecoration(
                    color: c.danger.withValues(alpha: 0.1),
                    border: Border(
                      top: BorderSide(color: c.danger.withValues(alpha: 0.35)),
                    ),
                  ),
                  child: Text(
                    exchange.error!,
                    style: HtkType.label.copyWith(color: c.danger),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }
}

class _Overview extends StatelessWidget {
  const _Overview({required this.exchange});

  final ExchangeView exchange;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final methodColor = c.forMethod(exchange.method);
    final statusColor = exchange.failed
        ? c.danger
        : c.forStatus(exchange.status);
    final state = exchange.failed
        ? 'Failed'
        : exchange.completed
        ? 'Completed'
        : 'In progress';
    return ListView(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x4,
        0,
        HtkSpace.x4,
        HtkSpace.x6,
      ),
      children: [
        HtkPanel(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  HtkBadge(text: methodLabel(exchange.method), color: methodColor),
                  const SizedBox(width: HtkSpace.x2),
                  HtkBadge(
                    text: exchange.failed ? 'ERROR' : exchange.statusLabel,
                    color: statusColor,
                    filled: true,
                  ),
                  const Spacer(),
                  Text(
                    formatClock(exchange.startedAt),
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
              const SizedBox(height: HtkSpace.x3),
              SelectableText(
                exchange.url.isEmpty ? 'URL not captured yet' : exchange.url,
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              ),
              const SizedBox(height: HtkSpace.x3),
              Row(
                children: [
                  _fact(c, 'Duration', formatDuration(exchange.durationMs)),
                  const SizedBox(width: HtkSpace.x4),
                  _fact(
                    c,
                    'Response',
                    formatBytes(exchange.responseBodyBytes),
                  ),
                  const SizedBox(width: HtkSpace.x4),
                  _fact(c, 'Request', formatBytes(exchange.requestBodyBytes)),
                ],
              ),
            ],
          ),
        ),
        const HtkSectionHeader(title: 'Connection'),
        HtkPanel(
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x4),
          child: Column(
            children: [
              HtkKvRow(label: 'State', value: state),
              HtkDivider(),
              HtkKvRow(
                label: 'Protocol',
                value: exchange.httpVersion.isEmpty
                    ? '—'
                    : exchange.httpVersion,
                mono: true,
              ),
              HtkDivider(),
              HtkKvRow(
                label: 'TLS',
                value: exchange.tls ? 'Yes (captured via desktop)' : 'No',
              ),
              HtkDivider(),
              HtkKvRow(
                label: 'Host',
                value: exchange.host.isEmpty ? '—' : exchange.host,
                mono: true,
              ),
              HtkDivider(),
              HtkKvRow(label: 'Path', value: exchange.path, mono: true),
            ],
          ),
        ),
        const HtkSectionHeader(title: 'Copy'),
        Row(
          children: [
            HtkCopyButton(text: exchange.url, label: 'Copy URL'),
            const SizedBox(width: HtkSpace.x2),
            HtkCopyButton(
              text: _curl(exchange),
              label: 'Copy as cURL',
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x4),
        Text(
          'This companion is a read-only view of desktop capture in v1. '
          'Rules, replay and breakpoints stay on the desktop.',
          style: HtkType.label.copyWith(
            color: c.textTertiary,
            letterSpacing: 0,
          ),
        ),
      ],
    );
  }

  Widget _fact(HtkPalette c, String label, String value) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label.toUpperCase(),
          style: HtkType.label.copyWith(color: c.textTertiary),
        ),
        const SizedBox(height: 2),
        Text(value, style: HtkType.numeric.copyWith(color: c.textPrimary)),
      ],
    );
  }

  String _curl(ExchangeView exchange) {
    final buffer = StringBuffer('curl -X ${methodLabel(exchange.method)}');
    for (final header in exchange.requestHeaders) {
      if (header.sensitive) continue;
      final escaped = header.value.replaceAll('"', r'\"');
      buffer.write(' -H "${header.name}: $escaped"');
    }
    buffer.write(' "${exchange.url}"');
    return buffer.toString();
  }
}

class _HeadersTab extends StatelessWidget {
  const _HeadersTab({
    required this.exchange,
    required this.side,
    required this.onSide,
  });

  final ExchangeView exchange;
  final int side;
  final ValueChanged<int> onSide;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final headers = side == 0
        ? exchange.requestHeaders
        : exchange.responseHeaders;
    final copyText = headers.map((header) => header.text).join('\n');
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x4,
            0,
            HtkSpace.x4,
            HtkSpace.x2,
          ),
          child: Row(
            children: [
              Expanded(
                child: HtkSegmented(
                  values: [
                    'Request (${exchange.requestHeaders.length})',
                    'Response (${exchange.responseHeaders.length})',
                  ],
                  selected: side,
                  onSelected: onSide,
                ),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x4),
          child: Row(
            children: [
              Text(
                '${headers.length} headers',
                style: HtkType.label.copyWith(color: c.textTertiary),
              ),
              const Spacer(),
              HtkCopyButton(text: copyText, label: 'Copy all'),
            ],
          ),
        ),
        const SizedBox(height: HtkSpace.x1),
        Expanded(
          child: headers.isEmpty
              ? const HtkEmptyState(
                  icon: Icons.view_headline_rounded,
                  title: 'No headers yet',
                  message:
                      'Headers arrive with the exchange. Sensitive values are '
                      'redacted at the desktop before they reach this device.',
                )
              : ListView.separated(
                  padding: const EdgeInsets.fromLTRB(
                    HtkSpace.x4,
                    HtkSpace.x2,
                    HtkSpace.x4,
                    HtkSpace.x6,
                  ),
                  itemCount: headers.length,
                  separatorBuilder: (_, _) => const HtkDivider(),
                  itemBuilder: (context, index) {
                    final header = headers[index];
                    return Padding(
                      padding: const EdgeInsets.symmetric(
                        vertical: HtkSpace.x2,
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  header.name,
                                  style: HtkType.label.copyWith(
                                    color: header.sensitive
                                        ? c.warn
                                        : c.textTertiary,
                                  ),
                                ),
                              ),
                              if (header.sensitive)
                                Icon(
                                  Icons.visibility_off_outlined,
                                  size: 13,
                                  color: c.warn,
                                ),
                            ],
                          ),
                          const SizedBox(height: 2),
                          SelectableText(
                            header.displayValue,
                            style: HtkType.dataStyle.copyWith(
                              color: header.sensitive
                                  ? c.textTertiary
                                  : c.textPrimary,
                            ),
                          ),
                        ],
                      ),
                    );
                  },
                ),
        ),
      ],
    );
  }
}

class _BodyTab extends StatelessWidget {
  const _BodyTab({
    required this.controller,
    required this.exchange,
    required this.side,
    required this.onSide,
  });

  final CompanionController controller;
  final ExchangeView exchange;
  final int side;
  final ValueChanged<int> onSide;

  @override
  Widget build(BuildContext context) {
    final request = side == 0;
    final ref = request ? exchange.requestBody : exchange.responseBody;
    final contentType = _contentType(
      request ? exchange.requestHeaders : exchange.responseHeaders,
    );
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x4,
            0,
            HtkSpace.x4,
            HtkSpace.x2,
          ),
          child: HtkSegmented(
            values: [
              'Request body',
              'Response body',
            ],
            selected: side,
            onSelected: onSide,
          ),
        ),
        Expanded(
          child: _BodyPane(
            key: ValueKey('${request ? 'req' : 'res'}:${ref?.blobId ?? ''}'),
            controller: controller,
            ref: ref,
            contentType: contentType,
            live: !exchange.completed,
          ),
        ),
      ],
    );
  }

  String? _contentType(List<HeaderEntry> headers) {
    for (final header in headers) {
      if (header.name.toLowerCase() == 'content-type') return header.value;
    }
    return null;
  }
}

class _BodyPane extends StatefulWidget {
  const _BodyPane({
    super.key,
    required this.controller,
    required this.ref,
    required this.contentType,
    required this.live,
  });

  final CompanionController controller;
  final BodyRefInfo? ref;
  final String? contentType;
  final bool live;

  @override
  State<_BodyPane> createState() => _BodyPaneState();
}

class _BodyPaneState extends State<_BodyPane> {
  Future<Uint8List>? _future;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(covariant _BodyPane oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.ref?.blobId != widget.ref?.blobId) {
      _load();
    }
  }

  void _load() {
    final ref = widget.ref;
    if (ref == null) {
      _future = null;
      return;
    }
    _future = widget.controller.loadBlob(ref);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final ref = widget.ref;
    if (ref == null) {
      return HtkEmptyState(
        icon: widget.live
            ? Icons.hourglass_empty_rounded
            : Icons.data_object_rounded,
        title: widget.live ? 'Waiting for this body' : 'No body captured',
        message: widget.live
            ? 'The body arrives while the exchange is still open. It will '
                  'appear here automatically.'
            : 'The desktop did not store a body for this side. Bodies can be '
                  'empty or larger than the desktop body limit.',
      );
    }
    return FutureBuilder<Uint8List>(
      future: _future,
      builder: (context, snapshot) {
        if (snapshot.connectionState == ConnectionState.waiting) {
          return const HtkLoading(label: 'Fetching body');
        }
        if (snapshot.hasError) {
          return HtkErrorState(
            title: 'Could not load body',
            message: snapshot.error.toString(),
            onRetry: () => setState(_load),
          );
        }
        final bytes = snapshot.data ?? Uint8List(0);
        final rendered = renderBody(
          bytes,
          contentType: widget.contentType,
          totalSize: ref.size,
        );
        if (rendered.isEmpty) {
          return const HtkEmptyState(
            icon: Icons.data_object_rounded,
            title: 'Empty body',
            message: 'This side captured no bytes.',
          );
        }
        final (label, color) = switch (rendered.mode) {
          BodyRenderMode.pretty => ('JSON', c.info),
          BodyRenderMode.raw => ('TEXT', c.signal),
          BodyRenderMode.hex => ('HEX', c.warn),
        };
        return Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(
                HtkSpace.x4,
                HtkSpace.x1,
                HtkSpace.x4,
                HtkSpace.x2,
              ),
              child: Row(
                children: [
                  HtkBadge(text: label, color: color),
                  const SizedBox(width: HtkSpace.x2),
                  Text(
                    '${formatBytes(bytes.length)}'
                    '${rendered.truncated ? ' of ${formatBytes(ref.size)}' : ''}',
                    style: HtkType.label.copyWith(color: c.textTertiary),
                  ),
                  const Spacer(),
                  HtkCopyButton(text: rendered.text, label: 'Copy'),
                ],
              ),
            ),
            if (rendered.note != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(
                  HtkSpace.x4,
                  0,
                  HtkSpace.x4,
                  HtkSpace.x2,
                ),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: Text(
                    rendered.note!,
                    style: HtkType.label.copyWith(
                      color: c.warn,
                      letterSpacing: 0,
                    ),
                  ),
                ),
              ),
            Expanded(
              child: Container(
                width: double.infinity,
                margin: const EdgeInsets.fromLTRB(
                  HtkSpace.x4,
                  0,
                  HtkSpace.x4,
                  HtkSpace.x4,
                ),
                padding: const EdgeInsets.all(HtkSpace.x3),
                decoration: BoxDecoration(
                  color: c.surface,
                  borderRadius: const BorderRadius.all(HtkRadius.panel),
                  border: Border.all(color: c.hairline),
                ),
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: SingleChildScrollView(
                    child: SelectableText(
                      rendered.text,
                      style: HtkType.dataStyle.copyWith(
                        color: c.textPrimary,
                        height: 1.5,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}
