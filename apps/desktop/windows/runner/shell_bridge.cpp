#include "shell_bridge.h"

#include <dwmapi.h>
#include <flutter/standard_method_codec.h>
#include <wincred.h>

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

#include "resource.h"

namespace {

constexpr char kChannelName[] = "htk/shell";
constexpr UINT kTrayCallbackMessage = WM_APP + 41;
constexpr UINT_PTR kQuitTimerId = 0x48544B;  // "HTK"
constexpr UINT kTrayIconId = 1;
constexpr int kMenuOpen = 41001;
constexpr int kMenuPause = 41002;
constexpr int kMenuPausedCount = 41003;
constexpr int kMenuProxy = 41004;
constexpr int kMenuLaunchAtLogin = 41005;
constexpr int kMenuCloseToTray = 41006;
constexpr int kMenuQuit = 41007;

constexpr wchar_t kRunKey[] =
    L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
constexpr wchar_t kRunValueName[] = L"HTK";
constexpr wchar_t kPrefsKey[] = L"Software\\HTK\\Desktop";
constexpr wchar_t kCloseToTrayValue[] = L"CloseToTray";
constexpr wchar_t kPersonalizeKey[] =
    L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
constexpr wchar_t kAppsUseLightThemeValue[] = L"AppsUseLightTheme";
constexpr wchar_t kCredentialPrefix[] = L"HTK:";

using EncodableMap = flutter::EncodableMap;
using EncodableValue = flutter::EncodableValue;

std::wstring Utf8ToWide(const std::string& value) {
  if (value.empty()) return std::wstring();
  const int length = MultiByteToWideChar(
      CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0);
  if (length <= 0) return std::wstring();
  std::wstring result(static_cast<size_t>(length), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                      result.data(), length);
  return result;
}

std::string WideToUtf8(const wchar_t* value) {
  if (value == nullptr || value[0] == L'\0') return std::string();
  const int length = WideCharToMultiByte(CP_UTF8, 0, value, -1, nullptr, 0,
                                         nullptr, nullptr);
  if (length <= 1) return std::string();
  std::string result(static_cast<size_t>(length - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value, -1, result.data(), length - 1, nullptr,
                      nullptr);
  return result;
}

const EncodableMap* ArgumentsMap(
    const flutter::MethodCall<EncodableValue>& call) {
  return std::get_if<EncodableMap>(call.arguments());
}

std::string StringArg(const flutter::MethodCall<EncodableValue>& call,
                      const char* key) {
  const EncodableMap* map = ArgumentsMap(call);
  if (map == nullptr) return std::string();
  const auto found = map->find(EncodableValue(key));
  if (found == map->end()) return std::string();
  const std::string* value = std::get_if<std::string>(&found->second);
  return value == nullptr ? std::string() : *value;
}

bool BoolArg(const flutter::MethodCall<EncodableValue>& call,
             const char* key,
             bool fallback) {
  const EncodableMap* map = ArgumentsMap(call);
  if (map == nullptr) return fallback;
  const auto found = map->find(EncodableValue(key));
  if (found == map->end()) return fallback;
  const bool* value = std::get_if<bool>(&found->second);
  return value == nullptr ? fallback : *value;
}

int IntArg(const flutter::MethodCall<EncodableValue>& call,
           const char* key,
           int fallback) {
  const EncodableMap* map = ArgumentsMap(call);
  if (map == nullptr) return fallback;
  const auto found = map->find(EncodableValue(key));
  if (found == map->end()) return fallback;
  if (const int32_t* value = std::get_if<int32_t>(&found->second)) {
    return static_cast<int>(*value);
  }
  if (const int64_t* value64 = std::get_if<int64_t>(&found->second)) {
    return static_cast<int>(*value64);
  }
  return fallback;
}

DWORD ReadDword(HKEY root,
                const wchar_t* subkey,
                const wchar_t* name,
                DWORD fallback) {
  DWORD data = 0;
  DWORD size = sizeof(data);
  DWORD type = 0;
  const LONG result =
      RegGetValueW(root, subkey, name, RRF_RT_REG_DWORD, &type, &data, &size);
  return result == ERROR_SUCCESS ? data : fallback;
}

void WriteDword(HKEY root,
                const wchar_t* subkey,
                const wchar_t* name,
                DWORD value) {
  HKEY key = nullptr;
  if (RegCreateKeyExW(root, subkey, 0, nullptr, 0, KEY_SET_VALUE, nullptr, &key,
                      nullptr) != ERROR_SUCCESS) {
    return;
  }
  RegSetValueExW(key, name, 0, REG_DWORD,
                 reinterpret_cast<const BYTE*>(&value), sizeof(value));
  RegCloseKey(key);
}

std::wstring CredentialTarget(const std::string& account) {
  return std::wstring(kCredentialPrefix) + Utf8ToWide(account);
}

}  // namespace

ShellBridge::ShellBridge(HWND window, flutter::BinaryMessenger* messenger)
    : window_(window),
      channel_(std::make_unique<
               flutter::MethodChannel<flutter::EncodableValue>>(
          messenger,
          kChannelName,
          &flutter::StandardMethodCodec::GetInstance())) {
  taskbar_created_message_ = RegisterWindowMessageW(L"TaskbarCreated");
  close_to_tray_ =
      ReadDword(HKEY_CURRENT_USER, kPrefsKey, kCloseToTrayValue, 0) != 0;
}

ShellBridge::~ShellBridge() {
  Shutdown();
}

void ShellBridge::Initialize() {
  channel_->SetMethodCallHandler(
      [this](const flutter::MethodCall<EncodableValue>& call,
             std::unique_ptr<flutter::MethodResult<EncodableValue>> result) {
        HandleMethodCall(call, std::move(result));
      });
  InstallTrayIcon();
  ApplyAppearance("system");
}

void ShellBridge::Shutdown() {
  if (window_ != nullptr) {
    KillTimer(window_, kQuitTimerId);
  }
  RemoveTrayIcon();
  if (channel_) {
    channel_->SetMethodCallHandler(nullptr);
    channel_.reset();
  }
}

void ShellBridge::HandleMethodCall(
    const flutter::MethodCall<EncodableValue>& call,
    std::unique_ptr<flutter::MethodResult<EncodableValue>> result) {
  const std::string& method = call.method_name();
  if (method == "init") {
    InstallTrayIcon();
    UpdateTrayTip();
    result->Success(EncodableValue(StateMap()));
  } else if (method == "updateStatus") {
    recording_ = BoolArg(call, "recording", recording_);
    paused_count_ = IntArg(call, "paused", paused_count_);
    system_proxy_on_ = BoolArg(call, "systemProxy", system_proxy_on_);
    UpdateTrayTip();
    result->Success();
  } else if (method == "setLaunchAtLogin") {
    SetLaunchAtLogin(BoolArg(call, "enabled", false));
    result->Success(EncodableValue(StateMap()));
  } else if (method == "setMenuBarMode") {
    // Windows keeps its taskbar button; the macOS menu-bar mode has no
    // equivalent here, so the flag stays false.
    result->Success(EncodableValue(StateMap()));
  } else if (method == "setCloseToTray") {
    close_to_tray_ = BoolArg(call, "enabled", false);
    WriteDword(HKEY_CURRENT_USER, kPrefsKey, kCloseToTrayValue,
               close_to_tray_ ? 1 : 0);
    result->Success(EncodableValue(StateMap()));
  } else if (method == "setAppearance") {
    ApplyAppearance(StringArg(call, "appearance"));
    result->Success();
  } else if (method == "secretGet") {
    result->Success(EncodableValue(ReadSecret(StringArg(call, "account"))));
  } else if (method == "secretSet") {
    const bool stored =
        WriteSecret(StringArg(call, "account"), StringArg(call, "value"));
    result->Success(EncodableValue(stored));
  } else if (method == "secretDelete") {
    result->Success(EncodableValue(DeleteSecret(StringArg(call, "account"))));
  } else if (method == "appReady") {
    result->Success();
  } else if (method == "openWindow") {
    ShowWindow();
    result->Success();
  } else if (method == "quit") {
    result->Success();
    QuitNow();
  } else {
    result->NotImplemented();
  }
}

EncodableMap ShellBridge::StateMap() const {
  EncodableMap state;
  state[EncodableValue("available")] = EncodableValue(true);
  state[EncodableValue("launchAtLogin")] =
      EncodableValue(LaunchAtLoginEnabled());
  state[EncodableValue("launchAtLoginSupported")] = EncodableValue(true);
  state[EncodableValue("menuBarMode")] = EncodableValue(false);
  state[EncodableValue("closeToTray")] = EncodableValue(close_to_tray_);
  state[EncodableValue("recording")] = EncodableValue(recording_);
  state[EncodableValue("paused")] = EncodableValue(paused_count_);
  state[EncodableValue("systemProxy")] = EncodableValue(system_proxy_on_);
  return state;
}

void ShellBridge::PushState() {
  if (channel_) {
    channel_->InvokeMethod("state",
                           std::make_unique<EncodableValue>(StateMap()));
  }
}

void ShellBridge::SendAction(const char* action) {
  if (channel_) {
    channel_->InvokeMethod(
        "action",
        std::make_unique<EncodableValue>(std::string(action)));
  }
}

void ShellBridge::InstallTrayIcon() {
  if (tray_installed_ || window_ == nullptr) return;
  if (tray_icon_ == nullptr) {
    HINSTANCE instance = GetModuleHandleW(nullptr);
    const int width = GetSystemMetrics(SM_CXSMICON);
    const int height = GetSystemMetrics(SM_CYSMICON);
    tray_icon_ = static_cast<HICON>(LoadImageW(
        instance, MAKEINTRESOURCEW(IDI_APP_ICON), IMAGE_ICON, width, height,
        LR_DEFAULTCOLOR));
    if (tray_icon_ == nullptr) {
      tray_icon_ = LoadIconW(instance, MAKEINTRESOURCEW(IDI_APP_ICON));
    }
  }

  NOTIFYICONDATAW data{};
  data.cbSize = sizeof(data);
  data.hWnd = window_;
  data.uID = kTrayIconId;
  data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  data.uCallbackMessage = kTrayCallbackMessage;
  data.hIcon = tray_icon_;
  lstrcpynW(data.szTip, L"HTK", static_cast<int>(ARRAYSIZE(data.szTip)));
  tray_installed_ = Shell_NotifyIconW(NIM_ADD, &data) != FALSE;
}

void ShellBridge::RemoveTrayIcon() {
  if (tray_installed_ && window_ != nullptr) {
    NOTIFYICONDATAW data{};
    data.cbSize = sizeof(data);
    data.hWnd = window_;
    data.uID = kTrayIconId;
    Shell_NotifyIconW(NIM_DELETE, &data);
  }
  tray_installed_ = false;
  if (tray_icon_ != nullptr) {
    DestroyIcon(tray_icon_);
    tray_icon_ = nullptr;
  }
}

void ShellBridge::UpdateTrayTip() {
  if (!tray_installed_ || window_ == nullptr) return;
  std::wstring tip = L"HTK";
  if (paused_count_ > 0) {
    tip += L" - ";
    tip += std::to_wstring(paused_count_);
    tip += L" paused";
  } else if (recording_) {
    tip += L" - recording";
  }
  NOTIFYICONDATAW data{};
  data.cbSize = sizeof(data);
  data.hWnd = window_;
  data.uID = kTrayIconId;
  data.uFlags = NIF_TIP;
  lstrcpynW(data.szTip, tip.c_str(),
            static_cast<int>(ARRAYSIZE(data.szTip)));
  Shell_NotifyIconW(NIM_MODIFY, &data);
}

void ShellBridge::ShowTrayMenu() {
  if (window_ == nullptr) return;
  HMENU menu = CreatePopupMenu();
  if (menu == nullptr) return;

  AppendMenuW(menu, MF_STRING, kMenuOpen, L"Open HTK");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, kMenuPause,
              recording_ ? L"Pause capture" : L"Resume capture");
  UINT paused_flags = MF_STRING;
  if (paused_count_ <= 0) paused_flags |= MF_GRAYED;
  std::wstring paused_label = std::to_wstring(paused_count_);
  paused_label += paused_count_ == 1 ? L" paused request"
                                     : L" paused requests";
  AppendMenuW(menu, paused_flags, kMenuPausedCount, paused_label.c_str());
  AppendMenuW(menu, MF_STRING | (system_proxy_on_ ? MF_CHECKED : 0),
              kMenuProxy, L"Toggle system proxy");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING | (LaunchAtLoginEnabled() ? MF_CHECKED : 0),
              kMenuLaunchAtLogin, L"Launch at login");
  AppendMenuW(menu, MF_STRING | (close_to_tray_ ? MF_CHECKED : 0),
              kMenuCloseToTray, L"Close to tray");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, kMenuQuit, L"Quit HTK");

  POINT cursor{};
  GetCursorPos(&cursor);
  SetForegroundWindow(window_);
  const int command = TrackPopupMenu(
      menu, TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON, cursor.x, cursor.y,
      0, window_, nullptr);
  DestroyMenu(menu);
  PostMessageW(window_, WM_NULL, 0, 0);

  switch (command) {
    case kMenuOpen:
      ShowWindow();
      SendAction("openWindow");
      break;
    case kMenuPause:
      SendAction(recording_ ? "pause" : "resume");
      break;
    case kMenuProxy:
      SendAction("toggleProxy");
      break;
    case kMenuLaunchAtLogin:
      SetLaunchAtLogin(!LaunchAtLoginEnabled());
      PushState();
      break;
    case kMenuCloseToTray:
      close_to_tray_ = !close_to_tray_;
      WriteDword(HKEY_CURRENT_USER, kPrefsKey, kCloseToTrayValue,
                 close_to_tray_ ? 1 : 0);
      PushState();
      break;
    case kMenuQuit:
      RequestQuit();
      break;
    default:
      break;
  }
}

