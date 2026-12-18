#include "file_bridge.h"

#include <commdlg.h>
#include <flutter/standard_method_codec.h>
#include <ole2.h>
#include <shellapi.h>

#include <cstdint>
#include <functional>
#include <utility>

namespace {

constexpr char kChannelName[] = "htk/files";

using EncodableList = flutter::EncodableList;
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

std::string StringArg(const flutter::MethodCall<EncodableValue>& call,
                      const char* key) {
  const EncodableMap* map = std::get_if<EncodableMap>(call.arguments());
  if (map == nullptr) return std::string();
  const auto found = map->find(EncodableValue(key));
  if (found == map->end()) return std::string();
  const std::string* value = std::get_if<std::string>(&found->second);
  return value == nullptr ? std::string() : *value;
}

std::vector<std::string> StringListArg(
    const flutter::MethodCall<EncodableValue>& call,
    const char* key) {
  std::vector<std::string> values;
  const EncodableMap* map = std::get_if<EncodableMap>(call.arguments());
  if (map == nullptr) return values;
  const auto found = map->find(EncodableValue(key));
  if (found == map->end()) return values;
  const EncodableList* list = std::get_if<EncodableList>(&found->second);
  if (list == nullptr) return values;
  for (const auto& item : *list) {
    const std::string* value = std::get_if<std::string>(&item);
    if (value != nullptr && !value->empty()) values.push_back(*value);
  }
  return values;
}

std::vector<std::string> ExtractDropPaths(HDROP drop) {
  std::vector<std::string> paths;
  if (drop == nullptr) return paths;
  const UINT count = DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
  for (UINT index = 0; index < count; ++index) {
    const UINT length = DragQueryFileW(drop, index, nullptr, 0);
    if (length == 0) continue;
    std::wstring path(static_cast<size_t>(length) + 1, L'\0');
    const UINT copied = DragQueryFileW(drop, index, path.data(), length + 1);
    if (copied == 0) continue;
    path.resize(copied);
    const std::string utf8 = WideToUtf8(path.c_str());
    if (!utf8.empty()) paths.push_back(utf8);
  }
  return paths;
}

}  // namespace

