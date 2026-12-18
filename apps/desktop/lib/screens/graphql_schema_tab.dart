/// Schema tab: attach a GraphQL schema document from a local file or a URL,
/// or fall back to introspection on the request itself.
///
/// Design-system primitives only: no Material widgets and no new packages.
library;

import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../src/graphql/graphql_schema_store.dart';
import '../src/graphql/schema.dart';
import '../src/platform/native_file_bridge.dart';

class GraphqlSchemaTab extends StatefulWidget {
  const GraphqlSchemaTab({
    super.key,
    required this.requestId,
    required this.attachedUrl,
    required this.localFilePath,
    required this.store,
    required this.schema,
    required this.loading,
    required this.error,
    required this.onAttachFile,
    required this.onAttachUrl,
    required this.onUseIntrospection,
    required this.onRefresh,
    this.filePicker,
    this.filePickerEnabled = true,
  });

  final String requestId;
  final String attachedUrl;
  final String localFilePath;
  final GraphqlSchemaStore store;
  final GraphqlSchema? schema;
  final bool loading;
  final String error;
  final ValueChanged<String> onAttachFile;
  final ValueChanged<String> onAttachUrl;
  final VoidCallback onUseIntrospection;
  final VoidCallback onRefresh;
  final Future<String?> Function()? filePicker;
  final bool filePickerEnabled;

  @override
  State<GraphqlSchemaTab> createState() => _GraphqlSchemaTabState();
}

enum _SchemaSource { file, url, introspection }

class _GraphqlSchemaTabState extends State<GraphqlSchemaTab> {
  late final TextEditingController _path;
  late final TextEditingController _url;
  bool _pickerUnavailable = false;

  @override
  void initState() {
    super.initState();
    _path = TextEditingController(text: widget.localFilePath);
    _url = TextEditingController(text: widget.attachedUrl);
    widget.store.addListener(_onStoreChanged);
    widget.store.ensureLoaded();
  }

