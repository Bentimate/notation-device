#!/usr/bin/env bash
# Apply patches/<name>/*.patch to third_party/<name>, idempotently.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for name in musescore muse_framework; do
  repo="$ROOT/third_party/$name"
  [ -e "$repo/.git" ] || { echo "missing submodule: $repo" >&2; exit 1; }
  shopt -s nullglob
  for p in "$ROOT/patches/$name"/*.patch; do
    if git -C "$repo" apply --reverse --check "$p" >/dev/null 2>&1; then
      echo "already applied: $name/$(basename "$p")"
    elif git -C "$repo" apply --check "$p" >/dev/null 2>&1; then
      git -C "$repo" apply "$p"
      echo "applied: $name/$(basename "$p")"
    else
      echo "FAILED to apply patch: $name/$(basename "$p")" >&2
      exit 1
    fi
  done
done
