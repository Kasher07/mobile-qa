#!/usr/bin/env bash
# Installs the packages of the fetched app with the tool its lockfile belongs to. pnpm stays on PATH: eas build --local needs it again.
set -euo pipefail
cd "${1:-app}"
if [ -f pnpm-lock.yaml ]; then
  command -v pnpm > /dev/null || npm install -g --no-audit --no-fund --loglevel=error "$(node -p "require('./package.json').packageManager")"
  pnpm_config_store_dir="$HOME/.pnpm-store" pnpm install --frozen-lockfile
else
  npm ci --no-audit --no-fund --loglevel=error --prefer-offline
fi
