#!/usr/bin/env bash
# Usage: scripts/build-engine.sh [--configure-only]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -z "${MSCZ_IN_DOCKER:-}" ]; then
  exec "$ROOT/scripts/docker.sh" env BUILD_TYPE="${BUILD_TYPE:-Release}" scripts/build-engine.sh "$@"
fi
cd "$ROOT"
configure_only=0
[ "${1:-}" = "--configure-only" ] && configure_only=1
scripts/apply-patches.sh
emcmake cmake -S engine -B build/engine -G Ninja -DCMAKE_BUILD_TYPE="${BUILD_TYPE:-Release}"
[ $configure_only -eq 1 ] || cmake --build build/engine
