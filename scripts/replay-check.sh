#!/usr/bin/env bash
# Runs engine/test/replay-check.mjs (or fuzz-check.mjs with --fuzz first) on every score in ~/scores at the
# same time. Extra args are passed on.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST=replay-check
if [ "${1:-}" = --fuzz ]; then TEST=fuzz-check; shift; fi
exec "$ROOT/scripts/docker.sh" bash -c '
  t=$1; shift; pids=(); logs=(); rc=0
  for f in /scores/*.mscz; do
    log=$(mktemp); logs+=("$log")
    node engine/test/$t.mjs "$f" "$@" > "$log" 2>&1 & pids+=($!)
  done
  for i in "${!pids[@]}"; do wait "${pids[$i]}" || rc=1; cat "${logs[$i]}"; done
  exit $rc' _ "$TEST" "$@"