bool ShellBridge::HandleWindowMessage(HWND hwnd,
                                      UINT message,
                                      WPARAM wparam,
                                      LPARAM lparam) {
  if (taskbar_created_message_ != 0 && message == taskbar_created_message_) {
    // Explorer restarted: the old tray icon is gone, add it again.
    tray_installed_ = false;
    InstallTrayIcon();
    UpdateTrayTip();
    return true;
  }
  if (message == kTrayCallbackMessage) {
    switch (LOWORD(lparam)) {
      case WM_LBUTTONUP:
      case WM_LBUTTONDBLCLK:
        ShowWindow();
        SendAction("openWindow");
        return true;
      case WM_RBUTTONUP:
      case WM_CONTEXTMENU:
        ShowTrayMenu();
        return true;
      default:
        return false;
    }
  }
  if (message == WM_TIMER && wparam == kQuitTimerId) {
    QuitNow();
    return true;
  }
  (void)hwnd;
  return false;
}

void ShellBridge::HideWindow() {
  if (window_ != nullptr) {
    ::ShowWindow(window_, SW_HIDE);
  }
}

void ShellBridge::ShowWindow() {
  if (window_ == nullptr) return;
  if (IsIconic(window_)) {
    ::ShowWindow(window_, SW_RESTORE);
  } else {
    ::ShowWindow(window_, SW_SHOW);
  }
  ::SetForegroundWindow(window_);
}

