#!/usr/bin/env bash
# The live demo in headless Chromium, on every score in ~/scores in parallel, in nineteen parts each. Extra arguments go to live-check.mjs.
# Needs build/sounds (scripts/gen-sounds.py).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "$ROOT/scripts/docker.sh" bash -c '
  # at most 7 at a time (each has 3 or 4 browser windows), the biggest scores first; more only makes them time out
  i=0; mapfile -t files < <(ls -S /scores/*.mscz); rm -f /tmp/live*
  for f in "${files[@]}"; do for part in sync notes undo lyrics marks ranges bars people lines drums tuplets palette times sound playback view comments texts signs; do
    i=$((i+1)); a=(--part $part); [ $i = 1 ] && a+=(--audio)
    while [ "$(jobs -rp | wc -l)" -ge 7 ]; do wait -n || true; done
    ( t=$SECONDS; c=0; timeout 240 node --no-warnings web/test/live-check.mjs "$f" "${a[@]}" "$@" > /tmp/live$i 2>&1 || c=$?
      echo "time $((SECONDS-t)) of 240 s: $part, $(basename "$f")" >> /tmp/live$i; [ $c = 0 ] || echo "exit code $c" >> /tmp/live$i ) &
  done; done
  wait -n || true; i=$((i+1)); ( timeout 240 node --no-warnings web/test/new-check.mjs > /tmp/live$i 2>&1 || echo "exit code $?" >> /tmp/live$i ) &     # a new score
  i=$((i+1)); ( timeout 240 node --no-warnings web/test/account-check.mjs > /tmp/live$i 2>&1 || echo "exit code $?" >> /tmp/live$i ) &     # logging in and sharing
  i=$((i+1)); ( timeout 240 node --no-warnings web/test/sounds-check.mjs > /tmp/live$i 2>&1 || echo "exit code $?" >> /tmp/live$i ) &     # sounds on demand
  wait
  for k in $(seq $i); do cat /tmp/live$k; done
  ! grep -q "^exit code" /tmp/live*' _ "$@"
