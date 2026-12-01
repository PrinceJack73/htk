import 'dart:io';

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/api/openapi_contract.dart';

/// Paste an OpenAPI 3 document (or a path) and validate the selected exchange.
class OpenApiContractDialog extends StatefulWidget {
  const OpenApiContractDialog({
    super.key,
    required this.request,
    this.initialSource,
    this.initialContract,
    required this.onLoaded,
    required this.onClose,
  });

  final ContractRequest request;
  final String? initialSource;
  final OpenApiContract? initialContract;
  final void Function(OpenApiContract contract, String source) onLoaded;
  final VoidCallback onClose;

  @override
  State<OpenApiContractDialog> createState() => _OpenApiContractDialogState();
}

class _OpenApiContractDialogState extends State<OpenApiContractDialog> {
  late final TextEditingController _source = TextEditingController(
    text: widget.initialSource ?? '',
  );
  OpenApiContract? _contract;
  ContractValidation? _validation;
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _contract = widget.initialContract;
    if (_contract != null) {
      _validation = _contract!.validate(widget.request);
    }
  }

  @override
  void dispose() {
    _source.dispose();
    super.dispose();
  }

  Future<void> _loadAndValidate() async {
    final text = _source.text.trim();
    if (text.isEmpty) {
      setState(() {
        _error = 'Paste an OpenAPI 3 JSON/YAML document or enter a path.';
        _validation = null;
      });
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
      _validation = null;
    });
    try {
      final document = _looksLikeDocument(text)
          ? text
          : await File(text).readAsString();
      final contract = OpenApiContract.parse(document);
      final validation = contract.validate(widget.request);
      if (!mounted) return;
      setState(() {
        _contract = contract;
        _validation = validation;
        _busy = false;
      });
      widget.onLoaded(contract, text);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _describe(error);
      });
    }
  }

  static bool _looksLikeDocument(String source) {
    final trimmed = source.trimLeft();
    if (trimmed.startsWith('{') || trimmed.startsWith('---')) return true;
    if (RegExp(r'^openapi\s*:', multiLine: true).hasMatch(trimmed)) {
      return true;
    }
    return trimmed.contains('\n');
  }

  static String _describe(Object error) {
    final text = error.toString();
    for (final prefix in const ['Exception: ', 'FormatException: ']) {
      if (text.startsWith(prefix)) return text.substring(prefix.length);
    }
    return text;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final size = MediaQuery.sizeOf(context);
    final width = size.width < 960 ? size.width - 48 : 900.0;
    final height = size.height < 880 ? size.height - 56 : 780.0;
    final validation = _validation;
    final findings = validation?.findings ?? const <ContractFinding>[];
    final errors = findings
        .where((finding) => finding.severity == ContractSeverity.error)
        .length;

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
                      HtkGlyph(HtkIcon.rules, size: 18, color: c.signal),
                      const SizedBox(width: HtkSpace.x2),
                      Text(
                        'OpenAPI contract',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      if (_contract != null)
                        Text(
                          '${_contract!.title} · ${_contract!.version}',
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      const Spacer(),
                      RailButton(
                        key: const ValueKey('contract-close'),
                        icon: HtkIcon.close,
                        tooltip: 'Close contract validation',
                        onTap: widget.onClose,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Validates the selected exchange against a documented '
                    'operation. This is a technical contract check, not a '
                    'security or compliance audit.',
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  Container(
                    height: 96,
                    padding: const EdgeInsets.symmetric(
                      horizontal: HtkSpace.x2,
                      vertical: HtkSpace.x1,
                    ),
                    decoration: BoxDecoration(
                      color: c.canvas,
                      border: Border.all(color: c.hairline),
                      borderRadius: const BorderRadius.all(HtkRadius.control),
                    ),
                    child: HtkTextField(
                      key: const ValueKey('contract-source'),
                      controller: _source,
                      placeholder:
                          'Paste {"openapi":"3.0.3", …} or openapi: 3.0.3 … '
                          'or /Users/me/Downloads/openapi.yaml',
                      maxLines: 6,
                      minHeight: 88,
                      style: HtkType.dataStyle.copyWith(
                        color: c.textPrimary,
                        fontSize: 11.5,
                      ),
                    ),
                  ),
                  const SizedBox(height: HtkSpace.x2),
                  Row(
                    children: [
                      HtkButton(
                        key: const ValueKey('contract-validate'),
                        label: _busy ? 'Validating…' : 'Load & validate',
                        icon: HtkIcon.play,
                        kind: HtkButtonKind.signal,
                        onPressed: _busy ? null : _loadAndValidate,
                      ),
                      const SizedBox(width: HtkSpace.x3),
                      if (_error != null)
                        Expanded(
                          child: Text(
                            _error!,
                            style: HtkType.body.copyWith(color: c.danger),
                          ),
                        )
                      else if (validation != null)
                        Expanded(
                          child: Text(
                            validation.operation == null
                                ? 'No matching operation.'
                                : 'Matched ${validation.operation}. '
                                      '${validation.clean ? 'No violations detected.' : '${findings.length} finding${findings.length == 1 ? '' : 's'}.'}',
                            style: HtkType.body.copyWith(
                              color: validation.clean ? c.signal : c.warn,
                            ),
                          ),
                        )
                      else
                        Expanded(
                          child: Text(
                            'Load a spec to check the selected request.',
                            style: HtkType.body.copyWith(color: c.textTertiary),
                          ),
                        ),
                    ],
                  ),
                  const SizedBox(height: HtkSpace.x3),
                  const Hairline(),
                  const SizedBox(height: HtkSpace.x2),
                  Expanded(
                    child: validation == null
                        ? Center(
                            child: Text(
                              'Paste a spec above, then validate. Supported: '
                              'OpenAPI 3.0/3.1 JSON or YAML.',
                              style: HtkType.body.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                          )
                        : findings.isEmpty
                        ? Center(
                            child: Text(
                              'No contract violations detected.',
                              key: const ValueKey('contract-clean'),
                              style: HtkType.bodyMedium.copyWith(
                                color: c.signal,
                              ),
                            ),
                          )
                        : ListView.builder(
                            padding: EdgeInsets.zero,
                            itemCount: findings.length,
                            itemBuilder: (context, index) {
                              final finding = findings[index];
                              final color = switch (finding.severity) {
                                ContractSeverity.info => c.info,
                                ContractSeverity.warning => c.warn,
                                ContractSeverity.error => c.danger,
                              };
                              return Padding(
                                padding: const EdgeInsets.only(
                                  bottom: HtkSpace.x2,
                                ),
                                child: Row(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Container(
                                      width: 7,
                                      height: 7,
                                      margin: const EdgeInsets.only(top: 5),
                                      decoration: BoxDecoration(
                                        color: color,
                                        shape: BoxShape.circle,
                                      ),
                                    ),
                                    const SizedBox(width: HtkSpace.x2),
                                    Expanded(
                                      child: Column(
                                        crossAxisAlignment:
                                            CrossAxisAlignment.start,
                                        children: [
                                          Text(
                                            finding.title,
                                            style: HtkType.bodyMedium.copyWith(
                                              color: c.textPrimary,
                                            ),
                                          ),
                                          const SizedBox(height: 2),
                                          Text(
                                            finding.detail,
                                            style: HtkType.body.copyWith(
                                              color: c.textSecondary,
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
                  if (validation != null)
                    Padding(
                      padding: const EdgeInsets.only(top: HtkSpace.x2),
                      child: Text(
                        errors == 0
                            ? 'No blocking contract errors; warnings are '
                                  'still worth reviewing.'
                            : '$errors contract error${errors == 1 ? '' : 's'} '
                                  'need attention.',
                        style: HtkType.body.copyWith(
                          color: errors == 0 ? c.textTertiary : c.danger,
                        ),
                      ),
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
