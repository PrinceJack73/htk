/// User-facing platform names used in Settings and setup copy.
library;

import 'dart:io';

/// Full name of the OS credential store backing [AppShell] secrets.
String get credentialStoreLabel {
  if (Platform.isWindows) return 'Windows Credential Manager';
  if (Platform.isMacOS) return 'macOS Keychain';
  return 'OS credential store';
}

/// Short form used inside field hints and inline status copy.
String get credentialStoreShortLabel {
  if (Platform.isWindows) return 'Credential Manager';
  if (Platform.isMacOS) return 'Keychain';
  return 'credential store';
}

/// Human name for the computer in privacy/explanatory copy.
String get machineLabel {
  if (Platform.isWindows) return 'PC';
  if (Platform.isMacOS) return 'Mac';
  return 'computer';
}

/// Status detail for the capture CA in the setup/setup-card copy.
String get certificateTrustLabel {
  if (Platform.isWindows) return 'Trusted in Windows certificate store';
  return 'Trusted in the login keychain';
}
