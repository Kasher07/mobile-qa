#!/usr/bin/env bash
# Installs the pinned Maestro CLI release and checks its sha256. The zip is kept in ~/maestro-cache, so a job can skip the
# ~30-90 s download: Linux jobs get it from actions/cache (keyed by version); the iOS shards start `app-maestro-install.sh fetch`
# in the background as their first step (it overlaps the app download) and the install below waits for it. The checksum is
# checked either way.
set -euo pipefail
mkdir -p ~/maestro-cache
ZIP=~/maestro-cache/maestro-$MAESTRO_VERSION.zip
fetch() { [ -f "$ZIP" ] || { curl -fsSL "https://github.com/mobile-dev-inc/maestro/releases/download/$MAESTRO_VERSION/maestro.zip" -o "$ZIP.part" && mv "$ZIP.part" "$ZIP"; }; }
[ "${1:-}" = fetch ] && { fetch; exit 0; }
for _ in $(seq 1 90); do [ -f "$ZIP.part" ] || break; sleep 2; done # a background fetch is still writing it (at most 3 min)
fetch
echo "$MAESTRO_SHA256  $ZIP" | (shasum -a 256 -c - 2>/dev/null || sha256sum -c -)
unzip -q "$ZIP" -d "$RUNNER_TEMP"
echo "$RUNNER_TEMP/maestro/bin" >> "$GITHUB_PATH"
"$RUNNER_TEMP/maestro/bin/maestro" --version
