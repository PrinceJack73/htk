/// Read-only API details window for OpenAPI-imported requests.
///
/// Shows the standard operation metadata captured at import time: summary,
/// description, tags, extensions, parameters, request body examples/schemas,
/// responses, security, servers and external docs. Pure design-system widgets,
/// no Material and no network access.
library;

import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/tokens.dart';
import '../src/api/api_models.dart';

class ApiDetailsDialog extends StatelessWidget {
  const ApiDetailsDialog({
    super.key,
    required this.request,
    required this.onClose,
  });

  final ApiRequest request;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = (size.width - 48).clamp(320.0, 960.0).toDouble();
    final height = (size.height - 56).clamp(320.0, 840.0).toDouble();
    final docs = request.documentation ?? const <String, dynamic>{};
    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            key: const ValueKey('api-details-barrier'),
            behavior: HitTestBehavior.opaque,
            onTap: onClose,
            child: ColoredBox(color: c.canvas.withValues(alpha: 0.78)),
          ),
        ),
        Center(
          child: Focus(
            autofocus: true,
            onKeyEvent: (node, event) {
              if (event is KeyDownEvent &&
                  event.logicalKey == LogicalKeyboardKey.escape) {
                onClose();
                return KeyEventResult.handled;
              }
              return KeyEventResult.ignored;
            },
            child: Container(
              key: const ValueKey('api-details-dialog'),
              width: width,
              height: height,
              decoration: BoxDecoration(
                color: c.surface,
                border: Border.all(color: c.borderStrong),
                borderRadius: const BorderRadius.all(HtkRadius.panel),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _header(c),
                  const Hairline(),
                  Expanded(child: _body(c, docs)),
                ],
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _header(HtkPalette c) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x4,
        HtkSpace.x3,
        HtkSpace.x3,
        HtkSpace.x3,
      ),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.info, size: 18, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text(
            'API details',
            style: HtkType.title.copyWith(color: c.textPrimary),
          ),
          const SizedBox(width: HtkSpace.x3),
          Expanded(
            child: Text(
              request.name,
              key: const ValueKey('api-details-name'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            key: const ValueKey('api-details-close'),
            label: 'Close',
            icon: HtkIcon.close,
            kind: HtkButtonKind.quiet,
            onPressed: onClose,
          ),
        ],
      ),
    );
  }

  Widget _body(HtkPalette c, Map<String, dynamic> docs) {
    final summary = _string(docs['summary']).trim();
    final description = _string(docs['description']).trim();
    final sections = <Widget>[];

    if (summary.isNotEmpty && summary != request.name.trim()) {
      sections.add(
        Padding(
          padding: const EdgeInsets.only(top: HtkSpace.x4),
          child: Text(
            summary,
            key: const ValueKey('api-details-summary'),
            style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
          ),
        ),
      );
    }
    sections.add(_metaChips(c, docs));
    if (description.isNotEmpty) {
      sections.add(
        _section(c, 'Description', [
          _MarkdownText(
            description,
            key: const ValueKey('api-details-description'),
            baseStyle: HtkType.body.copyWith(
              color: c.textSecondary,
              fontSize: 12.5,
              height: 1.5,
            ),
          ),
        ]),
      );
    }

    final parameters = [
      for (final item in _list(docs['parameters']))
        if (item is Map) Map<String, dynamic>.from(item),
    ];
    if (parameters.isNotEmpty) {
      sections.add(
        _section(c, 'Parameters', [
          for (final parameter in parameters) _parameterCard(c, parameter),
        ]),
      );
    }

    final requestBody = _map(docs['requestBody']);
    if (requestBody.isNotEmpty) {
      final content = _map(requestBody['content']);
      final header = <Widget>[];
      final bodyDescription = _string(requestBody['description']).trim();
      if (bodyDescription.isNotEmpty) {
        header.add(
          _MarkdownText(
            bodyDescription,
            baseStyle: HtkType.body.copyWith(
              color: c.textSecondary,
              fontSize: 12.5,
              height: 1.5,
            ),
          ),
        );
      }
      if (content.isNotEmpty) {
        for (final entry in content.entries) {
          if (header.isNotEmpty) header.add(const SizedBox(height: 8));
          header.add(_mediaTypeBlock(c, entry.key, _map(entry.value)));
        }
      } else {
        header.add(
          Text(
            'No request content documented.',
            style: HtkType.body.copyWith(color: c.textTertiary),
          ),
        );
      }
      sections.add(
        _section(c, 'Request body', [
          if (requestBody['required'] == true)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Align(
                alignment: Alignment.centerLeft,
                child: _pill(c, 'REQUIRED', c.warn),
              ),
            ),
          ...header,
        ]),
      );
    }

    final responses = _map(docs['responses']);
    if (responses.isNotEmpty) {
      final entries = responses.entries.toList()
        ..sort((a, b) => _compareStatusKeys(a.key, b.key));
      sections.add(
        _section(c, 'Responses', [
          for (final entry in entries)
            _responseCard(c, entry.key, _map(entry.value)),
        ]),
      );
    }

    final security = _securitySummary(docs['security']);
    if (security != null) {
      sections.add(
        _section(c, 'Security', [
          _DetailCodeBlock(
            security,
            key: const ValueKey('api-details-security'),
            background: c.canvas,
          ),
        ]),
      );
    }

    final servers = _serversSection(c, docs['servers']);
    if (servers != null) sections.add(servers);

    final external = _map(docs['externalDocs']);
    final externalUrl = _string(external['url']).trim();
    if (externalUrl.isNotEmpty ||
        _string(external['description']).trim().isNotEmpty) {
      sections.add(
        _section(c, 'External docs', [
          if (_string(external['description']).trim().isNotEmpty)
            Text(
              _string(external['description']).trim(),
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          if (externalUrl.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 3),
              child: HtkSelectableText(
                externalUrl,
                style: HtkType.dataStyle.copyWith(color: c.info),
              ),
            ),
        ]),
      );
    }

    const knownKeys = {
      'summary',
      'description',
      'operationId',
      'tags',
      'deprecated',
      'parameters',
      'requestBody',
      'responses',
      'security',
      'servers',
      'externalDocs',
    };
    final extras = <String, dynamic>{
      for (final entry in docs.entries)
        if (!knownKeys.contains(entry.key)) entry.key: entry.value,
    };
    if (extras.isNotEmpty) {
      sections.add(
        _section(c, 'Extensions & other details', [
          _DetailCodeBlock(_pretty(extras)),
        ]),
      );
    }

    if (docs.isEmpty) {
      sections.add(
        Padding(
          padding: const EdgeInsets.only(top: HtkSpace.x4),
          child: Text(
            'No OpenAPI details were stored for this request.',
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
        ),
      );
    }

    return ListView(
      key: const ValueKey('api-details-scroll'),
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x5,
        HtkSpace.x3,
        HtkSpace.x5,
        HtkSpace.x5,
      ),
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            MethodPill(request.spec.method),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: HtkSelectableText(
                request.spec.url,
                key: const ValueKey('api-details-url'),
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              ),
            ),
          ],
        ),
        ...sections,
      ],
    );
  }

  Widget _section(HtkPalette c, String title, List<Widget> children) {
    return Padding(
      padding: const EdgeInsets.only(top: HtkSpace.x4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          HtkLabel(title),
          const SizedBox(height: HtkSpace.x1),
          ...children,
        ],
      ),
    );
  }

  Widget _metaChips(HtkPalette c, Map<String, dynamic> docs) {
    final chips = <Widget>[];
    if (docs['deprecated'] == true) {
      chips.add(_metaChip(c, 'Status', 'Deprecated', color: c.warn));
    }
    final operationId = _string(docs['operationId']).trim();
    if (operationId.isNotEmpty) {
      chips.add(_metaChip(c, 'Operation ID', operationId));
    }
    for (final tag in _list(docs['tags'])) {
      final text = _string(tag).trim();
      if (text.isNotEmpty) chips.add(_metaChip(c, 'Tag', text, color: c.info));
    }
    for (final entry in docs.entries) {
      if (!entry.key.startsWith('x-')) continue;
      final value = entry.value;
      if (value is String || value is num || value is bool) {
        chips.add(_metaChip(c, entry.key, '$value', color: c.signal));
      }
    }
    if (chips.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: HtkSpace.x2),
      child: Wrap(spacing: 6, runSpacing: 6, children: chips),
    );
  }

  Widget _metaChip(HtkPalette c, String label, String value, {Color? color}) {
    return Container(
      constraints: const BoxConstraints(maxWidth: 520),
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
      decoration: BoxDecoration(
        color: c.raised,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            label,
            style: HtkType.label.copyWith(color: c.textTertiary, fontSize: 10),
          ),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              value,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.dataStyle.copyWith(
                color: color ?? c.textPrimary,
                fontSize: 11,
                height: 14 / 11,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _parameterCard(HtkPalette c, Map<String, dynamic> parameter) {
    final name = _string(parameter['name']).trim();
    final location = _string(parameter['in']).trim().toLowerCase();
    final required = parameter['required'] == true;
    final description = _string(parameter['description']).trim();
    final schema = _map(parameter['schema']);
    final locationColor = switch (location) {
      'path' => c.info,
      'query' => c.signal,
      'header' => c.warn,
      'cookie' => c.other,
      _ => c.other,
    };
    final details = <String>[];
    if (parameter.containsKey('example')) {
      details.add('Example: ${_short(parameter['example'])}');
    }
    if (parameter.containsKey('default')) {
      details.add('Default: ${_short(parameter['default'])}');
    }
    if (schema.containsKey('default') && !parameter.containsKey('default')) {
      details.add('Default: ${_short(schema['default'])}');
    }
    final enumValues = _list(schema['enum']);
    if (enumValues.isNotEmpty) {
      details.add('Allowed: ${enumValues.map(_short).join(', ')}');
    }
    final schemaBlocks = _showSchemaBlock(schema);
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  name.isEmpty ? '(unnamed parameter)' : name,
                  style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                ),
              ),
              if (location.isNotEmpty) ...[
                const SizedBox(width: 6),
                _pill(c, location.toUpperCase(), locationColor),
              ],
              if (required) ...[
                const SizedBox(width: 6),
                _pill(c, 'REQUIRED', c.warn),
              ],
            ],
          ),
          const SizedBox(height: 3),
          Text(
            _schemaTypeLabel(schema),
            style: HtkType.dataStyle.copyWith(
              color: c.info,
              fontSize: 11,
              height: 15 / 11,
            ),
          ),
          if (description.isNotEmpty) ...[
            const SizedBox(height: 5),
            _MarkdownText(
              description,
              baseStyle: HtkType.body.copyWith(
                color: c.textSecondary,
                fontSize: 12,
                height: 1.45,
              ),
            ),
          ],
          if (details.isNotEmpty) ...[
            const SizedBox(height: 4),
            for (final line in details)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  line,
                  style: HtkType.dataStyle.copyWith(
                    color: c.textSecondary,
                    fontSize: 11,
                    height: 15 / 11,
                  ),
                ),
              ),
          ],
          if (schemaBlocks) ...[
            const SizedBox(height: 8),
            _DetailCodeBlock(
              _pretty(schema),
              background: c.surface,
              fontSize: 11,
            ),
          ],
        ],
      ),
    );
  }

  Widget _mediaTypeBlock(
    HtkPalette c,
    String mediaType,
    Map<String, dynamic> media,
  ) {
    final schema = _map(media['schema']);
    final examples = _examplesFor(media, schema);
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Align(
            alignment: Alignment.centerLeft,
            child: _pill(
              c,
              mediaType.trim().isEmpty ? 'content' : mediaType,
              c.info,
            ),
          ),
          for (final example in examples) ...[
            const SizedBox(height: 8),
            Text(
              example.label.toUpperCase(),
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
            const SizedBox(height: 4),
            _DetailCodeBlock(
              _formatExample(example.value),
              background: c.canvas,
            ),
          ],
          if (schema.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text(
              'SCHEMA',
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
            const SizedBox(height: 4),
            _DetailCodeBlock(_pretty(schema), background: c.canvas),
          ],
        ],
      ),
    );
  }

  Widget _responseCard(
    HtkPalette c,
    String status,
    Map<String, dynamic> response,
  ) {
    final description = _string(response['description']).trim();
    final headers = _map(response['headers']);
    final content = _map(response['content']);
    final numericStatus = int.tryParse(status.trim());
    final statusColor = numericStatus != null
        ? c.forStatus(numericStatus)
        : status.trim().toLowerCase() == 'default'
        ? c.textSecondary
        : c.info;
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                decoration: BoxDecoration(
                  color: statusColor.withValues(alpha: 0.12),
                  border: Border.all(
                    color: statusColor.withValues(alpha: 0.35),
                  ),
                  borderRadius: const BorderRadius.all(HtkRadius.pill),
                ),
                child: Text(
                  status.toUpperCase(),
                  style: HtkType.numeric.copyWith(
                    color: statusColor,
                    fontSize: 11,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: description.isEmpty
                    ? Text(
                        'No description',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      )
                    : _MarkdownText(
                        description,
                        baseStyle: HtkType.body.copyWith(
                          color: c.textSecondary,
                          fontSize: 12.5,
                          height: 1.45,
                        ),
                      ),
              ),
            ],
          ),
          if (headers.isNotEmpty) ...[
            const SizedBox(height: 10),
            HtkLabel('Headers', color: c.textTertiary),
            const SizedBox(height: 3),
            for (final entry in headers.entries)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Text(
                          entry.key,
                          style: HtkType.dataStyle.copyWith(
                            color: c.textPrimary,
                            fontSize: 11.5,
                          ),
                        ),
                        const SizedBox(width: 6),
                        Flexible(
                          child: Text(
                            _schemaTypeLabel(_map(_map(entry.value)['schema'])),
                            style: HtkType.dataStyle.copyWith(
                              color: c.info,
                              fontSize: 11,
                            ),
                          ),
                        ),
                      ],
                    ),
                    if (_string(_map(entry.value)['description'])
                        .trim()
                        .isNotEmpty)
                      Text(
                        _string(_map(entry.value)['description']).trim(),
                        style: HtkType.body.copyWith(
                          color: c.textSecondary,
                          fontSize: 11.5,
                        ),
                      ),
                  ],
                ),
              ),
          ],
          for (final entry in content.entries) ...[
            const SizedBox(height: 10),
            _mediaTypeBlock(c, entry.key, _map(entry.value)),
          ],
        ],
      ),
    );
  }

  Widget? _serversSection(HtkPalette c, Object? raw) {
    final servers = [
      for (final entry in _list(raw))
        if (entry is Map) Map<String, dynamic>.from(entry),
    ];
    if (servers.isEmpty) return null;
    return _section(c, 'Servers', [
      for (final server in servers)
        Container(
          margin: const EdgeInsets.only(bottom: 6),
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              HtkSelectableText(
                _string(server['url']),
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              ),
              if (_string(server['description']).trim().isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 3),
                  child: Text(
                    _string(server['description']).trim(),
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                ),
              for (final variable in _map(server['variables']).entries)
                Padding(
                  padding: const EdgeInsets.only(top: 5),
                  child: Text(
                    '${variable.key}: '
                    '${_string(_map(variable.value)['default'])}'
                    '${_string(_map(variable.value)['description']).trim().isEmpty ? '' : ' — ${_string(_map(variable.value)['description']).trim()}'}',
                    style: HtkType.body.copyWith(
                      color: c.textTertiary,
                      fontSize: 11.5,
                    ),
                  ),
                ),
            ],
          ),
        ),
    ]);
  }
}

