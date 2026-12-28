#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$ROOT/.build/blackbox-tools"
OUT_DIR="$ROOT/wasm"
UPSTREAM_REV="113c9c91af89ee801345af5a2828280b81bd123d"

REPO=https://github.com/betaflight/blackbox-tools.git
DECODER=blackbox-decoder
EXTRA_SRC=(src/semver.c src/utils.c)
case "${1:-betaflight}" in
  inav)
    BUILD_DIR="$ROOT/.build/inav-tools"
    REPO=https://github.com/iNavFlight/blackbox-tools.git
    UPSTREAM_REV=ae399f35c7376d9d39058a9bda7f7aa73c4e12ed
    DECODER=inav-decoder
    EXTRA_SRC=()
    ;;
  betaflight) ;;
  *) echo "Usage: $0 [betaflight|inav]" >&2; exit 1 ;;
esac

if ! command -v emcc >/dev/null 2>&1; then
  EMSDK_ENV_CANDIDATES=(
    "${EMSDK:-}/emsdk_env.sh"
    "$(dirname "$ROOT")/emsdk/emsdk_env.sh"
    "$HOME/emsdk/emsdk_env.sh"
    "$HOME/.emsdk/emsdk_env.sh"
    "/opt/emsdk/emsdk_env.sh"
  )
  for EMSDK_ENV in "${EMSDK_ENV_CANDIDATES[@]}"; do
    if [ -f "$EMSDK_ENV" ]; then
      # emsdk_env.sh updates PATH for this build process only.
      # shellcheck disable=SC1090
      source "$EMSDK_ENV"
      if command -v emcc >/dev/null 2>&1; then break; fi
    fi
  done
fi

if ! command -v emcc >/dev/null 2>&1; then
  echo 'Could not find emcc. Activate your SDK with: source /path/to/emsdk/emsdk_env.sh' >&2
  echo 'Then run ./build-decoder-wasm.sh again.' >&2
  exit 1
fi

mkdir -p "$ROOT/.build" "$OUT_DIR"
if [ ! -d "$BUILD_DIR/.git" ]; then
  git clone --depth 1 "$REPO" "$BUILD_DIR"
fi
if ! git -C "$BUILD_DIR" cat-file -e "$UPSTREAM_REV^{commit}" 2>/dev/null; then
  git -C "$BUILD_DIR" fetch --depth 1 origin "$UPSTREAM_REV"
fi
git -C "$BUILD_DIR" checkout --detach "$UPSTREAM_REV"

cd "$BUILD_DIR"
emcc \
  src/parser.c src/tools.c src/platform.c src/stream.c src/decoders.c \
  src/units.c src/blackbox_fielddefs.c "${EXTRA_SRC[@]}" \
  src/blackbox_decode.c src/gpxwriter.c src/imu.c src/battery.c src/stats.c \
  -O3 -std=gnu99 -Isrc -lm \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker \
  -sINVOKE_RUN=0 -sEXIT_RUNTIME=0 -sFORCE_FILESYSTEM=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sALLOW_MEMORY_GROWTH=1 \
  -o "$OUT_DIR/$DECODER.js"

echo "Built $OUT_DIR/$DECODER.js and $DECODER.wasm"
