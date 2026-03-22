#!/usr/bin/env python3
import asyncio
import ssl
import websockets
import json
import logging
import os

logging.basicConfig(level=logging.INFO, format='[%(asctime)s] [%(levelname)s] %(message)s')
logger = logging.getLogger(__name__)

async def proxy_websocket(websocket, path):
    """Proxy WebSocket connections from WSS (external client) to WS (local backend).
    This proxy terminates SSL — the backend on port 8765 is plain WS, not WSS."""
    try:
        # Route to correct backend endpoint based on incoming path
        backend_path = path if path in ['/discord', '/browser'] else '/browser'
        # Backend is plain WS — SSL is terminated here, not at the backend
        backend_url = f'ws://127.0.0.1:8765{backend_path}'
        logger.info(f'Routing incoming path {path} to backend: {backend_url}')

        async with websockets.connect(backend_url) as backend:
            async def forward_from_client():
                try:
                    async for message in websocket:
                        await backend.send(message)
                except websockets.exceptions.ConnectionClosed:
                    pass

            async def forward_from_backend():
                try:
                    async for message in backend:
                        await websocket.send(message)
                except websockets.exceptions.ConnectionClosed:
                    pass

            await asyncio.gather(forward_from_client(), forward_from_backend())
    except Exception as e:
        logger.error(f"Proxy error: {e}")

async def main():
    _default_cert = '/home/kasm-user/.vnc/self.pem'
    cert_path = os.environ.get('SSL_CERT_PATH', _default_cert)
    key_path  = os.environ.get('SSL_KEY_PATH',  cert_path)
    ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ssl_context.load_cert_chain(certfile=cert_path, keyfile=key_path)

    async with websockets.serve(proxy_websocket, '0.0.0.0', 8766, ssl=ssl_context):
        logger.info('='*60)
        logger.info('WebSocket SSL Proxy (WSS)')
        logger.info('='*60)
        logger.info('WSS Proxy listening on wss://0.0.0.0:8766')
        logger.info('Routing Discord and Browser connections to backend')
        logger.info('='*60)
        await asyncio.Future()  # run forever

if __name__ == '__main__':
    asyncio.run(main())