class _DetailCodeBlock extends StatelessWidget {
  const _DetailCodeBlock(
    this.text, {
    super.key,
    this.background,
    this.fontSize = 11.5,
  });

  final String text;
  final Color? background;
  final double fontSize;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: background ?? c.canvas,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: HtkSelectableText(
        text,
        style: HtkType.dataStyle.copyWith(
          color: c.textSecondary,
          fontSize: fontSize,
          height: 1.45,
        ),
      ),
    );
  }
}

class _MarkdownText extends StatelessWidget {
  const _MarkdownText(this.text, {super.key, required this.baseStyle});

  final String text;
  final TextStyle baseStyle;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final lines = text.replaceAll('\r\n', '\n').split('\n');
    final blocks = <Widget>[];
    var index = 0;
    while (index < lines.length) {
      final line = lines[index].trim();
      if (line.isEmpty) {
        blocks.add(const SizedBox(height: 5));
        index++;
        continue;
      }
      if (line.startsWith('|') && line.endsWith('|') && line.length > 2) {
        final rows = <String>[];
        while (index < lines.length) {
          final next = lines[index].trim();
          if (!(next.startsWith('|') &&
              next.endsWith('|') &&
              next.length > 2)) {
            break;
          }
          rows.add(next);
          index++;
        }
        blocks.add(_table(c, rows));
        blocks.add(const SizedBox(height: 5));
        continue;
      }
      if (RegExp(r'^#{1,6}\s+').hasMatch(line)) {
        final heading = line.replaceFirst(RegExp(r'^#{1,6}\s+'), '');
        blocks.add(
          Padding(
            padding: const EdgeInsets.only(top: 5, bottom: 2),
            child: Text.rich(
              _inline(
                c,
                heading,
                baseStyle.copyWith(
                  color: c.textPrimary,
                  fontWeight: FontWeight.w600,
                  fontSize: (baseStyle.fontSize ?? 13) + 0.5,
                ),
              ),
            ),
          ),
        );
        index++;
        continue;
      }
      if (line.startsWith('- ') || line.startsWith('* ')) {
        final body = line.substring(2).trim();
        blocks.add(
          Padding(
            padding: const EdgeInsets.only(left: 6, bottom: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('•  ', style: baseStyle),
                Expanded(child: Text.rich(_inline(c, body, baseStyle))),
              ],
            ),
          ),
        );
        index++;
        continue;
      }
      blocks.add(
        Padding(
          padding: const EdgeInsets.only(bottom: 2),
          child: Text.rich(_inline(c, line, baseStyle)),
        ),
      );
      index++;
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: blocks,
    );
  }

  Widget _table(HtkPalette c, List<String> rows) {
    List<String> cells(String row) => row
        .substring(1, row.length - 1)
        .split('|')
        .map((cell) => cell.trim())
        .toList();
    bool separator(String row) =>
        cells(row).every((cell) => RegExp(r'^:?-{2,}:?$').hasMatch(cell));
    final parsed = [
      for (final row in rows)
        if (!separator(row)) cells(row),
    ];
    if (parsed.isEmpty) return const SizedBox.shrink();
    final columns = parsed.fold<int>(
      0,
      (widest, row) => math.max(widest, row.length),
    );
    return Container(
      decoration: BoxDecoration(
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          for (var row = 0; row < parsed.length; row++)
            Container(
              decoration: BoxDecoration(
                color: row == 0 ? c.raised : const Color(0x00000000),
                border: row == 0
                    ? null
                    : Border(top: BorderSide(color: c.hairline)),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (var column = 0; column < columns; column++)
                    Expanded(
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 8,
                          vertical: 5,
                        ),
                        child: Text.rich(
                          _inline(
                            c,
                            column < parsed[row].length
                                ? parsed[row][column]
                                : '',
                            baseStyle.copyWith(
                              color: row == 0 ? c.textPrimary : c.textSecondary,
                              fontWeight: row == 0
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                              fontSize: (baseStyle.fontSize ?? 13) - 0.5,
                            ),
                          ),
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

  TextSpan _inline(HtkPalette c, String text, TextStyle style) {
    final spans = <InlineSpan>[];
    final pattern = RegExp(r'\*\*(.+?)\*\*|`([^`]+)`');
    var cursor = 0;
    for (final match in pattern.allMatches(text)) {
      if (match.start > cursor) {
        spans.add(
          TextSpan(text: text.substring(cursor, match.start), style: style),
        );
      }
      if (match.group(1) != null) {
        spans.add(
          TextSpan(
            text: match.group(1),
            style: style.copyWith(
              color: c.textPrimary,
              fontWeight: FontWeight.w600,
            ),
          ),
        );
      } else {
        spans.add(
          TextSpan(
            text: match.group(2),
            style: HtkType.dataStyle.copyWith(
              color: c.info,
              fontSize: (style.fontSize ?? 13) - 1.5,
              height: 1.35,
            ),
          ),
        );
      }
      cursor = match.end;
    }
    if (cursor < text.length) {
      spans.add(TextSpan(text: text.substring(cursor), style: style));
    }
    return TextSpan(style: style, children: spans);
  }
}

Widget _pill(HtkPalette c, String text, Color color) {
  return Container(
    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
    decoration: BoxDecoration(
      color: color.withValues(alpha: 0.12),
      border: Border.all(color: color.withValues(alpha: 0.35)),
      borderRadius: const BorderRadius.all(HtkRadius.pill),
    ),
    child: Text(
      text,
      style: HtkType.pill.copyWith(color: color, fontSize: 9.5),
    ),
  );
}

String _string(Object? value) {
  if (value == null) return '';
  if (value is String) return value;
  return '$value';
}

Map<String, dynamic> _map(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) return Map<String, dynamic>.from(value);
  return const {};
}

List<dynamic> _list(Object? value) => value is List ? value : const [];

String _pretty(Object? value) {
  try {
    return const JsonEncoder.withIndent('  ').convert(value);
  } catch (_) {
    return '$value';
  }
}

String _formatExample(Object? value) {
  if (value is String) {
    final trimmed = value.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) &&
        trimmed.length > 1) {
      try {
        return _pretty(jsonDecode(trimmed));
      } catch (_) {
        // Keep the original string when it is not valid JSON.
      }
    }
    return value;
  }
  return _pretty(value);
}

String _short(Object? value) {
  if (value is String) return value;
  if (value is num || value is bool || value == null) return '$value';
  return _pretty(value);
}

List<({String label, Object? value})> _examplesFor(
  Map<String, dynamic> media,
  Map<String, dynamic> schema,
) {
  final result = <({String label, Object? value})>[];
  if (media.containsKey('example')) {
    result.add((label: 'Example', value: media['example']));
  }
  for (final entry in _map(media['examples']).entries) {
    final item = entry.value;
    if (item is Map && item.containsKey('value')) {
      final summary = _string(item['summary']).trim();
      result.add((
        label: summary.isEmpty ? entry.key : '${entry.key} — $summary',
        value: item['value'],
      ));
    } else {
      result.add((label: entry.key, value: item));
    }
  }
  if (result.isEmpty) {
    if (schema.containsKey('example')) {
      result.add((label: 'Example', value: schema['example']));
    } else if (schema.containsKey('default')) {
      result.add((label: 'Default', value: schema['default']));
    } else {
      final examples = _list(schema['examples']);
      if (examples.isNotEmpty) {
        result.add((label: 'Example', value: examples.first));
      }
    }
  }
  return result;
}

String _schemaTypeLabel(Map<String, dynamic> schema) {
  final parts = <String>[];
  final type = schema['type'];
  if (type is String && type.isNotEmpty) {
    parts.add(type);
  } else if (type is List) {
    parts.add(type.map(_string).join(' | '));
  }
  final format = _string(schema['format']).trim();
  if (format.isNotEmpty) parts.add(format);
  if (schema['nullable'] == true) parts.add('nullable');
  final enumValues = _list(schema['enum']);
  if (enumValues.isNotEmpty) {
    parts.add('enum: ${enumValues.map(_short).join(', ')}');
  }
  if (_list(schema['oneOf']).isNotEmpty) {
    parts.add('oneOf(${_list(schema['oneOf']).length})');
  }
  if (_list(schema['anyOf']).isNotEmpty) {
    parts.add('anyOf(${_list(schema['anyOf']).length})');
  }
  if (_list(schema['allOf']).isNotEmpty) {
    parts.add('allOf(${_list(schema['allOf']).length})');
  }
  final ref = _string(schema[r'$ref']).trim();
  if (ref.isNotEmpty) parts.add('ref $ref');
  return parts.isEmpty ? 'any' : parts.join(' · ');
}

bool _showSchemaBlock(Map<String, dynamic> schema) {
  if (schema.isEmpty) return false;
  const simple = {
    'type',
    'format',
    'description',
    'example',
    'default',
    'enum',
    'title',
    'nullable',
  };
  if (schema['type'] is List) return true;
  return schema.keys.any((key) => !simple.contains(key));
}

int _compareStatusKeys(String a, String b) {
  final na = int.tryParse(a.trim());
  final nb = int.tryParse(b.trim());
  if (na != null && nb != null) return na.compareTo(nb);
  if (na != null) return -1;
  if (nb != null) return 1;
  if (a.toLowerCase() == 'default') return 1;
  if (b.toLowerCase() == 'default') return -1;
  return a.compareTo(b);
}

String? _securitySummary(Object? raw) {
  final requirements = _list(raw);
  if (requirements.isEmpty) return null;
  final alternatives = <String>[];
  for (final requirement in requirements) {
    if (requirement is! Map || requirement.isEmpty) {
      alternatives.add('No authentication');
      continue;
    }
    final parts = <String>[];
    for (final entry in requirement.entries) {
      final scopes = _list(entry.value)
          .map(_string)
          .where((scope) => scope.isNotEmpty)
          .toList();
      parts.add(
        scopes.isEmpty ? '${entry.key}' : '${entry.key} (${scopes.join(', ')})',
      );
    }
    alternatives.add(parts.join(' + '));
  }
  return alternatives.join('\nOR\n');
}