void ShellBridge::RequestQuit() {
  if (window_ == nullptr || quit_pending_) return;
  quit_pending_ = true;
  SendAction("quit");
  // Safety net if the Flutter side is unresponsive: quit after 3 s.
  SetTimer(window_, kQuitTimerId, 3000, nullptr);
}

void ShellBridge::QuitNow() {
  if (window_ == nullptr) return;
  quit_pending_ = true;
  KillTimer(window_, kQuitTimerId);
  // Remove the notification-area icon before dropping the HWND; Windows
  // otherwise leaves a ghost icon until the user hovers over it.
  RemoveTrayIcon();
  HWND target = window_;
  window_ = nullptr;
  DestroyWindow(target);
}

void ShellBridge::ApplyAppearance(const std::string& appearance) {
  if (window_ == nullptr) return;
  BOOL dark = FALSE;
  if (appearance == "dark") {
    dark = TRUE;
  } else if (appearance == "light") {
    dark = FALSE;
  } else {
    const DWORD apps_use_light = ReadDword(
        HKEY_CURRENT_USER, kPersonalizeKey, kAppsUseLightThemeValue, 1);
    dark = apps_use_light == 0 ? TRUE : FALSE;
  }
  constexpr DWORD kDwmwaUseImmersiveDarkMode = 20;
  constexpr DWORD kDwmwaUseImmersiveDarkModeBefore20H1 = 19;
  HRESULT hr = DwmSetWindowAttribute(
      window_, kDwmwaUseImmersiveDarkMode, &dark, sizeof(dark));
  if (FAILED(hr)) {
    DwmSetWindowAttribute(window_, kDwmwaUseImmersiveDarkModeBefore20H1, &dark,
                          sizeof(dark));
  }
  SetWindowPos(window_, nullptr, 0, 0, 0, 0,
               SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE |
                   SWP_FRAMECHANGED);
}

