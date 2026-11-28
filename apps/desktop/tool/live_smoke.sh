#!/usr/bin/env bash
# Phase 2 smoke: real daemon -> gRPC -> Dart client -> model -> body.
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DESKTOP="$ROOT/apps/desktop"
WORK="$(mktemp -d)"
ORIGIN_PORT=19090
DAEMON_PORT=8090
PROXY_PORT=8081

cleanup() {
  kill "${DAEMON:-}" "${ORIGIN:-}" 2>/dev/null || true
  wait "${DAEMON:-}" "${ORIGIN:-}" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/www"
printf 'hello replay\n' > "$WORK/www/hello.txt"

echo "==> building htk"
(cd "$ROOT/core" && cargo build -p htk-cli >/dev/null)

echo "==> starting origin and daemon"
(cd "$WORK/www" && python3 -m http.server "$ORIGIN_PORT" --bind 127.0.0.1 >/dev/null 2>&1) &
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
  [ -S "$WORK/htk.sock" ] || true
  if nc -z 127.0.0.1 "$DAEMON_PORT" 2>/dev/null; then break; fi
  sleep 0.1
done
nc -z 127.0.0.1 "$DAEMON_PORT" || { echo "daemon did not start"; exit 1; }
nc -z 127.0.0.1 "$ORIGIN_PORT" || { echo "origin did not start"; exit 1; }

echo "==> running live client test"
cd "$DESKTOP"
HTK_LIVE=1 \
HTK_TOKEN_FILE="$WORK/token" \
HTK_DAEMON_PORT="$DAEMON_PORT" \
HTK_PROXY_PORT="$PROXY_PORT" \
HTK_ORIGIN_URL="http://127.0.0.1:$ORIGIN_PORT/hello.txt" \
  flutter test test/live_daemon_test.dart
