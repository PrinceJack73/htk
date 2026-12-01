import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_variable_text.dart';
import 'package:htk_desktop/src/api/api_variables.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/editor/monaco_variables.dart';

ApiVariable _var(String key, String value, {bool secret = false}) =>
    ApiVariable(key: key, value: value, secret: secret);

ApiVariablePreview _preview(
  String name,
  String? value, {
  ApiVariableSource? source,
  bool secret = false,
  String? environmentName,
}) => ApiVariablePreview(
  name: name,
  value: value,
  source: source,
  secret: secret,
  environmentName: environmentName,
);

List<TextSpan> _childSpans(TextSpan root) => [
  for (final child in root.children ?? const <InlineSpan>[])
    if (child is TextSpan) child,
];

TextSpan? _spanWithText(TextSpan root, String text) {
  for (final child in _childSpans(root)) {
    if (child.text == text) return child;
  }
  return null;
}

void main() {
  group('apiVariableTokens', () {
    test('finds several and adjacent variables', () {
      final tokens = apiVariableTokens('{{a}}{{ b }}/x');
      expect(tokens, hasLength(2));
      expect(tokens[0].name, 'a');
      expect(tokens[0].start, 0);
      expect(tokens[0].end, 5);
      expect(tokens[1].name, 'b');
      expect(tokens[1].start, 5);
      expect(tokens[1].end, 12);
      expect(tokens[1].escaped, isFalse);
    });

    test('ignores malformed braces and keeps escaped forms flagged', () {
      expect(apiVariableTokens('{{open and {{ok}}'), hasLength(1));
      expect(apiVariableTokens('no variables here'), isEmpty);

      final tokens = apiVariableTokens(r'\{{literal}} {{real}}');
      expect(tokens, hasLength(2));
      expect(tokens[0].name, 'literal');
      expect(tokens[0].escaped, isTrue);
      expect(tokens[1].name, 'real');
      expect(tokens[1].escaped, isFalse);
    });

    test('hit-testing skips escaped tokens', () {
      const text = r'\{{literal}} {{real}}';
      expect(apiVariableTokenAt(text, 2), isNull);
      expect(apiVariableTokenAt(text, 14)?.name, 'real');
      expect(apiVariableTokenAt(text, 99), isNull);
    });
  });

  group('VariableTextEditingController', () {
    testWidgets('colours resolved, secret and undefined spans', (tester) async {
      final controller =
          VariableTextEditingController(
              text: r'x {{base}} y {{token}} z {{nope}} \{{lit}}',
            )
            ..variables = {
              'base': _preview(
                'base',
                'https://api.test',
                source: ApiVariableSource.environment,
                environmentName: 'Local',
              ),
              'token': _preview(
                'token',
                apiSecretMask,
                source: ApiVariableSource.environment,
                secret: true,
                environmentName: 'Local',
              ),
            };
      addTearDown(controller.dispose);

      late BuildContext context;
      await tester.pumpWidget(
        HtkThemeScope(
          brightness: Brightness.dark,
          child: Directionality(
            textDirection: TextDirection.ltr,
            child: Builder(
              builder: (value) {
                context = value;
                return const SizedBox();
              },
            ),
          ),
        ),
      );

      final span = controller.buildTextSpan(
        context: context,
        style: const TextStyle(fontSize: 12),
        withComposing: false,
      );
      expect(span.toPlainText(), controller.text);
      expect(
        _spanWithText(span, '{{base}}')?.style?.color,
        HtkPalettes.dark.signal,
      );
      expect(
        _spanWithText(span, '{{token}}')?.style?.color,
        HtkPalettes.dark.info,
      );
      expect(
        _spanWithText(span, '{{nope}}')?.style?.color,
        HtkPalettes.dark.warn,
      );
      // Escaped text is a literal and keeps no token style.
      expect(_spanWithText(span, r'\{{lit}}')?.style, isNull);
    });

    testWidgets('keeps the composing underline and token colour', (
      tester,
    ) async {
      final controller = VariableTextEditingController(text: '{{base}}')
        ..variables = {
          'base': _preview('base', 'v', source: ApiVariableSource.globals),
        };
      controller.value = const TextEditingValue(
        text: '{{base}}',
        selection: TextSelection.collapsed(offset: 0),
        composing: TextRange(start: 2, end: 4),
      );
      addTearDown(controller.dispose);

      late BuildContext context;
      await tester.pumpWidget(
        HtkThemeScope(
          brightness: Brightness.dark,
          child: Directionality(
            textDirection: TextDirection.ltr,
            child: Builder(
              builder: (value) {
                context = value;
                return const SizedBox();
              },
            ),
          ),
        ),
      );
      final span = controller.buildTextSpan(
        context: context,
        style: const TextStyle(fontSize: 12),
        withComposing: true,
      );
      final composing = _spanWithText(span, 'ba');
      expect(composing?.style?.decoration, TextDecoration.underline);
      expect(composing?.style?.color, HtkPalettes.dark.signal);
    });
  });

  group('apiPreviewVariables', () {
    test('uses request → environment → collection → globals precedence', () {
      final collection = ApiCollection(
        variables: [
          ApiKeyValue(key: 'base', value: 'collection'),
          ApiKeyValue(key: 'collectionOnly', value: 'c'),
        ],
      );
      final environment = ApiEnvironment(
        name: 'Local',
        variables: [
          _var('base', 'environment'),
          _var('shared', 'env'),
          _var('envOnly', 'e'),
        ],
      );
      final globals = ApiGlobals(
        variables: [_var('shared', 'globals'), _var('globalOnly', 'g')],
      );
      final request = ApiRequest(
        variables: [_var('base', 'request'), _var('requestOnly', 'r')],
      );

      final previews = apiPreviewVariables(
        request: request,
        collection: collection,
        environment: environment,
        globals: globals,
      );
      expect(previews['base']!.value, 'request');
      expect(previews['base']!.source, ApiVariableSource.request);
      expect(previews['shared']!.value, 'env');
      expect(previews['shared']!.source, ApiVariableSource.environment);
      expect(previews['shared']!.scopeLabel, 'Environment “Local”');
      expect(previews['collectionOnly']!.source, ApiVariableSource.collection);
      expect(previews['globalOnly']!.source, ApiVariableSource.globals);
      expect(previews['requestOnly']!.scopeLabel, 'Request');
    });

    test('disabled rows fall through to the lower scope', () {
      final collection = ApiCollection(
        variables: [ApiKeyValue(key: 'base', value: 'collection')],
      );
      final request = ApiRequest(
        variables: [ApiVariable(key: 'base', value: 'request', enabled: false)],
      );
      final previews = apiPreviewVariables(
        request: request,
        collection: collection,
      );
      expect(previews['base']!.value, 'collection');
      expect(previews['base']!.source, ApiVariableSource.collection);
    });

    test('secrets are masked and marked without reading a value', () {
      final environment = ApiEnvironment(
        name: 'Local',
        variables: [
          _var('token', '', secret: true),
          _var('url', 'https://api.test/{{token}}'),
        ],
      );
      final previews = apiPreviewVariables(
        request: ApiRequest(),
        environment: environment,
      );
      final token = previews['token']!;
      expect(token.defined, isTrue);
      expect(token.secret, isTrue);
      expect(token.value, apiSecretMask);
      expect(token.displayValue, apiSecretMask);
      expect(token.scopeLabel, 'Environment “Local”');
      expect(previews['url']!.value, 'https://api.test/$apiSecretMask');
    });

    test('expands nested values with the send-time depth guard', () {
      final environment = ApiEnvironment(
        variables: [
          _var('scheme', 'https'),
          _var('host', 'api.test'),
          _var('base', '{{scheme}}://{{host}}'),
        ],
      );
      final previews = apiPreviewVariables(
        request: ApiRequest(),
        environment: environment,
      );
      expect(previews['base']!.value, 'https://api.test');

      final loop = ApiEnvironment(
        variables: [_var('a', '{{b}}'), _var('b', '{{a}}')],
      );
      final looped = apiPreviewVariables(
        request: ApiRequest(),
        environment: loop,
      );
      expect(looped['a']!.value, '{{a}}');
      expect(looped['b']!.value, '{{b}}');

      final chain = ApiEnvironment(
        variables: [
          for (var i = 0; i < 9; i++) _var('a$i', '{{a${i + 1}}}'),
          _var('a9', 'done'),
        ],
      );
      final chained = apiPreviewVariables(
        request: ApiRequest(),
        environment: chain,
      );
      expect(chained['a0']!.value, '{{a6}}');
    });

    test('keeps escaped references literal and undefined names unresolved', () {
      final environment = ApiEnvironment(
        variables: [_var('lit', r'\{{other}}'), _var('missing', 'x-{{nope}}')],
      );
      final previews = apiPreviewVariables(
        request: ApiRequest(),
        environment: environment,
      );
      expect(previews['lit']!.value, '{{other}}');
      expect(previews['missing']!.value, 'x-{{nope}}');
    });

    test('reports an undefined preview when no scope defines the name', () {
      final previews = apiPreviewVariables(request: ApiRequest());
      expect(previews, isEmpty);
      final undefined = _preview('ghost', null);
      expect(undefined.defined, isFalse);
      expect(undefined.scopeLabel, 'Undefined');
    });
  });

  group('ApiWorkspaceController.previewVariable', () {
    test('resolves the selected draft scope without touching secrets', () {
      final collection = ApiCollection(
        id: 'col_1',
        variables: [ApiKeyValue(key: 'base', value: 'collection')],
      );
      final request = ApiRequest(id: 'req_1');
      final environment = ApiEnvironment(
        id: 'env_1',
        name: 'Local',
        variables: [_var('base', 'env'), _var('token', '', secret: true)],
      );
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);
      controller.collections = [collection];
      controller.selectedCollectionId = collection.id;
      collection.items.add(request);
      controller.selectedRequestId = request.id;
      controller.environments = [environment];
      controller.activeEnvironmentId = environment.id;
      controller.globals = ApiGlobals(
        variables: [_var('base', 'globals'), _var('region', 'eu')],
      );

      final base = controller.previewVariable('base');
      expect(base.value, 'env');
      expect(base.source, ApiVariableSource.environment);
      expect(base.scopeLabel, 'Environment “Local”');

      final token = controller.previewVariable(' token ');
      expect(token.secret, isTrue);
      expect(token.displayValue, apiSecretMask);

      final region = controller.previewVariable('region');
      expect(region.value, 'eu');
      expect(region.scopeLabel, 'Globals');

      final missing = controller.previewVariable('missing');
      expect(missing.defined, isFalse);
      expect(missing.scopeLabel, 'Undefined');
    });
  });

  group('Monaco variable payload', () {
    test('is sorted, bounded and masks secrets', () {
      final payload = buildMonacoVariablePayload([
        const MonacoVariable(
          name: 'zeta',
          value: 'undefined',
          scope: 'Undefined',
          undefined: true,
        ),
        const MonacoVariable(
          name: 'base',
          value: 'https://api.test',
          scope: 'Environment “Local”',
        ),
        const MonacoVariable(
          name: 'token',
          value: apiSecretMask,
          scope: 'Environment “Local”',
          secret: true,
        ),
      ]);
      expect(
        [for (final item in payload) item['name']],
        ['base', 'token', 'zeta'],
      );
      expect(payload[1], {
        'name': 'token',
        'value': apiSecretMask,
        'scope': 'Environment “Local”',
        'secret': true,
        'undefined': false,
      });
      expect(payload[2]['undefined'], isTrue);
    });
  });
}
