#!/bin/bash
# ==============================================================================
# Plex Discord Control — Ubuntu VM Installation Script
# ==============================================================================
# Run ONCE with sudo to install, configure, and enable auto-start for:
#   • plex-discord-server  (WebSocket server — Discord bot, port 8765)
#   • plex-discord-server  (WebSocket server — Firefox extension, port 8764)
#   • websocket-proxy      (SSL/WSS proxy, port 8766)
#   • plex-discord-bot     (Node.js Discord bot)
#   • Firefox              (with plex-discord-control extension + PipeWire prefs)
#   • PipeWire audio stack
#   • Vesktop              (Discord client)
#   • discord-rich-presence-plex  (github.com/phin05/discord-rich-presence-plex)
#
# Usage:
#   sudo bash ubuntu-vm-install.sh
#
# All services are registered as systemd units and start automatically on boot.
# Logs: /var/log/plex-discord/
# Config: /opt/plex-discord/.env  (edit with your actual credentials)
# ==============================================================================

set -euo pipefail
IFS=$'\n\t'

# ── Colors ─────────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'

info()    { echo -e "${GREEN}[✓]${NC} $*"; }
warn()    { echo -e "${YELLOW}[!]${NC} $*"; }
section() { echo -e "\n${CYAN}${BOLD}── $* ──${NC}"; }
fail()    { echo -e "${RED}[✗] $*${NC}" >&2; exit 1; }

# ── Root check ─────────────────────────────────────────────────────────────────
[ "$EUID" -ne 0 ] && fail "Run with sudo:  sudo bash $0"

# ── Detect real user ───────────────────────────────────────────────────────────
REAL_USER="${SUDO_USER:-}"
if [ -z "$REAL_USER" ] || [ "$REAL_USER" = "root" ]; then
    read -rp "Username to run services as (not root): " REAL_USER
fi
REAL_HOME=$(getent passwd "$REAL_USER" | cut -d: -f6) \
    || fail "Cannot find home directory for user: $REAL_USER"

# ── Paths ──────────────────────────────────────────────────────────────────────
INSTALL_DIR="/opt/plex-discord"
LOG_DIR="/var/log/plex-discord"
SSL_DIR="$INSTALL_DIR/ssl"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo
echo -e "${BOLD}Plex Discord Control — Ubuntu VM Installer${NC}"
echo "──────────────────────────────────────────────"
echo "  User:         $REAL_USER"
echo "  Home:         $REAL_HOME"
echo "  Source:       $SCRIPT_DIR"
echo "  Install dir:  $INSTALL_DIR"
echo "  Log dir:      $LOG_DIR"
echo

# ==============================================================================
section "1/13  System packages"
# ==============================================================================
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq

# Core tools
apt-get install -y --no-install-recommends \
    curl wget git unzip jq openssl net-tools \
    python3 python3-pip python3-venv \
    firefox \
    vlc \
    gawk

# PipeWire audio stack (mirrors Dockerfile)
apt-get install -y --no-install-recommends \
    pipewire \
    pipewire-audio-client-libraries \
    pipewire-pulse \
    pipewire-alsa \
    pipewire-jack \
    wireplumber \
    libpipewire-0.3-0 \
    libspa-0.2-modules \
    pulseaudio-utils \
    alsa-utils \
    gstreamer1.0-pipewire \
    gstreamer1.0-plugins-base \
    gstreamer1.0-plugins-good \
    gstreamer1.0-plugins-bad \
    gstreamer1.0-plugins-ugly \
    gstreamer1.0-libav \
    ffmpeg \
    v4l-utils

# VA-API hardware acceleration (optional — mirrors Dockerfile)
apt-get install -y --no-install-recommends \
    libva2 libva-drm2 libva-x11-2 mesa-va-drivers vainfo 2>/dev/null \
    || warn "VA-API packages unavailable on this platform (optional, continuing)"

info "System packages installed"

# ==============================================================================
section "2/13  Node.js 20"
# ==============================================================================
if ! command -v node &>/dev/null \
   || [[ "$(node --version 2>/dev/null | sed 's/v//' | cut -d. -f1)" -lt 18 ]]; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1
    apt-get install -y nodejs >/dev/null
fi
info "Node.js $(node --version) ready"

# ==============================================================================
section "3/13  Python packages (websockets 13.0, aiohttp, aiofiles)"
# ==============================================================================
pip3 install --no-cache-dir --break-system-packages \
    websockets==13.0 \
    aiohttp==3.9.1 \
    aiofiles==23.2.1
