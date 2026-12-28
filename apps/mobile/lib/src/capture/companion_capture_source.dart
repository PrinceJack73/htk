import 'local_http_proxy.dart';
import 'proxy_tunnel.dart';
import '../state/companion_controller.dart';

/// [CaptureTunnelSource] over the live [CompanionController].
class CompanionCaptureSource implements CaptureTunnelSource {
  CompanionCaptureSource(this.controller);

  final CompanionController controller;

  @override
  bool get isConnected => controller.canCapturePhoneTraffic;

  @override
  Future<ProxyTunnel> openTunnel() => controller.openCaptureTunnel();

  @override
  Future<void> checkLink() => controller.checkLink();

  @override
  Future<String> fetchCaCertificatePem() => controller.fetchCaCertificatePem();
}
