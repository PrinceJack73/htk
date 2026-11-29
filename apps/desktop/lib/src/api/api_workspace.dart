/// State shared by the API page and the rest of the shell.
///
/// Keeping collections, drafts, the last response and history here means a
/// rail switch does not throw away a half-written request, and a captured
/// exchange can be handed to the page without a second navigator.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../daemon/htk_client.dart';
import '../proto/htk.pb.dart' hide ApiHistoryEntry;
import 'api_history.dart';
import 'api_models.dart';
import 'postman.dart';

class ApiWorkspaceController extends ChangeNotifier {
  ApiWorkspaceController({this.downloadDirectory});

  CaptureClient? _client;
  bool _connected = false;
  bool _loaded = false;
  bool _disposed = false;

  /// Where Postman exports are written; tests inject a temp directory.
  final String? downloadDirectory;

  List<ApiCollection> collections = const [];
  bool loadingCollections = false;
  String? collectionsError;

  String? selectedCollectionId;
  String? selectedRequestId;
  String? selectedFolderId;

  final Map<String, ApiRequest> _drafts = {};

  /// Saved document JSON per collection id, used for the unsaved indicator.
  final Map<String, String> _savedJson = {};

  ApiResponseView? response;
  bool sending = false;
  String? sendError;

  List<ApiHistoryEntry> history = const [];
  int historyTotal = 0;
  bool historyLoading = false;
  String? historyError;

  /// Last import warnings, shown by the page until the next import.
  List<String> importWarnings = const [];

  CaptureClient? get client => _client;
  bool get connected => _connected && _client != null;

  ApiCollection? get selectedCollection {
    final id = selectedCollectionId;
    if (id == null) return null;
    for (final collection in collections) {
      if (collection.id == id) return collection;
    }
    return null;
  }

  ApiRequest? get selectedStoredRequest {
    final collection = selectedCollection;
    final id = selectedRequestId;
    if (collection == null || id == null) return null;
    return collection.findRequest(id);
  }

  /// The editable draft for the selected request; null when nothing is open.
  ApiRequest? get selectedDraft {
    final id = selectedRequestId;
    if (id == null) return null;
    final existing = _drafts[id];
    if (existing != null) return existing;
    final stored = selectedStoredRequest;
    if (stored == null) return null;
    final draft = stored.copy();
    _drafts[id] = draft;
    return draft;
  }

  ApiItem? get selectedNode {
    final collection = selectedCollection;
    final folder = selectedFolderId;
    if (collection == null || folder == null) return null;
    return collection.findItem(folder);
  }

  void setClient(CaptureClient? client, {required bool connected}) {
    if (identical(client, _client) && connected == _connected) return;
    _client = client;
    _connected = connected;
    if (!connected) _loaded = false;
  }

  Future<void> ensureLoaded() async {
    if (_loaded || !connected) return;
    await Future.wait([loadCollections(), loadHistory()]);
  }

  // -------------------------------------------------------------------------
  // Collections
  // -------------------------------------------------------------------------

  Future<void> loadCollections({bool force = false}) async {
    if (loadingCollections) return;
    final client = _client;
    if (client == null || !_connected) {
      _loaded = false;
      _notify();
      return;
    }
    if (_loaded && !force) return;
    loadingCollections = true;
    collectionsError = null;
    _notify();
    try {
      final documents = await client.listApiCollections();
      final next = <ApiCollection>[];
      for (final document in documents) {
        final warnings = <String>[];
        final collection = ApiCollection.fromJsonString(
          document.document,
          warnings: warnings,
        );
        if (document.id.isNotEmpty) collection.id = document.id;
        if (document.name.isNotEmpty) collection.name = document.name;
        collection.updatedAtUnixMs = document.updatedAtUnixMs.toInt();
        next.add(collection);
        _savedJson[collection.id] = collection.toJsonString();
      }
      // Keep local-only drafts (a captured request, an offline creation or a
      // just-imported collection that has not reached the daemon yet) while
      // replacing the daemon-backed tree.
      final remoteIds = {for (final collection in next) collection.id};
      for (final local in collections) {
        if (remoteIds.contains(local.id)) continue;
        if (_savedJson.containsKey(local.id)) continue;
        next.add(local);
      }
      collections = next;
      _loaded = true;
      _reconcileSelection();
    } catch (error) {
      collectionsError = _describe(error);
    } finally {
      loadingCollections = false;
      _notify();
    }
  }

