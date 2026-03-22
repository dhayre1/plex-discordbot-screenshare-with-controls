#!/bin/bash
# ==============================================================================
# Plex Discord Control — Session Startup Script
# ==============================================================================
# Called automatically at each graphical login via:
#   ~/.config/systemd/user/plex-discord-session.service
#
# What it does each boot/login:
#   1. Verifies PipeWire audio is running (starts it if not)
#   2. Applies Firefox user.js preferences to every profile
#   3. Installs the Firefox extension into any new profiles
#   4. Cleans up stale IPC socket
#   5. Reports status of the backend systemd services
#
# You can also run this manually:
#   bash /opt/plex-discord/ubuntu-vm-startup.sh
# ==============================================================================

set -uo pipefail

INSTALL_DIR="/opt/plex-discord"
LOG_DIR="/var/log/plex-discord"
LOG_FILE="$LOG_DIR/session.log"

# ── Logging ────────────────────────────────────────────────────────────────────
log()  { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [INFO]  $*" | tee -a "$LOG_FILE" 2>/dev/null || echo "$*"; }
warn() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [WARN]  $*" | tee -a "$LOG_FILE" 2>/dev/null || echo "$*"; }
ok()   { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [OK]    $*" | tee -a "$LOG_FILE" 2>/dev/null || echo "$*"; }

log "========================================================"
log "Plex Discord Control — Session Startup"
log "========================================================"
log "User:    ${USER:-unknown}"
log "Home:    ${HOME:-unknown}"
log "Display: ${DISPLAY:-not set}"
log "WAYLAND: ${WAYLAND_DISPLAY:-not set}"

# Source environment variables
if [ -f "$INSTALL_DIR/.env" ]; then
    # shellcheck disable=SC1090
    source "$INSTALL_DIR/.env"
    log "Loaded env from $INSTALL_DIR/.env"
fi

# ==============================================================================
# 1. PipeWire audio system
# ==============================================================================
log "── Checking PipeWire audio ──────────────────────────────"

# Set up runtime dirs (mirrors vnc_with_plex_startup.sh)
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export PIPEWIRE_RUNTIME_DIR="$XDG_RUNTIME_DIR"
export PULSE_RUNTIME_PATH="$XDG_RUNTIME_DIR/pulse"
export PULSE_SERVER="unix:${PULSE_RUNTIME_PATH}/native"

mkdir -p "$XDG_RUNTIME_DIR" "$PULSE_RUNTIME_PATH" 2>/dev/null || true
chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true

# On Ubuntu 22.04+ PipeWire runs as a systemd user socket-activated service.
# Try the user service path first; fall back to manual start.
PIPEWIRE_RUNNING=false

if systemctl --user is-active pipewire.service &>/dev/null; then
    ok "PipeWire user service is active"
    PIPEWIRE_RUNNING=true
elif pgrep -x pipewire &>/dev/null; then
    ok "PipeWire process found (running outside systemd)"
    PIPEWIRE_RUNNING=true
else
    log "PipeWire not detected — attempting to start via user socket..."
    systemctl --user start pipewire.socket pipewire.service 2>/dev/null && {
        sleep 1
        pgrep -x pipewire &>/dev/null && { ok "PipeWire started via user socket"; PIPEWIRE_RUNNING=true; }
    } || true
fi

if [ "$PIPEWIRE_RUNNING" = false ]; then
    log "PipeWire not available via systemd — attempting manual start..."

    # Kill any stale instances (mirrors vnc_with_plex_startup.sh)
    pkill -f pipewire  2>/dev/null || true
    pkill -f wireplumber 2>/dev/null || true
    sleep 1
    rm -f "${XDG_RUNTIME_DIR}/pipewire-0" "${PULSE_RUNTIME_PATH}/native" 2>/dev/null || true

    PIPEWIRE_RUNTIME_DIR="$XDG_RUNTIME_DIR" pipewire > "$LOG_DIR/pipewire.log" 2>&1 &
    sleep 2
    PIPEWIRE_RUNTIME_DIR="$XDG_RUNTIME_DIR" wireplumber > "$LOG_DIR/wireplumber.log" 2>&1 &
    sleep 2
    PIPEWIRE_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
        PULSE_RUNTIME_PATH="$PULSE_RUNTIME_PATH" \
        pipewire-pulse > "$LOG_DIR/pipewire-pulse.log" 2>&1 &
    sleep 2

    # Wait for PulseAudio compatibility socket (mirrors vnc_with_plex_startup.sh)
    MAX_RETRIES=15; RETRY=0
    while [ ! -S "$PULSE_RUNTIME_PATH/native" ] && [ $RETRY -lt $MAX_RETRIES ]; do
        log "  Waiting for PulseAudio socket... ($RETRY/$MAX_RETRIES)"
        sleep 1
        RETRY=$((RETRY + 1))
    done

    if [ -S "$PULSE_RUNTIME_PATH/native" ]; then
        ok "PipeWire-Pulse socket ready at $PULSE_RUNTIME_PATH/native"
    else
        warn "PulseAudio socket not ready after ${MAX_RETRIES}s — audio may not work"
    fi
fi

# WirePlumber
if ! pgrep -x wireplumber &>/dev/null; then
    systemctl --user start wireplumber.service 2>/dev/null \
        && ok "WirePlumber started via systemd" \
        || warn "WirePlumber not running (optional — PipeWire may still work)"
else
    ok "WirePlumber is running"
fi

# ==============================================================================
# 2. DBus / XDG runtime (needed by Discord Flatpak and desktop apps)
# ==============================================================================
log "── Setting up DBus / XDG runtime ───────────────────────"

export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"
mkdir -p /run/user/"$(id -u)" 2>/dev/null || true
log "DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS"

# Discord IPC socket directory (for rich presence)
mkdir -p /tmp/runtime-"$USER"/discord-ipc-0 2>/dev/null || true
chmod 755 /tmp/runtime-"$USER" 2>/dev/null || true

# ==============================================================================
# 3. Firefox user.js — apply to all existing profiles
# ==============================================================================
log "── Applying Firefox user.js preferences ────────────────"

USERJS_TEMPLATE="$INSTALL_DIR/firefox-user.js"
MOZILLA_DIR="$HOME/.mozilla/firefox"

if [ -f "$USERJS_TEMPLATE" ] && [ -d "$MOZILLA_DIR" ]; then
    applied=0
    for profile_dir in "$MOZILLA_DIR"/*/; do
        [ -d "$profile_dir" ] || continue
        cp -f "$USERJS_TEMPLATE" "${profile_dir}user.js" 2>/dev/null \
            && { log "  Applied: $profile_dir"; applied=$((applied+1)); } \
            || warn "  Could not write to: $profile_dir"
    done
    [ $applied -gt 0 ] && ok "user.js applied to $applied Firefox profile(s)" \
                        || warn "No existing Firefox profiles found (they will be configured on first launch)"
elif [ ! -f "$USERJS_TEMPLATE" ]; then
    warn "Firefox user.js template not found at $USERJS_TEMPLATE"
fi

# ==============================================================================
# 4. Firefox extension — install into any new/missing profiles
# ==============================================================================
log "── Firefox extension setup ──────────────────────────────"

XPI_PATH="$INSTALL_DIR/plex-firefox-ext/plex-discord-control@local.xpi"

if [ -f "$XPI_PATH" ] && [ -d "$MOZILLA_DIR" ]; then
    for profile_dir in "$MOZILLA_DIR"/*/; do
        [ -d "$profile_dir" ] || continue
        EXT_DIR="${profile_dir}extensions/plex-discord-control@local"

        # Only install if the unpacked extension directory doesn't exist yet
        if [ ! -f "$EXT_DIR/manifest.json" ]; then
            mkdir -p "$EXT_DIR"
            unzip -q "$XPI_PATH" -d "$EXT_DIR" 2>/dev/null || true

            if [ -f "$EXT_DIR/manifest.json" ]; then
                ok "  Extension installed in: $profile_dir"

                # Register via extensions.json (mirrors vnc_with_plex_startup.sh)
                cat > "${profile_dir}extensions.json" << EXTJSON
{
  "schemaVersion": 4,
  "addons": [
    {
      "id": "plex-discord-control@local",
      "version": "1.2.1",
      "location": "app-system",
      "path": "$EXT_DIR",
      "type": "extension",
      "enabled": true,
      "applicationVersion": "89.0",
      "platformVersion": "89.0"
    }
  ]
}
EXTJSON
            else
                warn "  Failed to unpack extension in: $profile_dir"
            fi
        else
            log "  Extension already present in: $profile_dir"
        fi
    done
elif [ ! -f "$XPI_PATH" ]; then
    warn "Firefox extension XPI not found at $XPI_PATH"
    warn "  The enterprise policy in /usr/lib/firefox/distribution/policies.json"
    warn "  will install it automatically if the XPI exists at install time."
fi

# ==============================================================================
# 5. IPC socket cleanup
# ==============================================================================
log "── IPC socket cleanup ───────────────────────────────────"

IPC_PATH="${IPC_SOCKET_PATH:-/tmp/plex-discord-ipc.sock}"
if [ -S "$IPC_PATH" ]; then
    rm -f "$IPC_PATH"
    log "  Removed stale IPC socket: $IPC_PATH"
fi

# ==============================================================================
# 6. Backend service health report
# ==============================================================================
log "── Backend service status (system) ─────────────────────"

for svc in plex-discord-ws8765 plex-discord-ws8764 plex-discord-proxy plex-discord-bot; do
    if systemctl is-active --quiet "$svc" 2>/dev/null; then
        ok "  $svc: running"
    else
        warn "  $svc: NOT running  (run: sudo systemctl start $svc)"
    fi
done

# ==============================================================================
# 7. Discord Rich Presence for Plex (user service)
# ==============================================================================
log "── Discord Rich Presence for Plex ───────────────────────"

RPC_DIR="$INSTALL_DIR/discord-rich-presence-plex"
RPC_CONFIG="$RPC_DIR/data/config.yaml"

if [ ! -d "$RPC_DIR" ]; then
    warn "discord-rich-presence-plex not installed at $RPC_DIR"
    warn "  Run the install script to set it up"
else
    # Ensure log dir is writable
    touch "$LOG_DIR/rpc.log" 2>/dev/null || true

    if systemctl --user is-active --quiet plex-discord-rpc.service 2>/dev/null; then
        ok "  plex-discord-rpc: running"
    else
        # Config check before attempting start
        if [ -f "$RPC_CONFIG" ] && grep -q "YOUR_PLEX_TOKEN_HERE" "$RPC_CONFIG" 2>/dev/null; then
            warn "  plex-discord-rpc: NOT started — config.yaml still has placeholder values"
            warn "    Edit: $RPC_CONFIG"
            warn "    Set:  users[0].token  and  users[0].servers[0].name"
            warn "    Then: systemctl --user start plex-discord-rpc"
        else
            log "  plex-discord-rpc not running — attempting start..."
            systemctl --user start plex-discord-rpc.service 2>/dev/null \
                && ok "  plex-discord-rpc: started" \
                || warn "  plex-discord-rpc: failed to start (Discord may not be open yet)"
            warn "    Note: Discord must be running for rich presence to work"
            warn "    Logs: $LOG_DIR/rpc.log"
        fi
    fi
fi

# ==============================================================================
log "========================================================"
log "Session startup complete"
log "========================================================"