#!/usr/bin/env python3
"""The hub server (port 8080): the web app (static/) and its JSON API (routes.py), scoped to the signed-in person."""

import gzip
import json
import mimetypes
import os
import sys
import threading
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

PORT = int(os.environ.get('HUB_PORT', '8080'))
STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'static')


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
    # the agents' summaries are slow to answer (cluster.summary keeps them): asked once now, the first page is quick
    threading.Thread(target=lambda: cluster.summaries(cluster.ids()), daemon=True).start()
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