  void _reconcileSelection() {
    if (collections.isEmpty) {
      selectedCollectionId = null;
      selectedRequestId = null;
      selectedFolderId = null;
      return;
    }
    if (!collections.any(
      (collection) => collection.id == selectedCollectionId,
    )) {
      selectedCollectionId = collections.first.id;
      selectedRequestId = null;
      selectedFolderId = null;
      return;
    }
    final collection = selectedCollection;
    if (collection == null) return;
    if (selectedRequestId != null &&
        collection.findRequest(selectedRequestId!) == null) {
      selectedRequestId = null;
    }
    if (selectedFolderId != null &&
        collection.findItem(selectedFolderId!)?.isFolder != true) {
      selectedFolderId = null;
    }
  }

  void selectCollection(ApiCollection collection) {
    selectedCollectionId = collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    _notify();
  }

  void selectFolder(ApiFolder folder) {
    selectedCollectionId = selectedCollection?.id ?? selectedCollectionId;
    selectedFolderId = folder.id;
    selectedRequestId = null;
    _notify();
  }

  void selectRequest(ApiRequest request) {
    final collection = selectedCollection;
    selectedCollectionId = collection?.id ?? selectedCollectionId;
    selectedRequestId = request.id;
    selectedFolderId = collection?.parentFolder(request.id)?.id;
    _notify();
  }

  Future<ApiCollection> createCollection(String name) async {
    final collection = ApiCollection(
      name: name.trim().isEmpty ? 'New collection' : name.trim(),
    );
    collections = [...collections, collection];
    _savedJson.remove(collection.id);
    selectedCollectionId = collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    _notify();
    await saveCollection(collection);
    return collection;
  }

  Future<bool> saveCollection(ApiCollection collection) async {
    final client = _client;
    if (client == null || !_connected) {
      _notify();
      return false;
    }
    collectionsError = null;
    try {
      final saved = await client.saveApiCollection(
        ApiCollectionDocument(
          id: collection.id,
          name: collection.name,
          document: collection.toJsonString(),
        ),
      );
      if (saved.id.isNotEmpty && saved.id != collection.id) {
        final previous = collection.id;
        collection.id = saved.id;
        _savedJson.remove(previous);
        if (selectedCollectionId == previous) selectedCollectionId = saved.id;
      }
      if (saved.name.isNotEmpty) collection.name = saved.name;
      collection.updatedAtUnixMs = saved.updatedAtUnixMs.toInt();
      _savedJson[collection.id] = collection.toJsonString();
      _replaceCollection(collection);
      _notify();
      return true;
    } catch (error) {
      collectionsError = _describe(error);
      _notify();
      return false;
    }
  }

  void _replaceCollection(ApiCollection collection) {
    final index = collections.indexWhere((item) => item.id == collection.id);
    if (index < 0) {
      collections = [...collections, collection];
    } else {
      final next = [...collections];
      next[index] = collection;
      collections = next;
    }
  }

  Future<void> renameCollection(ApiCollection collection, String name) async {
    final trimmed = name.trim();
    if (trimmed.isEmpty) return;
    collection.name = trimmed;
    _notify();
    await saveCollection(collection);
  }

  Future<void> deleteCollection(ApiCollection collection) async {
    final client = _client;
    if (client != null && _connected) {
      try {
        await client.deleteApiCollection(collection.id);
      } catch (error) {
        collectionsError = _describe(error);
        _notify();
        return;
      }
    }
    collections = collections
        .where((item) => item.id != collection.id)
        .toList();
    _savedJson.remove(collection.id);
    for (final request in collection.requests) {
      _drafts.remove(request.id);
    }
    _reconcileSelection();
    _notify();
  }

