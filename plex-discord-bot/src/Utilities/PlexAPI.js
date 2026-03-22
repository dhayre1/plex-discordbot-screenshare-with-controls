import axios from 'axios';

/**
 * Plex API client for interacting with Plex server.
 *
 * Constructor accepts an optional cfg object so that multi-VM mode can
 * create per-guild instances without touching env vars:
 *   { ip, port, plexToken, plexClientId, machineIdent, proxyUrl, wsClient }
 *
 * Falls back to process.env for each field if not provided (single-VM compat).
 */
class PlexAPI {
	constructor(cfg = {}) {
		const ip          = cfg.ip          || process.env.IP;
		const port        = cfg.port        || process.env.PORT        || '32400';
		const proxyUrl    = cfg.proxyUrl    || process.env.PLEX_API_PROXY || 'https://discord.f00d4tehg0dz.me/plex-api';
		const token       = cfg.plexToken   || process.env.PLEX_TOKEN;
		const clientId    = cfg.plexClientId || process.env.PLEX_CLIENT_ID;
		const machineId   = cfg.machineIdent || process.env.MACHINE_IDENT;

		this.ip           = ip;
		this.port         = port;
		this.serverURL    = `http://${ip}:${port}`;
		this.playerURL    = `http://${ip}:32500`; // Plex player control port
		this.proxyURL     = proxyUrl;
		this.token        = token;
		this.clientId     = clientId;
		this.machineIdent = machineId;

		// Optional pre-resolved WS client (set by VMRouter / interactionCreate).
		// When set, playback() uses it directly instead of calling getWebSocketClient().
		this.wsClient     = cfg.wsClient || null;

		// Server client (for search, library, playlists)
		this.serverClient = axios.create({
			baseURL: this.serverURL,
			headers: {
				'X-Plex-Token': this.token,
				'Accept': 'application/json',
			},
			timeout: 60000,
		});

		// Player client (for playback control on port 32500)
		this.playerClient = axios.create({
			baseURL: this.playerURL,
			headers: {
				'X-Plex-Token': this.token,
				'Accept': 'application/json',
			},
			timeout: 60000,
		});

		// Proxy client (for search from external bot)
		this.proxyClient = axios.create({
			baseURL: this.proxyURL,
			headers: {
				'Accept': 'application/json',
			},
			timeout: 65000,
		});
	}

	/**
	 * Search for media in Plex library via HTTP proxy
	 * @param {string} query Search query
	 * @param {number} [retries=2] Number of retry attempts on timeout
	 * @returns {Promise<Object>} Search results
	 */
	async search(query, retries = 2) {
		try {
			if (!query || typeof query !== 'string') {
				throw new Error('Query must be a non-empty string');
			}

			console.log(`[PlexAPI] Searching for: ${query} via proxy: ${this.proxyURL}`);
			const response = await this.proxyClient.get('/search', {
				params: {
					query: query.toLowerCase(),
				},
			});

			if (response.data.error) {
				throw new Error(response.data.error);
			}

			console.log(`[PlexAPI] Search found ${response.data.Metadata?.length || 0} results`);
			return response.data;
		} catch (error) {
			console.error(`[PlexAPI] Search error:`, error.response?.status, error.message);

			if (retries > 0 && (error.code === 'ECONNABORTED' || error.message.includes('timeout'))) {
				console.log(`[PlexAPI] Search timeout detected, retrying... (${retries} attempts remaining)`);
				await new Promise(resolve => setTimeout(resolve, 1000));
				return this.search(query, retries - 1);
			}

			throw new Error(`Search failed: ${error.message}`);
		}
	}

