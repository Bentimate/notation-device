#!/usr/bin/env bash
# Usage: scripts/compare-pages.sh [--dpi 150] [--score substring] [--port 5174]
# Renders each /scores/*.mscz with the real frontend code in headless Chromium and compares it with
# the matching desktop .pdf. Output: build/compare/report.md, build/compare/<score>/{ours,pdf,overlay}-NN.png
# Overlay: ours-only red, desktop-only blue, both black, near-miss (within 1 px) grey.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -d "$ROOT/web/node_modules/playwright" ] || "$ROOT/scripts/web.sh" npm install
exec "$ROOT/scripts/docker.sh" node web/test/compare-pages.mjs "$@"
