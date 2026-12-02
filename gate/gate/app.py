"""Pass 1: forwardAuth `/verify`; pass 2: the gate's pages, trusting the X-Agentlab-* headers the edge strips/sets."""

import logging
import os
import re
from email.message import Message
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from . import landing, oidc
from .config import NONE, Config, host_of, port_of
from .onboarding import Onboarding
from .tokens import Keys, TokenError, email_of

log = logging.getLogger('gate')
LOCAL = 'local@localhost'
VIEW = 'agentlab_view'
T3_OPEN = 'agentlab_t3'  # set once T3 was opened in this browser session: the main domain's / is T3 again
VIEW_PATH = re.compile(r'^/_agentlab/view/([a-z0-9-]+)/?$')

Extra = dict[str, str] | list[tuple[str, str]]  # response headers; a list when one repeats (Set-Cookie)


def none_allowed() -> bool:
    return os.environ.get('GATE_ALLOW_NONE') == '1'


def cookie(headers: Message, name: str) -> str:
    jar: cookies.SimpleCookie = cookies.SimpleCookie()
    try:
        jar.load(headers.get('Cookie') or '')
    except cookies.CookieError:
        return ''
    c = jar.get(name)
    return c.value if c else ''


def _header_email(headers: Message, name: str) -> str:
    email = (headers.get(name) or '').strip().lower()
    if '@' not in email:
        raise TokenError(f'no {name}')
    return email


def identify(cfg: Config, keys: Keys, headers: Message, on_domain: bool) -> str:
    """The caller's verified email per auth mode, or TokenError."""
    if cfg.mode == 'none':
        if not none_allowed():
            raise TokenError('auth.mode none without GATE_ALLOW_NONE=1')
        return LOCAL
    if cfg.mode == 'tailscale':
        return _header_email(headers, 'Tailscale-User-Login')
    if cfg.mode == 'tinyauth':
        return _header_email(headers, 'Remote-Email')
    if cfg.mode != 'cloudflare-access':
        raise TokenError(f'unknown auth.mode {cfg.mode!r}')
    token = (headers.get('Cf-Access-Jwt-Assertion') or '').strip() or cookie(headers, 'CF_Authorization')
    email = email_of(token, cfg.team, cfg.audience, keys)
    said = headers.get('Cf-Access-Authenticated-User-Email')
    if said is not None and on_domain and said.strip().lower() != email:
        raise TokenError('email header does not match the token')
    return email


def is_t3_path(uri: str | None) -> bool:
    path = urlsplit(uri or '/').path or '/'
    return not (path == '/_agentlab' or path.startswith('/_agentlab/'))


def safe_path(nxt: str) -> str:
    """A same-site path only, never `//host` or `/\\host` (open redirect); else '/'."""
    ok = nxt.startswith('/') and not nxt.startswith(('//', '/\\')) and not any(c < ' ' or c == '\\' for c in nxt)
    return nxt if ok else '/'


def safe_next(query: str) -> str:
    return safe_path((parse_qs(query).get('next') or ['/'])[0])


def wants_page(headers: Message) -> bool:
    """A browser navigation (sent to sign in) rather than a script (told 401); GET/HEAD only."""
    if (headers.get('X-Forwarded-Method') or 'GET').upper() not in ('GET', 'HEAD'):
        return False
    mode = (headers.get('Sec-Fetch-Mode') or '').strip().lower()
    if mode:
        return mode == 'navigate'
    return 'text/html' in (headers.get('Accept') or '')


class Server(ThreadingHTTPServer):
    """The gate's HTTP server and what every request reads: the config, the Access keys, onboarding, the sign-in."""

    daemon_threads = True

    def __init__(
        self, config: Config, keys: Keys, onboarding: Onboarding, port: int, signin: oidc.SignIn | None
    ) -> None:
        super().__init__(('0.0.0.0', port), Handler)
        self.config, self.keys, self.onboarding, self.signin = config, keys, onboarding, signin


