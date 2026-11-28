#!/usr/bin/env bash
# Spike S1 — prove Rust MITM interception end to end.
# Requires network access. Exits non-zero on failure.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PORT="${PORT:-18081}"
WORK="$(mktemp -d)"
cleanup() {
  kill "${PID:-}" 2>/dev/null || true
  wait "${PID:-}" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "==> building"
cargo build -p htk-cli >/dev/null

echo "==> starting proxy on 127.0.0.1:$PORT"
./target/debug/htk proxy \
  --listen "127.0.0.1:$PORT" \
  --ca-dir "$WORK/ca" \
  --capture "$WORK/capture.jsonl" >"$WORK/proxy.log" 2>&1 &
PID=$!

for _ in $(seq 1 100); do
  if nc -z 127.0.0.1 "$PORT" 2>/dev/null; then break; fi
  sleep 0.1
done
nc -z 127.0.0.1 "$PORT" || { echo "proxy did not start"; cat "$WORK/proxy.log"; exit 1; }

echo "==> HTTP"
http_code="$(curl -s -m 30 -o /dev/null -w '%{http_code}' -x "http://127.0.0.1:$PORT" http://example.com/)"

echo "==> HTTPS (MITM, generated CA)"
https_code="$(curl -s -m 30 -o /dev/null -w '%{http_code}' \
  --proxy "http://127.0.0.1:$PORT" --cacert "$WORK/ca/ca.pem" https://example.com/)"

echo "==> capture file"
python3 - "$WORK/capture.jsonl" "$http_code" "$https_code" <<'PY'
import json, sys

path, http_code, https_code = sys.argv[1], sys.argv[2], sys.argv[3]
rows = [json.loads(line) for line in open(path)]
assert http_code == "200", f"HTTP expected 200, got {http_code}"
assert https_code == "200", f"HTTPS expected 200, got {https_code}"
assert len(rows) >= 2, f"expected >= 2 captured exchanges, got {len(rows)}"
assert any(r["tls"] for r in rows), "no TLS exchange captured"
assert any(r["status"] == 200 for r in rows), "no 200 captured"
for row in rows:
    print(f"  {row['method']} {row['url']} -> {row['status']} ({row['duration_ms']} ms)")
print(f"PASS — {len(rows)} exchanges captured")
PY
