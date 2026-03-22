# Plex Discord Screenshare with Controls!

Control Plex playback, play films/shows from Discord slash commands via a headless Ubuntu VM running Firefox. Media plays in the browser and is screen-shared to a Discord voice channel, giving everyone in the call a synchronized viewing experience.

## Architecture

```
Discord Server (users type /play, /pause, /skip, etc.)
       |
       v
+------------------+        WSS (Cloudflare + nginx)        +----------------------------+
|  Discord Bot     | -------------------------------------> |  Ubuntu VM / Kasm Container |
|  (Node.js, VPS)  |                                        |                            |
|                  |        HTTPS (nginx /plex-api/)         |  plex-discord-server.py    |
|  PlexAPI.js ---- | -------------------------------------> |    - WS relay (port 8765)  |
|  WebSocketClient |                                        |    - HTTP API (port 8080)  |
+------------------+                                        |                            |
                                                            |  Firefox + Extension       |
                                                            |    - background.js (WS)    |
                                                            |    - content.js (DOM ctrl) |
                                                            |                            |
                                                            |  Plex Web Player           |
                                                            |    <video> element         |
                                                            +--------------|-------------+
                                                                           |
                                                                   LAN / bridge
                                                                           |
                                                            +--------------v-------------+
                                                            |  Plex Media Server         |
                                                            |  (TrueNAS / host machine)  |
                                                            |  port 32400                |
                                                            +----------------------------+
```

### Data Flow

**Playback commands** (pause, skip, resume, volume):

```
Discord slash command
  -> Bot sends JSON via WebSocket
  -> nginx (WSS termination, /discord)
  -> plex-discord-server.py (port 8765)
  -> Firefox extension background.js (WS client on /browser)
  -> content.js injects into Plex tab, manipulates <video> DOM
```

**Search and play** (/play command):

```
Discord /play "movie name"
  -> Bot HTTP request to /plex-api/search?query=...
  -> nginx reverse proxy
  -> plex-discord-server.py HTTP API (port 8080)
  -> Plex server REST API (port 32400)
  -> Results returned to bot
  -> Bot shows select menu in Discord
  -> User picks title
  -> Bot sends playMedia via WebSocket (same flow as above)
  -> content.js navigates to media page, clicks Play, enters fullscreen
```

## Components

| Component | Language | Location | Purpose |
|-----------|----------|----------|---------|
| Discord Bot | Node.js | `plex-discord-bot/` | Slash commands, user interaction |
| WebSocket + HTTP Server | Python | `plex-discord-server.py` | Message relay, Plex API proxy |
| WSS Proxy | Python | `websocket-proxy.py` | SSL termination for WebSocket |
| Firefox Extension | JavaScript | `plex-firefox-ext/` | Browser automation, player control |
| nginx Config | nginx | `discord-websocket-nginx.conf` | Reverse proxy (WSS + HTTP) |
| Install Script | Bash | `ubuntu-vm-install.sh` | Automated VM provisioning |

## Directory Structure

```
virtualmachine-discord-screenshare/
├── plex-discord-bot/                 # Discord bot (Node.js)
│   ├── src/
│   │   ├── Commands/                 # Slash commands (play, pause, skip, etc.)
│   │   ├── Events/                   # Discord event handlers
│   │   ├── Structures/               # Bot client framework
│   │   └── Utilities/                # PlexAPI, WebSocketClient, VMRouter
│   ├── package.json
│   └── .env                          # Bot secrets
├── plex-firefox-ext/                 # Firefox extension
│   ├── manifest.json                 # WebExtensions v3 manifest
│   ├── background.js                 # WS client, command router
│   ├── content.js                    # DOM player control
│   ├── build-xpi.js                  # XPI packager
│   └── plex-discord-control@local.xpi
├── plex-discord-server.py            # Python WS server + HTTP API
├── websocket-proxy.py                # WSS termination proxy
├── ubuntu-vm-install.sh              # Full VM setup (13 steps)
├── ubuntu-vm-startup.sh              # Session startup (PipeWire, Firefox)
├── discord-websocket-nginx.conf      # nginx reverse proxy config
├── .env                              # Root config (network, SSL, Plex)
└── SETUP.md                          # Detailed setup guide
```

## Discord Commands

| Command | Description |
|---------|-------------|
| `/play <query>` | Search Plex library, pick from results, start playback |
| `/pause` | Pause current playback |
| `/resume` | Resume playback |
| `/skip` | Skip to next track |
| `/previous` | Go to previous track |
| `/status` | Show current playback info |
| `/help` | Display available commands |
| `/suggest` | AI-powered content suggestion |

## Services (systemd)

The install script creates these services on the Ubuntu VM:

| Service | Port | Role |
|---------|------|------|
| `plex-discord-ws8765` | 8765 (WS) + 8080 (HTTP) | WebSocket relay + Plex API proxy |
| `plex-discord-ws8764` | 8764 (WS) | Secondary WS endpoint |
| `plex-discord-proxy` | 8766 (WSS) | SSL termination proxy |
| `plex-discord-bot` | - | Discord bot process |
| `plex-discord.target` | - | Manage all services together |

```bash
# Manage all services
sudo systemctl restart plex-discord.target

# View logs
tail -f /var/log/plex-discord/ws8765.log
tail -f /var/log/plex-discord/bot.log
```

## Quick Start

See [SETUP.md](SETUP.md) for the full setup guide.

**Prerequisites:** Ubuntu VM (or Kasm container), Plex server on LAN, Discord bot token, domain with SSL (nginx/Swag).

```bash
# On the Ubuntu VM
git clone <this-repo> /tmp/plex-discord-setup
cd /tmp/plex-discord-setup
sudo bash ubuntu-vm-install.sh
# Edit /opt/plex-discord/.env and /opt/plex-discord/plex-discord-bot/.env
sudo systemctl restart plex-discord.target
```

## Technologies

- **Node.js 20** + discord.js v14 - Discord bot
- **Python 3** + websockets 13 + aiohttp 3.9 - WebSocket server and HTTP API
- **Firefox** + WebExtensions Manifest V3 - Browser automation
- **PipeWire** - Audio routing in headless VM
- **nginx/Swag** - SSL reverse proxy
- **systemd** - Service management