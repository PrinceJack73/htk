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
    const windowsHome = r'C:\Users\Ada';
    expect(
      htkDataDirectory(environment: {'USERPROFILE': windowsHome}),
      '$windowsHome$sep.htk',
    );
    expect(
      htkDataDirectory(environment: {'HOME': '/home/ada'}),
      '/home/ada$sep.htk',
    );
    expect(htkDataDirectory(environment: {}), '.htk');
  });

  test('resolves Downloads under the chosen home', () {
    const windowsHome = r'C:\Users\Ada';
    expect(
      downloadsDirectory(environment: {'USERPROFILE': windowsHome}),
      '$windowsHome${sep}Downloads',
    );
    expect(
      homeChildPath('.htk', environment: {'HOME': '/home/ada'}),
      '/home/ada$sep.htk',
    );
    expect(downloadsDirectory(environment: {}), 'Downloads');
  });
}
