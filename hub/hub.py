#!/usr/bin/env python3
"""The hub server (port 8080): the web app (static/) and its JSON API (routes.py), scoped to the signed-in person."""

import gzip
import hashlib
import json
import mimetypes
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I leaves the script's folder off the path
import access
import cluster
import notify
import routes
import scope
import screens
from notify import webpush

PORT = int(os.environ.get('HUB_PORT', '8080'))
mimetypes.add_type('application/manifest+json', '.webmanifest')  # the installable app's manifest
EVENTS_EVERY = 2.5  # s between looks for changes on /api/events
EVENTS_FOR = 300  # s a stream lasts before the browser reconnects (and the gate checks the sign-in again)
STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'static')


def build_id() -> str:
    """The web app's build, from the meta tag vite.config.ts writes into index.html: an open page that sees another one
    on /api/events or X-Hub-Build knows a newer app is out."""
    try:
        html = Path(STATIC, 'index.html').read_text()
    except OSError:
        return ''  # no app built (tests, a backend run on its own)
    m = re.search(r'<meta name="hub-build" content="([^"]+)"', html)
    return m[1] if m else hashlib.sha256(html.encode()).hexdigest()[:12]


BUILD = build_id()


class Handler(BaseHTTPRequestHandler):
    def send(
        self,
        code: int,
        body: bytes | str = b'',
        ctype: str = 'application/json',
        cache: str = 'no-store',
        gzipped: bool = False,
    ) -> None:
        """gzipped: the body is already gzip (a file compressed at build time)."""
        body = body if isinstance(body, bytes) else body.encode()
        text = ctype.startswith('text/') or any(t in ctype for t in ('json', 'javascript', 'svg'))
        zipped = gzipped or (text and len(body) > 1024 and self.takes_gzip())
        if zipped and not gzipped:
            body = gzip.compress(body, 6)
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        if text:
            self.send_header('Vary', 'Accept-Encoding')
        if zipped:
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('X-Hub-Build', BUILD)  # the polling page's way to see a newer app
        self.end_headers()
        self.wfile.write(body)

    def takes_gzip(self) -> bool:
        return 'gzip' in self.headers.get('Accept-Encoding', '')

    def json(self, obj: Any, code: int = 200) -> None:
        self.send(code, json.dumps(obj, default=str))

    def allowed(self, api: bool) -> bool:
        try:
            scope.use(access.viewer(self.headers))
            cluster.use_host(self.headers.get('Host', ''))
        except access.DeniedError as e:
            if api:
                self.json({'ok': False, 'error': f'not allowed: {e}'}, 403)
            else:
                self.send(403, f'Not allowed ({e}).', 'text/plain; charset=utf-8')
            return False
        return True

    def static(self, path: str) -> None:
        f = os.path.realpath(os.path.join(STATIC, path.lstrip('/')))
        if f.startswith(STATIC + os.sep) and os.path.isfile(f):
            cache = 'public, max-age=31536000, immutable' if path.startswith('/assets/') else 'no-cache'
            ctype = mimetypes.guess_type(f)[0] or 'application/octet-stream'
            # the build gzips the bundle once (Dockerfile), so a request never compresses a megabyte of script
            zipped = os.path.isfile(f + '.gz') and self.takes_gzip()
            self.send(200, Path(f + '.gz' if zipped else f).read_bytes(), ctype, cache, gzipped=zipped)
        elif path.startswith('/assets/'):
            self.send(404, 'not found', 'text/plain')
        else:
            self.send(200, Path(STATIC, 'index.html').read_bytes(), 'text/html; charset=utf-8', 'no-cache')

    def do_GET(self) -> None:
        u = urlparse(self.path)
        if u.path == '/health':
            return self.send(200, 'ok', 'text/plain')
        api = u.path.startswith('/api/')
        if not self.allowed(api):
            return None
        if not api:
            return self.static(u.path)
        if u.path == '/api/events':
            return self.events()
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            handler, groups = routes.resolve(routes.GET, u.path.rstrip('/'))
            self.json(handler(groups, q, self.headers.get('Host', '')))
        except routes.ForbiddenError:
            self.json({'error': 'not yours'}, 403)
        except routes.NotFoundError:
            self.json({'error': 'not found'}, 404)
        except ValueError as e:
            self.json({'error': str(e)}, 400)
        return None

    def events(self) -> None:
        """Server-sent change notices: every EVENTS_EVERY s, the names of the viewer's screens that changed
        (screens.changes), so the page refetches only those; a comment line keeps quiet connections open. The first
        notice names the app's build (BUILD). It ends after EVENTS_FOR, and the browser reconnects, so the sign-in is
        checked again."""
        self.close_connection = True
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Accel-Buffering', 'no')  # a proxy passes each notice on at once
        self.end_headers()
        seen: dict[str, str] = {}
        end = time.monotonic() + EVENTS_FOR
        try:
            self.wfile.write(f'retry: 3000\n\ndata: {json.dumps({"changed": [], "build": BUILD})}\n\n'.encode())
            while time.monotonic() < end:
                now = screens.changes()
                changed = [k for k, v in now.items() if seen.get(k) != v] if seen else []
                seen = now
                self.wfile.write(
                    f'data: {json.dumps({"changed": changed})}\n\n'.encode() if changed else b': quiet\n\n'
                )
                self.wfile.flush()
                time.sleep(EVENTS_EVERY)
        except BrokenPipeError, ConnectionResetError:
            pass  # the tab closed or went to sleep

    def do_POST(self) -> None:
        path = urlparse(self.path).path.rstrip('/')
        origin = self.headers.get('Origin')
        if origin and urlparse(origin).netloc != self.headers.get('Host'):
            return self.json({'ok': False, 'error': 'cross-site request refused'}, 403)
        if not self.allowed(True):
            return None
        try:
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0) or 0)) or b'{}')
            handler, groups = routes.resolve(routes.POST, path)
            self.json({'ok': True, 'message': handler(groups, body, self.headers.get('Host', ''))})
        except routes.ForbiddenError:
            self.json({'ok': False, 'error': 'not yours'}, 403)
        except routes.NotFoundError:
            self.json({'ok': False, 'error': 'not found'}, 404)
        except (ValueError, KeyError, OSError) as e:
            self.json({'ok': False, 'error': str(e).strip("'")}, 400)
        return None

    def log_message(self, fmt: str, *args: Any) -> None:
        pass


if __name__ == '__main__':
    if notify.enabled():
        notify.watcher = notify.Watcher(cluster.ids, cluster.owner)
        notify.watcher.start()
    webpush.Pusher(screens.waiting_cases).start()  # idle until someone turns notifications on
    # the agents' summaries are slow to answer (cluster.summary keeps them): asked once now, the first page is quick
    threading.Thread(target=lambda: cluster.summaries(cluster.ids()), daemon=True).start()
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