info "Python packages installed"

# ==============================================================================
section "4/13  Directory structure"
# ==============================================================================
mkdir -p "$INSTALL_DIR"/{ssl,plex-discord-bot,plex-firefox-ext}
mkdir -p "$LOG_DIR"
chown -R "$REAL_USER:$REAL_USER" "$INSTALL_DIR" "$LOG_DIR"
info "Directories created"

# ==============================================================================
section "5/13  Copy project files"
# ==============================================================================
cp "$SCRIPT_DIR/plex-discord-server.py" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/websocket-proxy.py"     "$INSTALL_DIR/"

[ -d "$SCRIPT_DIR/plex-discord-bot" ] \
    && cp -r "$SCRIPT_DIR/plex-discord-bot/." "$INSTALL_DIR/plex-discord-bot/"

[ -d "$SCRIPT_DIR/plex-firefox-ext" ] \
    && cp -r "$SCRIPT_DIR/plex-firefox-ext/." "$INSTALL_DIR/plex-firefox-ext/"

chmod +x "$INSTALL_DIR/plex-discord-server.py" "$INSTALL_DIR/websocket-proxy.py"
chown -R "$REAL_USER:$REAL_USER" "$INSTALL_DIR"
info "Project files copied"

# ==============================================================================
section "6/13  npm packages for Discord bot"
# ==============================================================================
if [ -f "$INSTALL_DIR/plex-discord-bot/package.json" ]; then
    su - "$REAL_USER" -c \
        "cd '$INSTALL_DIR/plex-discord-bot' && npm install --silent 2>/dev/null"
    info "npm packages installed"
else
    warn "plex-discord-bot/package.json not found — skipping npm install"
fi

# ==============================================================================
section "7/13  Environment (.env) files"
# ==============================================================================

# ── Main .env ──────────────────────────────────────────────────────────────────
if [ ! -f "$INSTALL_DIR/.env" ]; then
    if [ -f "$SCRIPT_DIR/.env" ]; then
        cp "$SCRIPT_DIR/.env" "$INSTALL_DIR/.env"
        info "Copied .env from project root"
    elif [ -f "$SCRIPT_DIR/.env.example" ]; then
        cp "$SCRIPT_DIR/.env.example" "$INSTALL_DIR/.env"
        warn "Copied .env.example as .env — fill in your actual credentials"
    fi
else
    info ".env already exists — skipping copy"
fi

# ── Bot .env ───────────────────────────────────────────────────────────────────
if [ ! -f "$INSTALL_DIR/plex-discord-bot/.env" ]; then
    if [ -f "$SCRIPT_DIR/plex-discord-bot/.env" ]; then
        cp "$SCRIPT_DIR/plex-discord-bot/.env" "$INSTALL_DIR/plex-discord-bot/.env"
        info "Copied bot .env"
    elif [ -f "$SCRIPT_DIR/plex-discord-bot/.env.example" ]; then
        cp "$SCRIPT_DIR/plex-discord-bot/.env.example" "$INSTALL_DIR/plex-discord-bot/.env"
        warn "Copied bot .env.example — fill in TOKEN, CLIENT_ID, GUILD_ID, PLEX_TOKEN, etc."
    fi
else
    info "Bot .env already exists — skipping copy"
fi

chown "$REAL_USER:$REAL_USER" "$INSTALL_DIR/.env" \
    "$INSTALL_DIR/plex-discord-bot/.env" 2>/dev/null || true

# ==============================================================================
section "8/13  SSL certificate (self-signed)"
# ==============================================================================
SSL_CERT="$SSL_DIR/server.pem"

if [ ! -f "$SSL_CERT" ]; then
    HOSTNAME_VAL=$(hostname)
    HOST_IP=$(hostname -I | awk '{print $1}')

    openssl req -x509 -nodes -newkey rsa:2048 \
        -keyout "$SSL_DIR/server.key" \
        -out    "$SSL_DIR/server.crt" \
        -days 3650 \
        -subj "/C=US/ST=VA/L=None/O=None/OU=Plex/CN=${HOSTNAME_VAL}/emailAddress=none@none.none" \
        -addext "subjectAltName=DNS:${HOSTNAME_VAL},DNS:localhost,IP:127.0.0.1,IP:${HOST_IP}" \
        2>/dev/null

    # Combine into single PEM (matches Kasm self.pem convention used by websocket-proxy)
    cat "$SSL_DIR/server.key" "$SSL_DIR/server.crt" > "$SSL_CERT"
    chmod 640 "$SSL_CERT" "$SSL_DIR/server.key" "$SSL_DIR/server.crt"
    chown -R "$REAL_USER:$REAL_USER" "$SSL_DIR"
    info "SSL certificate generated at $SSL_CERT"
