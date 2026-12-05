#!/usr/bin/env bash
set -e
export LOCAL_MEDIA_DIR="${LOCAL_MEDIA_DIR:-$(pwd)/uploads}"
export LOCAL_API_BASE_URL="${LOCAL_API_BASE_URL:-http://127.0.0.1:8080}"
export DISCORD_BOT_WS_URL="${DISCORD_BOT_WS_URL:-ws://127.0.0.1:8765/discord}"
mkdir -p "$LOCAL_MEDIA_DIR"

pkill -f plex-discord-server.py || true
python3 plex-discord-server.py --port 8765 &
SERVER_PID=$!
sleep 2

DISP=":$(ls /tmp/.X11-unix/ 2>/dev/null | head -n 1 | tr -d 'X')"
if command -v google-chrome >/dev/null 2>&1 && [ "$DISP" != ":" ]; then
  DISPLAY="$DISP" DBUS_SESSION_BUS_ADDRESS=/dev/null google-chrome --no-sandbox --disable-gpu --disable-dev-shm-usage --ozone-platform=x11 --user-data-dir=$HOME/.chrome-vc https://discord.com/app http://127.0.0.1:8080/local/player >/dev/null 2>&1 &
fi

cd plex-discord-bot
npm run register || true
npm start
kill $SERVER_PID 2>/dev/null || true
