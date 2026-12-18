import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/selectable_text.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_details_dialog.dart';
import 'package:htk_desktop/src/api/api_models.dart';

ApiRequest _request() => ApiRequest(
  id: 'req_pet',
  name: 'Update a pet',
  spec: ApiRequestSpec(method: 'POST', url: '{{baseUrl}}/pets/{{petId}}'),
  documentation: {
    'summary': 'Update a pet',
    'description':
        'Updates **one** pet.\n\n## Rules\n- Keep `name` short\n\n'
        '| Field | Type |\n| --- | --- |\n| name | string |',
    'operationId': 'updatePet',
    'tags': ['Pets'],
    'deprecated': true,
    'x-ai-tool': 'update_pet',
    'parameters': [
      {
        'name': 'petId',
        'in': 'path',
        'required': true,
        'description': 'Pet identifier.',
        'schema': {'type': 'string'},
      },
      {
        'name': 'limit',
        'in': 'query',
        'description': 'Page size.',
        'schema': {'type': 'integer', 'default': 10},
      },
    ],
    'requestBody': {
      'required': true,
      'description': 'The new pet.',
      'content': {
        'application/json': {
          'schema': {
            'type': 'object',
            'properties': {
              'name': {'type': 'string'},
            },
          },
          'example': {'name': 'Ada'},
        },
      },
    },
    'responses': {
      '200': {
        'description': 'Updated.',
        'content': {
          'application/json': {
            'schema': {
              'type': 'object',
              'properties': {
                'success': {'type': 'boolean'},
              },
            },
          },
        },
      },
      '400': {
        'description': 'Invalid input.',
        'content': {
          'application/json': {
            'schema': {
              'type': 'object',
              'properties': {
                'message': {'type': 'string'},
              },
            },
          },
        },
      },
    },
    'security': [
      {'bearerAuth': <String>[]},
    ],
    'servers': [
      {'url': 'https://api.test', 'description': 'Demo'},
    ],
    'externalDocs': {'url': 'https://docs.test', 'description': 'More docs'},
  },
);

Widget _host(ApiRequest request, VoidCallback onClose) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1280, 820)),
      child: SizedBox(
        width: 1280,
        height: 820,
        child: ApiDetailsDialog(request: request, onClose: onClose),
      ),
    ),
  ),
);

Iterable<String> _selectableTexts(WidgetTester tester) => tester
    .widgetList<HtkSelectableText>(find.byType(HtkSelectableText))
    .map((widget) => widget.text);

bool _hasRenderedText(WidgetTester tester, String needle) => tester
    .widgetList<RichText>(find.byType(RichText))
    .any((widget) => widget.text.toPlainText().contains(needle));

void main() {
  testWidgets('renders overview, parameters, request body and responses', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    var closed = 0;
    await tester.pumpWidget(_host(_request(), () => closed++));
    await tester.pump();

    expect(find.byKey(const ValueKey('api-details-dialog')), findsOneWidget);
    expect(find.text('API details'), findsOneWidget);
    expect(find.text('Update a pet'), findsOneWidget);
    expect(find.text('POST'), findsOneWidget);
    expect(find.text('updatePet'), findsOneWidget);
    expect(find.text('Pets'), findsOneWidget);
    expect(find.text('update_pet'), findsOneWidget);
    expect(find.text('Deprecated'), findsOneWidget);
    expect(_hasRenderedText(tester, 'Updates one pet.'), isTrue);
    expect(_hasRenderedText(tester, 'Keep name short'), isTrue);

    expect(find.text('petId'), findsOneWidget);
    expect(find.text('limit'), findsOneWidget);
    expect(_hasRenderedText(tester, 'Pet identifier.'), isTrue);
    expect(_hasRenderedText(tester, 'The new pet.'), isTrue);
    var texts = _selectableTexts(tester).join('\n');
    expect(texts, contains('"name": "Ada"'));
    expect(texts, contains('"type": "string"'));

    await tester.drag(
      find.byKey(const ValueKey('api-details-scroll')),
      const Offset(0, -850),
    );
    await tester.pump();
    expect(_hasRenderedText(tester, 'Updated.'), isTrue);
    expect(_hasRenderedText(tester, 'Invalid input.'), isTrue);

    await tester.drag(
      find.byKey(const ValueKey('api-details-scroll')),
      const Offset(0, -1400),
    );
    await tester.pump();
    texts = _selectableTexts(tester).join('\n');
    expect(texts, contains('"success"'));
    expect(texts, contains('"message"'));
    expect(texts, contains('bearerAuth'));
    expect(texts, contains('x-ai-tool'));
    expect(texts, contains('update_pet'));

    await tester.tap(find.byKey(const ValueKey('api-details-close')));
    await tester.pump();
    expect(closed, 1);

    await tester.tapAt(const Offset(8, 8));
    await tester.pump();
    expect(closed, 2);
  });

  testWidgets('shows servers, external docs and extensions after scrolling', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(_host(_request(), () {}));
    await tester.pump();
    await tester.drag(
      find.byKey(const ValueKey('api-details-scroll')),
      const Offset(0, -1600),
    );
    await tester.pump();

    expect(_hasRenderedText(tester, 'Demo'), isTrue);
    expect(_hasRenderedText(tester, 'More docs'), isTrue);
    final texts = _selectableTexts(tester).join('\n');
    expect(texts, contains('x-ai-tool'));
    expect(texts, contains('update_pet'));
    expect(find.text('API details'), findsOneWidget);
  });

  testWidgets('handles an empty documentation map', (tester) async {
    final request = ApiRequest(name: 'Plain', spec: ApiRequestSpec());
    await tester.pumpWidget(_host(request, () {}));
    await tester.pump();
    expect(
      find.text('No OpenAPI details were stored for this request.'),
      findsOneWidget,
    );
  });
}
