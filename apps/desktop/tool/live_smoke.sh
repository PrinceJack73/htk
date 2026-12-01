#!/usr/bin/env bash
# Phase 2 smoke: real daemon -> gRPC -> Dart client -> model -> body, plus
# pause/resume, session stop/new and jump-to-request paging.
#
# HTK_SMOKE_ROWS controls how many proxied requests the paging test generates
# (default 700, minimum 501 so at least one older page exists).
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DESKTOP="$ROOT/apps/desktop"
WORK="$(mktemp -d)"

# Pick free ports so a developer daemon/app (or a stale test server) cannot
# collide with the smoke run.
free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}
ORIGIN_PORT="$(free_port)"
DAEMON_PORT="$(free_port)"
PROXY_PORT="$(free_port)"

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

echo "==> running live client tests"
cd "$DESKTOP"
HTK_LIVE=1 \
HTK_TOKEN_FILE="$WORK/token" \
HTK_DAEMON_PORT="$DAEMON_PORT" \
HTK_PROXY_PORT="$PROXY_PORT" \
HTK_ORIGIN_URL="http://127.0.0.1:$ORIGIN_PORT/hello.txt" \
HTK_SMOKE_ROWS="${HTK_SMOKE_ROWS:-700}" \
  flutter test --concurrency=1 \
    test/live_daemon_test.dart \
    test/live_daemon_sessions_test.dart
