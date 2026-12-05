#!/usr/bin/env python3
import asyncio, websockets, json, logging, ssl, argparse, sys, os
import aiohttp
from aiohttp import web
from urllib.parse import quote, unquote
logging.basicConfig(level=logging.INFO, format='[%(asctime)s] [%(levelname)s] %(message)s')
logger = logging.getLogger(__name__)
IPC_SOCKET_PATH = os.environ.get('IPC_SOCKET_PATH', '/tmp/plex-discord-ipc.sock')

# Default media backend — either backend can be selected per-request via the
# `backend` query parameter, or via the MEDIA_BACKEND env var. The bot and the
# server should agree, but ?backend= always wins.
DEFAULT_BACKEND = os.environ.get('MEDIA_BACKEND', 'plex').lower()


def normalize_plex_type(t):
    """Plex already uses movie|show|episode — pass through, lowercase."""
    return (t or '').lower()


def normalize_jellyfin_type(t):
    """Map Jellyfin BaseItemKind to the bot's Plex-shaped type."""
    mapping = {
        'movie':   'movie',
        'series':  'show',
        'season':  'season',
        'episode': 'episode',
        'musicalbum': 'album',
        'audio':   'track',
        'video':   'movie',
        'trailer': 'movie',
        'boxset':  'collection',
    }
    return mapping.get((t or '').lower(), (t or '').lower())


class PlexAPIHandler:
    """Handle Plex API HTTP requests (search, etc.)"""
    def __init__(self, plex_ip='192.168.xxx.xxx', plex_port='32400', plex_token=None):
        self.plex_url = f'http://{plex_ip}:{plex_port}'
        self.plex_token = (plex_token or os.environ.get('PLEX_TOKEN', '')).rstrip('&')
        self.session = None

    async def init(self):
        self.session = aiohttp.ClientSession()

    async def close(self):
        if self.session:
            await self.session.close()

    async def search(self, query):
        try:
            if not query:
                return {'error': 'Query cannot be empty'}

            # Manually construct URL so aiohttp doesn't URL-encode the & in the token
            url = f'{self.plex_url}/search?query={query.lower()}&X-Plex-Token={self.plex_token}'
            headers = {'Accept': 'application/json'}

            logger.info(f'[PlexAPI] Searching for: {query}')

            timeout = aiohttp.ClientTimeout(total=60)
            async with self.session.get(url, headers=headers, timeout=timeout) as response:
                if response.status == 200:
                    data = await response.json()
                    metadata = data.get('MediaContainer', {}).get('Metadata', [])
                    logger.info(f'[PlexAPI] Found {len(metadata)} results')
                    return data.get('MediaContainer', {})
                else:
                    logger.error(f'[PlexAPI] Search failed: status {response.status}')
                    return {'error': f'Plex API returned status {response.status}'}

        except asyncio.TimeoutError:
            logger.error('[PlexAPI] Search timeout')
            return {'error': 'Plex search timed out'}
        except aiohttp.ClientError as e:
            logger.error(f'[PlexAPI] Connection error: {e}')
            return {'error': f'Connection error: {e}'}
        except Exception as e:
            logger.error(f'[PlexAPI] Unexpected error: {e}')
            return {'error': f'Unexpected error: {e}'}

    async def get_server_identity(self):
        try:
            import xml.etree.ElementTree as ET
            url = f'{self.plex_url}/identity?X-Plex-Token={self.plex_token}'

            timeout = aiohttp.ClientTimeout(total=10)
            async with self.session.get(url, timeout=timeout) as response:
                if response.status == 200:
                    text = await response.text()
                    root = ET.fromstring(text)
                    machine_id = root.get('machineIdentifier', '')
                    if machine_id:
                        return {'machineIdentifier': machine_id}
                    return {'error': 'No machineIdentifier in response'}
                return {'error': f'Failed to get server identity: {response.status}'}
        except Exception as e:
            logger.error(f'[PlexAPI] Error getting server identity: {e}')
            return {'error': str(e)}