else
    info "SSL certificate already exists — skipping generation"
fi

# ==============================================================================
section "9/13  Firefox — extension + preferences"
# ==============================================================================
XPI_PATH="$INSTALL_DIR/plex-firefox-ext/plex-discord-control@local.xpi"
FIREFOX_POLICIES_DIR="/usr/lib/firefox/distribution"
mkdir -p "$FIREFOX_POLICIES_DIR"

# Enterprise policy: force-install the extension + allow screenshare + media
if [ -f "$XPI_PATH" ]; then
    cat > "$FIREFOX_POLICIES_DIR/policies.json" << EOF
{
  "policies": {
    "ExtensionSettings": {
      "plex-discord-control@local": {
        "installation_mode": "force_installed",
        "install_url": "file://${XPI_PATH}"
      }
    },
    "Permissions": {
      "Camera":     { "Allow": ["https://*", "http://*"] },
      "Microphone": { "Allow": ["https://*", "http://*"] }
    },
    "Preferences": {
      "media.navigator.mediadatadecoder_vpx_enabled": true,
      "media.peerconnection.enabled": true,
      "media.getusermedia.screensharing.enabled": true,
      "media.getusermedia.browser.enabled": true,
      "media.getusermedia.audiocapture.enabled": true,
      "media.navigator.permission.disabled": true
    }
  }
}
EOF
    info "Firefox enterprise policy set (extension will auto-install on first launch)"
else
    warn "Firefox extension XPI not found at $XPI_PATH — set media prefs only"
    cat > "$FIREFOX_POLICIES_DIR/policies.json" << 'EOF'
{
  "policies": {
    "Permissions": {
      "Camera":     { "Allow": ["https://*", "http://*"] },
      "Microphone": { "Allow": ["https://*", "http://*"] }
    },
    "Preferences": {
      "media.navigator.mediadatadecoder_vpx_enabled": true,
      "media.peerconnection.enabled": true,
      "media.getusermedia.screensharing.enabled": true,
      "media.getusermedia.browser.enabled": true,
      "media.getusermedia.audiocapture.enabled": true,
      "media.navigator.permission.disabled": true
    }
  }
}
EOF
fi

# user.js template — applied to every Firefox profile at session startup
cat > "$INSTALL_DIR/firefox-user.js" << 'EOF'
// Plex Discord Control — Firefox user preferences
// Applied to all profiles at session startup by plex-discord-session.service

// WebSocket — allow mixed content for local WS servers
user_pref("dom.security.https_only_mode", false);
user_pref("security.mixed_content.block_active_content", false);
user_pref("security.OCSP.enabled", 0);
user_pref("security.cert_pinning.enforcement_level", 0);
user_pref("security.fileuri.strict_origin_policy", false);

// PipeWire audio backend (mirrors Dockerfile preference)
user_pref("media.cubeb.backend", "pipewire");
user_pref("media.cubeb.sandbox", false);

// Screen sharing
user_pref("media.getusermedia.screensharing.enabled", true);
user_pref("media.getusermedia.browser.enabled", true);
user_pref("media.getusermedia.audiocapture.enabled", true);
user_pref("media.navigator.permission.disabled", true);

// Autoplay
user_pref("media.autoplay.default", 0);
EOF

chown "$REAL_USER:$REAL_USER" "$INSTALL_DIR/firefox-user.js"
info "Firefox user.js template created"

# ==============================================================================
section "10/13  Vesktop (Discord client)"
# ==============================================================================
if ! command -v vesktop &>/dev/null; then
    VESKTOP_VER="1.6.1"
    VESKTOP_URL="https://github.com/Vencord/Vesktop/releases/download/v${VESKTOP_VER}/vesktop_${VESKTOP_VER}_amd64.deb"
    VESKTOP_DEB="/tmp/vesktop_${VESKTOP_VER}.deb"

    if wget -q --timeout=90 -O "$VESKTOP_DEB" "$VESKTOP_URL" 2>/dev/null; then
        apt-get install -y "$VESKTOP_DEB" >/dev/null
        rm -f "$VESKTOP_DEB"
        info "Vesktop $VESKTOP_VER installed"
    else
        warn "Could not download Vesktop — install Discord/Vesktop manually after setup"
    fi
