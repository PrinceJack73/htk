#ifndef RUNNER_SHELL_BRIDGE_H_
#define RUNNER_SHELL_BRIDGE_H_

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <shellapi.h>

#include <flutter/binary_messenger.h>
#include <flutter/encodable_value.h>
#include <flutter/method_call.h>
#include <flutter/method_channel.h>
#include <flutter/method_result.h>

#include <memory>
#include <string>

// Windows half of the `htk/shell` method channel: tray icon and menu,
// close-to-tray, launch at login, title-bar appearance and Windows Credential
// Manager secrets.
class ShellBridge {
 public:
  ShellBridge(HWND window, flutter::BinaryMessenger* messenger);
  ~ShellBridge();

  ShellBridge(const ShellBridge&) = delete;
  ShellBridge& operator=(const ShellBridge&) = delete;

  void Initialize();
  void Shutdown();

  // Window messages forwarded by FlutterWindow.
  bool HandleWindowMessage(HWND hwnd,
                           UINT message,
                           WPARAM wparam,
                           LPARAM lparam);
  bool ShouldHideOnClose() const { return close_to_tray_; }
  void HideWindow();
  void ShowWindow();

  // Ask Dart to clean up (proxy and owned daemon), then quit. A short timer
  // force-quits if the Flutter side is unresponsive.
  void RequestQuit();

 private:
  using EncodableValue = flutter::EncodableValue;
  using EncodableMap = flutter::EncodableMap;

  void HandleMethodCall(
      const flutter::MethodCall<EncodableValue>& call,
      std::unique_ptr<flutter::MethodResult<EncodableValue>> result);

  void InstallTrayIcon();
  void RemoveTrayIcon();
  void ShowTrayMenu();
  void UpdateTrayTip();
  void PushState();
  void SendAction(const char* action);
  void QuitNow();
  void ApplyAppearance(const std::string& appearance);

  bool LaunchAtLoginEnabled() const;
  bool SetLaunchAtLogin(bool enabled);
  std::string ReadSecret(const std::string& account) const;
  bool WriteSecret(const std::string& account, const std::string& value);
  bool DeleteSecret(const std::string& account);

  EncodableMap StateMap() const;

  HWND window_ = nullptr;
  std::unique_ptr<flutter::MethodChannel<EncodableValue>> channel_;

  HICON tray_icon_ = nullptr;
  bool tray_installed_ = false;
  UINT taskbar_created_message_ = 0;

  bool recording_ = false;
  int paused_count_ = 0;
  bool system_proxy_on_ = false;
  bool close_to_tray_ = false;
  bool quit_pending_ = false;
};

#endif  // RUNNER_SHELL_BRIDGE_H_
