#!/bin/bash
# Installed as "pod" in front of the real CocoaPods by .github/workflows/eas-store-ios.yml. "eas build --local" runs expo prebuild
# and pod install itself, so there is no step between them to switch the pods to ccache. Right before `pod install` this wrapper
#  - writes "apple.ccacheEnabled" into ios/Podfile.properties.json (what the Expo Podfile reads), and
#  - makes the compiler wrappers call ccache by its path (Xcode does not pass the CCACHE_BINARY build setting on), and
#  - sets the cache dir, size and base dir in React Native's scripts/xcode/ccache.conf (Xcode starts the compiler wrappers without
#    the job's CCACHE_* environment, so the config file is the only place that reaches them),
# then runs the real pod. The app's own files are not touched.
# Env (set by the workflow): CCACHE_APP_CACHE_JS = this repo's runner/app-cache.mjs, CCACHE_APP_DIR, CCACHE_APP_BASE.
SELF_DIR="$(cd "$(dirname "$0")" && pwd -P)"
PATH="${PATH//$SELF_DIR:/}"; PATH="${PATH//:$SELF_DIR/}"
if [ "$1" = "install" ] && [ -n "$CCACHE_APP_CACHE_JS" ]; then
  [ -f Podfile.properties.json ] && { node "$CCACHE_APP_CACHE_JS" props Podfile.properties.json >&2 || true; }
  CONF=../node_modules/react-native/scripts/xcode/ccache.conf
  XCODE_DIR=../node_modules/react-native/scripts/xcode
  CCACHE_BIN="$(command -v ccache)"
  [ -n "$CCACHE_BIN" ] && [ -f "$XCODE_DIR/ccache-clang.sh" ] && { node "$CCACHE_APP_CACHE_JS" wrap "$XCODE_DIR" "$CCACHE_BIN" >&2 || true; }
  [ -f "$CONF" ] && { node "$CCACHE_APP_CACHE_JS" conf "$CONF" "cache_dir=$CCACHE_APP_DIR" max_size=1500M "base_dir=$CCACHE_APP_BASE" hash_dir=false "compiler_check=%compiler% --version" >&2 || true; }
fi
exec pod "$@"
