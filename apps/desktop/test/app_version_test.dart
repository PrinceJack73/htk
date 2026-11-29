import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/app_version.dart';

void main() {
  test('app version constants match pubspec.yaml', () {
    // `flutter test` runs from the package root.
    final pubspec = File('pubspec.yaml').readAsStringSync();
    final match = RegExp(
      r'^version:\s*([0-9]+\.[0-9]+\.[0-9]+)\+([0-9]+)\s*$',
      multiLine: true,
    ).firstMatch(pubspec);

    expect(match, isNotNull, reason: 'pubspec.yaml needs version: X.Y.Z+N');
    expect(match!.group(1), htkAppVersion);
    expect(match.group(2), htkAppBuildNumber);
  });
}
