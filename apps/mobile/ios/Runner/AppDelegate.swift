import Flutter
import UIKit

/// Carries `htk://pair` links from iOS to the Flutter pairing form.
///
/// The channel is installed on the implicit engine (`didInitializeImplicitFlutterEngine`)
/// so cold-launch URLs and links opened while running both reach Dart. A link
/// that arrives before Dart installs its handler is queued and flushed when
/// Dart sends `ready`.
final class CompanionDeepLinks {
  static let shared = CompanionDeepLinks()
  static let channelName = "htk/companion/links"

  private var channel: FlutterMethodChannel?
  private var pending: String?
  private var dartReady = false

  private init() {}

  func attach(messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(
      name: CompanionDeepLinks.channelName,
      binaryMessenger: messenger
    )
    channel.setMethodCallHandler { [weak self] call, result in
      guard let self else {
        result(nil)
        return
      }
      switch call.method {
      case "getInitialLink":
        let value = self.pending
        self.pending = nil
        result(value)
      case "ready":
        self.dartReady = true
        let value = self.pending
        self.pending = nil
        if let value {
          channel.invokeMethod("link", arguments: value)
        }
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
    self.channel = channel
  }

  func handle(_ url: URL) {
    guard url.scheme?.lowercased() == "htk" else { return }
    let value = url.absoluteString
    if let channel, dartReady {
      channel.invokeMethod("link", arguments: value)
    } else {
      pending = value
    }
  }
}

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    CompanionDeepLinks.shared.attach(
      messenger: engineBridge.applicationRegistrar.messenger()
    )
  }
}
