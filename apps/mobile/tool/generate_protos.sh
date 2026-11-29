#!/usr/bin/env bash
# Regenerate the Dart protobuf/gRPC stubs from the core contract.
#
# The contract is the single source of truth for every HTK client:
#   core/crates/htk-proto/proto/htk.proto
#
# Requirements:
#   - protoc on PATH
#   - protoc-gen-dart on PATH (dart pub global activate protoc-gen-dart)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
proto_dir="$root/core/crates/htk-proto/proto"
out_dir="$root/apps/mobile/lib/src/proto"

command -v protoc >/dev/null || {
  echo "protoc not found. Install it (brew install protobuf) and retry." >&2
  exit 1
}
command -v protoc-gen-dart >/dev/null || {
  echo "protoc-gen-dart not found. Run: dart pub global activate protoc-gen-dart" >&2
  exit 1
}

mkdir -p "$out_dir"
protoc \
  --proto_path="$proto_dir" \
  --dart_out=grpc:"$out_dir" \
  htk.proto

echo "Generated $(ls "$out_dir" | tr '\n' ' ')in apps/mobile/lib/src/proto"
