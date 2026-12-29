#!/usr/bin/env bash
# Usage: scripts/docker.sh [cmd...]   (no args = interactive shell)
# Env: MSCZ_SCORES_DIR (scores mount), MSCZ_DOCKER_PORTS (published ports)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="mscz-player-build:emsdk-4.0.7"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -t "$IMAGE" --build-arg UID="$(id -u)" --build-arg GID="$(id -g)" -f "$ROOT/docker/Dockerfile" "$ROOT/docker"
fi
scores=()
SC="${MSCZ_SCORES_DIR:-$HOME/scores}"
[ -d "$SC" ] && scores=(-v "$SC":/scores:ro)
tty=()
[ -t 0 ] && tty=(-t)
# MSCZ_DOCKER_PORTS="5173:5173 8080:80" publishes container ports (space separated host:container).
ports=()
for p in ${MSCZ_DOCKER_PORTS:-}; do ports+=(-p "$p"); done
[ $# -eq 0 ] && set -- bash
exec docker run --rm -i "${tty[@]}" --user "$(id -u):$(id -g)" \
  -v "$ROOT":/work -w /work \
  "${scores[@]}" "${ports[@]}" \
  -v mscz-player-ccache:/home/builder/.ccache \
  "$IMAGE" "$@"
