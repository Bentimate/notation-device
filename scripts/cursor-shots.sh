#!/usr/bin/env bash
# Usage: scripts/cursor-shots.sh [--score substring] [--port 5175]
# Drives the real viewer in headless Chromium: cursor at a few positions, click-to-play, silent play.
# Output: build/cursor/*.png
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -d "$ROOT/web/node_modules/playwright" ] || "$ROOT/scripts/web.sh" npm install
exec "$ROOT/scripts/docker.sh" node web/test/cursor-shots.mjs "$@"
