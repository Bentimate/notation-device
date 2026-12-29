#!/usr/bin/env bash
# Usage: scripts/render-audio.sh [--score substring] [--port 5175] [--full 60] [--solo 30] [--no-solo]
# Renders each /scores/*.mscz offline through the real audio path (score worker -> worklet) in headless Chromium:
# build/audio/<score>.wav (mix), per-track solo renders analysed (level, onsets), and a live Play/seek/pause check.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -d "$ROOT/web/node_modules/playwright" ] || "$ROOT/scripts/web.sh" npm install
exec "$ROOT/scripts/docker.sh" node web/test/render-audio.mjs "$@"
