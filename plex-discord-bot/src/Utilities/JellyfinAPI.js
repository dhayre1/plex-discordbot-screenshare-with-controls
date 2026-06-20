import axios from 'axios';

/**
 * Jellyfin API client. Mirrors the public surface of PlexAPI so that command
 * code can treat both backends identically:
 *   search(query) → { Metadata: [{ key, title, year, type, summary, thumb }] }
 *   createPlayQueue() → null (Jellyfin has no play-queue creation step)
 *   playMedia(key) / play() / pause() / skipNext() / previous() / stop()
 *
 * Config:
 *   { jellyfinUrl, jellyfinApiKey, jellyfinUserId, proxyUrl, wsClient, backend }
 */
class JellyfinAPI {
	constructor(cfg = {}) {
		this.backend       = 'jellyfin';
		this.serverURL     = (cfg.jellyfinUrl    || process.env.JELLYFIN_URL || '').replace(/\/+$/, '');
		this.apiKey        = cfg.jellyfinApiKey  || process.env.JELLYFIN_API_KEY;
		this.userId        = cfg.jellyfinUserId  || process.env.JELLYFIN_USER_ID;
		this.proxyURL      = cfg.proxyUrl        || process.env.MEDIA_API_PROXY || process.env.PLEX_API_PROXY;
		this.wsClient      = cfg.wsClient        || null;
		this.serverId      = null;

		const u = (() => { try { return new URL(this.serverURL); } catch (_) { return null; } })();
		this.ip   = u?.hostname || '';
		this.port = u?.port || (u?.protocol === 'https:' ? '443' : '80');

		this.clientId     = process.env.JELLYFIN_DEVICE_ID || 'discord-bot';
		this.machineIdent = null;

		const authHeader = `MediaBrowser Token="${this.apiKey || ''}"`;

		this.serverClient = axios.create({
			baseURL: this.serverURL,
			headers: { Authorization: authHeader, Accept: 'application/json' },
			timeout: 60000,
		});

		this.proxyClient = axios.create({
			baseURL: this.proxyURL,
			headers: { Accept: 'application/json' },
			timeout: 65000,
		});
	}

	/**
	 * Search Jellyfin via the HTTP proxy. Returns normalized Plex-shaped results
	 * so all callers can stay backend-agnostic.
	 */
	async search(query, retries = 2) {
		try {
			if (!query || typeof query !== 'string') {
				throw new Error('Query must be a non-empty string');
			}
			console.log(`[JellyfinAPI] Searching for: ${query} via proxy: ${this.proxyURL}`);
			const response = await this.proxyClient.get('/search', {
				params: { query: query.toLowerCase(), backend: 'jellyfin' },
			});
			if (response.data.error) throw new Error(response.data.error);
			console.log(`[JellyfinAPI] Search found ${response.data.Metadata?.length || 0} results`);
			return response.data;
		} catch (error) {
			const status = error.response?.status;
			const body   = error.response?.data;
			const serverErr = (body && typeof body === 'object' && body.error) ? body.error : null;
			console.error(`[JellyfinAPI] Search error: status=${status} message=${error.message}`);
			if (serverErr) console.error(`[JellyfinAPI] Server-side error: ${serverErr}`);
			else if (body) console.error('[JellyfinAPI] Server-side response body:', body);
			if (retries > 0 && (error.code === 'ECONNABORTED' || error.message.includes('timeout'))) {
				console.log(`[JellyfinAPI] Search timeout, retrying (${retries} left)`);
				await new Promise(r => setTimeout(r, 1000));
				return this.search(query, retries - 1);
			}
			throw new Error(serverErr ? `Search failed: ${serverErr}` : `Search failed: ${error.message}`);
		}
	}

	/**
	 * Jellyfin has no equivalent of a play-queue resource. For /start (shuffle
	 * library) we ask the proxy for a random item ID and stream it directly.
	 * Returns the random item ID (or null), used downstream by /start.
	 */
	async createPlayQueue(key = null /*, contentType */) {
		try {
			if (key) {
				// /play already resolved an item; nothing to pre-create
				return key;
			}
			console.log('[JellyfinAPI] Picking random item for shuffle queue');
			const response = await this.proxyClient.get('/random', {
				params: { backend: 'jellyfin', includeItemTypes: 'Movie' },
			});
			const id = response.data?.Id || response.data?.id;
			if (!id) {
				console.warn('[JellyfinAPI] No random item returned by proxy');
				return null;
			}
			return id;
		} catch (error) {
			console.error('[JellyfinAPI] Random pick failed:', error.message);
			throw new Error(`Failed to pick random item: ${error.message}`);
		}
	}

	/** Fetch & cache the public server ID. */
	async getServerId() {
		if (this.serverId) return this.serverId;
		try {
			const r = await this.proxyClient.get('/identity', { params: { backend: 'jellyfin' } });
			this.serverId = r.data?.machineIdentifier || r.data?.Id || null;
		} catch (e) {
			console.warn(`[JellyfinAPI] Could not fetch server identity: ${e.message}`);
		}
		return this.serverId;
	}

	/**
	 * Send a playback command to the browser extension via WebSocket.
	 * Identical control verbs to Plex (play/pause/skipNext/previous/stop/playMedia)
	 * but carries `backend: 'jellyfin'` so the extension picks the right URL flow.
	 */
	async playback(command, params = {}) {
		if (!command || typeof command !== 'string') {
			throw new Error('Command must be a non-empty string');
		}
		const wsCommand = {
			action: command,
			backend: 'jellyfin',
			params: {
				commandID: 0,
				...params,
			},
		};
		console.log(`[JellyfinAPI] Playback command: ${command}`);

		let attempts = 0;
		const maxAttempts = 3;
		while (attempts < maxAttempts) {
			try {
				let wsClient;
				if (this.wsClient) {
					wsClient = this.wsClient;
				} else {
					const { getWSClientForGuild } = await import('./VMRouter.js');
					wsClient = await getWSClientForGuild(null);
				}
				if (wsClient.isReady()) {
					await wsClient.sendCommand(wsCommand);
					return;
				}
				attempts++;
				console.log(`[JellyfinAPI] WS not ready (attempt ${attempts}/${maxAttempts})`);
				if (attempts < maxAttempts) await new Promise(r => setTimeout(r, 500));
			} catch (wsError) {
				attempts++;
				console.error(`[JellyfinAPI] WS error on attempt ${attempts}: ${wsError.message}`);
				if (attempts < maxAttempts) await new Promise(r => setTimeout(r, 500));
			}
		}
		throw new Error(
			'Jellyfin player not reachable — Firefox extension WebSocket is not connected. ' +
			'Make sure the kasm container is running with the Jellyfin tab open.'
		);
	}

	async playMedia(key) {
		if (!key || typeof key !== 'string') {
			throw new Error('Key must be a non-empty string');
		}
		const serverId = await this.getServerId();
		await this.playback('playMedia', {
			key,
			itemId: key,
			serverId,
			serverUrl: this.serverURL,
		});
	}

	async skipNext() { return this.playback('skipNext'); }
	async play()     { return this.playback('play'); }
	async pause()    { return this.playback('pause'); }
	async stop()     { return this.playback('stop'); }
}

export function createJellyfinAPI(cfg) {
	return new JellyfinAPI(cfg);
}

export { JellyfinAPI };
export default JellyfinAPI;
