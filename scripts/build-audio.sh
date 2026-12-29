#!/usr/bin/env bash
# Usage: scripts/build-audio.sh [--configure-only]
# Builds MuseAudio.js (MuseScore's Qt-free audio engine, for an AudioWorklet) into build/audio-engine/.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -z "${MSCZ_IN_DOCKER:-}" ]; then
  exec "$ROOT/scripts/docker.sh" env BUILD_TYPE="${BUILD_TYPE:-Release}" scripts/build-audio.sh "$@"
fi
cd "$ROOT"
scripts/apply-patches.sh
launcher=()
command -v ccache >/dev/null && launcher=(-DCMAKE_C_COMPILER_LAUNCHER=ccache -DCMAKE_CXX_COMPILER_LAUNCHER=ccache)
emcmake cmake -S engine/audio -B build/audio-engine -G Ninja -DCMAKE_BUILD_TYPE="${BUILD_TYPE:-Release}" "${launcher[@]}"
[ "${1:-}" = "--configure-only" ] || cmake --build build/audio-engine -- -k 0
