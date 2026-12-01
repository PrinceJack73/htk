#!/usr/bin/env bash
# Bounded soak: drive real proxied requests through a real daemon and assert the
# plan stays healthy (store grows monotonically, RSS stays under a ceiling, the
# daemon still answers status/control RPCs afterwards).
#
# The default is a short local gate (2,000 requests). For an endurance run:
#
#   HTK_SOAK_REQUESTS=0 \
#   HTK_SOAK_DURATION_SECS=86400 \
#   HTK_SOAK_INTERVAL_MS=84375 \
#   HTK_SOAK_CONCURRENCY=1 \
#   HTK_SOAK_PAYLOAD_BYTES=1048576 \
#     apps/desktop/tool/soak.sh
#
# That paces ~1,024 requests of 1 MiB over 24 hours (about 1 GiB) and is not
# part of the normal gate.
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DESKTOP="$ROOT/apps/desktop"
WORK="$(mktemp -d)"

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}
ORIGIN_PORT="$(free_port)"
DAEMON_PORT="$(free_port)"
PROXY_PORT="$(free_port)"

HTK_SOAK_REQUESTS="${HTK_SOAK_REQUESTS:-2000}"
HTK_SOAK_CONCURRENCY="${HTK_SOAK_CONCURRENCY:-8}"
HTK_SOAK_RSS_MB="${HTK_SOAK_RSS_MB:-1024}"
HTK_SOAK_DURATION_SECS="${HTK_SOAK_DURATION_SECS:-0}"
HTK_SOAK_INTERVAL_MS="${HTK_SOAK_INTERVAL_MS:-0}"
HTK_SOAK_PAYLOAD_BYTES="${HTK_SOAK_PAYLOAD_BYTES:-0}"

cleanup() {
  kill "${DAEMON:-}" "${ORIGIN:-}" 2>/dev/null || true
  wait "${DAEMON:-}" "${ORIGIN:-}" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/www"
printf 'hello soak\n' > "$WORK/www/hello.txt"
ORIGIN_PATH="/hello.txt"
if ((HTK_SOAK_PAYLOAD_BYTES > 0)); then
  python3 - "$WORK/www/payload.bin" "$HTK_SOAK_PAYLOAD_BYTES" <<'PY'
import sys
path, size = sys.argv[1], int(sys.argv[2])
chunk = b'x' * min(1024 * 1024, size)
with open(path, 'wb') as handle:
    remaining = size
    while remaining > 0:
        part = chunk[:remaining]
        handle.write(part)
        remaining -= len(part)
PY
  ORIGIN_PATH="/payload.bin"
fi

echo "==> building htk"
(cd "$ROOT/core" && cargo build -p htk-cli >/dev/null)

echo "==> starting origin and daemon"
python3 "$DESKTOP/tool/serve_origin.py" "$ORIGIN_PORT" "$WORK/www" &
ORIGIN=$!
HTK_LOG=error "$ROOT/core/target/debug/htk" daemon \
  --grpc "127.0.0.1:$DAEMON_PORT" \
  --proxy "127.0.0.1:$PROXY_PORT" \
  --ca-dir "$WORK/ca" \
  --capture "$WORK/capture.jsonl" \
  --store-dir "$WORK/store" \
  --token-file "$WORK/token" >/dev/null 2>&1 &
DAEMON=$!

for _ in $(seq 1 100); do
  if nc -z 127.0.0.1 "$DAEMON_PORT" 2>/dev/null; then break; fi
  sleep 0.1
done
nc -z 127.0.0.1 "$DAEMON_PORT" || { echo "daemon did not start"; exit 1; }
nc -z 127.0.0.1 "$ORIGIN_PORT" || { echo "origin did not start"; exit 1; }

echo "==> soak: requests=$HTK_SOAK_REQUESTS duration=${HTK_SOAK_DURATION_SECS}s"
echo "          concurrency=$HTK_SOAK_CONCURRENCY rss-ceiling=${HTK_SOAK_RSS_MB}MiB"
echo "          payload=${HTK_SOAK_PAYLOAD_BYTES}B interval=${HTK_SOAK_INTERVAL_MS}ms"

cd "$DESKTOP"
HTK_LIVE=1 \
HTK_TOKEN_FILE="$WORK/token" \
HTK_DAEMON_PORT="$DAEMON_PORT" \
HTK_PROXY_PORT="$PROXY_PORT" \
HTK_ORIGIN_URL="http://127.0.0.1:$ORIGIN_PORT$ORIGIN_PATH" \
HTK_SOAK_REQUESTS="$HTK_SOAK_REQUESTS" \
HTK_SOAK_CONCURRENCY="$HTK_SOAK_CONCURRENCY" \
HTK_SOAK_RSS_MB="$HTK_SOAK_RSS_MB" \
HTK_SOAK_DURATION_SECS="$HTK_SOAK_DURATION_SECS" \
HTK_SOAK_INTERVAL_MS="$HTK_SOAK_INTERVAL_MS" \
HTK_SOAK_CAPTURE_FILE="$WORK/capture.jsonl" \
HTK_SOAK_DAEMON_PID="$DAEMON" \
  flutter test test/live_daemon_soak_test.dart

echo "==> soak summary"
printf '    daemon pid:   %s\n' "$DAEMON"
printf '    capture file: %s (%s lines)\n' \
  "$WORK/capture.jsonl" \
  "$(wc -l < "$WORK/capture.jsonl" | tr -d ' ')"
printf '    store dir:    %s\n' "$(du -sh "$WORK/store" | awk '{print $1}')"