class JellyfinAPIHandler:
    """Handle Jellyfin API HTTP requests, returning Plex-shaped responses so the
    Discord bot can stay backend-agnostic. Uses an API key + user ID supplied
    via env vars JELLYFIN_URL, JELLYFIN_API_KEY, JELLYFIN_USER_ID."""

    # Jellyfin user IDs are 32-char hex (no dashes) or RFC-4122 GUIDs.
    # Anything else we treat as a username and resolve via /Users.
    _GUID_RE = __import__('re').compile(
        r'^[0-9a-fA-F]{32}$|^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    )

    def __init__(self, jellyfin_url=None, api_key=None, user_id=None):
        self.jellyfin_url = (jellyfin_url or os.environ.get('JELLYFIN_URL', '')).rstrip('/')
        self.api_key      = api_key or os.environ.get('JELLYFIN_API_KEY', '')
        # The configured value can be a Jellyfin GUID OR a plain username.
        # `_resolve_user_id()` populates `self.user_id` with the resolved GUID
        # before any request that needs it.
        self._user_id_raw = user_id or os.environ.get('JELLYFIN_USER_ID', '') or os.environ.get('JELLYFIN_USERNAME', '')
        self.user_id      = self._user_id_raw if self._GUID_RE.match(self._user_id_raw or '') else ''
        self.session = None
        self._server_id = None
        self._user_resolve_lock = None  # asyncio lock created lazily in init()

    async def init(self):
        self.session = aiohttp.ClientSession()
        self._user_resolve_lock = asyncio.Lock()

    async def close(self):
        if self.session:
            await self.session.close()

    async def _resolve_user_id(self):
        """Map the configured value (username or GUID) to a Jellyfin GUID.
        Idempotent + concurrent-safe: first caller resolves, others await."""
        if self.user_id:
            return self.user_id
        if not self._user_id_raw:
            return ''
        async with self._user_resolve_lock:
            if self.user_id:
                return self.user_id
            url = f'{self.jellyfin_url}/Users'
            try:
                logger.info(f'[JellyfinAPI] Resolving username "{self._user_id_raw}" → UUID via GET {url}')
                timeout = aiohttp.ClientTimeout(total=15)
                async with self.session.get(url, headers=self._headers(), timeout=timeout) as response:
                    if response.status != 200:
                        text = await response.text()
                        logger.error(f'[JellyfinAPI] /Users failed: status {response.status} body={text[:200]}')
                        return ''
                    users = await response.json()
                want = (self._user_id_raw or '').lower()
                match = next((u for u in users if (u.get('Name') or '').lower() == want), None)
                if not match:
                    names = [u.get('Name') for u in users]
                    logger.error(f'[JellyfinAPI] Username "{self._user_id_raw}" not found. Known users: {names}')
                    return ''
                self.user_id = match.get('Id') or ''
                logger.info(f'[JellyfinAPI] Resolved "{self._user_id_raw}" → {self.user_id}')
                return self.user_id
            except Exception as e:
                logger.error(f'[JellyfinAPI] Error resolving username: {e}')
                return ''

    def _headers(self):
        # Send every Jellyfin auth header form Jellyfin/Emby has ever accepted —
        # both the modern bearer-style `Authorization: MediaBrowser Token="..."`
        # and the legacy `X-Emby-Token` and `X-MediaBrowser-Token`. Also send
        # the `X-Emby-Authorization` client identification so older Jellyfin
        # builds that reject anonymous API key calls accept the request.
        return {
            'Authorization': f'MediaBrowser Token="{self.api_key}"',
            'X-Emby-Token':         self.api_key,
            'X-MediaBrowser-Token': self.api_key,
            'X-Emby-Authorization':
                'MediaBrowser Client="discord-bot", Device="kasm", '
                f'DeviceId="discord-bot", Version="1.0.0", Token="{self.api_key}"',
            'Accept': 'application/json',
        }

    def _normalize_item(self, item):
        """Map a Jellyfin BaseItemDto into the Plex-Metadata shape the bot expects."""
        item_id = item.get('Id') or item.get('id') or ''
        item_type = normalize_jellyfin_type(item.get('Type') or item.get('type'))
        thumb_tag = None
        image_tags = item.get('ImageTags') or {}
        if image_tags.get('Primary'):
            thumb_tag = f'{self.jellyfin_url}/Items/{item_id}/Images/Primary?tag={image_tags["Primary"]}'
        return {
            'key':     item_id,            # Jellyfin item Id stored under "key" so the bot can stay backend-agnostic
            'title':   item.get('Name') or '',
            'year':    item.get('ProductionYear'),
            'type':    item_type,
            'summary': item.get('Overview') or '',
            'thumb':   thumb_tag,
        }

    async def search(self, query):
        if not self.jellyfin_url:
            return {'error': 'Server is not configured for Jellyfin: JELLYFIN_URL env var is missing on the proxy.'}
        if not self.api_key:
            return {'error': 'Server is not configured for Jellyfin: JELLYFIN_API_KEY env var is missing on the proxy.'}
        if not query:
            return {'error': 'Query cannot be empty'}

        # Resolve username → UUID if needed. Surface a clear error if neither
        # is configured or the username doesn't match a Jellyfin user.
        if not self.user_id:
            await self._resolve_user_id()
        if not self.user_id and self._user_id_raw:
            return {'error': f'Could not resolve Jellyfin user "{self._user_id_raw}". Set JELLYFIN_USER_ID to the Jellyfin user GUID (32-char hex) or to a username that exists on the server.'}

        # Jellyfin's /Items query-param binding is PascalCase and case-sensitive.
        # camelCase params silently 400 on most builds — the OpenAPI spec lists
        # camelCase JSON property names, but the wire format is PascalCase.
        url = f'{self.jellyfin_url}/Items'
        params = {
            'SearchTerm':       query,
            'Recursive':        'true',
            'IncludeItemTypes': 'Movie,Series,Episode',
            'Fields':           'Overview,ProductionYear',
            'Limit':            '50',
        }
        if self.user_id:
            params['UserId'] = self.user_id

        async def do_get(u, p):
            timeout = aiohttp.ClientTimeout(total=60)
            async with self.session.get(u, params=p, headers=self._headers(), timeout=timeout) as r:
                return r.status, await r.text()

        try:
            logger.info(f'[JellyfinAPI] GET {url} params={params}')
            status, text = await do_get(url, params)
            if status == 200:
                data = json.loads(text)
                items = data.get('Items', []) or []
                metadata = [self._normalize_item(it) for it in items]
                logger.info(f'[JellyfinAPI] Found {len(metadata)} results')
                return {'Metadata': metadata}

            logger.error(f'[JellyfinAPI] /Items returned status {status}; body (first 400): {text[:400]}')

            # Fallback: /Search/Hints — designed for fuzzy autocomplete search;
            # smaller payload but covers the "/Items 400" case on some Jellyfin
            # builds that reject our IncludeItemTypes shape.
            if status == 400 and self.user_id:
                hints_url = f'{self.jellyfin_url}/Search/Hints'
                hints_params = {
                    'SearchTerm':       query,
                    'UserId':           self.user_id,
                    'IncludeItemTypes': 'Movie,Series,Episode',
                    'Limit':            '50',
                }
                logger.info(f'[JellyfinAPI] Falling back to GET {hints_url}')
                hstatus, htext = await do_get(hints_url, hints_params)
                if hstatus == 200:
                    hdata = json.loads(htext)
                    hints = hdata.get('SearchHints', []) or []
                    metadata = [self._normalize_item({
                        'Id':              h.get('ItemId') or h.get('Id'),
                        'Name':            h.get('Name'),
                        'ProductionYear':  h.get('ProductionYear'),
                        'Type':            h.get('Type'),
                        'Overview':        '',
                        'ImageTags':       {'Primary': h.get('PrimaryImageTag')} if h.get('PrimaryImageTag') else {},
                    }) for h in hints]
                    logger.info(f'[JellyfinAPI] /Search/Hints returned {len(metadata)} results')
                    return {'Metadata': metadata}
                logger.error(f'[JellyfinAPI] /Search/Hints also failed: status {hstatus} body={htext[:400]}')

            if status in (401, 403):
                return {'error': f'Jellyfin auth rejected (status {status}). Check JELLYFIN_API_KEY is a valid API key (not a user password) and that JELLYFIN_USER_ID matches it.'}
            return {'error': f'Jellyfin upstream returned status {status}: {text[:200]}'}
        except asyncio.TimeoutError:
            logger.error(f'[JellyfinAPI] Timeout reaching {self.jellyfin_url}')
            return {'error': f'Jellyfin search timed out reaching {self.jellyfin_url}'}
        except aiohttp.ClientError as e:
            logger.error(f'[JellyfinAPI] Connection error reaching {self.jellyfin_url}: {e}')
            return {'error': f'Connection error reaching {self.jellyfin_url}: {e}'}
        except Exception as e:
            logger.error(f'[JellyfinAPI] Unexpected error: {e}')
            return {'error': f'Unexpected error: {e}'}

    async def get_server_identity(self):
        if self._server_id:
            return {'machineIdentifier': self._server_id, 'Id': self._server_id}
        if not self.jellyfin_url:
            return {'error': 'JELLYFIN_URL not configured'}
        try:
            url = f'{self.jellyfin_url}/System/Info/Public'
            timeout = aiohttp.ClientTimeout(total=10)
            async with self.session.get(url, timeout=timeout) as response:
                if response.status == 200:
                    data = await response.json()
                    self._server_id = data.get('Id') or ''
                    return {'machineIdentifier': self._server_id, 'Id': self._server_id}
                return {'error': f'Failed to get server identity: {response.status}'}
        except Exception as e:
            return {'error': str(e)}

    async def random_item(self, include_types='Movie'):
        """Return a random library item — used by /start (shuffle queue)."""
        if not self.jellyfin_url:
            return {'error': 'JELLYFIN_URL not configured'}
        if not self.api_key:
            return {'error': 'JELLYFIN_API_KEY not configured'}

        if not self.user_id:
            await self._resolve_user_id()

        url = f'{self.jellyfin_url}/Items'
        params = {
            'Recursive':        'true',
            'IncludeItemTypes': include_types,
            'SortBy':           'Random',
            'Limit':            '1',
        }
        if self.user_id:
            params['UserId'] = self.user_id

        try:
            timeout = aiohttp.ClientTimeout(total=30)
            async with self.session.get(url, params=params, headers=self._headers(), timeout=timeout) as response:
                if response.status == 200:
                    data = await response.json()
                    items = data.get('Items', []) or []
                    if not items:
                        return {'error': 'No items in library'}
                    return self._normalize_item(items[0]) | {'Id': items[0].get('Id')}
                text = await response.text()
                return {'error': f'Jellyfin returned status {response.status}: {text[:200]}'}
        except Exception as e:
            return {'error': str(e)}


class PlexDiscordServer:
    def __init__(self, host='0.0.0.0', port=8765, ssl_context=None):
        self.host, self.port, self.clients, self.ssl_context = host, port, set(), ssl_context
        self.port_type = 'discord' if port == 8765 else 'browser'
        self.ipc_reader = None
        self.ipc_writer = None
        self.discord_bot = None
        self.pending_requests = {}
    async def connect_ipc(self):
        try:
            reader, writer = await asyncio.open_unix_connection(IPC_SOCKET_PATH)
            self.ipc_reader, self.ipc_writer = reader, writer
            logger.info(f'Connected to IPC socket for {self.port_type} instance')
            asyncio.create_task(self.read_ipc_messages())
        except Exception as e:
            logger.warning(f'Could not connect to IPC socket: {e}')
    async def read_ipc_messages(self):
        while True:
            try:
                line = await self.ipc_reader.readuntil(b'\n')
                if not line: break
                msg = json.loads(line.decode())
                if msg.get('id') and msg.get('status') and self.discord_bot:
                    try: await self.discord_bot.send(json.dumps(msg))
                    except: pass
                else:
                    await self.broadcast_to_clients(msg)
            except Exception as e:
                logger.debug(f'IPC read error: {e}')
                break
    async def send_to_ipc(self, message):
        if self.ipc_writer:
            try:
                self.ipc_writer.write((json.dumps(message) + '\n').encode())
                await self.ipc_writer.drain()
            except Exception as e:
                logger.debug(f'IPC send error: {e}')
    async def broadcast_to_clients(self, cmd):
        if not self.clients: return
        disconnected = set()
        for client in self.clients:
            try:
                await client.send(json.dumps(cmd))
            except websockets.exceptions.ConnectionClosed:
                disconnected.add(client)
        if disconnected:
            self.clients -= disconnected
    async def handle_client(self, websocket):
        client_id = f"{websocket.remote_address[0]}:{websocket.remote_address[1]}"
        client_ip = websocket.remote_address[0]
        try:
            if hasattr(websocket, 'request') and websocket.request is not None:
                raw_path = websocket.request.path
            elif hasattr(websocket, 'path'):
                raw_path = websocket.path
            else:
                raw_path = None
            logger.info(f'Connection from {client_id} with path: {raw_path}')

            path = raw_path.lower().rstrip('/') if raw_path else ''
            is_localhost = client_ip in ('127.0.0.1', '::1', 'localhost')

            if path == '/discord' or path.startswith('/discord'):
                logger.info(f'Discord bot connected from {client_id}')
                await self.handle_discord_bot(websocket)
            elif path == '/browser' or path.startswith('/browser'):
                logger.info(f'Browser client connected from {client_id}')
                await self.handle_browser_client(websocket)
            elif not is_localhost:
                logger.info(f'External connection from {client_id} (path: {raw_path}) - treating as Discord bot')
                await self.handle_discord_bot(websocket)
            else:
                logger.info(f'Localhost connection from {client_id} (path: {raw_path}) - treating as browser')
                await self.handle_browser_client(websocket)
        except websockets.exceptions.ConnectionClosed: logger.info(f'Client disconnected: {client_id}')
        except Exception as e: logger.error(f'Error handling client: {e}')
    async def handle_discord_bot(self, websocket):
        self.discord_bot = websocket
        try:
            async for message in websocket:
                try:
                    cmd = json.loads(message)
                    logger.info(f'Discord command: {cmd.get("action")} backend={cmd.get("backend")}')
                    await self.send_to_ipc(cmd)
                    if self.clients:
                        disconnected = set()
                        for client in self.clients:
                            try: await client.send(json.dumps(cmd))
                            except websockets.exceptions.ConnectionClosed: disconnected.add(client)
                        self.clients -= disconnected
                        await websocket.send(json.dumps({'status': 'command_sent', 'clients': len(self.clients)}))
                    else: await websocket.send(json.dumps({'status': 'command_sent', 'message': 'Command queued to IPC', 'clients': 0}))
                except json.JSONDecodeError: await websocket.send(json.dumps({'error': 'Invalid JSON'}))
        except websockets.exceptions.ConnectionClosed:
            logger.info('Discord bot disconnected')
            self.discord_bot = None
    async def handle_browser_client(self, websocket):
        self.clients.add(websocket); logger.info(f'Browser clients connected: {len(self.clients)}')
        try:
            await websocket.send(json.dumps({'type': 'ready', 'message': 'Extension connected to control server'}))
            async for message in websocket:
                try:
                    data = json.loads(message)
                    if data.get('type') == 'heartbeat': logger.debug(f'Heartbeat from browser client')
                    elif data.get('type') == 'status': logger.debug(f'Status from browser: {data}')
                    elif data.get('id'):
                        await self.send_to_ipc(data)
                        if self.discord_bot:
                            try:
                                await self.discord_bot.send(json.dumps(data))
                            except Exception as e:
                                logger.debug(f'Failed to send to Discord bot: {e}')
                except json.JSONDecodeError: pass
        except websockets.exceptions.ConnectionClosed: logger.info('Browser client disconnected')
        finally: self.clients.discard(websocket); logger.info(f'Browser clients remaining: {len(self.clients)}')


ipc_clients = []
async def ipc_server(ready_event):
    if os.path.exists(IPC_SOCKET_PATH): os.remove(IPC_SOCKET_PATH)
    async def handle_ipc(reader, writer):
        ipc_clients.append({'reader': reader, 'writer': writer})
        try:
            while True:
                line = await reader.readuntil(b'\n')
                if not line: break
                for client in ipc_clients:
                    if client['writer'] != writer:
                        try:
                            client['writer'].write(line)
                            await client['writer'].drain()
                        except:
                            pass
        except asyncio.IncompleteReadError:
            pass
        except Exception as e:
            logger.debug(f'IPC error: {e}')
        finally:
            ipc_clients.remove({'reader': reader, 'writer': writer})
    server = await asyncio.start_unix_server(handle_ipc, IPC_SOCKET_PATH)
    logger.info(f'IPC socket listening at {IPC_SOCKET_PATH}')
    ready_event.set()
    await server.serve_forever()

# Global handlers — one per backend, instantiated regardless so callers can
# choose via ?backend=. The unused one will simply have empty creds and reject.
plex_api_handler = None
jellyfin_api_handler = None


async def setup_http_api():
    global plex_api_handler, jellyfin_api_handler

    plex_ip = os.environ.get('IP', '192.168.xxx.xxx')
    plex_port = os.environ.get('PORT', '32400')
    plex_token = os.environ.get('PLEX_TOKEN', '')

    plex_api_handler = PlexAPIHandler(plex_ip=plex_ip, plex_port=plex_port, plex_token=plex_token)
    await plex_api_handler.init()

    jellyfin_api_handler = JellyfinAPIHandler()
    await jellyfin_api_handler.init()

    logger.info(f'HTTP API default backend: {DEFAULT_BACKEND}')
    if jellyfin_api_handler.jellyfin_url:
        logger.info(f'Jellyfin proxy configured for {jellyfin_api_handler.jellyfin_url}')

    app = web.Application()

    def pick_backend(request):
        return (request.rel_url.query.get('backend') or DEFAULT_BACKEND).lower()

    async def health_handler(request):
        # Trigger username-→-UUID resolution if needed so /health reflects
        # the actual usable state, not just "something was configured".
        if jellyfin_api_handler.jellyfin_url and not jellyfin_api_handler.user_id:
            await jellyfin_api_handler._resolve_user_id()
        return web.json_response({
            'status': 'ok',
            'service': 'media-discord-server',
            'version': '3-user-resolve',
            'default_backend': DEFAULT_BACKEND,
            # Booleans only — never expose IPs, URLs, usernames, or UUIDs on a
            # public endpoint. Check server logs for the resolved values.
            'jellyfin_configured':    bool(jellyfin_api_handler.jellyfin_url and jellyfin_api_handler.api_key),
            'jellyfin_user_resolved': bool(jellyfin_api_handler.user_id),
            'plex_configured':        bool(plex_api_handler.plex_token),
        })

    async def search_handler(request):
        try:
            query = request.rel_url.query.get('query', '').strip()
            if not query:
                return web.json_response({'error': 'Missing query parameter'}, status=400)
            backend = pick_backend(request)
            if backend == 'jellyfin':
                result = await jellyfin_api_handler.search(query)
            else:
                result = await plex_api_handler.search(query)
            if 'error' in result:
                return web.json_response(result, status=500)
            return web.json_response(result)
        except Exception as e:
            logger.error(f'[search] Handler error: {e}')
            return web.json_response({'error': str(e)}, status=500)

    async def play_queues_handler(request):
        """Plex-specific play queue creation. Jellyfin uses /random instead."""
        try:
            backend = pick_backend(request)
            if backend == 'jellyfin':
                return web.json_response({'error': 'playQueues is Plex-only; Jellyfin uses /random'}, status=400)

            params = dict(request.rel_url.query)
            params.pop('backend', None)
            if not params:
                return web.json_response({'error': 'Missing required parameters'}, status=400)

            if 'key' in params and str(params['key']).endswith('/children'):
                params['key'] = str(params['key']).replace('/children', '')

            query_parts = []
            for k, v in params.items():
                query_parts.append(f'{k}={quote(str(v), safe="")}')
            query_string = '&'.join(query_parts)
            url = f'{plex_api_handler.plex_url}/playQueues?{query_string}&X-Plex-Token={plex_api_handler.plex_token}'

            headers = {'X-Plex-Token': plex_api_handler.plex_token, 'Accept': 'application/json'}
            timeout = aiohttp.ClientTimeout(total=60)
            async with plex_api_handler.session.get(url, headers=headers, timeout=timeout) as response:
                if response.status == 200:
                    data = await response.json()
                    return web.json_response(data.get('MediaContainer', {}))
                elif response.status == 403:
                    return web.json_response({'playQueueID': None, 'warning': 'Queue creation not permitted, direct playback will be attempted'}, status=200)
                else:
                    text = await response.text()
                    logger.error(f'[PlexAPI] Play queue failed: status {response.status} body={text[:200]}')
                    return web.json_response({'error': f'Plex API returned status {response.status}'}, status=500)
        except Exception as e:
            logger.error(f'[playQueues] Handler error: {e}')
            return web.json_response({'error': str(e)}, status=500)

    async def server_identity_handler(request):
        try:
            backend = pick_backend(request)
            if backend == 'jellyfin':
                result = await jellyfin_api_handler.get_server_identity()
            else:
                result = await plex_api_handler.get_server_identity()
            if 'error' in result:
                return web.json_response(result, status=500)
            return web.json_response(result)
        except Exception as e:
            logger.error(f'[identity] Handler error: {e}')
            return web.json_response({'error': str(e)}, status=500)

    async def random_handler(request):
        """Jellyfin random-item endpoint (used by /start). Returns one normalized item."""
        try:
            backend = pick_backend(request)
            if backend != 'jellyfin':
                return web.json_response({'error': '/random is Jellyfin-only'}, status=400)
            include_types = request.rel_url.query.get('includeItemTypes', 'Movie')
            result = await jellyfin_api_handler.random_item(include_types=include_types)
            if 'error' in result:
                return web.json_response(result, status=500)
            return web.json_response(result)
        except Exception as e:
            logger.error(f'[random] Handler error: {e}')
            return web.json_response({'error': str(e)}, status=500)

    app.router.add_get('/health',     health_handler)
    app.router.add_get('/search',     search_handler)
    app.router.add_get('/playQueues', play_queues_handler)
    app.router.add_get('/identity',   server_identity_handler)
    app.router.add_get('/random',     random_handler)
    from local_media_addon import register_local_media_routes
    register_local_media_routes(app, server_instance=self)

    async def cleanup(app):
        await plex_api_handler.close()
        await jellyfin_api_handler.close()

    app.on_cleanup.append(cleanup)
    return app

async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='0.0.0.0', help='Host to bind to')
    parser.add_argument('--port', type=int, default=8765, help='Port to bind to')
    parser.add_argument('--cert', help='Path to SSL certificate file')
    parser.add_argument('--key', help='Path to SSL key file')
    args = parser.parse_args()
    ssl_context = None
    protocol_scheme = 'ws'
    if args.cert and args.key:
        try:
            if not os.path.exists(args.cert):
                logger.error(f'Certificate file not found: {args.cert}')
                sys.exit(1)
            if not os.path.exists(args.key):
                logger.error(f'Key file not found: {args.key}')
                sys.exit(1)

            try:
                ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            except AttributeError:
                ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS)

            ssl_context.load_cert_chain(certfile=args.cert, keyfile=args.key)
            protocol_scheme = 'wss'
            logger.info(f'SSL enabled with cert: {args.cert}')
        except Exception as e:
            logger.error(f'Failed to load SSL certificates: {e}')
            sys.exit(1)
    server = PlexDiscordServer(host=args.host, port=args.port, ssl_context=ssl_context)
    http_runner = None

    if args.port == 8765:
        ready_event = asyncio.Event()
        asyncio.create_task(ipc_server(ready_event))
        await ready_event.wait()

        http_app = await setup_http_api()
        http_runner = web.AppRunner(http_app)
        await http_runner.setup()
        http_site = web.TCPSite(http_runner, '0.0.0.0', 8080)
        await http_site.start()

    await server.connect_ipc()

    logger.info('='*60); logger.info('Media Discord Control Server'); logger.info('='*60)
    logger.info(f'Default backend: {DEFAULT_BACKEND}')
    logger.info(f'Starting WebSocket server on {protocol_scheme}://{args.host}:{args.port}')
    logger.info(f'Discord bots connect to: {protocol_scheme}://localhost:{args.port}/discord')
    logger.info(f'Browser extensions connect to: {protocol_scheme}://localhost:{args.port}/browser')
    if http_runner:
        logger.info(f'HTTP API server on http://0.0.0.0:8080')
        logger.info(f'  - Health check: http://localhost:8080/health')
        logger.info(f'  - Search: http://localhost:8080/search?query=<q>&backend=plex|jellyfin')
        logger.info(f'  - Identity: http://localhost:8080/identity?backend=plex|jellyfin')
        logger.info(f'  - Plex queue: http://localhost:8080/playQueues?...')
        logger.info(f'  - Jellyfin random: http://localhost:8080/random?backend=jellyfin')
    logger.info('='*60)
    async with websockets.serve(server.handle_client, server.host, server.port, ssl=ssl_context):
        logger.info('Server running... Press Ctrl+C to stop')
        try: await asyncio.Future()
        except KeyboardInterrupt: logger.info('Shutting down...')
        finally:
            if http_runner:
                await http_runner.cleanup()
if __name__ == '__main__': asyncio.run(main())
