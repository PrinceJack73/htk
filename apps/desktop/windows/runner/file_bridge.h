#ifndef RUNNER_FILE_BRIDGE_H_
#define RUNNER_FILE_BRIDGE_H_

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <flutter/binary_messenger.h>
#include <flutter/encodable_value.h>
#include <flutter/method_call.h>
#include <flutter/method_channel.h>
#include <flutter/method_result.h>

#include <memory>
#include <string>
#include <vector>

class HtkFileDropTarget;

// Windows half of the `htk/files` method channel: native open-file dialog and
// OLE drag-and-drop of files onto the Flutter view.
class FileBridge {
 public:
  FileBridge(HWND owner_window,
             HWND drop_window,
             flutter::BinaryMessenger* messenger);
  ~FileBridge();

  FileBridge(const FileBridge&) = delete;
  FileBridge& operator=(const FileBridge&) = delete;

  void Initialize();
  void Shutdown();

  // Handles WM_DROPFILES when the shell falls back to DragAcceptFiles.
  bool HandleWindowMessage(HWND hwnd,
                           UINT message,
                           WPARAM wparam,
                           LPARAM lparam);

 private:
  using EncodableValue = flutter::EncodableValue;

  void HandleMethodCall(
      const flutter::MethodCall<EncodableValue>& call,
      std::unique_ptr<flutter::MethodResult<EncodableValue>> result);
  void PickFile(
      const flutter::MethodCall<EncodableValue>& call,
      std::unique_ptr<flutter::MethodResult<EncodableValue>> result);
  void SendDragActive(bool active);
  void SendDroppedFiles(const std::vector<std::string>& paths);

  void RegisterDropWindow(HWND hwnd);

  HWND owner_window_ = nullptr;
  HWND drop_window_ = nullptr;
  std::unique_ptr<flutter::MethodChannel<EncodableValue>> channel_;
  HtkFileDropTarget* drop_target_ = nullptr;
  std::vector<HWND> drop_windows_;
  bool drop_accept_files_ = false;
};

#endif  // RUNNER_FILE_BRIDGE_H_
