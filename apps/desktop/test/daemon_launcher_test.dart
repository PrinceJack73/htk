import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/daemon_launcher.dart';

void main() {
  test('HTK_BIN wins and the home cargo bin is probed', () {
    final candidates = daemonBinaryCandidates(
      environment: {'HOME': '/Users/tester', 'HTK_BIN': '/custom/htk'},
      home: '/Users/tester',
    );
    expect(candidates.first, '/custom/htk');
    expect(candidates, contains('/Users/tester/.cargo/bin/htk'));
    expect(candidates, contains('/opt/homebrew/bin/htk'));
  });

  test('findDaemonBinary checks candidates in order', () {
    final dir = Directory.systemTemp.createTempSync('htk-bin');
    addTearDown(() => dir.deleteSync(recursive: true));
    final binary = File('${dir.path}/htk')..writeAsStringSync('#!/bin/sh\n');
    final found = findDaemonBinary(
      environment: {'HOME': dir.path, 'HTK_BIN': binary.path},
      home: dir.path,
    );
    expect(found, binary.path);
    expect(
      findDaemonBinary(environment: {'HOME': dir.path}, home: dir.path),
      isNull,
    );
  });
}
