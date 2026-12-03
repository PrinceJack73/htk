import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/src/ui/capture_filter.dart';
import 'package:htk_desktop/src/ui/saved_views.dart';

CapturedExchange _row({
  String method = 'GET',
  int status = 200,
  String host = 'api.example.com',
  String path = '/item',
}) => CapturedExchange(
  time: '14:00:00.000',
  method: method,
  status: status,
  host: host,
  path: path,
  size: '1 B',
  durationMs: 4,
  requestHeaders: const {},
  responseHeaders: const {},
  responseBody: '',
);

void main() {
  group('method filter', () {
    test('each named method is exact and case-insensitive', () {
      for (final method in [
        CaptureMethodFilter.get,
        CaptureMethodFilter.post,
        CaptureMethodFilter.put,
        CaptureMethodFilter.patch,
        CaptureMethodFilter.delete,
      ]) {
        final filter = CaptureFilter(method: method);
        final label = method.label;
        expect(filter.matches(_row(method: label)), isTrue, reason: label);
        expect(filter.matches(_row(method: label.toLowerCase())), isTrue);
        expect(filter.matches(_row(method: 'OPTIONS')), isFalse);
      }
    });

    test('other covers everything outside the five named methods', () {
      const filter = CaptureFilter(method: CaptureMethodFilter.other);
      expect(filter.matches(_row(method: 'HEAD')), isTrue);
      expect(filter.matches(_row(method: 'OPTIONS')), isTrue);
      expect(filter.matches(_row(method: 'CONNECT')), isTrue);
      expect(filter.matches(_row(method: 'get')), isFalse);
      expect(filter.matches(_row(method: 'POST')), isFalse);
    });

    test('any lets every method through', () {
      const filter = CaptureFilter();
      for (final method in ['GET', 'POST', 'PATCH', 'OPTIONS', 'made-up']) {
        expect(filter.matches(_row(method: method)), isTrue);
      }
    });
  });

  group('status class filter', () {
    test('2xx only includes successful responses', () {
      const filter = CaptureFilter(status: CaptureStatusFilter.success);
      expect(filter.matches(_row(status: 200)), isTrue);
      expect(filter.matches(_row(status: 204)), isTrue);
      expect(filter.matches(_row(status: 299)), isTrue);
      expect(filter.matches(_row(status: 199)), isFalse);
      expect(filter.matches(_row(status: 300)), isFalse);
      expect(filter.matches(_row(status: 500)), isFalse);
    });

    test('3xx, 4xx and 5xx map to their hundreds', () {
      const redirect = CaptureFilter(status: CaptureStatusFilter.redirect);
      expect(redirect.matches(_row(status: 301)), isTrue);
      expect(redirect.matches(_row(status: 304)), isTrue);
      expect(redirect.matches(_row(status: 399)), isTrue);
      expect(redirect.matches(_row(status: 200)), isFalse);
      expect(redirect.matches(_row(status: 400)), isFalse);

      const client = CaptureFilter(status: CaptureStatusFilter.clientError);
      expect(client.matches(_row(status: 400)), isTrue);
      expect(client.matches(_row(status: 499)), isTrue);
      expect(client.matches(_row(status: 500)), isFalse);

      const server = CaptureFilter(status: CaptureStatusFilter.serverError);
      expect(server.matches(_row(status: 500)), isTrue);
      expect(server.matches(_row(status: 599)), isTrue);
      expect(server.matches(_row(status: 499)), isFalse);
    });
  });

  group('host filter', () {
    test('is a case-insensitive contains match', () {
      const filter = CaptureFilter(host: 'EXAMPLE.com');
      expect(filter.matches(_row(host: 'api.example.com')), isTrue);
      expect(filter.matches(_row(host: 'cdn.EXAMPLE.COM')), isTrue);
      expect(filter.matches(_row(host: 'example.org')), isFalse);
    });

    test('ignores surrounding whitespace', () {
      const filter = CaptureFilter(host: '  linear  ');
      expect(filter.hostTerm, 'linear');
      expect(filter.matches(_row(host: 'api.linear.app')), isTrue);
    });

    test('empty host text is inactive', () {
      expect(const CaptureFilter(host: '   ').isActive, isFalse);
      expect(const CaptureFilter(host: 'api').isActive, isTrue);
    });
  });

  group('tag filter', () {
    test('ORs selected tags and matches them case-insensitively', () {
      const filter = CaptureFilter(tags: {'bug', 'Auth'});
      expect(filter.matches(_row(), exchangeTags: ['BUG']), isTrue);
      expect(filter.matches(_row(), exchangeTags: ['auth']), isTrue);
      expect(filter.matches(_row(), exchangeTags: ['bug', 'auth']), isTrue);
      expect(filter.matches(_row(), exchangeTags: ['other']), isFalse);
      expect(filter.matches(_row(), exchangeTags: const []), isFalse);
    });

    test('empty selection lets every row through', () {
      const filter = CaptureFilter(tags: {});
      expect(filter.matches(_row(), exchangeTags: const []), isTrue);
      expect(filter.matches(_row(), exchangeTags: ['anything']), isTrue);
      expect(filter.isActive, isFalse);
      expect(const CaptureFilter(tags: {'  '}).isActive, isFalse);
    });

    test('composes with the other dimensions and keeps source indices', () {
      final rows = [
        _row(method: 'GET', status: 200, host: 'api.example.com', path: '/a'),
        _row(method: 'POST', status: 500, host: 'api.example.com', path: '/b'),
        _row(method: 'GET', status: 500, host: 'other.test', path: '/c'),
        _row(method: 'GET', status: 503, host: 'api.example.com', path: '/d'),
      ];
      final tags = {
        '/a': ['bug'],
        '/b': ['bug', 'auth'],
        '/c': ['auth'],
        '/d': ['flaky'],
      };
      const filter = CaptureFilter(
        method: CaptureMethodFilter.get,
        status: CaptureStatusFilter.serverError,
        host: 'api.',
        tags: {'flaky', 'auth'},
      );
      final visible = filter.applyIndexed(
        rows,
        tagsOf: (row) => tags[row.path] ?? const [],
      );
      expect(visible.map((entry) => entry.exchange.path), ['/d']);
      expect(visible.single.index, 3);

      const bugOnly = CaptureFilter(tags: {'bug'});
      expect(
        bugOnly
            .applyIndexed(rows, tagsOf: (row) => tags[row.path] ?? const [])
            .map((entry) => entry.index),
        [0, 1],
      );
      // Without a resolver no row can expose a tag, so nothing matches.
      expect(bugOnly.applyIndexed(rows), isEmpty);
    });

    test('clearTags removes only the tag dimension', () {
      const filter = CaptureFilter(
        method: CaptureMethodFilter.post,
        status: CaptureStatusFilter.clientError,
        host: 'api.',
        tags: {'bug'},
      );
      final cleared = filter.clearTags();
      expect(cleared.tags, isEmpty);
      expect(cleared.method, CaptureMethodFilter.post);
      expect(cleared.status, CaptureStatusFilter.clientError);
      expect(cleared.host, 'api.');
      expect(cleared.isActive, isTrue);

      // Tag equality folds case like matching does.
      expect(
        const CaptureFilter(tags: {'Bug'}),
        const CaptureFilter(tags: {'bug'}),
      );
    });
  });

  group('tag counts', () {
    test('dedupes within a row, folds case and sorts by label', () {
      final counts = captureTagCounts([
        ['bug', 'BUG', 'auth'],
        ['bug'],
        ['flaky', '  '],
        ['Auth'],
      ]);
      expect(counts.map((entry) => entry.tag), ['auth', 'bug', 'flaky']);
      expect(counts.map((entry) => entry.count), [2, 2, 1]);
      expect(counts.first.key, 'auth');
    });

    test('empty input has no tags', () {
      expect(captureTagCounts(const []), isEmpty);
      expect(captureTagCounts([const [], const []]), isEmpty);
    });
  });

  test('dimensions combine with AND and keep source indices', () {
    final rows = [
      _row(method: 'GET', status: 200, host: 'api.example.com', path: '/a'),
      _row(method: 'POST', status: 500, host: 'api.example.com', path: '/b'),
      _row(method: 'GET', status: 500, host: 'other.test', path: '/c'),
      _row(method: 'GET', status: 503, host: 'api.example.com', path: '/d'),
    ];
    const filter = CaptureFilter(
      method: CaptureMethodFilter.get,
      status: CaptureStatusFilter.serverError,
      host: 'api.',
    );
    final visible = filter.applyIndexed(rows);
    expect(visible.map((entry) => entry.exchange.path), ['/d']);
    expect(visible.single.index, 3);

    const everything = CaptureFilter();
    expect(everything.applyIndexed(rows).map((entry) => entry.index), [
      0,
      1,
      2,
      3,
    ]);
  });

  test('summaries and JSON round-trip', () {
    const filter = CaptureFilter(
      method: CaptureMethodFilter.patch,
      status: CaptureStatusFilter.clientError,
      host: 'api.',
    );
    expect(filter.summary, 'PATCH · 4xx · host ~ "api."');
    expect(const CaptureFilter().summary, 'no filters');

    final decoded = CaptureFilter.fromJson(filter.toJson());
    expect(decoded, filter);
  });

  test('summaries and JSON include tags, tolerating malformed entries', () {
    const filter = CaptureFilter(
      method: CaptureMethodFilter.get,
      tags: {'bug', 'Auth'},
    );
    expect(filter.summary, 'GET · tags: Auth, bug');

    final decoded = CaptureFilter.fromJson(filter.toJson());
    expect(decoded, filter);
    expect(decoded.tags, {'bug', 'Auth'});

    final tolerant = CaptureFilter.fromJson({
      'tags': [' bug ', 7, '', 'BUG', 'auth'],
    });
    expect(tolerant.tags, {'bug', 'auth'});
    expect(CaptureFilter.fromJson({'tags': 'nope'}).tags, isEmpty);
  });

  test('unknown or malformed filter JSON falls back to any/no host', () {
    expect(
      CaptureFilter.fromJson({
        'method': 'teleport',
        'status': '???',
        'host': 7,
      }),
      const CaptureFilter(),
    );
    expect(CaptureFilter.fromJson('nope'), const CaptureFilter());
    expect(CaptureFilter.fromJson(null), const CaptureFilter());
  });

  group('SavedViewsStore', () {
    late Directory directory;

    setUp(() {
      directory = Directory.systemTemp.createTempSync('htk-views-test');
    });

    tearDown(() {
      if (directory.existsSync()) directory.deleteSync(recursive: true);
    });

    test('missing file loads as an empty list', () async {
      final store = SavedViewsStore(path: '${directory.path}/views.json');
      expect(await store.load(), isEmpty);
    });

    test('save creates directories and round-trips views', () async {
      final path = '${directory.path}/.htk/views.json';
      final store = SavedViewsStore(path: path);
      final views = [
        const SavedView(
          name: 'API errors',
          filter: CaptureFilter(
            method: CaptureMethodFilter.get,
            status: CaptureStatusFilter.serverError,
            host: 'api.',
            tags: {'bug', 'auth'},
          ),
        ),
        const SavedView(name: 'Everything', filter: CaptureFilter()),
      ];

      expect(await store.save(views), isTrue);
      expect(File(path).existsSync(), isTrue);

      final loaded = await store.load();
      expect(loaded, hasLength(2));
      expect(loaded.first.name, 'API errors');
      expect(loaded.first.filter, views.first.filter);
      expect(loaded.last.name, 'Everything');
      expect(loaded.last.filter.isActive, isFalse);
    });

    test('unreadable or malformed JSON degrades to empty', () async {
      final path = '${directory.path}/views.json';
      File(path).writeAsStringSync('{not json');
      expect(await SavedViewsStore(path: path).load(), isEmpty);

      File(path).writeAsStringSync('{"views": "nope"}');
      expect(await SavedViewsStore(path: path).load(), isEmpty);
    });

    test('malformed entries are skipped, valid ones survive', () async {
      final path = '${directory.path}/views.json';
      File(path).writeAsStringSync('''
{
  "views": [
    {"name": "  Kept  ", "filter": {"method": "get", "status": "any", "host": "api"}},
    {"name": "", "filter": {}},
    {"nope": true},
    "junk"
  ]
}
''');
      final loaded = await SavedViewsStore(path: path).load();
      expect(loaded, hasLength(1));
      expect(loaded.single.name, 'Kept');
      expect(loaded.single.filter.method, CaptureMethodFilter.get);
    });

    test('write failures return false instead of throwing', () async {
      // A regular file cannot be a parent directory.
      final blocker = File('${directory.path}/blocked');
      blocker.writeAsStringSync('x');
      final store = SavedViewsStore(path: '${blocker.path}/views.json');
      expect(await store.save(const []), isFalse);
    });
  });
}
