import WebSocketClient from './WebSocketClient.js';
import Logger from './Logger.js';

const logger = new Logger('VMRouter');

/**
 * Per-guild VM configuration.
 * Populated from GUILD_VM_CONFIG env var (JSON) at startup.
 *
 * Each entry shape:
 *   {
 *     wsUrl:        "ws://vm-ip:8765"          // plex-discord-server WS endpoint
 *     proxyUrl:     "http://vm-ip:8080"        // HTTP API proxy (search, playQueues)
 *     ip:           "vm-ip"                    // Plex server IP
 *     port:         "32400"                    // Plex server port
 *     plexToken:    "..."                      // Plex auth token for this account
 *     plexClientId: "..."                      // Plex client identifier
 *     machineIdent: "..."                      // Plex server machine identifier
 *   }
 *
 * Example GUILD_VM_CONFIG (single-line JSON string in .env):
 *   GUILD_VM_CONFIG={"111111111111":{"wsUrl":"ws://192.168.1.101:8765","proxyUrl":"http://192.168.1.101:8080","ip":"192.168.1.101","port":"32400","plexToken":"token1","plexClientId":"clientid1","machineIdent":"machineid1"}}
 */

/** @type {Map<string, Object>} guildId → VM config */
const vmConfigs = new Map();

/** @type {Map<string, WebSocketClient>} wsUrl → WebSocketClient instance */
const wsClientPool = new Map();

// ── Parse GUILD_VM_CONFIG on module load ──────────────────────────────────────
(function parseVMConfig() {
	const raw = process.env.GUILD_VM_CONFIG;
	if (!raw) {
		logger.log('GUILD_VM_CONFIG not set — running in single-VM mode (all guilds share one VM)');
		return;
	}
	try {
		const parsed = JSON.parse(raw);
		for (const [guildId, cfg] of Object.entries(parsed)) {
			vmConfigs.set(guildId, cfg);
		}
		logger.success(`Loaded ${vmConfigs.size} guild→VM mapping(s):`);
		for (const [guildId, cfg] of vmConfigs) {
			logger.log(`  Guild ${guildId} → ${cfg.wsUrl}`);
		}
	} catch (err) {
		logger.error(`Failed to parse GUILD_VM_CONFIG JSON: ${err.message}`);
		logger.error('Value must be a valid JSON object. See .env.example for format.');
	}
})();

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Return the VM config for a guild.
 * Falls back to env-var defaults for backward-compatible single-VM mode.
 * @param {string} guildId
 * @returns {Object} VM config object
 */
export function getVMConfig(guildId) {
	if (vmConfigs.has(guildId)) {
		return vmConfigs.get(guildId);
	}
	// Single-VM fallback — same values the old singletons read directly
	return {
		wsUrl:        process.env.DISCORD_BOT_WS_URL || 'ws://localhost:8765/discord',
		proxyUrl:     process.env.PLEX_API_PROXY     || 'http://localhost:8080',
		ip:           process.env.IP,
		port:         process.env.PORT               || '32400',
		plexToken:    process.env.PLEX_TOKEN,
		plexClientId: process.env.PLEX_CLIENT_ID,
		machineIdent: process.env.MACHINE_IDENT,
	};
}

/**
 * Get (or create and connect) a WebSocketClient for a guild's VM.
 * Clients are pooled by WS URL so VMs shared by multiple guilds reuse one connection.
 * @param {string} guildId
 * @returns {Promise<WebSocketClient>}
 */
export async function getWSClientForGuild(guildId) {
	const { wsUrl } = getVMConfig(guildId);

	if (wsClientPool.has(wsUrl)) {
		const existing = wsClientPool.get(wsUrl);
		// Happy path: already connected
		if (existing.isReady()) return existing;
		// If a connect is in progress (e.g. prewarm or auto-reconnect), wait for it
		if (existing._connectingPromise) {
			try { await existing._connectingPromise; } catch (_) {}
		}
		return existing;
	}

	// No client in pool yet — create one and start connecting
	const client = new WebSocketClient(wsUrl);
	wsClientPool.set(wsUrl, client);
	try {
		await client.connect();
	} catch (err) {
		// Connection failed on first attempt; client will keep retrying via _scheduleReconnect.
		// Keep the pool entry so future commands use the same auto-reconnecting client.
		logger.warn(`Initial connect to ${wsUrl} failed: ${err.message} — auto-retry active`);
		throw new Error(`VMRouter: could not connect to ${wsUrl}: ${err.message}`);
	}
	return client;
}

/**
 * Return the VM config for a guild, suitable for passing to createPlexAPI().
 * @param {string} guildId
 * @returns {Object}
 */
export function getPlexConfigForGuild(guildId) {
	return getVMConfig(guildId);
}

/**
 * Whether multi-VM mode is active (GUILD_VM_CONFIG was set and parsed).
 */
export function isMultiVM() {
	return vmConfigs.size > 0;
}

/**
 * Pre-connect to all configured VM WebSocket endpoints.
 * Call once at startup so the first slash command doesn't stall waiting for the tunnel.
 */
export async function prewarmConnections() {
	// Collect all unique WS URLs (multi-VM or single-VM)
	const urls = vmConfigs.size > 0
		? [...new Set([...vmConfigs.values()].map(c => c.wsUrl))]
		: [getVMConfig(null).wsUrl];

	for (const wsUrl of urls) {
		if (wsClientPool.has(wsUrl) && wsClientPool.get(wsUrl).isReady()) continue;
		logger.log(`Pre-connecting to ${wsUrl} ...`);
		const client = new WebSocketClient(wsUrl);
		wsClientPool.set(wsUrl, client);
		client.connect().then(() => {
			logger.success(`Pre-connected to ${wsUrl}`);
		}).catch((err) => {
			logger.warn(`Pre-connect to ${wsUrl} failed: ${err.message} — will retry automatically`);
		});
	}
}

/**
 * Human-readable summary of registered guild→VM mappings.
 */
export function getVMSummary() {
	if (vmConfigs.size === 0) return 'Single-VM mode (GUILD_VM_CONFIG not set)';
	return [...vmConfigs.entries()]
		.map(([g, c]) => `• Guild \`${g}\` → \`${c.wsUrl}\` (Plex @ ${c.ip}:${c.port})`)
		.join('\n');
}
