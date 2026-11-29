import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow, NSWindowDelegate {
  /// Native menu-bar/login-item bridge; owns the channel for this window.
  private(set) var shellBridge: ShellBridge?

  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)

    RegisterGeneratedPlugins(registry: flutterViewController)

    // Installed after plugins so the engine messenger is ready. The bridge
    // creates the status item and applies the persisted menu-bar mode.
    shellBridge = ShellBridge(
      window: self,
      messenger: flutterViewController.engine.binaryMessenger
    )
    self.delegate = self

    super.awakeFromNib()
  }

  /// Close-to-tray / menu-bar mode: the red button hides the window instead of
  /// closing it, so the status item keeps the app reachable. Otherwise the
  /// normal macOS quit-on-last-window-closed behaviour applies.
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    guard let bridge = shellBridge, bridge.hidesOnClose else { return true }
    bridge.hideWindow()
    return false
  }
}
