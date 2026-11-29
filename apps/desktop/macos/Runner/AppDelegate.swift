import Cocoa
import FlutterMacOS
import Security
import ServiceManagement

@main
class AppDelegate: FlutterAppDelegate {
  /// Set once the main window has built the shell bridge; used by the window
  /// close policy below.
  static private(set) var shell: ShellBridge?

  override func applicationDidFinishLaunching(_ notification: Notification) {
    if let window = mainFlutterWindow as? MainFlutterWindow {
      AppDelegate.shell = window.shellBridge
      window.shellBridge?.activate()
    }
    super.applicationDidFinishLaunching(notification)
  }

  /// Dock click with every window hidden (close-to-tray) reopens the window.
  override func applicationShouldHandleReopen(
    _ sender: NSApplication,
    hasVisibleWindows flag: Bool
  ) -> Bool {
    if !flag {
      AppDelegate.shell?.showWindow()
    }
    return true
  }

  override func applicationShouldTerminateAfterLastWindowClosed(
    _ sender: NSApplication
  ) -> Bool {
    // A hidden (close-to-tray / menu-bar mode) window is never "closed", so
    // reaching this with a last window closed means the user really quit.
    return true
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }
}

/// Native half of the `htk/shell` method channel: status item menu, login item
/// and the close-to-tray / menu-bar-mode preferences.
///
/// Persistence lives in `UserDefaults`; the login item's source of truth is
/// `SMAppService` so changes made in System Settings are honoured.
final class ShellBridge: NSObject {
  private enum Keys {
    static let menuBarMode = "htk.menuBarMode"
    static let closeToTray = "htk.closeToTray"
  }

  private weak var window: NSWindow?
  private let defaults = UserDefaults.standard
  private var channel: FlutterMethodChannel?

  private var statusItem: NSStatusItem?
  private var pauseItem: NSMenuItem?
  private var pausedCountItem: NSMenuItem?
  private var proxyItem: NSMenuItem?
  private var loginItem: NSMenuItem?
  private var menuBarModeItem: NSMenuItem?
  private var closeToTrayItem: NSMenuItem?

  private var menuBarMode = false
  private var closeToTray = false
  private var recording = false
  private var pausedCount = 0
  private var systemProxyOn = false

  /// True while a menu-initiated quit is waiting for Dart to finish cleanup.
  private var quitPending = false

  init(window: NSWindow, messenger: FlutterBinaryMessenger) {
    self.window = window
    super.init()
    menuBarMode = defaults.bool(forKey: Keys.menuBarMode)
    closeToTray = defaults.bool(forKey: Keys.closeToTray)
    channel = FlutterMethodChannel(name: "htk/shell", binaryMessenger: messenger)
    channel?.setMethodCallHandler { [weak self] call, result in
      self?.handle(call, result: result)
    }
  }

  /// Called once the app finished launching: AppKit is ready for the status
  /// item and honours the persisted activation policy.
  func activate() {
    installStatusItem()
    applyMenuBarMode(menuBarMode)
    refreshMenu()
    startReadyWatchdog()
  }

  /// The red close button hides the window when either mode wants the app to
  /// keep running in the background.
  var hidesOnClose: Bool { closeToTray || menuBarMode }

  func hideWindow() {
    window?.orderOut(nil)
  }

