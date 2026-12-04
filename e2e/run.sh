#!/usr/bin/env bash
# Usage: e2e/run.sh [--update] [extra playwright args...]
set -euo pipefail
cd "$(dirname "$0")/.."
F=docker-compose.e2e.yml
ARGS=("$@")
if [[ "${1:-}" == "--update" ]]; then ARGS=(--update-snapshots "${@:2}"); fi
cleanup() { docker compose -f "$F" down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
rm -rf e2e/out && mkdir -p e2e/out
export E2E_UID="$(id -u)" E2E_GID="$(id -g)"
docker compose -f "$F" build
docker compose -f "$F" run --rm e2e npx playwright test ${ARGS[@]+"${ARGS[@]}"}