  Future<ApiRequest> addRequest({String? name}) async {
    final collection = selectedCollection;
    if (collection == null) {
      final created = await createCollection('New collection');
      return addRequestTo(created, name: name, folderId: null);
    }
    return addRequestTo(collection, name: name, folderId: selectedFolderId);
  }

  Future<ApiRequest> addRequestTo(
    ApiCollection collection, {
    String? name,
    String? folderId,
  }) async {
    final request = ApiRequest(name: name ?? 'New request');
    collection.addItem(request, folderId: folderId);
    _drafts[request.id] = request.copy();
    selectedCollectionId = collection.id;
    selectedRequestId = request.id;
    selectedFolderId = folderId;
    _notify();
    await saveCollection(collection);
    return request;
  }

  Future<ApiFolder> addFolder({String? name}) async {
    final collection = selectedCollection;
    if (collection == null) {
      final created = await createCollection('New collection');
      return addFolderTo(created, name: name);
    }
    return addFolderTo(collection, name: name, folderId: selectedFolderId);
  }

  Future<ApiFolder> addFolderTo(
    ApiCollection collection, {
    String? name,
    String? folderId,
  }) async {
    final folder = ApiFolder(name: name ?? 'New folder');
    collection.addItem(folder, folderId: folderId);
    selectedCollectionId = collection.id;
    selectedFolderId = folder.id;
    selectedRequestId = null;
    _notify();
    await saveCollection(collection);
    return folder;
  }

  Future<void> renameItem(ApiItem item, String name) async {
    final collection = selectedCollection;
    final trimmed = name.trim();
    if (collection == null || trimmed.isEmpty) return;
    if (item is ApiRequest) {
      item.name = trimmed;
      final draft = _drafts[item.id];
      if (draft != null) draft.name = trimmed;
    } else if (item is ApiFolder) {
      item.name = trimmed;
    }
    _notify();
    await saveCollection(collection);
  }

  Future<void> deleteItem(ApiItem item) async {
    final collection = selectedCollection;
    if (collection == null) return;
    collection.removeItem(item.id);
    _drafts.remove(item.id);
    if (selectedRequestId == item.id) selectedRequestId = null;
    if (selectedFolderId == item.id) selectedFolderId = null;
    _notify();
    await saveCollection(collection);
  }

  ApiRequest draftFor(ApiRequest request) {
    final existing = _drafts[request.id];
    if (existing != null) return existing;
    final draft = request.copy();
    _drafts[request.id] = draft;
    return draft;
  }

  void updateDraft(ApiRequest draft) {
    _drafts[draft.id] = draft;
    _notify();
  }

  bool isRequestDirty(ApiRequest draft) {
    final collection = selectedCollection;
    final stored = collection?.findRequest(draft.id);
    if (stored == null) return true;
    return jsonEncode(stored.toJson()) != jsonEncode(draft.toJson());
  }

  bool isCollectionDirty(ApiCollection collection) =>
      _savedJson[collection.id] != collection.toJsonString();

  Future<bool> saveRequest(ApiRequest draft) async {
    final collection = selectedCollection;
    if (collection == null) return false;
    final parent = collection.parentFolder(draft.id);
    collection.upsertRequest(
      draft.copy(),
      folderId: parent?.id ?? selectedFolderId,
    );
    _drafts[draft.id] = draft.copy();
    _notify();
    return saveCollection(collection);
  }

  // -------------------------------------------------------------------------
  // Captured requests and history reopen
  // -------------------------------------------------------------------------

  Future<ApiRequest> openDraft(
    ApiRequest request, {
    String collectionName = 'Captured requests',
  }) async {
    ApiCollection? collection = selectedCollection;
    if (collection == null) {
      if (collections.isNotEmpty) {
        collection = collections.first;
      } else {
        collection = ApiCollection(name: collectionName);
        collections = [...collections, collection];
      }
      selectedCollectionId = collection.id;
    }
    final draft = request.copy();
    collection.addItem(draft);
    _drafts[draft.id] = draft.copy();
    selectedRequestId = draft.id;
    selectedFolderId = null;
    _notify();
    return draft;
  }

