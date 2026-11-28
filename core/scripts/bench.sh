#!/usr/bin/env bash
# Standard benchmark profiles. Results land in docs/phase-0/benchmark.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export HTK_LOG=error

cargo build --release -p htk-cli >/dev/null
BIN=./target/release/htk

echo "== loopback, 1 KB"
"$BIN" bench --requests 2000 --concurrency 16 --payload-bytes 1024

echo
echo "== loopback, 64 KB"
"$BIN" bench --requests 500 --concurrency 16 --payload-bytes 65536

echo
echo "== 20 ms modelled RTT"
"$BIN" bench --requests 600 --concurrency 16 --payload-bytes 1024 --origin-delay-ms 20

echo
echo "== 50 ms modelled RTT"
"$BIN" bench --requests 400 --concurrency 16 --payload-bytes 1024 --origin-delay-ms 50
