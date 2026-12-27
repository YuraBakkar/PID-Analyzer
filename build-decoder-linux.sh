#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$ROOT/.build/blackbox-tools"
mkdir -p "$ROOT/bin" "$ROOT/.build"
if [ ! -d "$BUILD_DIR/.git" ]; then
  git clone --depth 1 https://github.com/betaflight/blackbox-tools.git "$BUILD_DIR"
else
  git -C "$BUILD_DIR" pull --ff-only
fi
make -C "$BUILD_DIR" obj/blackbox_decode
cp "$BUILD_DIR/obj/blackbox_decode" "$ROOT/bin/blackbox_decode"
chmod +x "$ROOT/bin/blackbox_decode"
echo "Built $ROOT/bin/blackbox_decode"
