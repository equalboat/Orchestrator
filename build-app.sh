#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

MODE="${1:-}"
if [[ "$MODE" != "" && "$MODE" != "--dmg" ]] || [[ $# -gt 2 ]]; then
  echo "Usage: $0 [--dmg [output-directory]]" >&2
  exit 2
fi

command -v swiftc >/dev/null || { echo 'Install the Xcode Command Line Tools first.' >&2; exit 1; }
STAGING="$(mktemp -d "${TMPDIR:-/tmp}/orchestrator-build.XXXXXXXX")"
trap 'find "$STAGING" -depth -delete' EXIT
APP="$STAGING/Orchestrator.app"
RESOURCES="$APP/Contents/Resources"
mkdir -p "$APP/Contents/MacOS" "$RESOURCES/server"

for tool in git gh opencode claude codex; do
  if command -v "$tool" >/dev/null; then echo "  found  $tool"; else echo "  missing $tool (the app works without it, but that feature will be off)"; fi
done

VERSION=1.2.0
ARCH="$(uname -m)"
if [[ "$MODE" == --dmg ]]; then
  ARCH=arm64
fi
TARGET_ARGS=(-target "$ARCH-apple-macos13.0")
if [[ "$MODE" == --dmg ]]; then
  TARGET_ARGS+=(-target-cpu apple-m6)
fi
swiftc -O "${TARGET_ARGS[@]}" mac/main.swift \
  -o "$APP/Contents/MacOS/Orchestrator" -framework Cocoa -framework WebKit

ICONSET="$STAGING/AppIcon.iconset"
mkdir "$ICONSET"
for size in 16 32 128 256 512; do
  sips -s format png -z "$size" "$size" mac/AppIcon.jpg --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  pixels=$((size * 2))
  sips -s format png -z "$pixels" "$pixels" mac/AppIcon.jpg --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$RESOURCES/AppIcon.icns"

cp server.js "$RESOURCES/server/"
cp model-catalog.js "$RESOURCES/server/"
cp provider-settings.js "$RESOURCES/server/"
cp -R public "$RESOURCES/server/public"
if [[ "$MODE" == --dmg ]]; then
  NODE_VERSION=24.23.0
  NODE_SHA256=fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6
  NODE_FOLDER="node-v$NODE_VERSION-darwin-arm64"
  NODE_ARCHIVE="$STAGING/$NODE_FOLDER.tar.gz"
  echo "Downloading the Apple silicon Node.js runtime…"
  curl -fLsS --retry 2 --connect-timeout 15 --max-time 120 \
    "https://nodejs.org/dist/v$NODE_VERSION/$NODE_FOLDER.tar.gz" -o "$NODE_ARCHIVE"
  printf '%s  %s\n' "$NODE_SHA256" "$NODE_ARCHIVE" | shasum -a 256 -c -
  tar -xzf "$NODE_ARCHIVE" -C "$STAGING" "$NODE_FOLDER/bin/node" "$NODE_FOLDER/LICENSE"
  mkdir "$RESOURCES/runtime"
  cp "$STAGING/$NODE_FOLDER/bin/node" "$RESOURCES/runtime/"
  cp "$STAGING/$NODE_FOLDER/LICENSE" "$RESOURCES/runtime/Node-LICENSE.txt"
  codesign --force --sign - "$RESOURCES/runtime/node"
else
  NODE="$(command -v node || true)"
  if [[ -z "$NODE" ]]; then echo 'Install Node.js first.' >&2; exit 1; fi
  printf '%s' "$NODE" > "$RESOURCES/node-path.txt"
  printf '%s' "$PATH" > "$RESOURCES/shell-path.txt"
fi

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Orchestrator</string>
  <key>CFBundleDisplayName</key><string>Orchestrator</string>
  <key>CFBundleIdentifier</key><string>local.orchestrator.app</string>
  <key>CFBundleExecutable</key><string>Orchestrator</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>3</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSRequiresNativeExecution</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST
codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"

if [[ "$MODE" == --dmg ]]; then
  OUTPUT_DIR="${2:-$PWD/dist}"
  mkdir -p "$OUTPUT_DIR" "$STAGING/disk"
  OUTPUT_DIR="$(cd "$OUTPUT_DIR" && pwd -P)"
  mv "$APP" "$STAGING/disk/"
  ln -s /Applications "$STAGING/disk/Applications"
  DMG="$OUTPUT_DIR/Orchestrator-$VERSION-M6.dmg"
  hdiutil create -ov -format UDZO -volname Orchestrator -srcfolder "$STAGING/disk" "$DMG"
  hdiutil verify "$DMG"
  printf '\nCreated %s\n' "$DMG"
else
  osascript -e 'tell application id "local.orchestrator.app" to quit' >/dev/null 2>&1 || true
  mkdir -p "$HOME/Applications"
  rsync -a --delete "$APP/" "$HOME/Applications/Orchestrator.app/"
  open "$HOME/Applications/Orchestrator.app"
fi
