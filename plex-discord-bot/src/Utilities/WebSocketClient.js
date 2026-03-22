import { WebSocket } from 'ws';
import https from 'https';
import Logger from './Logger.js';

const logger = new Logger('WebSocketClient');

class WebSocketClient {
	constructor(url) {
		// Allow URL to be passed, use environment variable, or use default
		if (!url) {
			url = process.env.DISCORD_BOT_WS_URL || 'wss://discord.f00d4tehg0dz.me/discord';
		}
		this.url = url;
		this.ws = null;
		this.isConnected = false;
		this.reconnectAttempts = 0;
		// 0 = unlimited retries; set MAX_RECONNECT_ATTEMPTS env to cap
		this.maxReconnectAttempts = parseInt(process.env.MAX_RECONNECT_ATTEMPTS || '0', 10);
		this.reconnectDelay = parseInt(process.env.RECONNECT_DELAY || '5000', 10);
		this.pendingRequests = new Map();
		this.requestId = 0;
		this.heartbeatTimer = null;
		/** @type {Promise<void>|null} Pending connect() promise (dedup concurrent calls) */
		this._connectingPromise = null;

		// Cloudflare Zero Trust Service Token credentials
		this.cfAccessClientId = process.env.CF_ACCESS_CLIENT_ID || '';
		this.cfAccessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || '';
	}

	/**
	 * Connect to the WebSocket server.
	 * Safe to call concurrently — duplicate calls share the same pending promise.
	 */
	async connect() {
		// Already open
		if (this.isConnected && this.ws && this.ws.readyState === WebSocket.OPEN) {
			return;
		}
		// Already connecting — share the same promise
		if (this._connectingPromise) {
			return this._connectingPromise;
		}
		this._connectingPromise = this._doConnect();
		try {
			await this._connectingPromise;
		} finally {
			this._connectingPromise = null;
		}
	}

	/** Internal: open the WebSocket and wire events. */
	_doConnect() {
		return new Promise((resolve, reject) => {
			try {
				logger.log(`Connecting to ${this.url} ...`);

				const options = { headers: {} };

				// Add Cloudflare Access Service Token headers if configured
				if (this.cfAccessClientId && this.cfAccessClientSecret) {
					options.headers['CF-Access-Client-Id'] = this.cfAccessClientId;
					options.headers['CF-Access-Client-Secret'] = this.cfAccessClientSecret;
					logger.log('Using Cloudflare Access Service Token for authentication');
				}

				// For WSS connections, create an HTTPS agent
				if (this.url.startsWith('wss://')) {
					const url = new URL(this.url);
					options.agent = new https.Agent({
						rejectUnauthorized: false,
						keepAlive: true,
						keepAliveMsecs: 1000,
					});
					options.servername = url.hostname;
				}

				// Guard against double-settle
				let settled = false;
				const settle = (fn, val) => { if (!settled) { settled = true; fn(val); } };

				// Close any existing socket before opening a new one
				if (this.ws) {
					try { this.ws.terminate(); } catch (_) {}
					this.ws = null;
				}

				this.ws = new WebSocket(this.url, undefined, options);

				this.ws.on('open', () => {
					logger.log(`Connected to WebSocket server at ${this.url}`);
					this.isConnected = true;
					this.reconnectAttempts = 0;
					this._startHeartbeat();
					settle(resolve, undefined);
				});

				this.ws.on('message', (data) => {
					try {
						const message = JSON.parse(data.toString());
						this._handleMessage(message);
					} catch (err) {
						logger.error(`Failed to parse message: ${err.message}`);
					}
				});

				this.ws.on('pong', () => {
					logger.log('Pong received — connection alive');
				});

				this.ws.on('error', (error) => {
					logger.error(`WebSocket error: ${error.message}`);
					settle(reject, error);
				});

				this.ws.on('close', (code, reason) => {
					const why = reason ? reason.toString() : 'no reason';
					logger.log(`WebSocket closed (code ${code}: ${why})`);
					this.isConnected = false;
					this._stopHeartbeat();
					// If the close happens before 'open', reject the connect() promise
					settle(reject, new Error(`Connection closed before open (code ${code})`));
					this._scheduleReconnect();
				});

				// Timeout for the connection attempt
				const connectTimeout = parseInt(process.env.WS_CONNECT_TIMEOUT || '15000', 10);
				setTimeout(() => {
					if (!settled) {
						logger.error(`Connection to ${this.url} timed out after ${connectTimeout}ms`);
						settle(reject, new Error('Connection timeout'));
					}
				}, connectTimeout);
			} catch (err) {
				logger.error(`Failed to create WebSocket: ${err.message}`);
				reject(err);
			}
		});
	}