bool ShellBridge::LaunchAtLoginEnabled() const {
  HKEY key = nullptr;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunKey, 0, KEY_QUERY_VALUE, &key) !=
      ERROR_SUCCESS) {
    return false;
  }
  wchar_t buffer[2048];
  DWORD size = static_cast<DWORD>(sizeof(buffer));
  DWORD type = 0;
  const LONG result = RegQueryValueExW(
      key, kRunValueName, nullptr, &type, reinterpret_cast<LPBYTE>(buffer),
      &size);
  RegCloseKey(key);
  return result == ERROR_SUCCESS && (type == REG_SZ || type == REG_EXPAND_SZ) &&
         size > static_cast<DWORD>(sizeof(wchar_t));
}

bool ShellBridge::SetLaunchAtLogin(bool enabled) {
  if (!enabled) {
    HKEY key = nullptr;
    const LONG open_result = RegOpenKeyExW(HKEY_CURRENT_USER, kRunKey, 0,
                                           KEY_SET_VALUE, &key);
    if (open_result == ERROR_FILE_NOT_FOUND) return true;
    if (open_result != ERROR_SUCCESS) return false;
    const LONG delete_result = RegDeleteValueW(key, kRunValueName);
    RegCloseKey(key);
    return delete_result == ERROR_SUCCESS || delete_result == ERROR_FILE_NOT_FOUND;
  }

  wchar_t executable[MAX_PATH * 4];
  const DWORD capacity = static_cast<DWORD>(ARRAYSIZE(executable));
  const DWORD length = GetModuleFileNameW(nullptr, executable, capacity);
  if (length == 0 || length >= capacity) return false;
  std::wstring command = L"\"";
  command.append(executable, length);
  command += L"\"";

  HKEY key = nullptr;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, kRunKey, 0, nullptr, 0, KEY_SET_VALUE,
                      nullptr, &key, nullptr) != ERROR_SUCCESS) {
    return false;
  }
  const LONG result = RegSetValueExW(
      key, kRunValueName, 0, REG_SZ,
      reinterpret_cast<const BYTE*>(command.c_str()),
      static_cast<DWORD>((command.size() + 1) * sizeof(wchar_t)));
  RegCloseKey(key);
  return result == ERROR_SUCCESS;
}

