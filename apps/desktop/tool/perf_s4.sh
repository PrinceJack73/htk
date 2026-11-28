#!/usr/bin/env bash
# S4 gate: 50,000 capture rows at 60 fps with bounded RSS growth.
#
# Runs the macOS integration test, extracts the machine-readable result the
# test prints, writes it to build/s4_perf.json, and fails when:
#   * p95 frame time  > 16.7 ms, or
#   * RSS growth      >= 200 MB,
# or when the test itself fails. The log is kept at build/s4_perf.log.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Frame timings are only meaningful in a shipping configuration, so the gate
# runs the integration test in profile mode by default (AOT, no JIT or debug
# assertions). Set S4_MODE=debug to run the same test via `flutter test`, which
# is useful for validating the harness but is not a fair perf measurement.
mode=${S4_MODE:-profile}

mkdir -p build
log=build/s4_perf.log
result=build/s4_perf.json
# macOS apps are sandboxed; the integration test may only be able to write
# inside its container. It tries build/s4_perf.json first, then this path.
container_result="$HOME/Library/Containers/tools.htk.htkDesktop/Data/build/s4_perf.json"
rm -f "$result" "$container_result"

set +e
if [[ "$mode" == "profile" ]]; then
  # Alarm is a hard watchdog: an integration test that never returns must not
  # hang the gate script. POSIX alarms survive exec.
  perl -e 'alarm shift @ARGV; exec @ARGV' -- "${S4_TIMEOUT:-600}" \
    flutter drive \
    --driver=test_driver/integration_test.dart \
    --target=integration_test/perf_s4_test.dart \
    -d macos \
    --profile 2>&1 | tee "$log"
else
  perl -e 'alarm shift @ARGV; exec @ARGV' -- "${S4_TIMEOUT:-600}" \
    flutter test integration_test/perf_s4_test.dart -d macos 2>&1 | tee "$log"
fi
test_status=${PIPESTATUS[0]}
set -e

if [[ ! -s "$result" && -s "$container_result" ]]; then
  cp "$container_result" "$result"
fi

python3 - "$log" "$result" "$test_status" <<'PY'
import json
import sys
from pathlib import Path

log_path, result_path, test_status = Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3])
text = log_path.read_text(errors="replace")
begin, end = "S4_PERF_JSON_BEGIN", "S4_PERF_JSON_END"

data = None
if result_path.exists() and result_path.stat().st_size > 0:
    try:
        data = json.loads(result_path.read_text())
    except json.JSONDecodeError as error:
        print(f"S4 note: could not parse {result_path} ({error}); falling back to stdout.", file=sys.stderr)

if data is None and begin in text and end in text and text.index(end) > text.index(begin):
    payload = text.split(begin, 1)[1].split(end, 1)[0].strip()
    try:
        data = json.loads(payload)
    except json.JSONDecodeError as error:
        print(f"S4 FAIL: could not parse result JSON: {error}", file=sys.stderr)

if data is None:
    print(f"S4 FAIL: no result JSON from the integration test (log: {log_path}).", file=sys.stderr)
    print(f"Test exit status: {test_status}", file=sys.stderr)
    sys.exit(2)

result_path.write_text(json.dumps(data, indent=2) + "\n")

frames = data["frames"]
rss = data["rss"]
gate = data["gate"]
p95 = float(frames["total_ms"]["p95"])
worst = float(frames["total_ms"]["worst"])
p50 = float(frames["total_ms"]["p50"])
growth = int(rss["growth_bytes"])
limit = 200 * 1024 * 1024

p95_ok = p95 <= 16.7
rss_ok = growth < limit
verdict = "PASS" if (p95_ok and rss_ok and test_status == 0) else "FAIL"

print()
print("S4 capture-list performance")
print(f"  mode          {'debug (JIT)' if data['run'].get('debug_mode') else 'profile (AOT)'}")
print(f"  frames        {frames['frame_count']} over {frames['elapsed_seconds']} s")
print(f"  fps           {frames['fps']}")
print(f"  frame p50     {p50:.2f} ms")
print(f"  frame p95     {p95:.2f} ms   (gate <= 16.7 ms: {'PASS' if p95_ok else 'FAIL'})")
print(f"  frame worst   {worst:.2f} ms")
print(f"  RSS           {rss['after_warmup_bytes'] / 1048576:.1f} -> "
      f"{rss['after_scroll_bytes'] / 1048576:.1f} MB "
      f"(+{growth / 1048576:.1f} MB; gate < 200 MB: {'PASS' if rss_ok else 'FAIL'})")
print(f"  rows          {data['fixture']['rows']} total; "
      f"{data['rows_at_middle']['unique_rows_built']} built at middle; "
      f"{data['rows_during_scroll']['unique_rows_built']} built during the measured scroll")
print(f"  test status   {test_status}")
print(f"  verdict       {verdict}")
print(f"  result        {result_path}")

sys.exit(0 if verdict == "PASS" else 1)
PY
