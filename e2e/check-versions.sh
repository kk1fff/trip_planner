#!/usr/bin/env bash
# The Playwright image tag must match @playwright/test, or browsers/screenshots drift.
set -euo pipefail
cd "$(dirname "$0")"
pkg=$(node -p "require('./package.json').devDependencies['@playwright/test']")
img=$(sed -n 's#^FROM mcr.microsoft.com/playwright:v\([0-9.]*\)-.*#\1#p' Dockerfile)
lock=$(node -p "require('./package-lock.json').packages['node_modules/@playwright/test'].version")
if [[ -z "$img" ]]; then echo "Could not read the Playwright tag from e2e/Dockerfile (expected FROM mcr.microsoft.com/playwright:vX.Y.Z-...)" >&2; exit 1; fi
if [[ "$pkg" != "$img" || "$pkg" != "$lock" ]]; then
  echo "Playwright version mismatch: package.json=$pkg Dockerfile=$img lockfile=$lock" >&2
  exit 1
fi
echo "Playwright $pkg pinned consistently"