std::string ShellBridge::ReadSecret(const std::string& account) const {
  if (account.empty()) return std::string();
  const std::wstring target = CredentialTarget(account);
  PCREDENTIALW credential = nullptr;
  if (!CredReadW(target.c_str(), CRED_TYPE_GENERIC, 0, &credential) ||
      credential == nullptr) {
    return std::string();
  }
  std::string value;
  if (credential->CredentialBlob != nullptr &&
      credential->CredentialBlobSize > 0) {
    value.assign(
        reinterpret_cast<const char*>(credential->CredentialBlob),
        static_cast<size_t>(credential->CredentialBlobSize));
  }
  CredFree(credential);
  return value;
}

bool ShellBridge::WriteSecret(const std::string& account,
                              const std::string& value) {
  if (account.empty() || value.size() > CRED_MAX_CREDENTIAL_BLOB_SIZE) {
    return false;
  }
  const std::wstring target = CredentialTarget(account);
  const std::wstring user = L"HTK";
  CREDENTIALW credential{};
  credential.Type = CRED_TYPE_GENERIC;
  credential.TargetName = const_cast<wchar_t*>(target.c_str());
  credential.CredentialBlobSize = static_cast<DWORD>(value.size());
  credential.CredentialBlob = reinterpret_cast<LPBYTE>(
      const_cast<char*>(value.data()));
  credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
  credential.UserName = const_cast<wchar_t*>(user.c_str());
  return CredWriteW(&credential, 0) != FALSE;
}

bool ShellBridge::DeleteSecret(const std::string& account) {
  if (account.empty()) return false;
  const std::wstring target = CredentialTarget(account);
  if (CredDeleteW(target.c_str(), CRED_TYPE_GENERIC, 0)) return true;
  return GetLastError() == ERROR_NOT_FOUND;
}
