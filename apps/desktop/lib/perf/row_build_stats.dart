/// Virtualisation probe for the S4 capture list.
///
/// Records which row indices the lazy list actually asks for and how many row
/// state objects are alive at once. Only used by the perf screen and the
/// integration test.
library;

class RowBuildStats {
  int buildCalls = 0;
  int peakMountedRows = 0;

  final Set<int> _builtIndices = <int>{};
  final Set<int> _mountedIndices = <int>{};

  /// Distinct row indices the list has built since the last [reset].
  int get uniqueRowsBuilt => _builtIndices.length;

  /// Row state objects currently alive (independent of [reset]).
  int get mountedRows => _mountedIndices.length;

  /// Highest index ever requested, or `-1` if nothing was built.
  int get highestIndexBuilt => _builtIndices.isEmpty
      ? -1
      : _builtIndices.reduce((a, b) => a > b ? a : b);

  void recordBuild(int index) {
    buildCalls++;
    _builtIndices.add(index);
  }

  void recordMount(int index) {
    _mountedIndices.add(index);
    if (_mountedIndices.length > peakMountedRows) {
      peakMountedRows = _mountedIndices.length;
    }
  }

  void recordUnmount(int index) {
    _mountedIndices.remove(index);
  }

  /// Starts a new measurement window. Live rows are kept, and the peak starts
  /// from the current live count so warm-up does not leak into the window.
  void reset() {
    buildCalls = 0;
    _builtIndices.clear();
    peakMountedRows = _mountedIndices.length;
  }

  Map<String, Object?> toJson(int totalRows) => <String, Object?>{
    'total_rows': totalRows,
    'unique_rows_built': uniqueRowsBuilt,
    'row_build_calls': buildCalls,
    'mounted_rows': mountedRows,
    'peak_mounted_rows': peakMountedRows,
    'highest_index_built': highestIndexBuilt,
  };
}