// OLE drop target registered on the Flutter view and top-level windows.
class HtkFileDropTarget final : public IDropTarget {
 public:
  HtkFileDropTarget(std::function<void(bool)> on_drag_active,
                 std::function<void(std::vector<std::string>)> on_drop)
      : on_drag_active_(std::move(on_drag_active)),
        on_drop_(std::move(on_drop)) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid,
                                           void** object) override {
    if (object == nullptr) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IDropTarget) {
      *object = static_cast<IDropTarget*>(this);
      AddRef();
      return S_OK;
    }
    *object = nullptr;
    return E_NOINTERFACE;
  }

  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(InterlockedIncrement(&references_));
  }

  ULONG STDMETHODCALLTYPE Release() override {
    const LONG count = InterlockedDecrement(&references_);
    if (count == 0) delete this;
    return static_cast<ULONG>(count);
  }

  HRESULT STDMETHODCALLTYPE DragEnter(IDataObject* data_object,
                                      DWORD /*key_state*/,
                                      POINTL /*point*/,
                                      DWORD* effect) override {
    const bool accepted = HasFiles(data_object);
    SetDragActive(accepted);
    if (effect != nullptr) *effect = accepted ? DROPEFFECT_COPY : DROPEFFECT_NONE;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE DragOver(DWORD /*key_state*/,
                                     POINTL /*point*/,
                                     DWORD* effect) override {
    if (effect != nullptr) {
      *effect = drag_active_ ? DROPEFFECT_COPY : DROPEFFECT_NONE;
    }
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE DragLeave() override {
    SetDragActive(false);
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE Drop(IDataObject* data_object,
                                 DWORD /*key_state*/,
                                 POINTL /*point*/,
                                 DWORD* effect) override {
    SetDragActive(false);
    std::vector<std::string> paths;
    if (data_object != nullptr) {
      FORMATETC format = {CF_HDROP, nullptr, DVASPECT_CONTENT, -1,
                          TYMED_HGLOBAL};
      STGMEDIUM medium = {};
      if (SUCCEEDED(data_object->GetData(&format, &medium))) {
        HDROP drop = static_cast<HDROP>(GlobalLock(medium.hGlobal));
        if (drop != nullptr) {
          paths = ExtractDropPaths(drop);
          GlobalUnlock(medium.hGlobal);
        }
        ReleaseStgMedium(&medium);
      }
    }
    if (!paths.empty() && on_drop_) on_drop_(std::move(paths));
    if (effect != nullptr) {
      *effect = paths.empty() ? DROPEFFECT_NONE : DROPEFFECT_COPY;
    }
    return S_OK;
  }

 private:
  ~HtkFileDropTarget() = default;

  static bool HasFiles(IDataObject* data_object) {
    if (data_object == nullptr) return false;
    FORMATETC format = {CF_HDROP, nullptr, DVASPECT_CONTENT, -1,
                        TYMED_HGLOBAL};
    return data_object->QueryGetData(&format) == S_OK;
  }

  void SetDragActive(bool active) {
    if (drag_active_ == active) return;
    drag_active_ = active;
    if (on_drag_active_) on_drag_active_(active);
  }

  LONG references_ = 1;
  bool drag_active_ = false;
  std::function<void(bool)> on_drag_active_;
  std::function<void(std::vector<std::string>)> on_drop_;
};

FileBridge::FileBridge(HWND owner_window,
                       HWND drop_window,
                       flutter::BinaryMessenger* messenger)
    : owner_window_(owner_window),
      drop_window_(drop_window),
      channel_(std::make_unique<
               flutter::MethodChannel<EncodableValue>>(
          messenger,
          kChannelName,
          &flutter::StandardMethodCodec::GetInstance())) {}

FileBridge::~FileBridge() {
  Shutdown();
}

void FileBridge::Initialize() {
  channel_->SetMethodCallHandler(
      [this](const flutter::MethodCall<EncodableValue>& call,
             std::unique_ptr<flutter::MethodResult<EncodableValue>> result) {
        HandleMethodCall(call, std::move(result));
      });
  drop_target_ = new HtkFileDropTarget(
      [this](bool active) { SendDragActive(active); },
      [this](std::vector<std::string> paths) {
        SendDroppedFiles(paths);
      });
  RegisterDropWindow(drop_window_);
  RegisterDropWindow(owner_window_);
  if (drop_windows_.empty()) {
    // OLE registration failed; fall back to the older WM_DROPFILES path.
    if (owner_window_ != nullptr) {
      DragAcceptFiles(owner_window_, TRUE);
      drop_accept_files_ = true;
    }
  }
}

void FileBridge::RegisterDropWindow(HWND hwnd) {
  if (hwnd == nullptr) return;
  for (HWND existing : drop_windows_) {
    if (existing == hwnd) return;
  }
  if (SUCCEEDED(RegisterDragDrop(hwnd, drop_target_))) {
    drop_windows_.push_back(hwnd);
  }
}

void FileBridge::Shutdown() {
  for (HWND hwnd : drop_windows_) {
    RevokeDragDrop(hwnd);
  }
  drop_windows_.clear();
  if (drop_accept_files_ && owner_window_ != nullptr) {
    DragAcceptFiles(owner_window_, FALSE);
    drop_accept_files_ = false;
  }
  if (drop_target_ != nullptr) {
    drop_target_->Release();
    drop_target_ = nullptr;
  }
  if (channel_) {
    channel_->SetMethodCallHandler(nullptr);
    channel_.reset();
  }
}

bool FileBridge::HandleWindowMessage(HWND /*hwnd*/,
                                     UINT message,
                                     WPARAM wparam,
                                     LPARAM /*lparam*/) {
  if (message != WM_DROPFILES) return false;
  HDROP drop = reinterpret_cast<HDROP>(wparam);
  std::vector<std::string> paths = ExtractDropPaths(drop);
  DragFinish(drop);
  SendDragActive(false);
  SendDroppedFiles(paths);
  return true;
}

void FileBridge::HandleMethodCall(
    const flutter::MethodCall<EncodableValue>& call,
    std::unique_ptr<flutter::MethodResult<EncodableValue>> result) {
  const std::string& method = call.method_name();
  if (method == "pickFile") {
    PickFile(call, std::move(result));
  } else {
    result->NotImplemented();
  }
}

void FileBridge::PickFile(
    const flutter::MethodCall<EncodableValue>& call,
    std::unique_ptr<flutter::MethodResult<EncodableValue>> result) {
  std::wstring title = Utf8ToWide(StringArg(call, "title"));
  if (title.empty()) title = L"Select file";
  const std::vector<std::string> extensions = StringListArg(call, "extensions");
  std::wstring patterns;
  for (const std::string& raw_extension : extensions) {
    std::string extension = raw_extension;
    while (!extension.empty() && extension.front() == '.') {
      extension.erase(extension.begin());
    }
    if (extension.empty()) continue;
    if (!patterns.empty()) patterns += L";";
    patterns += L"*.";
    patterns += Utf8ToWide(extension);
  }
  std::wstring filter;
  if (!patterns.empty()) {
    filter += L"Supported files (";
    filter += patterns;
    filter += L")";
    filter.push_back(L'\0');
    filter += patterns;
    filter.push_back(L'\0');
  }
  filter += L"All files (*.*)";
  filter.push_back(L'\0');
  filter += L"*.*";
  filter.push_back(L'\0');
  filter.push_back(L'\0');

  std::vector<wchar_t> selected(32768, L'\0');
  OPENFILENAMEW dialog = {};
  dialog.lStructSize = sizeof(dialog);
  dialog.hwndOwner = owner_window_;
  dialog.lpstrFilter = filter.c_str();
  dialog.nFilterIndex = 1;
  dialog.lpstrFile = selected.data();
  dialog.nMaxFile = static_cast<DWORD>(selected.size());
  dialog.lpstrTitle = title.c_str();
  dialog.Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST |
                 OFN_NOCHANGEDIR | OFN_HIDEREADONLY;
  if (GetOpenFileNameW(&dialog)) {
    result->Success(EncodableValue(WideToUtf8(selected.data())));
  } else {
    result->Success(EncodableValue());
  }
}

void FileBridge::SendDragActive(bool active) {
  if (!channel_) return;
  channel_->InvokeMethod(
      "fileDragActive", std::make_unique<EncodableValue>(active));
}

void FileBridge::SendDroppedFiles(const std::vector<std::string>& paths) {
  if (!channel_ || paths.empty()) return;
  EncodableList list;
  for (const std::string& path : paths) {
    list.push_back(EncodableValue(path));
  }
  channel_->InvokeMethod(
      "fileDropped",
      std::make_unique<EncodableValue>(EncodableValue(list)));
}