else
    info "Vesktop already installed"
fi

# ==============================================================================
section "11/14  Discord Rich Presence for Plex (phin05/discord-rich-presence-plex)"
# ==============================================================================
RPC_DIR="$INSTALL_DIR/discord-rich-presence-plex"

if [ -d "$RPC_DIR/.git" ]; then
    info "discord-rich-presence-plex already cloned — pulling latest..."
    su - "$REAL_USER" -c "git -C '$RPC_DIR' pull --ff-only 2>/dev/null" \
        && info "Updated to latest" || warn "git pull failed — continuing with existing version"
else
    rm -rf "$RPC_DIR"
    git clone --depth 1 https://github.com/phin05/discord-rich-presence-plex.git "$RPC_DIR" \
        && info "Cloned discord-rich-presence-plex" \
        || fail "Failed to clone discord-rich-presence-plex — check network connectivity"
    chown -R "$REAL_USER:$REAL_USER" "$RPC_DIR"
fi

# Create a venv inside the repo and install dependencies into it
# (avoids system-pip restrictions on Ubuntu 24.04+ and keeps deps isolated)
RPC_VENV="$RPC_DIR/.venv"
info "Creating Python venv at $RPC_VENV..."
python3 -m venv "$RPC_VENV" \
    && info "Venv created" \
    || fail "Failed to create venv — ensure python3-venv is installed"

if [ -f "$RPC_DIR/requirements.txt" ]; then
    "$RPC_VENV/bin/pip" install --no-cache-dir -r "$RPC_DIR/requirements.txt" \
        && info "RPC Python dependencies installed into venv" \
        || warn "Some RPC dependencies failed — check $LOG_DIR/rpc.log on first start"
else
    warn "requirements.txt not found — service may auto-install deps on first run"
fi
chown -R "$REAL_USER:$REAL_USER" "$RPC_VENV"

# Create data directory and config template (user fills in token + server name)
RPC_DATA_DIR="$RPC_DIR/data"
RPC_CONFIG="$RPC_DATA_DIR/config.yaml"
mkdir -p "$RPC_DATA_DIR"

if [ ! -f "$RPC_CONFIG" ]; then
    # Source plex token from .env if available
    PLEX_TOK="${PLEX_TOKEN:-YOUR_PLEX_TOKEN_HERE}"
    PLEX_SRV="${PLEX_SERVER_NAME:-YOUR_PLEX_SERVER_NAME}"

    cat > "$RPC_CONFIG" << EOF
# Discord Rich Presence for Plex — config.yaml
# Full docs: https://github.com/phin05/discord-rich-presence-plex
#
# REQUIRED: Set your Plex token and server name below, then restart:
#   systemctl --user restart plex-discord-rpc
#
# Get your Plex token: https://support.plex.tv/articles/204059436/

logging:
  debug: false
  writeToFile: true

display:
  duration: false
  genres: true
  year: true
  progressMode: "bar"
  posters:
    enabled: true
    maxSize: 256

users:
  - token: "${PLEX_TOK}"
    servers:
      - name: "${PLEX_SRV}"
EOF
    chown -R "$REAL_USER:$REAL_USER" "$RPC_DATA_DIR"
    warn "Created RPC config template at $RPC_CONFIG"
    warn "  → Edit 'token' and 'servers[0].name' before starting the service"
else
    info "RPC config already exists at $RPC_CONFIG — skipping template creation"
fi

# ==============================================================================
section "12/14  Install ubuntu-vm-startup.sh (session script)"
# ==============================================================================
# Copy the project-level startup script into the install dir so systemd can call it.
# If a pre-written ubuntu-vm-startup.sh exists in the project, use it; otherwise
# write it here so the install is self-contained.

STARTUP_DEST="$INSTALL_DIR/ubuntu-vm-startup.sh"

if [ -f "$SCRIPT_DIR/ubuntu-vm-startup.sh" ]; then
    cp "$SCRIPT_DIR/ubuntu-vm-startup.sh" "$STARTUP_DEST"
    info "Copied ubuntu-vm-startup.sh to $STARTUP_DEST"
