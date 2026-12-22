#!/usr/bin/env bash
# Build AWInput.app from helpers/awinput. Needs macOS + Xcode command line tools.
# usage: build-awinput.sh <out-dir> [identity]   identity "-" (default) = ad-hoc, for local and PR checks only.
# A release passes the Developer ID Application identity: hardened runtime, secure timestamp, the helper's own
# (empty) entitlements file. The ad-hoc build can never hold a persistent grant and is never shipped.
set -euo pipefail
out="${1:?usage: build-awinput.sh <out-dir> [identity]}"
identity="${2:--}"
here="$(cd "$(dirname "$0")/.." && pwd)"
src="$here/helpers/awinput"
app="$out/AWInput.app"
arch="${AWINPUT_ARCH:-arm64}"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$src/Info.plist" "$app/Contents/Info.plist"
swiftc -O -swift-version 5 -target "$arch-apple-macos13.0" \
  -framework Cocoa -framework ApplicationServices -framework ScreenCaptureKit \
  -o "$app/Contents/MacOS/AWInput" "$src/main.swift"
if [ "$identity" = "-" ]; then
  codesign --force --options runtime --timestamp=none --entitlements "$src/AWInput.entitlements" --sign - "$app"
else
  codesign --force --options runtime --timestamp --entitlements "$src/AWInput.entitlements" --sign "$identity" "$app"
fi
codesign --verify --strict --verbose=2 "$app"
echo "built $app"
