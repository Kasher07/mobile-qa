#!/bin/bash
# Installed as "pod" in front of the real CocoaPods by .github/workflows/eas-store-ios.yml. "eas build --local" runs expo prebuild
# and pod install itself, so there is no step between them to switch the pods to ccache; this wrapper writes
# "apple.ccacheEnabled" into ios/Podfile.properties.json (what the Expo Podfile reads) right before `pod install`, then runs the
# real pod. The app's own files are not part of the repo checkout, so this is the only way that leaves the app unchanged.
# CCACHE_APP_CACHE_JS: the app-cache.mjs of this repo (set by the workflow).
SELF_DIR="$(cd "$(dirname "$0")" && pwd -P)"
PATH="${PATH//$SELF_DIR:/}"; PATH="${PATH//:$SELF_DIR/}"
if [ "$1" = "install" ] && [ -f Podfile.properties.json ] && [ -n "$CCACHE_APP_CACHE_JS" ]; then
  node "$CCACHE_APP_CACHE_JS" props Podfile.properties.json >&2 || true
fi
exec pod "$@"
