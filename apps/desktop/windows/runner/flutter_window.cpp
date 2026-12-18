#include "flutter_window.h"

#include <flutter_windows.h>

#include <optional>

#include "flutter/generated_plugin_registrant.h"

FlutterWindow::FlutterWindow(const flutter::DartProject& project)
    : project_(project) {}

FlutterWindow::~FlutterWindow() {}

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) {
    return false;
  }

  RECT frame = GetClientArea();

  // The size here must match the window dimensions to avoid unnecessary surface
  // creation / destruction in the startup path.
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(
      frame.right - frame.left, frame.bottom - frame.top, project_);
  // Ensure that basic setup of the controller was successful.
  if (!flutter_controller_->engine() || !flutter_controller_->view()) {
    return false;
  }
  RegisterPlugins(flutter_controller_->engine());
  HWND view_window = flutter_controller_->view()->GetNativeWindow();
  SetChildContent(view_window);

  // Center the window on the active monitor's work area.
  HWND window = GetHandle();
  if (window != nullptr) {
    RECT work_area{};
    if (SystemParametersInfoW(SPI_GETWORKAREA, 0, &work_area, 0)) {
      RECT bounds{};
      GetWindowRect(window, &bounds);
      const int width = bounds.right - bounds.left;
      const int height = bounds.bottom - bounds.top;
      const int x = work_area.left +
                    ((work_area.right - work_area.left) - width) / 2;
      const int y = work_area.top +
                    ((work_area.bottom - work_area.top) - height) / 2;
      SetWindowPos(window, nullptr, x, y, 0, 0,
                   SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    }
  }

  // The native shell is installed after plugins so the engine messenger is
  // ready. It owns the tray icon and the Windows half of `htk/shell`.
  shell_bridge_ = std::make_unique<ShellBridge>(
      window, flutter_controller_->engine()->messenger());
  shell_bridge_->Initialize();

  file_bridge_ = std::make_unique<FileBridge>(
      window, view_window, flutter_controller_->engine()->messenger());
  file_bridge_->Initialize();

  flutter_controller_->engine()->SetNextFrameCallback([&]() {
    this->Show();
  });

  // Flutter can complete the first frame before the "show window" callback is
  // registered. The following call ensures a frame is pending to ensure the
  // window is shown. It is a no-op if the first frame hasn't completed yet.
  flutter_controller_->ForceRedraw();

  return true;
}

void FlutterWindow::OnDestroy() {
  if (file_bridge_) {
    file_bridge_->Shutdown();
    file_bridge_.reset();
  }
  if (shell_bridge_) {
    shell_bridge_->Shutdown();
    shell_bridge_.reset();
  }
  if (flutter_controller_) {
    flutter_controller_ = nullptr;
  }

  Win32Window::OnDestroy();
}

LRESULT
FlutterWindow::MessageHandler(HWND hwnd, UINT const message,
                              WPARAM const wparam,
                              LPARAM const lparam) noexcept {
  if (message == WM_CLOSE && shell_bridge_) {
    if (shell_bridge_->ShouldHideOnClose()) {
      shell_bridge_->HideWindow();
    } else {
      // Let Dart disable a proxy it enabled and stop a daemon it started;
      // the bridge force-quits if the Flutter side does not answer.
      shell_bridge_->RequestQuit();
    }
    return 0;
  }

  if (message == WM_GETMINMAXINFO) {
    auto* info = reinterpret_cast<MINMAXINFO*>(lparam);
    const UINT dpi = FlutterDesktopGetDpiForMonitor(
        MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST));
    info->ptMinTrackSize.x =
        MulDiv(960, static_cast<int>(dpi), 96);
    info->ptMinTrackSize.y =
        MulDiv(600, static_cast<int>(dpi), 96);
    return 0;
  }

  if (file_bridge_ &&
      file_bridge_->HandleWindowMessage(hwnd, message, wparam, lparam)) {
    return 0;
  }

  if (shell_bridge_ &&
      shell_bridge_->HandleWindowMessage(hwnd, message, wparam, lparam)) {
    return 0;
  }

  // Give Flutter, including plugins, an opportunity to handle window messages.
  if (flutter_controller_) {
    std::optional<LRESULT> result =
        flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam,
                                                      lparam);
    if (result) {
      return *result;
    }
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
  }

  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}
