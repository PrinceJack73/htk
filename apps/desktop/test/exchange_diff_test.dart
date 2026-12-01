import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/src/ui/exchange_diff.dart';

CapturedExchange _exchange({
  required int status,
  Map<String, String> responseHeaders = const {},
}) => CapturedExchange(
  id: '$status',
  time: '14:00:00',
  method: 'GET',
  status: status,
  host: 'api.example.com',
  path: '/v1/items',
  scheme: 'https',
  durationMs: 12,
  size: '1 kB',
  requestHeaders: const {},
  responseHeaders: responseHeaders,
  responseBody: '',
);

void main() {
  test('reports status, header and body changes', () {
    final diff = buildResponseDiff(
      previous: _exchange(
        status: 500,
        responseHeaders: {'content-type': 'text/plain', 'x-old': '1'},
      ),
      current: _exchange(
        status: 200,
        responseHeaders: {'content-type': 'application/json', 'x-new': '2'},
      ),
      previousBody: 'old line\nshared\n',
      currentBody: 'new line\nshared\n',
    );
    expect(diff, contains('Status: 500 -> 200'));
    expect(diff, contains('- content-type: text/plain'));
    expect(diff, contains('+ content-type: application/json'));
    expect(diff, contains('- x-old: 1'));
    expect(diff, contains('+ x-new: 2'));
    expect(diff, contains('-old line'));
    expect(diff, contains('+new line'));
    expect(diff, contains(' shared'));
  });

  test('says when there are no changes', () {
    final diff = buildResponseDiff(
      previous: _exchange(status: 200),
      current: _exchange(status: 200),
      previousBody: 'same',
      currentBody: 'same',
    );
    expect(diff, contains('Status: 200 (unchanged)'));
    expect(diff, contains('(no header changes)'));
    expect(diff, contains('(no body changes)'));
  });

  test('handles a body that appeared or disappeared', () {
    final added = buildResponseDiff(
      previous: _exchange(status: 200),
      current: _exchange(status: 200),
      previousBody: '',
      currentBody: 'hello',
    );
    expect(added, contains('+hello'));

    final removed = buildResponseDiff(
      previous: _exchange(status: 200),
      current: _exchange(status: 200),
      previousBody: 'hello',
      currentBody: '',
    );
    expect(removed, contains('-hello'));
  });
}
