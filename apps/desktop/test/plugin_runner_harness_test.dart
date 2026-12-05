import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/plugins/webview_plugin_hook_runner.dart';

void main() {
  group('runner.html static lockdown', () {
    late String html;

    setUpAll(() {
      html = File('assets/plugins/runner.html').readAsStringSync();
    });

    test('CSP blocks network, subresources, frames, workers and forms', () {
      expect(html, contains("default-src 'none'"));
      expect(html, contains("script-src 'unsafe-inline' 'unsafe-eval'"));
      expect(html, contains("script-src-attr 'none'"));
      expect(html, contains("style-src 'none'"));
      expect(html, contains("connect-src 'none'"));
      expect(html, contains("img-src 'none'"));
      expect(html, contains("font-src 'none'"));
      expect(html, contains("media-src 'none'"));
      expect(html, contains("object-src 'none'"));
      expect(html, contains("frame-src 'none'"));
      expect(html, contains("child-src 'none'"));
      expect(html, contains("worker-src 'none'"));
      expect(html, contains("manifest-src 'none'"));
      expect(html, contains("form-action 'none'"));
      expect(html, contains("base-uri 'none'"));
      expect(html, contains("frame-ancestors 'none'"));
      expect(html, contains("navigate-to 'none'"));
    });

    test('network and navigation entry points fail locally', () {
      expect(html, contains("lockdown('fetch'"));
      expect(html, contains("lockdown('WebSocket'"));
      expect(html, contains("lockdown('EventSource'"));
      expect(html, contains("lockdown('WebTransport'"));
      expect(html, contains("lockdown('RTCPeerConnection'"));
      expect(html, contains("lockdown('Worker'"));
      expect(html, contains("lockdown('SharedWorker'"));
      expect(html, contains("lockdown('BroadcastChannel'"));
      expect(html, contains("lockdown('open'"));
      expect(html, contains("lockdown('importScripts'"));
      expect(html, contains("lockdown('close'"));
      expect(html, contains('navigator.sendBeacon'));
      expect(html, contains('navigator.serviceWorker'));
      expect(html, contains('XMLHttpRequest.prototype.open'));
      expect(html, contains('HTMLFormElement.prototype.submit'));
      expect(html, contains("addEventListener('click'"));
    });

    test('output, input and time are capped on the harness side', () {
      expect(html, contains('MAX_OUTPUT = 64 * 1024'));
      expect(html, contains('MAX_INPUT = 2 * 1024 * 1024'));
      expect(html, contains('MAX_TIME = 5 * 1000'));
      expect(html, isNot(contains('<style')));
      expect(html, contains('not a process-level'));
      expect(html, contains('output truncated'));
      expect(html, contains('Promise.race'));
      expect(html, contains('clearTimeout(timer)'));
      expect(html, contains('runToken'));
      expect(html, contains('window.runHook'));
      expect(html, contains('window.hook = undefined'));
    });
  });

  group('runner asset navigation', () {
    test('only the bundled harness path is accepted', () {
      expect(
        isPluginRunnerAssetUrl(
          'file:///Applications/HTK.app/Contents/Frameworks/App.framework/'
          'Resources/flutter_assets/assets/plugins/runner.html',
        ),
        isTrue,
      );
      expect(
        isPluginRunnerAssetUrl('file:///Users/tester/.htk/other.html'),
        isFalse,
      );
      expect(
        isPluginRunnerAssetUrl(
          'https://example.com/assets/plugins/runner.html',
        ),
        isFalse,
      );
      expect(isPluginRunnerAssetUrl('about:blank'), isFalse);
      expect(isPluginRunnerAssetUrl('not a url'), isFalse);
    });
  });
}
