#!/bin/bash
# Builds Orchestrator.app into ~/Applications. Run it again after you change any code.
set -euo pipefail
cd "$(dirname "$0")"

APP="$HOME/Applications/Orchestrator.app"

command -v swiftc >/dev/null || { echo "swiftc not found. Run: xcode-select --install   then try again."; exit 1; }
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node.js not found. Install it (for example: brew install node), then try again."; exit 1; }
NODE="$(cd "$(dirname "$NODE")" && pwd -P)/$(basename "$NODE")"

for tool in git gh opencode claude codex; do
  if command -v "$tool" >/dev/null; then echo "  found  $tool"; else echo "  missing $tool (the app works without it, but that feature will be off)"; fi
done

# Quit a running copy first so the new build replaces it cleanly.
osascript -e 'tell application "Orchestrator" to quit' >/dev/null 2>&1 || true
sleep 1

echo "Building $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/server"
swiftc -O mac/main.swift -o "$APP/Contents/MacOS/Orchestrator" -framework Cocoa -framework WebKit

cp server.js "$APP/Contents/Resources/server/"
cp model-catalog.js "$APP/Contents/Resources/server/"
cp provider-settings.js "$APP/Contents/Resources/server/"
cp -R public "$APP/Contents/Resources/server/public"
printf '%s' "$NODE" > "$APP/Contents/Resources/node-path.txt"
printf '%s' "$PATH" > "$APP/Contents/Resources/shell-path.txt"   # so the app finds opencode, claude, codex and gh like your Terminal does

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Orchestrator</string>
  <key>CFBundleDisplayName</key><string>Orchestrator</string>
  <key>CFBundleIdentifier</key><string>local.orchestrator.app</string>
  <key>CFBundleExecutable</key><string>Orchestrator</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST

codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || echo "  (ad-hoc signing skipped)"
echo "Done. Opening Orchestrator…"
open "$APP"
