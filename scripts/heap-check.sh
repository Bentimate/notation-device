#!/usr/bin/env bash
# The random edits of fuzz-check.mjs, with every malloc and free watched: finds blocks freed twice, which otherwise show up
# much later as a hang or crash somewhere else. Usage: scripts/heap-check.sh "<seeds>" <seconds> <score.mscz>...
# Links a second engine from the objects of the last build (build/engine-heap), about 25 s.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -n "${MSCZ_IN_DOCKER:-}" ] || exec "$ROOT/scripts/docker.sh" scripts/heap-check.sh "$@"
cd "$ROOT"; out="$ROOT/build/engine-heap"; mkdir -p "$out"
if [ ! -f "$out/score.js" ] || [ build/engine/score.js -nt "$out/score.js" ] || [ engine/test/heap/track.cpp -nt "$out/score.js" ]; then
  em++ -O2 -std=c++17 -c engine/test/heap/track.cpp -o "$out/track.o"
  link="$(cd build/engine && ninja -t commands score.js | tail -1)"
  case "$link" in *" -o score.js"*) ;; *) echo "no link command found" >&2; exit 1;; esac
  wrap=""; for f in malloc free realloc calloc memalign aligned_alloc; do wrap="$wrap -Wl,--wrap=$f"; done
  (cd build/engine && bash -c "${link// -o score.js/ -o $out/score.js $out/track.o $wrap}")
  # JavaScript frees through the exports, which --wrap doesn't reach
  sed -i 's/_free = wasmExports\[\([^]]*\)\]/_free = (p) => { TRK.off(p >>> 0); return wasmExports[\1](p); }/; s/_malloc = wasmExports\[\([^]]*\)\]/_malloc = (n) => { const p = wasmExports[\1](n); TRK.on(p >>> 0, n); return p; }/' "$out/score.js"
  grep -q "TRK.off" "$out/score.js"
fi
seeds="$1"; seconds="$2"; shift 2; tmp="$(mktemp -d)"; i=0; bad=0; pids=()
export MSCZ_ENGINE_DIR=build/engine-heap
for s in $seeds; do for f in "$@"; do
  i=$((i+1)); timeout $((seconds+60)) node --no-warnings --stack-trace-limit=40 --import "$ROOT/engine/test/heap/track.mjs" \
    engine/test/fuzz-check.mjs "$f" --seconds "$seconds" --seed "$s" --bars 8 > "$tmp/$i" 2>&1 & pids+=($!)
  if [ $((i%7)) = 0 ]; then for p in "${pids[@]}"; do c=0; wait "$p" || c=$?; [ $c = 0 ] || { bad=1; echo "exit code $c"; }; done; pids=(); fi
done; done
for p in "${pids[@]}"; do c=0; wait "$p" || c=$?; [ $c = 0 ] || { bad=1; echo "exit code $c"; }; done
for k in $(seq "$i"); do sed -n '/^== /s/,.*//p' "$tmp/$k"; grep -v "^== \|^   skips" "$tmp/$k" || true; done
[ $bad = 0 ] && echo ok; exit $bad