  @override
  void didUpdateWidget(GraphqlSchemaTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.store != widget.store) {
      oldWidget.store.removeListener(_onStoreChanged);
      widget.store.addListener(_onStoreChanged);
      widget.store.ensureLoaded();
    }
    if (oldWidget.localFilePath != widget.localFilePath &&
        _path.text != widget.localFilePath) {
      _setText(_path, widget.localFilePath);
    }
    if (oldWidget.attachedUrl != widget.attachedUrl &&
        _url.text != widget.attachedUrl) {
      _setText(_url, widget.attachedUrl);
    }
  }

  void _setText(TextEditingController controller, String text) {
    controller.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
  }

  void _onStoreChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.store.removeListener(_onStoreChanged);
    _path.dispose();
    _url.dispose();
    super.dispose();
  }

  _SchemaSource get _source {
    if (widget.attachedUrl.trim().isNotEmpty) return _SchemaSource.url;
    if (widget.localFilePath.trim().isNotEmpty) return _SchemaSource.file;
    return _SchemaSource.introspection;
  }

  Future<void> _importSchema() async {
    if (widget.loading) return;
    String? picked;
    if (widget.filePicker != null) {
      picked = await widget.filePicker!();
    } else {
      if (!widget.filePickerEnabled || !NativeFileBridge.instance.isSupported) {
        if (mounted) setState(() => _pickerUnavailable = true);
        return;
      }
      picked = await NativeFileBridge.instance.pickFile(
        title: 'Select GraphQL schema',
        extensions: const ['graphql', 'gql', 'graphqls', 'sdl', 'json'],
      );
    }
    if (!mounted) return;
    final path = picked?.trim() ?? '';
    if (path.isEmpty) return;
    setState(() => _pickerUnavailable = false);
    widget.onAttachFile(path);
  }

  void _attachPath() {
    final path = _path.text.trim();
    if (path.isEmpty || widget.loading) return;
    widget.onAttachFile(path);
  }

  void _attachUrl() {
    final url = _url.text.trim();
    if (url.isEmpty || widget.loading) return;
    widget.onAttachUrl(url);
  }

  void _attachRecent(GraphqlSchemaLocation location) {
    if (widget.loading) return;
    switch (location.kind) {
      case GraphqlSchemaLocationKind.file:
        widget.onAttachFile(location.location);
      case GraphqlSchemaLocationKind.url:
        widget.onAttachUrl(location.location);
    }
  }

  void _forgetRecent(GraphqlSchemaLocation location) {
    widget.store.forgetRecent(location);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final source = _source;
    final recent = widget.store.recent;
    final showPickerHint =
        _pickerUnavailable ||
        (widget.filePicker == null && !widget.filePickerEnabled);

    return SingleChildScrollView(
      key: const ValueKey('api-graphql-schema-tab'),
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const HtkLabel('Schema'),
              const SizedBox(width: HtkSpace.x2),
              if (widget.schema != null)
                Text(
                  '${widget.schema!.typeCount} types',
                  key: const ValueKey('api-graphql-schema-count'),
                  style: HtkType.label.copyWith(color: c.signal),
                ),
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          _buildStatus(context, c, source),
          const SizedBox(height: HtkSpace.x3),
          Wrap(
            spacing: HtkSpace.x2,
            runSpacing: HtkSpace.x1,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              HtkButton(
                key: const ValueKey('api-graphql-schema-import'),
                label: 'Import a GraphQL schema',
                icon: HtkIcon.folder,
                kind: HtkButtonKind.outline,
                onPressed: widget.loading ? null : _importSchema,
              ),
              HtkButton(
                key: const ValueKey('api-graphql-schema-refresh'),
                label: 'Refresh',
                icon: HtkIcon.replay,
                kind: HtkButtonKind.quiet,
                onPressed: widget.loading ? null : widget.onRefresh,
              ),
              HtkButton(
                key: const ValueKey('api-graphql-schema-use-introspection'),
                label: 'Use GraphQL introspection',
                icon: HtkIcon.graphql,
                kind: HtkButtonKind.quiet,
                onPressed: widget.loading ? null : widget.onUseIntrospection,
              ),
            ],
          ),
          if (showPickerHint) ...[
            const SizedBox(height: HtkSpace.x1),
            Text(
              'Native file picker unavailable here — enter a schema file path '
              'below.',
              key: const ValueKey('api-graphql-schema-import-hint'),
              style: HtkType.body.copyWith(color: c.warn, fontSize: 11),
            ),
          ],
          const SizedBox(height: HtkSpace.x3),
          const HtkLabel('Local schema file'),
          const SizedBox(height: HtkSpace.x1),
          _buildAttachmentRow(
            context,
            c,
            field: HtkTextField(
              key: const ValueKey('api-graphql-schema-file-path'),
              controller: _path,
              placeholder: 'Path to a .graphql, .sdl or .json schema',
              style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              onChanged: (_) => setState(() {}),
              onSubmitted: (_) => _attachPath(),
            ),
            buttonKey: const ValueKey('api-graphql-schema-file-attach'),
            enabled: _path.text.trim().isNotEmpty && !widget.loading,
            onAttach: _attachPath,
          ),
          const SizedBox(height: HtkSpace.x2),
          const HtkLabel('Schema document URL'),
          const SizedBox(height: HtkSpace.x1),
          _buildAttachmentRow(
            context,
            c,
            field: HtkTextField(
              key: const ValueKey('api-graphql-schema-url-input'),
              controller: _url,
              placeholder: 'https://example.com/schema.graphql',
              style: HtkType.dataStyle.copyWith(color: c.textPrimary),
              onChanged: (_) => setState(() {}),
              onSubmitted: (_) => _attachUrl(),
            ),
            buttonKey: const ValueKey('api-graphql-schema-url-attach'),
            enabled: _url.text.trim().isNotEmpty && !widget.loading,
            onAttach: _attachUrl,
          ),
          if (recent.isNotEmpty) ...[
            const SizedBox(height: HtkSpace.x3),
            const HtkLabel('Recent locations'),
            const SizedBox(height: HtkSpace.x1),
            for (var i = 0; i < recent.length; i++)
              _buildRecentRow(context, c, recent[i], i),
          ],
          const SizedBox(height: HtkSpace.x3),
          Text(
            'An attached schema document is a live reference: a local file '
            'is re-read on Refresh and stays on this machine, while a URL '
            'travels with the request. With no document attached, the schema '
            'is fetched from the request URL using its headers and auth.',
            key: const ValueKey('api-graphql-schema-help'),
            style: HtkType.body.copyWith(
              color: c.textTertiary,
              fontSize: 11,
              height: 1.35,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildStatus(
    BuildContext context,
    HtkPalette c,
    _SchemaSource source,
  ) {
    final error = widget.error.trim();
    final statusText = switch (source) {
      _SchemaSource.file => 'Schema document attached from a local file',
      _SchemaSource.url => 'Schema document attached from a URL',
      _SchemaSource.introspection =>
        'No schema document attached. This request uses GraphQL introspection.',
    };
    final location = switch (source) {
      _SchemaSource.file => widget.localFilePath.trim(),
      _SchemaSource.url => widget.attachedUrl.trim(),
      _SchemaSource.introspection => '',
    };
    return Container(
      decoration: BoxDecoration(
        color: c.surface,
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        border: Border.all(color: c.hairline),
      ),
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: HtkGlyph(
                  switch (source) {
                    _SchemaSource.file => HtkIcon.folder,
                    _SchemaSource.url => HtkIcon.globe,
                    _SchemaSource.introspection => HtkIcon.graphql,
                  },
                  size: 14,
                  color: source == _SchemaSource.introspection
                      ? c.textTertiary
                      : c.signal,
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      statusText,
                      key: const ValueKey('api-graphql-schema-source'),
                      style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                    ),
                    if (location.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(
                          location,
                          key: const ValueKey(
                            'api-graphql-schema-source-location',
                          ),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: HtkType.dataStyle.copyWith(
                            color: c.textTertiary,
                            fontSize: 11,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
          if (widget.loading) ...[
            const SizedBox(height: HtkSpace.x2),
            Row(
              children: [
                const HtkSpinner(size: 12),
                const SizedBox(width: HtkSpace.x2),
                Expanded(
                  child: Text(
                    'Loading schema…',
                    key: const ValueKey('api-graphql-schema-loading'),
                    style: HtkType.body.copyWith(
                      color: c.textSecondary,
                      fontSize: 12,
                    ),
                  ),
                ),
              ],
            ),
          ],
          if (error.isNotEmpty) ...[
            const SizedBox(height: HtkSpace.x2),
            Container(
              padding: const EdgeInsets.symmetric(
                horizontal: HtkSpace.x2,
                vertical: HtkSpace.x1,
              ),
              decoration: BoxDecoration(
                color: c.danger.withValues(alpha: 0.10),
                borderRadius: const BorderRadius.all(HtkRadius.control),
                border: Border.all(color: c.danger.withValues(alpha: 0.35)),
              ),
              child: Text(
                error,
                key: const ValueKey('api-graphql-schema-error'),
                style: HtkType.body.copyWith(color: c.danger, fontSize: 12),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildAttachmentRow(
    BuildContext context,
    HtkPalette c, {
    required Widget field,
    required Key buttonKey,
    required bool enabled,
    required VoidCallback onAttach,
  }) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.center,
      children: [
        Expanded(
          child: Container(
            decoration: BoxDecoration(
              color: c.canvas,
              borderRadius: const BorderRadius.all(HtkRadius.control),
              border: Border.all(color: c.hairline),
            ),
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x1),
            child: field,
          ),
        ),
        const SizedBox(width: HtkSpace.x2),
        HtkButton(
          key: buttonKey,
          label: 'Attach',
          kind: HtkButtonKind.outline,
          onPressed: enabled ? onAttach : null,
        ),
      ],
    );
  }

  Widget _buildRecentRow(
    BuildContext context,
    HtkPalette c,
    GraphqlSchemaLocation location,
    int index,
  ) {
    final displayName = location.displayName.trim().isEmpty
        ? location.location
        : location.displayName;
    return Padding(
      padding: const EdgeInsets.only(bottom: HtkSpace.x1),
      child: Container(
        key: ValueKey('api-graphql-schema-recent-$index'),
        decoration: BoxDecoration(
          color: c.canvas,
          borderRadius: const BorderRadius.all(HtkRadius.control),
          border: Border.all(color: c.hairline),
        ),
        child: Row(
          children: [
            Expanded(
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: widget.loading ? null : () => _attachRecent(location),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x2,
                    vertical: HtkSpace.x1,
                  ),
                  child: Row(
                    children: [
                      HtkGlyph(
                        location.kind == GraphqlSchemaLocationKind.file
                            ? HtkIcon.folder
                            : HtkIcon.globe,
                        size: 13,
                        color: c.textTertiary,
                      ),
                      const SizedBox(width: HtkSpace.x2),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Text(
                              displayName,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: HtkType.bodyMedium.copyWith(
                                color: c.textPrimary,
                                fontSize: 12,
                              ),
                            ),
                            Text(
                              location.location,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: HtkType.dataStyle.copyWith(
                                color: c.textTertiary,
                                fontSize: 10.5,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            Semantics(
              label: 'Forget recent location',
              button: true,
              child: GestureDetector(
                key: ValueKey('api-graphql-schema-recent-forget-$index'),
                behavior: HitTestBehavior.opaque,
                onTap: () => _forgetRecent(location),
                child: SizedBox(
                  width: 32,
                  height: 32,
                  child: Center(
                    child: HtkGlyph(
                      HtkIcon.close,
                      size: 12,
                      color: c.textTertiary,
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
