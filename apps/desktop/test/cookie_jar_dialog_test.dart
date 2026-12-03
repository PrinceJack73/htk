import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/cookie_jar_dialog.dart';
import 'package:htk_desktop/src/auth/cookie_jar.dart';

class _MemoryJarStore extends CookieJarStore {
  _MemoryJarStore([List<JarCookie> initial = const []])
    : saved = List.of(initial),
      super(path: '/tmp/htk-cookie-dialog-test.json');

  List<JarCookie> saved;
  Object? saveError;

  @override
  Future<List<JarCookie>> load() async => List.of(saved);

  @override
  Future<void> save(List<JarCookie> cookies) async {
    final error = saveError;
    if (error != null) throw error;
    saved = List.of(cookies);
  }
}

Widget _dialog(
  CookieJarStore store, {
  String host = 'api.example.com',
  Map<String, String> requestHeaders = const {},
  Map<String, String> responseHeaders = const {},
  VoidCallback? onClose,
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1200, 900)),
      child: CookieJarDialog(
        store: store,
        host: host,
        requestHeaders: requestHeaders,
        responseHeaders: responseHeaders,
        onClose: onClose ?? () {},
      ),
    ),
  ),
);

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await _settle(tester);
}

void main() {
  testWidgets('lists this host by default, marks expiry and can show all', (
    tester,
  ) async {
    final now = DateTime.now();
    final store = _MemoryJarStore([
      JarCookie(
        host: 'api.example.com',
        name: 'sid',
        value: 'abc',
        expires: now.add(const Duration(days: 1)),
      ),
      JarCookie(
        host: 'api.example.com',
        name: 'old',
        value: 'gone',
        expires: now.subtract(const Duration(days: 1)),
      ),
      JarCookie(host: 'other.test', name: 'theme', value: 'dark'),
    ]);

    await tester.pumpWidget(_dialog(store));
    await _settle(tester);

    expect(find.text('sid'), findsOneWidget);
    expect(find.text('old'), findsOneWidget);
    expect(find.text('EXPIRED'), findsOneWidget);
    expect(find.text('theme'), findsNothing);
    expect(find.textContaining('api.example.com'), findsWidgets);

    await _tap(tester, find.byKey(const ValueKey('cookie-jar-scope-all')));
    expect(find.text('theme'), findsOneWidget);
    expect(find.text('sid'), findsOneWidget);
  });

  testWidgets('adds, edits and deletes a cookie through the store', (
    tester,
  ) async {
    final store = _MemoryJarStore();
    await tester.pumpWidget(_dialog(store));
    await _settle(tester);
    expect(find.byKey(const ValueKey('cookie-jar-empty')), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('cookie-jar-add')));
    await tester.enterText(
      find.byKey(const ValueKey('cookie-form-name')),
      'sid',
    );
    await tester.enterText(
      find.byKey(const ValueKey('cookie-form-value')),
      'abc',
    );
    await _tap(tester, find.byKey(const ValueKey('cookie-form-save')));

    expect(store.saved, hasLength(1));
    expect(store.saved.single.host, 'api.example.com');
    expect(store.saved.single.name, 'sid');
    expect(store.saved.single.value, 'abc');
    expect(store.saved.single.path, '/');

    await _tap(tester, find.byKey(const ValueKey('cookie-edit-0')));
    await tester.enterText(
      find.byKey(const ValueKey('cookie-form-value')),
      'rotated',
    );
    await _tap(tester, find.byKey(const ValueKey('cookie-form-save')));
    expect(store.saved.single.value, 'rotated');

    await _tap(tester, find.byKey(const ValueKey('cookie-delete-0')));
    expect(store.saved, isEmpty);
  });

  testWidgets('imports request/response cookies and clears only this host', (
    tester,
  ) async {
    final store = _MemoryJarStore([
      JarCookie(host: 'other.test', name: 'keep', value: '1'),
    ]);
    await tester.pumpWidget(
      _dialog(
        store,
        requestHeaders: const {'Cookie': 'theme=dark; sid=request'},
        responseHeaders: const {
          'Set-Cookie': 'sid=response; Path=/app; Secure; HttpOnly',
        },
      ),
    );
    await _settle(tester);

    await _tap(tester, find.byKey(const ValueKey('cookie-jar-import-request')));
    expect(
      store.saved.map((cookie) => cookie.name),
      containsAll(['theme', 'sid']),
    );
    expect(
      store.saved.firstWhere((cookie) => cookie.name == 'sid').value,
      'request',
    );

    await _tap(
      tester,
      find.byKey(const ValueKey('cookie-jar-import-response')),
    );
    // Request imports are pathless (/); the response cookie keeps Path=/app,
    // so both legitimate cookies coexist until one is deleted or cleared.
    final sid = store.saved.firstWhere(
      (cookie) => cookie.name == 'sid' && cookie.path == '/app',
    );
    expect(sid.value, 'response');
    expect(sid.secure, isTrue);
    expect(sid.httpOnly, isTrue);

    await _tap(tester, find.byKey(const ValueKey('cookie-jar-clear-host')));
    expect(store.saved.map((cookie) => cookie.name), ['keep']);
    expect(store.saved.single.host, 'other.test');
  });

  testWidgets('shows save errors without crashing', (tester) async {
    final store = _MemoryJarStore()..saveError = StateError('disk full');

    await tester.pumpWidget(_dialog(store));
    await _settle(tester);
    await _tap(tester, find.byKey(const ValueKey('cookie-jar-add')));
    await tester.enterText(
      find.byKey(const ValueKey('cookie-form-name')),
      'sid',
    );
    await _tap(tester, find.byKey(const ValueKey('cookie-form-save')));

    expect(find.byKey(const ValueKey('cookie-jar-error')), findsOneWidget);
    expect(find.textContaining('Could not save'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