	/**
	 * Start a periodic ping to keep the Cloudflare tunnel from timing out.
	 * Cloudflare drops idle WebSocket connections after ~100 seconds.
	 */
	_startHeartbeat() {
		this._stopHeartbeat();
		const interval = parseInt(process.env.WS_HEARTBEAT_INTERVAL || '30000', 10);
		this.heartbeatTimer = setInterval(() => {
			if (this.ws && this.ws.readyState === WebSocket.OPEN) {
				this.ws.ping();
				logger.log('Sent ping to keep connection alive');
			}
		}, interval);
	}

	_stopHeartbeat() {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	/**
	 * Schedule a reconnect attempt (exponential backoff, unlimited by default).
	 */
	_scheduleReconnect() {
		if (this.maxReconnectAttempts > 0 && this.reconnectAttempts >= this.maxReconnectAttempts) {
			logger.error(`Max reconnection attempts (${this.maxReconnectAttempts}) reached`);
			return;
		}
		this.reconnectAttempts++;
		const delay = Math.min(this.reconnectDelay * this.reconnectAttempts, 60000); // cap at 60s
		logger.log(`Reconnect attempt ${this.reconnectAttempts} in ${delay}ms`);
		setTimeout(() => {
			this.connect().catch((err) => {
				logger.error(`Reconnection failed: ${err.message}`);
			});
		}, delay);
	}

	/**
	 * Send a command to the browser extension
	 * @param {Object} command - Command object with action and optional parameters
	 * @returns {Promise<Object>} Response from the browser
	 */
	async sendCommand(command) {
		if (!this.isConnected || !this.ws) {
			throw new Error('WebSocket not connected');
		}

		return new Promise((resolve, reject) => {
			const id = ++this.requestId;
			// 10s default — response travels bot→server→browser→server→bot
			const cmdTimeout = parseInt(process.env.WS_COMMAND_TIMEOUT || '10000', 10);
			const timeout = setTimeout(() => {
				this.pendingRequests.delete(id);
				reject(new Error(`Command timeout: ${command.action}`));
			}, cmdTimeout);

			this.pendingRequests.set(id, { resolve, reject, timeout });

			try {
				this.ws.send(JSON.stringify({ id, ...command }));
				logger.log(`Sent command: ${command.action} (id=${id})`);
			} catch (err) {
				clearTimeout(timeout);
				this.pendingRequests.delete(id);
				reject(new Error(`Failed to send command: ${err.message}`));
			}
		});
	}

	/**
	 * Handle incoming messages from server (routes responses to pending sendCommand calls)
	 */
	_handleMessage(message) {
		const { id, status, error } = message;

		// Ignore server acknowledgements without an id (e.g. {status: 'command_sent'})
		if (!id) return;

		if (this.pendingRequests.has(id)) {
			const { resolve, reject, timeout } = this.pendingRequests.get(id);
			clearTimeout(timeout);
			this.pendingRequests.delete(id);
			logger.log(`Response for command id=${id}: ${status}`);

			if (error) {
				reject(new Error(error));
			} else {
				resolve({ status, ...message });
			}
		}
	}

	/** Close the WebSocket connection */
	close() {
		this._stopHeartbeat();
		if (this.ws) {
			this.ws.close();
			this.isConnected = false;
		}
	}

	/** Returns true if the connection is open and ready to send commands */
	isReady() {
		return this.isConnected && this.ws && this.ws.readyState === WebSocket.OPEN;
	}
}

export default WebSocketClient;