class Handler(BaseHTTPRequestHandler):
    server: Server
    server_version = 'agentlab-gate'
    sys_version = ''
    protocol_version = 'HTTP/1.1'
    timeout = 30

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path == '/health':
            return self._send(200, 'text/plain', b'ok\n')
        if path == '/verify':
            return self._verify()
        return self._page()

    def do_HEAD(self) -> None:
        self.do_GET()

    def _other_method(self) -> None:
        # forwardAuth may keep the original method, so /verify answers them all
        if urlsplit(self.path).path == '/verify':
            return self._verify()
        return self._send(405, 'text/plain', b'Method not allowed\n')

    def do_POST(self) -> None:
        self._other_method()

    def do_PUT(self) -> None:
        self._other_method()

    def do_PATCH(self) -> None:
        self._other_method()

    def do_DELETE(self) -> None:
        self._other_method()

    def do_OPTIONS(self) -> None:
        self._other_method()

    # ------------------------------------------------------------ pass 1
    def _verify(self) -> None:
        cfg = self.server.config.fresh()
        host = self.headers.get('X-Forwarded-Host')
        port = port_of(host, self.headers.get('X-Forwarded-Port'))
        place = cfg.where(host, port, self.headers.get('X-Agentlab-Site'))
        signin = self.server.signin
        email = None
        if cfg.https and place:
            proto = (self.headers.get('X-Forwarded-Proto') or '').split(',')[0].strip().lower()
            if proto == 'https':
                email = self._oidc(cfg, host_of(host))
                if email is None:
                    return None  # answered: off to sign in, back from it, or refused
            elif signin is not None and signin.live():
                uri = safe_path(self.headers.get('X-Forwarded-Uri') or '/')
                return self._send(308, 'text/plain', b'', {'Location': f'https://{host_of(host)}{uri}'})
        if email is None:
            try:
                email = identify(cfg, self.server.keys, self.headers, place == 'domain')
            except TokenError as e:
                return self._deny(host, '-', str(e))
        admin = cfg.mode == 'none' or email in cfg.admins
        ok, why, agent = cfg.decide(place, email, cookie(self.headers, VIEW), admin)
        if not ok:
            return self._deny(host, email, why)
        if place == 'domain' and agent in cfg.owned(email) and is_t3_path(self.headers.get('X-Forwarded-Uri')):
            upstream = cfg.agents[agent].get('upstream') or f'http://agent-{agent}'
            if self.server.onboarding.pending(agent, upstream):
                to = f'{cfg.hub_url()}/agents/{agent}/onboarding'
                return self._send(302, 'text/plain', b'', {'Location': to})
        front = self._front_door(cfg, place) if place == 'domain' else None
        if front:
            return self._send(302, 'text/plain', b'', front)
        extra = {'X-Agentlab-User': email, 'X-Agentlab-Admin': '1' if admin else '0', 'X-Agentlab-Agent': agent}
        # every signed-in mode: the hub trusts this answer only with the proof (no session key, no proof)
        signature = signin.proof(email, extra['X-Agentlab-Admin'], agent) if signin is not None else ''
        if signature:
            extra['X-Agentlab-Proof'] = signature
        return self._send(200, 'text/plain', b'ok\n', extra)

    def _front_door(self, cfg: Config, place: str) -> dict[str, str] | None:
        """The main domain's bare / is the hub: a browser landing there goes to it; `/?t3` (the hub's and the menu's
        T3 links) opens T3 and marks the session, so T3's home still reloads as T3. Other paths are T3 as before."""
        uri = urlsplit(self.headers.get('X-Forwarded-Uri') or '/')
        if uri.path != '/' or not wants_page(self.headers):
            return None
        if 't3' in parse_qs(uri.query, keep_blank_values=True):
            secure = '' if cfg.mode == 'none' else '; Secure'
            return {'Location': '/', 'Set-Cookie': f'{T3_OPEN}=1; Path=/; HttpOnly; SameSite=Lax{secure}'}
        if cookie(self.headers, T3_OPEN):
            return None
        return {'Location': f'{cfg.hub_url()}/'}

    def _oidc(self, cfg: Config, host: str) -> str | None:
        """The person signed in on this host over HTTPS, or None once this answered the request itself."""
        signin = self.server.signin
        if signin is None or not signin.ready():
            self._deny(host, '-', 'HTTPS sign-in is not set up yet: run agentctl cloudflare setup')
            return None
        uri = urlsplit(self.headers.get('X-Forwarded-Uri') or '/')
        if uri.path == oidc.CALLBACK:
            try:
                email, nxt = signin.finish(cfg.team, host, uri.query, cookie(self.headers, oidc.PENDING))
            except oidc.SignInError as e:
                log.warning('sign-in failed host=%s why=%s', host, e)
                page = landing.signin_failed().encode()
                self._send(403, 'text/html; charset=utf-8', page, [('Set-Cookie', oidc.cleared(oidc.PENDING))])
                return None
            log.info('signed in host=%s email=%s', host, email)
            self._send(
                302,
                'text/plain',
                b'',
                [
                    # absolute: forwardAuth resolves a relative Location against the gate's own address
                    ('Location', f'https://{host}{safe_path(nxt)}'),
                    ('Set-Cookie', signin.session_cookie(email, host)),
                    ('Set-Cookie', oidc.cleared(oidc.PENDING)),
                ],
            )
            return None
        if uri.path == oidc.LOGOUT:
            to = f'https://{cfg.team}.cloudflareaccess.com/cdn-cgi/access/logout'
            self._send(302, 'text/plain', b'', [('Location', to), ('Set-Cookie', oidc.cleared(oidc.SESSION))])
            return None
        email = signin.session_email(cookie(self.headers, oidc.SESSION), host)
        if email:
            return email
        if not wants_page(self.headers):
            self._send(401, 'text/plain', b'Unauthorized: the sign-in expired, reload the page.\n')
            return None
        try:
            to, pending = signin.start(cfg.team, host, safe_path(uri.path + (f'?{uri.query}' if uri.query else '')))
        except oidc.SignInError as e:
            log.warning('cannot start a sign-in host=%s why=%s', host, e)
            self._send(503, 'text/plain', b'Sign-in is unavailable right now; try again in a minute.\n')
            return None
        self._send(302, 'text/plain', b'', [('Location', to), ('Set-Cookie', pending)])
        return None

    # ------------------------------------------------------------ pass 2
    def _page(self) -> None:
        cfg = self.server.config.fresh()
        host = self.headers.get('Host')
        email = (self.headers.get('X-Agentlab-User') or '').strip().lower()
        if not email:
            return self._deny(host, '-', 'page request without pass 1 headers')
        port = port_of(host, self.headers.get('X-Forwarded-Port'))
        if cfg.where(host, port, self.headers.get('X-Agentlab-Site')) != 'domain':
            return self._deny(host, email, 'gate pages live on the main domain only')
        admin = self.headers.get('X-Agentlab-Admin') == '1'
        agent = (self.headers.get('X-Agentlab-Agent') or '').strip()
        current = agent if agent in cfg.agents else NONE
        url = urlsplit(self.path)
        secure = '' if cfg.mode == 'none' else '; Secure'
        if url.path.rstrip('/') == '/_agentlab/view/me':
            return self._redirect(safe_next(url.query), f'{VIEW}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax{secure}')
        m = VIEW_PATH.match(url.path)
        if m:
            if m.group(1) not in cfg.may_open(email, admin):
                return self._deny(host, email, 'not an agent you may open')
            to = safe_next(url.query)
            to = '/?t3' if to == '/' else to  # opening an agent's chats: T3, not the front door
            return self._redirect(to, f'{VIEW}={m.group(1)}; Path=/; HttpOnly; SameSite=Lax{secure}')
        pending = False
        if current in cfg.owned(email):
            upstream = cfg.agents[current].get('upstream') or f'http://agent-{current}'
            pending = self.server.onboarding.pending(current, upstream)
        page = landing.menu(cfg, email, admin, current, pending)
        return self._send(200, 'text/html; charset=utf-8', page.encode())

    def _redirect(self, to: str, set_cookie: str) -> None:
        self._send(303, 'text/plain', b'', {'Location': to, 'Set-Cookie': set_cookie})

    def _deny(self, host: str | None, email: str, why: str) -> None:
        log.warning('deny host=%s email=%s why=%s', host_of(host) or '-', email, why)
        if 'text/html' in (self.headers.get('Accept') or ''):
            self._send(403, 'text/html; charset=utf-8', landing.denied().encode())
        else:
            self._send(403, 'text/plain', b'Forbidden: not signed in, or not yours.\n')

    def _send(self, status: int, ctype: str, body: bytes, extra: Extra | None = None) -> None:
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        for k, v in extra.items() if isinstance(extra, dict) else extra or []:
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def log_message(self, fmt: str, *args: object) -> None:
        pass  # decisions are logged in _deny


def serve(config: Config, keys: Keys, onboarding: Onboarding, port: int, signin: oidc.SignIn | None = None) -> Server:
    return Server(config, keys, onboarding, port, signin)
