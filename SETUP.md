# Setup Guide

This guide covers provisioning the Ubuntu VM, configuring the Discord bot, setting up nginx, and deploying the Firefox extension.

## Prerequisites

- **Ubuntu VM** (22.04+ recommended) or Kasm container with desktop environment
- **Plex Media Server** accessible on the LAN (e.g., TrueNAS at `192.168.xxx.xxx:xxxxx`)
- **Discord Bot** application created at [discord.com/developers](https://discord.com/developers/applications)
- **Domain** with SSL (via Swag, Caddy, or similar reverse proxy)
- **Node.js 20+** and **Python 3.10+**

## 1. Create the Discord Bot

1. Go to [Discord Developer Portal](https://discord.com/developers/applications) and create a new application
2. Go to **Bot** tab, click **Reset Token**, and copy the token
3. Enable these **Privileged Gateway Intents**: Message Content, Server Members, Presence
4. Go to **OAuth2 > URL Generator**, select scopes: `bot`, `applications.commands`
5. Select permissions: Send Messages, Use Slash Commands, Embed Links, Connect, Speak
6. Copy the generated URL and invite the bot to your Discord server
7. Note your **Client ID** (from General Information) and **Guild ID** (right-click your server > Copy Server ID)

## 2. Get Plex Credentials

### Plex Token

1. Sign in to Plex Web at `http://<plex-ip>:xxxxx/web`
2. Open any media item, click the `...` menu, and select **Get Info**
3. Click **View XML** — the URL contains `X-Plex-Token=<your-token>`

Alternatively:

```bash
curl -s "https://plex.tv/users/sign_in.json" \
  -X POST \
  -H "X-Plex-Client-Identifier: plex-discord-bot" \
  -d "user[login]=YOUR_EMAIL&user[password]=YOUR_PASSWORD" \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['user']['authToken'])"
```

### Machine Identifier

```bash
curl -s "http://<plex-ip>:xxxxxx/identity" | grep machineIdentifier
```

## 3. Automated VM Setup

The install script handles everything on the Ubuntu VM:

```bash
git clone <this-repo> /tmp/plex-discord-setup
cd /tmp/plex-discord-setup
sudo bash ubuntu-vm-install.sh
```

This performs 13 steps:

1. Installs system packages (PipeWire, Firefox, Python, GStreamer)
2. Installs Node.js 20 via NodeSource
3. Installs Python packages (websockets, aiohttp, aiofiles)
4. Creates directory structure at `/opt/plex-discord/`
5. Copies project files
6. Installs bot npm dependencies
7. Copies `.env` templates
8. Generates self-signed SSL certificate
9. Configures Firefox enterprise policies + preferences
10. Builds the Firefox extension XPI
11. Creates systemd services
12. Enables and starts all services

## 4. Configure Environment Files

### Root `.env` (`/opt/plex-discord/.env`)

This is read by the Python WebSocket server:

```bash
# Plex server connection
IP=192.168.xxx.xxx
PORT=xxxxx
PLEX_TOKEN=your-plex-token-here

# IPC socket for inter-process communication
IPC_SOCKET_PATH=/tmp/plex-discord-ipc.sock
```

| Variable | Description | Default |
|----------|-------------|---------|
| `IP` | Plex server IP address | `192.168.xxx.xxx` |
| `PORT` | Plex server port | `xxxxx` |
| `PLEX_TOKEN` | Plex authentication token | (required) |
| `IPC_SOCKET_PATH` | Unix socket for IPC relay | `/tmp/plex-discord-ipc.sock` |

### Bot `.env` (`/opt/plex-discord/plex-discord-bot/.env`)

```bash
# Discord bot credentials
TOKEN=your-discord-bot-token
CLIENT_ID=your-discord-client-id
GUILD_ID=your-discord-guild-id
ROLE_ID=optional-role-id-for-access-control

# Plex server
IP=192.168.xxx.xxx
PORT=xxxxx
PLEX_TOKEN=your-plex-token
MACHINE_IDENT=your-plex-machine-identifier

# Connection to WebSocket server on Ubuntu VM
DISCORD_BOT_WS_URL=wss://discord.yourdomain.com/discord
PLEX_API_PROXY=https://discord.yourdomain.com/plex-api

# Optional: Cloudflare Access (if using Zero Trust)
# CF_ACCESS_CLIENT_ID=your-cf-client-id
# CF_ACCESS_CLIENT_SECRET=your-cf-client-secret
```

### Multi-VM Mode (optional)

If you run separate VMs for different Discord servers:

```bash
GUILD_VM_CONFIG='{"111111111111":{"wsUrl":"wss://vm1.example.com/discord","proxyUrl":"https://vm1.example.com/plex-api","ip":"192.168.xxx.xxx","port":"xxxxx","plexToken":"token1","machineIdent":"id1"}}'
```

## 5. Configure nginx Reverse Proxy

Copy and edit the nginx config:

```bash
cp discord-websocket-nginx.conf.example discord-websocket-nginx.conf
```

If using **Swag** (Linuxserver.io):

```bash
cp discord-websocket-nginx.conf /config/nginx/proxy-confs/discord.subdomain.conf
```

Edit the upstream IPs to match your Ubuntu VM:

```nginx
upstream discord_websocket {
    server 192.168.xxx.xxx:8765;  # Ubuntu VM WebSocket
}

upstream plex_api_proxy {
    server 192.168.xxx.xxx:8080;  # Ubuntu VM HTTP API
}
```

Update the `server_name` to your domain:

```nginx
server_name discord.yourdomain.com;
```

Restart nginx:

```bash
docker restart swag  # if using Swag
# or
sudo systemctl restart nginx
```

### Endpoints

| URL Path | Upstream | Purpose |
|----------|----------|---------|
| `/discord` | `ws://VM:8765` | WebSocket for Discord bot |
| `/plex-api/` | `http://VM:8080` | HTTP API (search, playQueues, identity) |
| `/` | - | Health check (returns 200) |

## 6. Build the Firefox Extension

The extension is built during `ubuntu-vm-install.sh`, but to rebuild manually:

```bash
cd /opt/plex-discord/plex-firefox-ext
npm install
node build-xpi.js
# Output: plex-discord-control@local.xpi
```

The extension is auto-installed via Firefox enterprise policy at `/usr/lib/firefox/distribution/policies.json`.

To manually install: open Firefox, go to `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and select the XPI.

### Extension Configuration

The extension connects to `ws://localhost:8765/browser` by default. To change, set via `browser.storage.local`:

```javascript
// In Firefox console (about:debugging > Inspect extension)
browser.storage.local.set({ WS_URL: 'ws://localhost:8765/browser' });
```

## 7. Start Services

```bash
# Start all services
sudo systemctl start plex-discord.target

# Check status
sudo systemctl status plex-discord-ws8765
sudo systemctl status plex-discord-bot

# View logs
tail -f /var/log/plex-discord/ws8765.log   # WebSocket server
tail -f /var/log/plex-discord/bot.log      # Discord bot
```

### Service Management

```bash
# Restart everything
sudo systemctl restart plex-discord.target

# Restart individual services
sudo systemctl restart plex-discord-ws8765   # WS server + HTTP API
sudo systemctl restart plex-discord-bot      # Discord bot

# Enable auto-start on boot
sudo systemctl enable plex-discord.target
```

## 8. Verify Setup

### Test Plex connectivity from the VM

```bash
# Should return XML with machineIdentifier
curl -s "http://192.168.xxx.xxx:xxxxx/identity"

# Should return JSON search results
source /opt/plex-discord/.env
curl -s "http://192.168.xxx.xxx:xxxxx/search?query=test&X-Plex-Token=$PLEX_TOKEN" | head -c 200
```

### Test the HTTP API

```bash
# Health check
curl -s http://localhost:8080/health
# Expected: {"status": "ok", "service": "plex-discord-server"}

# Search
curl -s "http://localhost:8080/search?query=matrix"
```

### Test via nginx (external)

```bash
curl -s https://discord.yourdomain.com/plex-api/health
curl -s "https://discord.yourdomain.com/plex-api/search?query=matrix"
```

### Test Discord commands

In your Discord server, type:
- `/help` — should show command list
- `/play matrix` — should search and show results
- `/pause` — should pause playback (if something is playing)

## Troubleshooting

### WebSocket commands time out

The Firefox extension may have lost its WebSocket connection. The extension retries with exponential backoff, but if Firefox was restarted:

```bash
# Check if Firefox is running and connected
tail -20 /var/log/plex-discord/ws8765.log | grep -i browser

# Restart Firefox to force reconnect
pkill firefox && sleep 2 && firefox &
```

### Search returns 500 or hangs

The Python HTTP API can't reach Plex:

```bash
# Verify Plex is reachable
curl -s --max-time 5 "http://192.168.xxx.xxx:xxxxx/identity"

# Check the env var name (must be IP, not PLEX_IP)
grep "^IP=" /opt/plex-discord/.env

# Restart after env changes
sudo systemctl restart plex-discord-ws8765
```

### "No Plex tabs found" in extension logs

Firefox doesn't have a Plex tab open:

```bash
# Open Plex in Firefox
firefox "http://192.168.xxx.xxx:xxxxx/web" &
```

### Commands reach server but Firefox doesn't respond

Check browser client count in the server log:

```bash
tail -50 /var/log/plex-discord/ws8765.log | grep -i "browser\|client"
```

If `Browser clients connected: 0`, the extension isn't connected. Restart Firefox.

### Audio not working

PipeWire must be running for audio in the headless VM:

```bash
systemctl --user status pipewire.service
systemctl --user restart pipewire.service
```

### Extension not auto-installing

Check Firefox enterprise policies:

```bash
cat /usr/lib/firefox/distribution/policies.json
ls -la /opt/plex-discord/plex-firefox-ext/*.xpi
```

## Network Diagram

```
Internet
  |
  v
Cloudflare (DNS + proxy)
  |
  v
nginx / Swag (SSL termination, ports 80/443)
  |
  ├── /discord  ──>  ws://192.168.xxx.xxx:8765  (WebSocket server)
  ├── /plex-api/ ──> http://192.168.xxx.xxx:8080 (HTTP API server)
  |
  v
Ubuntu VM (192.168.xxx.xxx)
  ├── plex-discord-server.py  (ports 8765 + 8080)
  ├── websocket-proxy.py      (port 8766, WSS)
  ├── Firefox + extension     (ws://localhost:8765/browser)
  └── PipeWire audio
        |
        v (LAN)
Plex Media Server (192.168.xxx.xxx:xxxxx)
  └── TrueNAS / host machine
```
