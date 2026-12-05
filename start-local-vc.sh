#!/usr/bin/env bash
set -e
export LOCAL_MEDIA_DIR="${LOCAL_MEDIA_DIR:-$(pwd)/uploads}"
export LOCAL_PLAYER_DISPLAY="${LOCAL_PLAYER_DISPLAY:-:1}"
export LOCAL_API_BASE_URL="${LOCAL_API_BASE_URL:-http://127.0.0.1:8080}"
export DISCORD_BOT_WS_URL="${DISCORD_BOT_WS_URL:-ws://127.0.0.1:8765/discord}"
export PLEX_SERVER_URL="${PLEX_SERVER_URL:-http://127.0.0.1:32400}"
export PLEX_TOKEN="${PLEX_TOKEN:-local-only}"

mkdir -p "$LOCAL_MEDIA_DIR"
python3 plex-discord-server.py --port 8765 &
SERVER_PID=$!
sleep 2

cd plex-discord-bot
npm run register || true
npm start

kill $SERVER_PID 2>/dev/null || true
