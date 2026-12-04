#!/usr/bin/env bash
# Usage: e2e/run.sh [--update | --update-missing] [extra playwright args...]
set -euo pipefail
cd "$(dirname "$0")/.."
F=docker-compose.e2e.yml
ARGS=("$@")
case "${1:-}" in
  --update) ARGS=(--update-snapshots=all "${@:2}") ;;          # rewrite every baseline
  --update-missing) ARGS=(--update-snapshots=missing "${@:2}") ;;  # only create baselines that do not exist
esac
cleanup() { docker compose -f "$F" down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
rm -rf e2e/out && mkdir -p e2e/out
export E2E_UID="$(id -u)" E2E_GID="$(id -g)"
docker compose -f "$F" build
docker compose -f "$F" run --rm e2e npx playwright test ${ARGS[@]+"${ARGS[@]}"}
