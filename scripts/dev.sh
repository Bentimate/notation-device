#!/usr/bin/env bash
# The live server and the Vite dev server in Docker; open http://localhost:5173 (Windows Chrome reaches it
# through WSL). Shared scores are kept in data/ (gitignored).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -d "$ROOT/web/node_modules" ] || "$ROOT/scripts/web.sh" npm install
[ -d "$ROOT/server/node_modules" ] || "$ROOT/scripts/web.sh" bash -c 'cd ../server && npm install'
python3 "$ROOT/scripts/gen-sounds.py" --src "$ROOT/third_party/musescore/share/sound/MS Basic.sf3" --out "$ROOT/build/sounds"
export MSCZ_DOCKER_PORTS="${MSCZ_DOCKER_PORTS:-5173:5173}"
exec "$ROOT/scripts/web.sh" bash -c '
  node --watch ../server/server.ts & npx vite --host 0.0.0.0 --port 5173 --strictPort &
  stop() { trap - INT TERM; kill 0; }
  trap stop INT TERM
  wait -n; stop'     # if one stops, stop both
