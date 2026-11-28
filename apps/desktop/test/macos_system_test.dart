import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/platform/macos_system.dart';

void main() {
  const order = '''
An asterisk (*) denotes that a network service is disabled.
(1) Ethernet
(Hardware Port: Ethernet, Device: en0)

(2) USB 10/100/1000 LAN
(Hardware Port: USB 10/100/1000 LAN, Device: en7)

(4) Wi-Fi
(Hardware Port: Wi-Fi, Device: en1)
''';

  test('maps the default interface to its network service', () {
    expect(serviceForInterface(order, 'en1'), 'Wi-Fi');
    expect(serviceForInterface(order, 'en0'), 'Ethernet');
    expect(serviceForInterface(order, 'en9'), isNull);
  });

  test('parses networksetup proxy output', () {
    final enabled = parseProxyOutput('''
Enabled: Yes
Server: 127.0.0.1
Port: 8081
Authenticated Proxy Enabled: 0
''');
    expect(enabled.enabled, isTrue);
    expect(enabled.host, '127.0.0.1');
    expect(enabled.port, 8081);
    expect(enabled.matches('127.0.0.1', 8081), isTrue);

    final disabled = parseProxyOutput('''
Enabled: No
Server:
Port: 0
Authenticated Proxy Enabled: 0
''');
    expect(disabled.enabled, isFalse);
    expect(disabled.matches('127.0.0.1', 8081), isFalse);
  });

  test('secure proxy counts as enabled', () {
    const off = 'Enabled: No\nServer: \nPort: 0';
    const on = 'Enabled: Yes\nServer: 127.0.0.1\nPort: 8081';
    expect(combineProxyOutputs(off, on).port, 8081);
    expect(combineProxyOutputs(off, off).enabled, isFalse);
  });
}
