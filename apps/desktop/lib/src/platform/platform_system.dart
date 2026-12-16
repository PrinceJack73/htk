/// Select the desktop system integration for the current platform.
library;

import 'dart:io';

import 'macos_system.dart';
import 'windows_system.dart';

SystemIntegration defaultSystemIntegration() {
  if (Platform.isWindows) return WindowsSystem();
  return MacosSystem();
}