else
    # Inline fallback — this is also written by the companion script
    cp /dev/stdin "$STARTUP_DEST" << 'STARTUP_PLACEHOLDER'
#!/bin/bash
# Placeholder — replace with ubuntu-vm-startup.sh from the project root
echo "Run ubuntu-vm-startup.sh from the project root to regenerate this file"
STARTUP_PLACEHOLDER
    warn "ubuntu-vm-startup.sh not found in project — wrote placeholder to $STARTUP_DEST"
fi

chmod +x "$STARTUP_DEST"
chown "$REAL_USER:$REAL_USER" "$STARTUP_DEST"

# ==============================================================================
section "13/14  Systemd service files"
# ==============================================================================

# Source env file so we can embed Plex IP/PORT in service definitions
# shellcheck disable=SC1090
[ -f "$INSTALL_DIR/.env" ] && source "$INSTALL_DIR/.env" || true

PLEX_IP="${IP:-${PLEX_IP:-${PLEX_SERVER_IP:-192.168.xxx.xxx}}}"
PLEX_PORT="${PORT:-${PLEX_PORT:-${PLEX_SERVER_PORT:-32400}}}"

# ── plex-discord-ws8765 — Discord bot WS endpoint ─────────────────────────────
cat > /etc/systemd/system/plex-discord-ws8765.service << EOF
[Unit]
Description=Plex Discord WebSocket Server (port 8765 — Discord bot endpoint)
Documentation=https://github.com/f00d4tehg0dz/virtualmachine-discord-screenshare
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=$REAL_USER
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=-$INSTALL_DIR/.env
Environment="IP=${PLEX_IP}"
Environment="PORT=${PLEX_PORT}"
Environment="IPC_SOCKET_PATH=/tmp/plex-discord-ipc.sock"
ExecStart=/usr/bin/python3 $INSTALL_DIR/plex-discord-server.py --host 0.0.0.0 --port 8765
Restart=on-failure
RestartSec=5
StandardOutput=append:$LOG_DIR/ws8765.log
StandardError=append:$LOG_DIR/ws8765.log

[Install]
WantedBy=multi-user.target
EOF

# ── plex-discord-ws8764 — Firefox extension WS endpoint ───────────────────────
cat > /etc/systemd/system/plex-discord-ws8764.service << EOF
[Unit]
Description=Plex Discord WebSocket Server (port 8764 — Firefox extension endpoint)
Documentation=https://github.com/f00d4tehg0dz/virtualmachine-discord-screenshare
After=network.target plex-discord-ws8765.service
Requires=plex-discord-ws8765.service
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=$REAL_USER
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=-$INSTALL_DIR/.env
Environment="IP=${PLEX_IP}"
Environment="PORT=${PLEX_PORT}"
Environment="IPC_SOCKET_PATH=/tmp/plex-discord-ipc.sock"
ExecStart=/usr/bin/python3 $INSTALL_DIR/plex-discord-server.py --host 127.0.0.1 --port 8764
Restart=on-failure
RestartSec=5
StandardOutput=append:$LOG_DIR/ws8764.log
StandardError=append:$LOG_DIR/ws8764.log

[Install]
WantedBy=multi-user.target
EOF

# ── plex-discord-proxy — SSL/WSS proxy on port 8766 ───────────────────────────
cat > /etc/systemd/system/plex-discord-proxy.service << EOF
[Unit]
Description=Plex Discord WebSocket SSL Proxy (port 8766 — WSS termination)
Documentation=https://github.com/f00d4tehg0dz/virtualmachine-discord-screenshare
After=network.target plex-discord-ws8765.service
Requires=plex-discord-ws8765.service
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=$REAL_USER
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=-$INSTALL_DIR/.env
Environment="SSL_CERT_PATH=$SSL_DIR/server.pem"
Environment="SSL_KEY_PATH=$SSL_DIR/server.pem"
ExecStart=/usr/bin/python3 $INSTALL_DIR/websocket-proxy.py
Restart=on-failure
RestartSec=5
StandardOutput=append:$LOG_DIR/proxy.log
StandardError=append:$LOG_DIR/proxy.log

[Install]
WantedBy=multi-user.target
EOF