	/**
	 * Create a play queue via HTTP proxy
	 * @param {string} [key] Media key to queue
	 * @param {string} [contentType] Type of content (show, movie, episode)
	 * @returns {Promise<string>} Play queue ID
	 */
	async createPlayQueue(key = null, contentType = 'movie') {
		try {
			const params = {
				type: 'video',
				shuffle: 1,
				continuous: 1,
			};

			if (key) {
				params.key = key;
			}

			console.log(`[PlexAPI] Creating play queue with content type: ${contentType}`);
			console.log(`[PlexAPI] Creating play queue with params:`, JSON.stringify(params, null, 2));
			console.log(`[PlexAPI] Using proxy for play queue: ${this.proxyURL}`);

			const response = await this.proxyClient.get('/playQueues', {
				params,
			});

			console.log(`[PlexAPI] Play queue response status: ${response.status}`);
			console.log(`[PlexAPI] Play queue response data:`, JSON.stringify(response.data, null, 2));

			const queueId = response.data.playQueueID;

			if (!queueId) {
				if (response.data.warning) {
					console.log(`[PlexAPI] ${response.data.warning}`);
					return null;
				}
				throw new Error('Play queue ID not found in response');
			}

			console.log(`[PlexAPI] Play queue created with ID: ${queueId}`);
			return queueId;
		} catch (error) {
			console.error(`[PlexAPI] Play queue creation error:`, error.response?.status, error.message);
			if (error.response?.data) {
				console.error(`[PlexAPI] Response data:`, JSON.stringify(error.response.data, null, 2));
			}
			console.error(`[PlexAPI] Full error:`, error);
			throw new Error(`Failed to create play queue: ${error.message}`);
		}
	}

	/**
	 * Control playback on a remote Plex player.
	 * Uses this.wsClient if set, otherwise falls back to the global singleton.
	 * @param {string} command Playback command (playMedia, skipNext, play, pause, stop)
	 * @param {Object} [params={}] Additional parameters
	 * @returns {Promise<void>}
	 * @throws {Error} If player doesn't support remote control or isn't running
	 */
	async playback(command, params = {}) {
		try {
			if (!command || typeof command !== 'string') {
				throw new Error('Command must be a non-empty string');
			}

			const playbackParams = {
				commandID: 0,
				'X-Plex-Target-Client-Identifier': this.clientId,
				...params,
			};

			console.log(`[PlexAPI] Playback command: ${command}`);
			console.log(`[PlexAPI] Params:`, JSON.stringify(playbackParams, null, 2));
			console.log(`[PlexAPI] Target Client ID: ${this.clientId}`);

			let wsAttempts = 0;
			const maxWsAttempts = 3;
			let wsSuccess = false;

			while (wsAttempts < maxWsAttempts && !wsSuccess) {
				try {
					// Use guild-specific wsClient if available, else fall back to singleton
					let wsClient;
					if (this.wsClient) {
						wsClient = this.wsClient;
					} else {
						const { getWSClientForGuild } = await import('./VMRouter.js');
						wsClient = await getWSClientForGuild(null);
					}

					if (wsClient.isReady()) {
						console.log(`[PlexAPI] Sending playback command via WebSocket to Firefox extension`);
						console.log(`[PlexAPI] WebSocket client is ready, sending ${command} command`);
						const wsCommand = {
							action: command,
							params: playbackParams,
						};
						console.log(`[PlexAPI] WebSocket command object:`, JSON.stringify(wsCommand, null, 2));
						await wsClient.sendCommand(wsCommand);
						console.log(`[PlexAPI] Playback command sent successfully via WebSocket`);
						wsSuccess = true;
						return;
					} else {
						wsAttempts++;
						console.log(`[PlexAPI] WebSocket not ready (attempt ${wsAttempts}/${maxWsAttempts}): readyState=${wsClient.ws?.readyState}`);

						if (wsAttempts < maxWsAttempts) {
							await new Promise(resolve => setTimeout(resolve, 500));
						}
					}
				} catch (wsError) {
					wsAttempts++;
					console.error(`[PlexAPI] WebSocket error on attempt ${wsAttempts}: ${wsError.message}`);

					if (wsAttempts < maxWsAttempts) {
						await new Promise(resolve => setTimeout(resolve, 500));
					}
				}
			}

			if (!wsSuccess) {
				console.log(`[PlexAPI] WebSocket unavailable after ${maxWsAttempts} attempts, attempting fallback to direct player`);
			}

			// Fallback: Try direct player port connection
			const url = `${this.playerURL}/player/playback/${command}`;
			console.log(`[PlexAPI] Attempting direct player connection to port 32500: ${command}`);
			console.log(`[PlexAPI] URL: ${url}`);

			const response = await this.playerClient.get(`/player/playback/${command}`, {
				params: playbackParams,
			});

			console.log(`[PlexAPI] Playback response status: ${response.status}`);
		} catch (error) {
			const status = error.response?.status;
			const message = error.message;

			if (status === 404) {
				throw new Error(
					'Player not found or does not support remote control. ' +
					'Plex web browsers (Firefox, Chrome) do not support remote control. ' +
					'Please ensure you have a compatible Plex player installed (Media Player, Smart TV, etc).'
				);
			} else if (status === 401) {
				throw new Error('Authentication failed. Check your PLEX_TOKEN in .env');
			} else if (error.code === 'ECONNREFUSED') {
				throw new Error(
					'Could not connect to player on port 32500. ' +
					'Make sure a compatible Plex player is running and connected to the network.'
				);
			}

			console.error(`[PlexAPI] Playback error:`, status, error.response?.statusText);
			console.error(`[PlexAPI] Error message:`, message);
			if (error.response?.data) {
				console.error(`[PlexAPI] Response data:`, error.response.data);
			}
			throw new Error(`Playback command failed: ${message}`);
		}
	}