  bool reopenHistory(ApiHistoryEntry entry) {
    final request = entry.toRequest();
    if (request == null) {
      historyError = 'This history entry has an unreadable request document.';
      _notify();
      return false;
    }
    request.name = entry.label.isEmpty ? 'History request' : entry.label;
    unawaited(openDraft(request, collectionName: 'History'));
    return true;
  }

  // -------------------------------------------------------------------------
  // Send
  // -------------------------------------------------------------------------

  Future<void> send(ApiRequest draft, ApiCollection collection) async {
    final client = _client;
    if (client == null || !_connected) {
      sendError = 'Connect to the daemon to send requests.';
      _notify();
      return;
    }
    sending = true;
    sendError = null;
    response = null;
    _notify();
    try {
      final document = jsonEncode(draft.toSendJson(collection: collection));
      final result = await client.sendApiRequest(document);
      response = ApiResponseView.fromProto(result);
    } catch (error) {
      sendError = _describe(error);
    } finally {
      sending = false;
      _notify();
    }
    if (response != null) {
      await loadHistory();
    }
  }

  // -------------------------------------------------------------------------
  // History
  // -------------------------------------------------------------------------

  Future<void> loadHistory({bool append = false, int limit = 50}) async {
    final client = _client;
    if (client == null || !_connected) {
      history = const [];
      historyTotal = 0;
      _notify();
      return;
    }
    if (historyLoading) return;
    historyLoading = true;
    historyError = null;
    _notify();
    try {
      final offset = append ? history.length : 0;
      final result = await client.listApiHistory(offset: offset, limit: limit);
      final page = ApiHistoryPage.fromProto(
        result,
        offset: offset,
        limit: limit,
      );
      if (append) {
        final seen = {for (final entry in history) entry.id};
        history = [
          ...history,
          for (final entry in page.entries)
            if (seen.add(entry.id)) entry,
        ];
      } else {
        history = page.entries;
      }
      historyTotal = page.total;
    } catch (error) {
      historyError = _describe(error);
    } finally {
      historyLoading = false;
      _notify();
    }
  }

  Future<void> clearHistory() async {
    final client = _client;
    if (client == null || !_connected) {
      historyError = 'Connect to the daemon to clear history.';
      _notify();
      return;
    }
    try {
      await client.clearApiHistory();
      history = const [];
      historyTotal = 0;
      historyError = null;
    } catch (error) {
      historyError = _describe(error);
    }
    _notify();
  }

  // -------------------------------------------------------------------------
  // Postman
  // -------------------------------------------------------------------------

  Future<List<String>> importPostman(String source, {String? name}) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste a Postman collection or a path.');
    }
    final document = trimmed.startsWith('{') || trimmed.startsWith('[')
        ? trimmed
        : File(trimmed).readAsStringSync();
    final result = importPostmanCollection(
      document,
      fallbackName: name?.trim().isNotEmpty == true
          ? name!.trim()
          : 'Imported collection',
    );
    if (name?.trim().isNotEmpty == true) result.collection.name = name!.trim();
    collections = [...collections, result.collection];
    _savedJson.remove(result.collection.id);
    selectedCollectionId = result.collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    importWarnings = result.warnings;
    _notify();
    if (connected) {
      await saveCollection(result.collection);
    } else {
      importWarnings = [
        ...result.warnings,
        'Offline: the imported collection is local until the daemon reconnects.',
      ];
    }
    return importWarnings;
  }

  Future<String> exportPostman(ApiCollection collection) async {
    final directory = downloadDirectory ?? _defaultDownloadDirectory();
    final path =
        '$directory${Platform.pathSeparator}'
        '${apiPostmanFileName(collection.name)}';
    final file = File(path);
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(encodePostmanCollection(collection), flush: true);
    return path;
  }

  static String _defaultDownloadDirectory() {
    final home = Platform.environment['HOME'];
    if (home == null || home.isEmpty) return Directory.current.path;
    final separator = Platform.pathSeparator;
    final downloads = '$home${separator}Downloads';
    try {
      Directory(downloads).createSync(recursive: true);
      return downloads;
    } catch (_) {
      return home;
    }
  }

  static String _describe(Object error) {
    final text = error.toString();
    return text.startsWith('Exception: ') ? text.substring(11) : text;
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
