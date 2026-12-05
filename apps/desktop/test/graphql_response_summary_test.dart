import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/graphql_response_summary.dart';
import 'package:htk_desktop/src/graphql/response_validation.dart';

Widget _summary(GraphqlResponseValidation validation) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(700, 400)),
      child: Center(
        child: SizedBox(
          width: 640,
          child: GraphqlResponseSummary(validation: validation),
        ),
      ),
    ),
  ),
);

void main() {
  testWidgets('shows deep findings and their response paths', (tester) async {
    const validation = GraphqlResponseValidation(
      findings: [
        GraphqlResponseFinding(
          code: 'unknown_field',
          severity: GraphqlResponseSeverity.error,
          message: "Field 'nickname' is not defined on type 'User'.",
          path: 'data.viewer.nickname',
        ),
        GraphqlResponseFinding(
          code: 'null_value',
          severity: GraphqlResponseSeverity.error,
          message: 'Value at data.viewer.id is null, but its type is ID!.',
          path: 'data.viewer.id',
        ),
      ],
    );

    await tester.pumpWidget(_summary(validation));

    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey('api-graphql-response-label')),
          )
          .data,
      'Fail',
    );
    expect(
      find.text("Field 'nickname' is not defined on type 'User'."),
      findsNothing,
    );

    await tester.tap(find.byKey(const ValueKey('api-graphql-response-toggle')));
    await tester.pump();

    expect(
      find.byKey(const ValueKey('api-graphql-finding-unknown_field')),
      findsOneWidget,
    );
    expect(find.text('data.viewer.nickname'), findsOneWidget);
    expect(find.text('data.viewer.id'), findsOneWidget);
  });

  testWidgets('shows the deep-validation fallback note', (tester) async {
    const validation = GraphqlResponseValidation(
      findings: [
        GraphqlResponseFinding(
          code: 'deep_validation_skipped',
          severity: GraphqlResponseSeverity.warning,
          message:
              'Deep validation skipped: the document declares 2 operations.',
        ),
      ],
    );

    await tester.pumpWidget(_summary(validation));

    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey('api-graphql-response-label')),
          )
          .data,
      'Warning',
    );

    await tester.tap(find.byKey(const ValueKey('api-graphql-response-toggle')));
    await tester.pump();

    expect(
      find.byKey(const ValueKey('api-graphql-finding-deep_validation_skipped')),
      findsOneWidget,
    );
    expect(
      find.text('Deep validation skipped: the document declares 2 operations.'),
      findsOneWidget,
    );
  });
}
