#!/bin/bash
# Install native messaging host for OpenCode Chrome Bridge
# Usage: ./install.sh <extension-id>

EXT_ID="${1:-EXTENSION_ID_HERE}"
HOST_NAME="com.opencode.chrome_bridge"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_PATH="$SCRIPT_DIR/native-host.sh"
MANIFEST_DIR="$HOME/.config/google-chrome/NativeMessagingHosts"

mkdir -p "$MANIFEST_DIR"

cat > "$MANIFEST_DIR/$HOST_NAME.json" << EOF
{
  "name": "$HOST_NAME",
  "description": "OpenCode Chrome Bridge Native Host",
  "path": "$HOST_PATH",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF

echo "✓ Native messaging host installé: $MANIFEST_DIR/$HOST_NAME.json"
echo "  Extension ID: $EXT_ID"
echo "  Host path: $HOST_PATH"
echo ""
echo "Recharge l'extension dans chrome://extensions/ pour activer."
