#!/usr/bin/env bash
# Production build of the web app into build/site, with all it loads: what goes online.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -d "$ROOT/web/node_modules" ] || "$ROOT/scripts/web.sh" npm install
python3 "$ROOT/scripts/gen-sounds.py" --src "$ROOT/third_party/musescore/share/sound/MS Basic.sf3" --out "$ROOT/build/sounds"
exec "$ROOT/scripts/web.sh" npx vite build
