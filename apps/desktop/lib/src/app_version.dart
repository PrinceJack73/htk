/// Version reported in the UI and by the macOS bundle.
///
/// Keep in sync with `pubspec.yaml` (`version: 0.10.14+36`); the packaging script
/// stamps the same value into the `.app` Info.plist, so the Settings page and
/// Finder's Get Info agree. The `htk` prefix avoids `package:flutter/services`
/// exporting its own dart-define driven `appVersion`.
library;

const String htkAppVersion = '0.10.14';
const String htkAppBuildNumber = '36';