  func showWindow() {
    if #available(macOS 14.0, *) {
      NSApp.activate()
    } else {
      NSApp.activate(ignoringOtherApps: true)
    }
    forceRedraw()
  }

  /// First-frame watchdog: a packaged Flutter app can occasionally present a
  /// window whose Metal surface was never presented (blank window). If Dart has
  /// not reported its first frame after five seconds, force layout/display and
  /// leave evidence in ~/.htk/app.log for diagnosis.
  private var readyWatchdog: DispatchWorkItem?

  private func startReadyWatchdog() {
    readyWatchdog?.cancel()
    let item = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.logNative("no first-frame callback after 5s; forcing window redraw")
      self.forceRedraw()
    }
    readyWatchdog = item
    DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: item)
  }

  private func forceRedraw() {
    guard let window else { return }
    window.makeKeyAndOrderFront(nil)
    window.contentView?.needsLayout = true
    window.contentView?.needsDisplay = true
    window.displayIfNeeded()
    window.invalidateShadow()
  }

  private func logNative(_ message: String) {
    let directory = NSHomeDirectory() + "/.htk"
    let path = directory + "/app.log"
    let stamp = ISO8601DateFormatter().string(from: Date())
    let line = "\(stamp) native: \(message)\n"
    try? FileManager.default.createDirectory(
      atPath: directory,
      withIntermediateDirectories: true
    )
    if let handle = FileHandle(forWritingAtPath: path) {
      handle.seekToEndOfFile()
      handle.write(Data(line.utf8))
      handle.closeFile()
    } else {
      try? line.write(toFile: path, atomically: true, encoding: .utf8)
    }
  }

  // MARK: - Flutter channel

  private func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "init":
      applyMenuBarMode(menuBarMode)
      refreshMenu()
      result(stateMap)
    case "updateStatus":
      if let args = call.arguments as? [String: Any] {
        if let value = args["recording"] as? Bool { recording = value }
        if let value = args["paused"] as? Int { pausedCount = value }
        if let value = args["systemProxy"] as? Bool { systemProxyOn = value }
        refreshMenu()
      }
      result(nil)
    case "setLaunchAtLogin":
      let enabled = (call.arguments as? [String: Any])?["enabled"] as? Bool ?? false
      _ = setLaunchAtLogin(enabled)
      refreshMenu()
      result(stateMap)
    case "setMenuBarMode":
      let enabled = (call.arguments as? [String: Any])?["enabled"] as? Bool ?? false
      setMenuBarMode(enabled)
      pushState()
      result(stateMap)
    case "setCloseToTray":
      let enabled = (call.arguments as? [String: Any])?["enabled"] as? Bool ?? false
      setCloseToTray(enabled)
      pushState()
      result(stateMap)
    case "setAppearance":
      let mode = (call.arguments as? [String: Any])?["appearance"] as? String ?? "system"
      switch mode {
      case "dark":
        NSApp.appearance = NSAppearance(named: .darkAqua)
      case "light":
        NSApp.appearance = NSAppearance(named: .aqua)
      default:
        NSApp.appearance = nil
      }
      result(nil)
    case "secretGet":
      let account = (call.arguments as? [String: Any])?["account"] as? String ?? ""
      if account.isEmpty {
        result(FlutterError(code: "bad-account", message: "account is required", details: nil))
        return
      }
      result(readSecret(account: account))
    case "secretSet":
      let args = call.arguments as? [String: Any]
      let account = args?["account"] as? String ?? ""
      let value = args?["value"] as? String ?? ""
      if account.isEmpty {
        result(FlutterError(code: "bad-account", message: "account is required", details: nil))
        return
      }
      result(writeSecret(account: account, value: value))
    case "secretDelete":
      let account = (call.arguments as? [String: Any])?["account"] as? String ?? ""
      if account.isEmpty {
        result(FlutterError(code: "bad-account", message: "account is required", details: nil))
        return
      }
      result(deleteSecret(account: account))
    case "appReady":
      readyWatchdog?.cancel()
      readyWatchdog = nil
      result(nil)
    case "openWindow":
      showWindow()
      result(nil)
    case "quit":
      result(nil)
      DispatchQueue.main.async { NSApp.terminate(nil) }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  // MARK: - Keychain secrets

  private var keychainService: String {
    Bundle.main.bundleIdentifier ?? "tools.htk.htkDesktop"
  }

  private func keychainQuery(account: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: account,
    ]
  }

  private func readSecret(account: String) -> String? {
    var query = keychainQuery(account: account)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess,
          let data = item as? Data,
          let value = String(data: data, encoding: .utf8) else {
      return nil
    }
    return value
  }

  /// Add or replace one secret without touching unrelated items. A delete
  /// before add keeps a single item per account.
  private func writeSecret(account: String, value: String) -> Bool {
    let query = keychainQuery(account: account)
    SecItemDelete(query as CFDictionary)
    var item = query
    item[kSecValueData as String] = Data(value.utf8)
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
  }

  private func deleteSecret(account: String) -> Bool {
    let status = SecItemDelete(keychainQuery(account: account) as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }

  private var stateMap: [String: Any] {
    [
      "available": true,
      "launchAtLogin": launchAtLoginEnabled,
      "launchAtLoginSupported": launchAtLoginSupported,
      "menuBarMode": menuBarMode,
      "closeToTray": closeToTray,
      "recording": recording,
      "paused": pausedCount,
      "systemProxy": systemProxyOn,
    ]
  }

  /// Tell Dart about a toggle the user changed from the native menu.
  private func pushState() {
    channel?.invokeMethod("state", arguments: stateMap)
  }

  private func sendAction(_ name: String) {
    channel?.invokeMethod("action", arguments: name)
  }

  // MARK: - Status item

  private func installStatusItem() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = item.button {
      button.image = statusImage()
      button.image?.isTemplate = true
    }

    let menu = NSMenu()
    menu.addItem(
      menuItem("Open HTK", action: #selector(openWindowAction), key: "")
    )
    menu.addItem(.separator())

    pauseItem = menuItem("Pause capture", action: #selector(togglePauseAction), key: "")
    menu.addItem(pauseItem!)
    pausedCountItem = menuItem("0 paused", action: nil, key: "")
    pausedCountItem?.isEnabled = false
    menu.addItem(pausedCountItem!)
    proxyItem = menuItem("Toggle system proxy", action: #selector(toggleProxyAction), key: "")
    menu.addItem(proxyItem!)
    menu.addItem(.separator())

    loginItem = menuItem("Launch at login", action: #selector(toggleLaunchAtLoginAction), key: "")
    menu.addItem(loginItem!)
    menuBarModeItem = menuItem("Menu bar mode", action: #selector(toggleMenuBarModeAction), key: "")
    menu.addItem(menuBarModeItem!)
    closeToTrayItem = menuItem("Close to tray", action: #selector(toggleCloseToTrayAction), key: "")
    menu.addItem(closeToTrayItem!)
    menu.addItem(.separator())

    menu.addItem(menuItem("Quit HTK", action: #selector(quitAction), key: ""))

    item.menu = menu
    statusItem = item
  }

  private func menuItem(_ title: String, action: Selector?, key: String) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.target = self
    return item
  }

  private func refreshMenu() {
    if let button = statusItem?.button {
      button.image = statusImage()
      button.image?.isTemplate = true
      // Paused count doubles as the always-visible badge in menu-bar mode.
      button.title = pausedCount > 0 ? " \(pausedCount)" : ""
    }
    pauseItem?.title = recording ? "Pause capture" : "Resume capture"
    pauseItem?.isEnabled = true
    pausedCountItem?.title = pausedCount == 1 ? "1 paused request" : "\(pausedCount) paused requests"
    pausedCountItem?.isHidden = pausedCount == 0
    proxyItem?.state = systemProxyOn ? .on : .off
    loginItem?.state = launchAtLoginEnabled ? .on : .off
    loginItem?.isEnabled = launchAtLoginSupported
    loginItem?.toolTip = launchAtLoginSupported ? nil : "Requires macOS 13 or later"
    menuBarModeItem?.state = menuBarMode ? .on : .off
    closeToTrayItem?.state = closeToTray ? .on : .off
  }

  private func statusImage() -> NSImage? {
    // The brand mark ships as a template-rendering asset, so macOS tints it
    // for the current menu-bar appearance (and for the inactive/selected
    // states) instead of us baking in a colour.
    if let image = NSImage(named: "StatusIcon") {
      image.size = NSSize(width: 16, height: 16)
      image.isTemplate = true
      return image
    }
    // Fallback for a build without the asset catalog (e.g. a bare Swift test
    // harness): keep a discernible system glyph rather than an empty item.
    return NSImage(systemSymbolName: "network", accessibilityDescription: "HTK")
  }

  // MARK: - Menu actions

  @objc private func openWindowAction() {
    showWindow()
    sendAction("openWindow")
  }

  @objc private func togglePauseAction() {
    // Native reflects the request immediately; Dart corrects it with the next
    // updateStatus once the daemon confirms pause/resume.
    sendAction(recording ? "pause" : "resume")
  }

  @objc private func toggleProxyAction() {
    sendAction("toggleProxy")
  }

  @objc private func toggleLaunchAtLoginAction() {
    _ = setLaunchAtLogin(!launchAtLoginEnabled)
    refreshMenu()
    pushState()
  }

  @objc private func toggleMenuBarModeAction() {
    setMenuBarMode(!menuBarMode)
    refreshMenu()
    pushState()
  }

  @objc private func toggleCloseToTrayAction() {
    setCloseToTray(!closeToTray)
    refreshMenu()
    pushState()
  }

  @objc private func quitAction() {
    // Dart disables a proxy it enabled and stops a daemon it started before
    // terminating; the timer is only a safety net for an unresponsive UI.
    quitPending = true
    sendAction("quit")
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
      guard let self, self.quitPending else { return }
      NSApp.terminate(nil)
    }
  }

  // MARK: - Preferences

  private func setMenuBarMode(_ enabled: Bool) {
    menuBarMode = enabled
    defaults.set(enabled, forKey: Keys.menuBarMode)
    applyMenuBarMode(enabled)
  }

  private func applyMenuBarMode(_ enabled: Bool) {
    NSApp.setActivationPolicy(enabled ? .accessory : .regular)
    if !enabled {
      if #available(macOS 14.0, *) {
        NSApp.activate()
      } else {
        NSApp.activate(ignoringOtherApps: true)
      }
    }
  }

  private func setCloseToTray(_ enabled: Bool) {
    closeToTray = enabled
    defaults.set(enabled, forKey: Keys.closeToTray)
  }

  private var launchAtLoginSupported: Bool {
    if #available(macOS 13.0, *) { return true }
    return false
  }

  private var launchAtLoginEnabled: Bool {
    if #available(macOS 13.0, *) {
      return SMAppService.mainApp.status == .enabled
    }
    return false
  }

  @discardableResult
  private func setLaunchAtLogin(_ enabled: Bool) -> Bool {
    guard #available(macOS 13.0, *) else { return false }
    do {
      if enabled {
        try SMAppService.mainApp.register()
      } else {
        try SMAppService.mainApp.unregister()
      }
    } catch {
      // Unsigned debug builds cannot register; keep the toggle honest by
      // reporting the service's actual state.
      NSLog("HTK: could not update launch-at-login: \(error)")
    }
    return launchAtLoginEnabled
  }
}