# ── plex-discord-bot — Node.js Discord bot ────────────────────────────────────
cat > /etc/systemd/system/plex-discord-bot.service << EOF
[Unit]
Description=Plex Discord Bot (Node.js)
Documentation=https://github.com/f00d4tehg0dz/virtualmachine-discord-screenshare
After=network.target plex-discord-ws8765.service
Wants=plex-discord-ws8765.service
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=$REAL_USER
WorkingDirectory=$INSTALL_DIR/plex-discord-bot
EnvironmentFile=-$INSTALL_DIR/plex-discord-bot/.env
ExecStart=/usr/bin/node src/index.js
Restart=on-failure
RestartSec=10
StandardOutput=append:$LOG_DIR/bot.log
StandardError=append:$LOG_DIR/bot.log

[Install]
WantedBy=multi-user.target
EOF

# ── plex-discord-session — user-level service (Firefox prefs, PipeWire check) ─
SYSTEMD_USER_DIR="$REAL_HOME/.config/systemd/user"
mkdir -p "$SYSTEMD_USER_DIR"
chown -R "$REAL_USER:$REAL_USER" "$REAL_HOME/.config/systemd"

cat > "$SYSTEMD_USER_DIR/plex-discord-session.service" << EOF
[Unit]
Description=Plex Discord Session Setup (Firefox user.js, PipeWire verification)
After=graphical-session.target
PartOf=graphical-session.target

[Service]
Type=oneshot
ExecStart=$STARTUP_DEST
RemainAfterExit=yes
StandardOutput=append:$LOG_DIR/session.log
StandardError=append:$LOG_DIR/session.log

[Install]
WantedBy=graphical-session.target
EOF

chown "$REAL_USER:$REAL_USER" "$SYSTEMD_USER_DIR/plex-discord-session.service"

# ── plex-discord-rpc — Discord Rich Presence for Plex (user service) ──────────
# Must be a user service: needs access to Discord's IPC socket in XDG_RUNTIME_DIR
cat > "$SYSTEMD_USER_DIR/plex-discord-rpc.service" << EOF
[Unit]
Description=Discord Rich Presence for Plex (phin05/discord-rich-presence-plex)
Documentation=https://github.com/phin05/discord-rich-presence-plex
After=graphical-session.target network.target
Wants=graphical-session.target
# Give Discord time to fully start and create its IPC socket
StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
Type=simple
WorkingDirectory=$RPC_DIR
# DRPP_NO_PIP_INSTALL=true — deps are pre-installed in the venv; skip startup pip check
Environment="DRPP_NO_PIP_INSTALL=true"
# XDG_RUNTIME_DIR tells drpp where to find the Discord IPC socket (/run/user/UID)
Environment="XDG_RUNTIME_DIR=/run/user/%U"
ExecStartPre=/bin/sleep 10
# Use the venv Python so all dependencies resolve correctly
ExecStart=$RPC_DIR/.venv/bin/python3 main.py
Restart=on-failure
RestartSec=15
StandardOutput=append:$LOG_DIR/rpc.log
StandardError=append:$LOG_DIR/rpc.log

[Install]
WantedBy=graphical-session.target
EOF

chown "$REAL_USER:$REAL_USER" "$SYSTEMD_USER_DIR/plex-discord-rpc.service"

# ── plex-discord.target — convenience target to manage all at once ─────────────
cat > /etc/systemd/system/plex-discord.target << EOF
[Unit]
Description=Plex Discord Integration Stack
Requires=plex-discord-ws8765.service plex-discord-ws8764.service plex-discord-proxy.service plex-discord-bot.service
After=plex-discord-ws8765.service plex-discord-ws8764.service plex-discord-proxy.service plex-discord-bot.service

[Install]
WantedBy=multi-user.target
EOF

info "Systemd service files created"

# ==============================================================================
section "14/14  Enable and start services"
# ==============================================================================
systemctl daemon-reload

# Allow user services to start at boot without an active login session
loginctl enable-linger "$REAL_USER" 2>/dev/null \
    && info "Linger enabled for $REAL_USER (services start at boot)" \
    || warn "Could not enable linger — user services need an active session to start"

# Enable system services
for svc in plex-discord-ws8765 plex-discord-ws8764 plex-discord-proxy plex-discord-bot plex-discord.target; do
    systemctl enable "$svc" 2>/dev/null && info "  Enabled: $svc" || warn "  Could not enable: $svc"
done

