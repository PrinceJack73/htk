import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/platform/platform_paths.dart';

void main() {
  final sep = Platform.pathSeparator;

  test('resolves HOME, then USERPROFILE, then HOMEDRIVE + HOMEPATH', () {
    expect(homeDirectoryFrom({'HOME': '/home/ada'}), '/home/ada');
    expect(
      homeDirectoryFrom({'USERPROFILE': r'C:\Users\Ada'}),
      r'C:\Users\Ada',
    );
    expect(
      homeDirectoryFrom({
        'HOME': '  ',
        'USERPROFILE': '',
        'HOMEDRIVE': 'D:',
        'HOMEPATH': r'\Profiles\Ada',
      }),
      r'D:\Profiles\Ada',
    );
    expect(homeDirectoryFrom({}), isNull);
  });

  test('resolves the app data directory from an explicit environment', () {
    expect(
      htkDataDirectory(environment: {'USERPROFILE': r'C:\Users\Ada'}),
      'C:${sep}Users${sep}Ada$sep.htk',
    );
    expect(
      htkDataDirectory(environment: {'HOME': '/home/ada'}),
      '/home/ada$sep.htk',
    );
    expect(htkDataDirectory(environment: {}), '.htk');
  });

  test('resolves Downloads under the chosen home', () {
    expect(
      downloadsDirectory(environment: {'USERPROFILE': r'C:\Users\Ada'}),
      'C:${sep}Users${sep}Ada${sep}Downloads',
    );
    expect(
      homeChildPath('.htk', environment: {'HOME': '/home/ada'}),
      '/home/ada$sep.htk',
    );
    expect(downloadsDirectory(environment: {}), 'Downloads');
  });
}
