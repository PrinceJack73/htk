import Cocoa
import FlutterMacOS
import UniformTypeIdentifiers

class MainFlutterWindow: NSWindow, NSWindowDelegate {
  /// Native menu-bar/login-item bridge; owns the channel for this window.
  private(set) var shellBridge: ShellBridge?

  /// Native file picker for the `htk/files` channel.
  private(set) var fileBridge: FileBridge?

  /// Window frame persistence. Frames are stored as an `NSRect` string in
  /// `UserDefaults` under `htk.windowFrame`, separate from the shell toggles.
  private enum FrameDefaults {
    static let rect = "htk.windowFrame"
    static let defaultSize = NSSize(width: 1280, height: 820)
    static let minimumSize = NSSize(width: 960, height: 600)
  }

  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)

    RegisterGeneratedPlugins(registry: flutterViewController)

    // Restore before installing the delegate so restoring the frame does not
    // immediately write the same value back.
    self.minSize = FrameDefaults.minimumSize
    restoreFrame()

    // Installed after plugins so the engine messenger is ready. The bridge
    // creates the status item and applies the persisted menu-bar mode.
    shellBridge = ShellBridge(
      window: self,
      messenger: flutterViewController.engine.binaryMessenger
    )
    fileBridge = FileBridge(
      window: self,
      messenger: flutterViewController.engine.binaryMessenger
    )
    self.delegate = self

    super.awakeFromNib()
  }

  // MARK: - Frame persistence

  /// Restore the last frame, or centre a 1280x820 window on the active screen.
  private func restoreFrame() {
    let saved = UserDefaults.standard.string(forKey: FrameDefaults.rect)
    let restored = saved.map(NSRectFromString) ?? .zero
    let frame = restored.width >= 1 && restored.height >= 1
      ? restored
      : defaultFrame()
    setFrame(sanitized(frame), display: true)
  }

  private func defaultFrame() -> NSRect {
    let visible = (self.screen ?? NSScreen.main)?.visibleFrame
      ?? NSRect(x: 0, y: 0, width: FrameDefaults.defaultSize.width,
                height: FrameDefaults.defaultSize.height)
    let size = NSSize(
      width: min(FrameDefaults.defaultSize.width, visible.width),
      height: min(FrameDefaults.defaultSize.height, visible.height)
    )
    return NSRect(
      x: visible.midX - size.width / 2,
      y: visible.midY - size.height / 2,
      width: size.width,
      height: size.height
    )
  }

  /// Keep the frame on a connected display: enforce the minimum, cap to the
  /// visible area, and shift it fully on-screen when monitors changed since the
  /// last launch.
  private func sanitized(_ frame: NSRect) -> NSRect {
    var size = frame.size
    size.width = max(FrameDefaults.minimumSize.width, size.width)
    size.height = max(FrameDefaults.minimumSize.height, size.height)

    let screens = NSScreen.screens
    guard !screens.isEmpty else {
      return NSRect(origin: frame.origin, size: size)
    }
    let screen = screens.first { $0.visibleFrame.intersects(frame) }
      ?? NSScreen.main
      ?? screens[0]
    let visible = screen.visibleFrame

    size.width = min(size.width, visible.width)
    size.height = min(size.height, visible.height)

    var origin = frame.origin
    origin.x = min(max(origin.x, visible.minX), visible.maxX - size.width)
    origin.y = min(max(origin.y, visible.minY), visible.maxY - size.height)
    return NSRect(origin: origin, size: size)
  }

  private func saveFrame() {
    // A full-screen frame is not a useful restore target; the normal frame is
    // restored by AppKit when leaving full screen.
    guard !styleMask.contains(.fullScreen) else { return }
    UserDefaults.standard.set(
      NSStringFromRect(self.frame),
      forKey: FrameDefaults.rect
    )
  }

  func windowDidResize(_ notification: Notification) {
    if !inLiveResize { saveFrame() }
  }

  func windowDidEndLiveResize(_ notification: Notification) {
    saveFrame()
  }

  func windowDidMove(_ notification: Notification) {
    saveFrame()
  }

  func windowWillClose(_ notification: Notification) {
    saveFrame()
  }

  /// Close-to-tray / menu-bar mode: the red button hides the window instead of
  /// closing it, so the status item keeps the app reachable. Otherwise the
  /// normal macOS quit-on-last-window-closed behaviour applies.
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    saveFrame()
    guard let bridge = shellBridge, bridge.hidesOnClose else { return true }
    bridge.hideWindow()
    return false
  }
}


/// Native half of the `htk/files` method channel: macOS open-file dialog.
final class FileBridge: NSObject {
  private weak var window: NSWindow?
  private let channel: FlutterMethodChannel

  init(window: NSWindow, messenger: FlutterBinaryMessenger) {
    self.window = window
    channel = FlutterMethodChannel(
      name: "htk/files",
      binaryMessenger: messenger
    )
    super.init()
    channel.setMethodCallHandler { [weak self] call, result in
      self?.handle(call, result: result)
    }
  }

  private func handle(
    _ call: FlutterMethodCall,
    result: @escaping FlutterResult
  ) {
    guard call.method == "pickFile" else {
      result(FlutterMethodNotImplemented)
      return
    }
    let args = call.arguments as? [String: Any]
    let title = (args?["title"] as? String)?.trimmingCharacters(
      in: .whitespacesAndNewlines
    ) ?? ""
    let extensions = (args?["extensions"] as? [String] ?? []).map {
      $0.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    }.filter { !$0.isEmpty }

    let panel = NSOpenPanel()
    panel.title = title.isEmpty ? "Select file" : title
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    if !extensions.isEmpty {
      if #available(macOS 11.0, *) {
        let types = extensions.compactMap { UTType(filenameExtension: $0) }
        if !types.isEmpty { panel.allowedContentTypes = types }
      } else {
        panel.allowedFileTypes = extensions.map { ".\($0)" }
      }
    }

    if let window = window, window.isVisible {
      panel.beginSheetModal(for: window) { response in
        result(response == .OK ? panel.url?.path : nil)
      }
    } else {
      let response = panel.runModal()
      result(response == .OK ? panel.url?.path : nil)
    }
  }
}
