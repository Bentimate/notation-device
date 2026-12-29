#!/usr/bin/env bash
# Usage: scripts/web.sh <cmd...>   runs cmd in web/ inside Docker with emsdk's node + npm on PATH.
#   scripts/web.sh npm install | npx tsc --noEmit | npx vite build
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "$ROOT/scripts/docker.sh" bash -c \
  'export PATH="$(dirname "$(readlink -f "$EMSDK_NODE")"):$PATH"; cd web && exec "$@"' _ "$@"
