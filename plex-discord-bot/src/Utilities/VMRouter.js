import WebSocketClient from './WebSocketClient.js';
import Logger from './Logger.js';
import { createPlexAPI } from './PlexAPI.js';
import { createJellyfinAPI } from './JellyfinAPI.js';

const logger = new Logger('VMRouter');

/**
 * Per-guild VM configuration.
 * Populated from GUILD_VM_CONFIG env var (JSON) at startup.
 *
 * Each entry shape (Plex backend):
 *   {
 *     backend:      "plex",                        // optional, defaults to MEDIA_BACKEND env
 *     wsUrl:        "ws://vm-ip:8765/discord",     // plex-discord-server WS endpoint
 *     proxyUrl:     "http://vm-ip:8080",           // HTTP API proxy
 *     ip:           "vm-ip",
 *     port:         "32400",
 *     plexToken:    "...",
 *     plexClientId: "...",
 *     machineIdent: "..."
 *   }
 *
 * Each entry shape (Jellyfin backend):
 *   {
 *     backend:        "jellyfin",
 *     wsUrl:          "ws://vm-ip:8765/discord",
 *     proxyUrl:       "http://vm-ip:8080",
 *     jellyfinUrl:    "http://vm-ip:8096",
 *     jellyfinApiKey: "...",
 *     jellyfinUserId: "..."
 *   }
 *
 * The bot will only enable ONE backend per guild — Plex and Jellyfin cannot run
 * concurrently on the same VM tab.
 */

/** @type {Map<string, Object>} guildId → VM config */
const vmConfigs = new Map();

/** @type {Map<string, WebSocketClient>} wsUrl → WebSocketClient instance */
const wsClientPool = new Map();

const DEFAULT_BACKEND = (process.env.MEDIA_BACKEND || 'plex').toLowerCase();

// ── Parse GUILD_VM_CONFIG on module load ──────────────────────────────────────
(function parseVMConfig() {
	const raw = process.env.GUILD_VM_CONFIG;
	if (!raw) {
		logger.log(`GUILD_VM_CONFIG not set — single-VM mode (backend=${DEFAULT_BACKEND})`);
		return;
	}
	try {
		const parsed = JSON.parse(raw);
		for (const [guildId, cfg] of Object.entries(parsed)) {
			if (!cfg.backend) cfg.backend = DEFAULT_BACKEND;
			vmConfigs.set(guildId, cfg);
		}
		logger.success(`Loaded ${vmConfigs.size} guild→VM mapping(s):`);
		for (const [guildId, cfg] of vmConfigs) {
			logger.log(`  Guild ${guildId} → ${cfg.wsUrl} (${cfg.backend})`);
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
 */
export function getVMConfig(guildId) {
	if (vmConfigs.has(guildId)) {
		return vmConfigs.get(guildId);
	}
	return {
		backend:        DEFAULT_BACKEND,
		wsUrl:          process.env.DISCORD_BOT_WS_URL || 'ws://localhost:8765/discord',
		proxyUrl:       process.env.MEDIA_API_PROXY    || process.env.PLEX_API_PROXY || 'http://localhost:8080',

		// Plex fields
		ip:             process.env.IP,
		port:           process.env.PORT               || '32400',
		plexToken:      process.env.PLEX_TOKEN,
		plexClientId:   process.env.PLEX_CLIENT_ID,
		machineIdent:   process.env.MACHINE_IDENT,

		// Jellyfin fields
		jellyfinUrl:    process.env.JELLYFIN_URL,
		jellyfinApiKey: process.env.JELLYFIN_API_KEY,
		jellyfinUserId: process.env.JELLYFIN_USER_ID,
	};
}

/**
 * Get (or create) a WebSocketClient for a guild's VM. Pooled by URL so VMs
 * shared across guilds reuse the same connection.
 */
export async function getWSClientForGuild(guildId) {
	const { wsUrl } = getVMConfig(guildId);

	if (wsClientPool.has(wsUrl)) {
		const existing = wsClientPool.get(wsUrl);
		if (existing.isReady()) return existing;
		if (existing._connectingPromise) {
			try { await existing._connectingPromise; } catch (_) {}
		}
		return existing;
	}

	const client = new WebSocketClient(wsUrl);
	wsClientPool.set(wsUrl, client);
	try {
		await client.connect();
	} catch (err) {
		logger.warn(`Initial connect to ${wsUrl} failed: ${err.message} — auto-retry active`);
		throw new Error(`VMRouter: could not connect to ${wsUrl}: ${err.message}`);
	}
	return client;
}

/** Back-compat helper — same as getVMConfig. */
export function getPlexConfigForGuild(guildId) {
	return getVMConfig(guildId);
}

export function getMediaConfigForGuild(guildId) {
	return getVMConfig(guildId);
}

/**
 * Factory — pick the right backend client (Plex or Jellyfin) for a guild.
 * Pass through wsClient so the API instance can share the guild's tunnel.
 */
export function createMediaAPI(cfg) {
	const backend = (cfg.backend || DEFAULT_BACKEND).toLowerCase();
	if (backend === 'jellyfin') return createJellyfinAPI(cfg);
	return createPlexAPI(cfg);
}

export function isMultiVM() {
	return vmConfigs.size > 0;
}

export function getDefaultBackend() {
	return DEFAULT_BACKEND;
}

/**
 * Pre-connect to all configured VM WebSocket endpoints so the first slash
 * command isn't slow waiting for the tunnel.
 */
export async function prewarmConnections() {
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

export function getVMSummary() {
	if (vmConfigs.size === 0) {
		return `Single-VM mode (backend=${DEFAULT_BACKEND})`;
	}
	return [...vmConfigs.entries()]
		.map(([g, c]) => {
			const server = c.backend === 'jellyfin'
				? `Jellyfin @ ${c.jellyfinUrl}`
				: `Plex @ ${c.ip}:${c.port}`;
			return `• Guild \`${g}\` → \`${c.wsUrl}\` (${server})`;
		})
		.join('\n');
}