# Enable user session + RPC services
su - "$REAL_USER" -c \
    "systemctl --user daemon-reload 2>/dev/null
     systemctl --user enable plex-discord-session.service 2>/dev/null
     systemctl --user enable plex-discord-rpc.service 2>/dev/null" \
    && info "  Enabled: plex-discord-session, plex-discord-rpc (user)" \
    || warn "  Could not enable user services — run manually after login:"
warn "    systemctl --user enable plex-discord-session plex-discord-rpc"

# Start system services now
echo
info "Starting services (check logs if any fail)..."
systemctl start plex-discord-ws8765.service \
    && info "  Started: plex-discord-ws8765" || warn "  plex-discord-ws8765 failed — edit .env then: sudo systemctl start plex-discord-ws8765"
sleep 2
systemctl start plex-discord-ws8764.service \
    && info "  Started: plex-discord-ws8764" || warn "  plex-discord-ws8764 failed"
systemctl start plex-discord-proxy.service \
    && info "  Started: plex-discord-proxy"  || warn "  plex-discord-proxy failed — check SSL cert at $SSL_DIR/server.pem"
systemctl start plex-discord-bot.service \
    && info "  Started: plex-discord-bot"    || warn "  plex-discord-bot failed — edit $INSTALL_DIR/plex-discord-bot/.env with TOKEN etc."

# ==============================================================================
echo
echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════${NC}"
echo -e "${BOLD}  Installation Complete!${NC}"
echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════${NC}"
echo
echo -e "${BOLD}Config files — edit these with your credentials:${NC}"
echo "  $INSTALL_DIR/.env"
echo "  $INSTALL_DIR/plex-discord-bot/.env"
echo "  $RPC_DIR/data/config.yaml"
echo
echo -e "${BOLD}Key settings in $INSTALL_DIR/.env:${NC}"
echo "  IP=<your-plex-server-ip>          (e.g. 192.168.xxx.xxx)"
echo "  PORT=32400"
echo "  PLEX_TOKEN=<your-plex-token>"
echo
echo -e "${BOLD}Key settings in $INSTALL_DIR/plex-discord-bot/.env:${NC}"
echo "  TOKEN=<discord-bot-token>"
echo "  CLIENT_ID=<discord-client-id>"
echo "  GUILD_ID=<discord-server-id>"
echo "  IP=<plex-server-ip>"
echo "  PLEX_TOKEN=<plex-token>"
echo
echo -e "${BOLD}Key settings in $RPC_DIR/data/config.yaml:${NC}"
echo "  users[0].token: <your-plex-token>"
echo "  users[0].servers[0].name: <your-plex-server-name>"
echo "  (Discord must be running — service starts 10s after graphical login)"
echo
echo -e "${BOLD}Restart backend services after editing:${NC}"
echo "  sudo systemctl restart plex-discord.target"
echo
echo -e "${BOLD}Restart RPC service after editing config.yaml:${NC}"
echo "  systemctl --user restart plex-discord-rpc"
echo
echo -e "${BOLD}Management commands:${NC}"
echo "  sudo systemctl status  plex-discord.target"
echo "  sudo systemctl restart plex-discord-ws8765"
echo "  sudo systemctl restart plex-discord-bot"
echo "  sudo journalctl -u plex-discord-ws8765 -f"
echo "  systemctl --user status  plex-discord-rpc"
echo "  systemctl --user restart plex-discord-rpc"
echo "  journalctl --user -u plex-discord-rpc -f"
echo
echo -e "${BOLD}Log files:${NC}"
echo "  $LOG_DIR/ws8765.log   — Discord bot WS server"
echo "  $LOG_DIR/ws8764.log   — Firefox extension WS server"
echo "  $LOG_DIR/proxy.log    — SSL/WSS proxy"
echo "  $LOG_DIR/bot.log      — Discord bot"
echo "  $LOG_DIR/session.log  — Session startup (Firefox prefs, PipeWire)"
echo "  $LOG_DIR/rpc.log      — Discord Rich Presence for Plex"
echo
echo -e "${BOLD}Ports:${NC}"
echo "  8765  WS   — Discord bot connects here (unencrypted, Nginx handles SSL)"
echo "  8764  WS   — Firefox extension connects here (localhost only)"
echo "  8766  WSS  — SSL proxy (self-signed cert at $SSL_DIR/server.pem)"
echo "  8080  HTTP — Plex search/playqueue API (started by ws8765 service)"
echo
echo "All services auto-start on every VM boot via systemd."
echo