	/**
	 * Play a specific media item
	 * @param {string} key Media key
	 * @returns {Promise<void>}
	 */
	async playMedia(key) {
		try {
			if (!key || typeof key !== 'string') {
				throw new Error('Key must be a non-empty string');
			}

			let containerKey = null;
			try {
				const pqid = await this.createPlayQueue(key);
				if (pqid) {
					containerKey = `/playQueues/${pqid}?window=100&own=1`;
					console.log(`[PlexAPI] Using play queue: ${containerKey}`);
				} else {
					console.log(`[PlexAPI] Play queue creation returned null, will attempt direct playback`);
				}
			} catch (error) {
				console.log(`[PlexAPI] Play queue creation failed, will attempt direct playback: ${error.message}`);
			}

			let serverId = this.machineIdent;
			try {
				const idResponse = await this.proxyClient.get('/identity');
				if (idResponse.data && idResponse.data.machineIdentifier) {
					serverId = idResponse.data.machineIdentifier;
					console.log(`[PlexAPI] Got server ID from identity endpoint: ${serverId}`);
				}
			} catch (e) {
				console.warn(`[PlexAPI] Could not fetch server ID: ${e.message}`);
			}

			const params = {
				providerIdentifier: 'com.plexapp.plugins.library',
				key,
				offset: 0,
				machineIdentifier: this.machineIdent,
				serverId: serverId,
				address: this.ip,
				port: this.port,
				token: this.token,
			};

			if (containerKey) {
				params.containerKey = containerKey;
			}

			await this.playback('playMedia', params);
		} catch (error) {
			throw new Error(`Failed to play media: ${error.message}`);
		}
	}

	/**
	 * Skip to next media
	 * @returns {Promise<void>}
	 */
	async skipNext() {
		const params = {
			machineIdentifier: this.machineIdent,
			address: this.ip,
			port: this.port,
		};
		return this.playback('skipNext', params);
	}

	/**
	 * Resume playback
	 * @returns {Promise<void>}
	 */
	async play() {
		const params = {
			machineIdentifier: this.machineIdent,
			address: this.ip,
			port: this.port,
		};
		return this.playback('play', params);
	}

	/**
	 * Pause playback
	 * @returns {Promise<void>}
	 */
	async pause() {
		const params = {
			machineIdentifier: this.machineIdent,
			address: this.ip,
			port: this.port,
		};
		return this.playback('pause', params);
	}

	/**
	 * Stop playback
	 * @returns {Promise<void>}
	 */
	async stop() {
		const params = {
			machineIdentifier: this.machineIdent,
			address: this.ip,
			port: this.port,
		};
		return this.playback('stop', params);
	}
}

/**
 * Factory — create a PlexAPI instance from a VM config object.
 * @param {Object} cfg  { ip, port, plexToken, plexClientId, machineIdent, proxyUrl, wsClient }
 * @returns {PlexAPI}
 */
export function createPlexAPI(cfg) {
	return new PlexAPI(cfg);
}

export { PlexAPI };
export default new PlexAPI();
