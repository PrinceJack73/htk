import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/openapi_contract_dialog.dart';
import 'package:htk_desktop/src/api/openapi_contract.dart';

const _spec = '''
{"openapi":"3.0.3","info":{"title":"Demo","version":"1"},
"paths":{"/x":{"get":{"responses":{"200":{"description":"ok",
"content":{"application/json":{"schema":{"type":"object",
"required":["id"],"properties":{"id":{"type":"string"}}}}}}}}}}}
''';

void main() {
  testWidgets('loads a spec and shows contract findings', (tester) async {
    var loaded = false;
    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: Stack(
              children: [
                OpenApiContractDialog(
                  request: const ContractRequest(
                    method: 'GET',
                    url: 'https://api.example.com/x',
                    status: 200,
                    responseHeaders: {'content-type': 'application/json'},
                    responseBody: '{}',
                  ),
                  initialSource: _spec,
                  onLoaded: (_, _) => loaded = true,
                  onClose: () {},
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('contract-validate')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(loaded, isTrue);
    expect(find.text('Missing required property'), findsOneWidget);
    expect(find.textContaining('response.id'), findsOneWidget);
  });
}
