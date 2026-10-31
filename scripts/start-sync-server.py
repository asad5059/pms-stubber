"""Starts the web app's PMS sync WebSocket server on Windows without changing the web app's code.

websocket/pms_sync_server.py is written for Linux: it uses signal.SIGHUP and loop.add_signal_handler, and
neither exists on Windows, so `manage.py pms_sync_ws_server` dies on startup there. This shim supplies both
and then runs the normal management command. Run it from the web app's root with the web app's Python:

    .\\pbnenv\\Scripts\\python.exe C:\\Tools\\pms-simulator\\scripts\\start-sync-server.py

Limitation: Ctrl-C stops the server through the same shutdown handler as on Linux, but killing the process
any other way leaves a stale `pms_sync:practice:<id>` Redis key if a client was connected at the time.
"""
import asyncio
import os
import runpy
import signal
import sys

if sys.platform == 'win32':
    if not hasattr(signal, 'SIGHUP'):
        signal.SIGHUP = signal.SIGBREAK

    def _add_signal_handler(self, sig, callback, *args):
        signal.signal(sig, lambda *_: self.call_soon_threadsafe(callback, *args))

    asyncio.ProactorEventLoop.add_signal_handler = _add_signal_handler

sys.path.insert(0, os.getcwd())
sys.argv = ['manage.py', 'pms_sync_ws_server']
runpy.run_path('manage.py', run_name='__main__')
