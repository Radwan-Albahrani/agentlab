"""Code mode's service (supervisord's `code-mode`, running only while the owner has it on; codemode.py switches it):
one pctx for the whole agent on 127.0.0.1:PORT, which Claude Code and Codex reach over HTTP, in front of one copy of
each of the agent's connectors.

Each connector runs once here and is offered to pctx through its own unix socket, with all its tools but those that
need the owner's OK (needs_owner): those are left out and refused, so they stay direct tool calls, asked first. A
connector is offered
once it answered the MCP handshake and its tool list (within PROBE_SECONDS, each in parallel); one that didn't is left
out, named in the server's instructions, and tried again every RETRY_SECONDS, so it never stops the others."""

import contextlib
import json
import os
import queue
import re
import socketserver
import subprocess
import threading
import time

import connectors
from util import HOME, write_atomic

PORT = 8792
URL = f'http://127.0.0.1:{PORT}/mcp'
PCTX = '/usr/local/bin/pctx'
FOLDER = os.path.join(HOME, '.config', 'agent', 'code-mode')  # the sockets and pctx.json, the agent user's alone
PROBE_SECONDS = 30
RETRY_SECONDS = 300
TICK_SECONDS = 10
CALL_SECONDS = 600
AUTH_VAR = 'CODE_MODE_AUTH'  # a token connector's Authorization header, handed to its mcp-remote
DESCRIPTION = (
    "Your owner's connectors (GitHub, Linear, Sentry, ...) as TypeScript functions, for work that needs many calls. "
    'Find them with list_functions and get_function_details, then write ONE script for execute_typescript: define '
    '`async function run()`, await each `Namespace.function({...})`, filter in code and return only what you need. '
    "Scripts may read and change things for the work your owner asked for. Tools that need your owner's OK "
    '(merging, deleting, closing, messages and comments to people, sharing and access, deploys, money) are not '
    'offered here: ask your owner first, then call the tool directly.'
)
# What needs the owner's OK (the agent's notes and the companion's approval rules: merges, deletes, closing issues or
# PRs, messages to people, access, live deploys, money) as the verbs a tool's name says it with. A tool needs it when
# its name has one of them and no reading word (get_comment only reads), or the connector marks it destructive; one
# the connector marks read-only never does. Words split at _, -, spaces and camelCase.
OWNER_WORDS = {
    'merge', 'delete', 'remove', 'destroy', 'purge', 'erase', 'close', 'force',
    'send', 'email', 'message', 'reply', 'comment', 'post', 'publish', 'notify',
    'invite', 'share', 'grant', 'revoke',
    'deploy', 'rollback', 'promote',
    'pay', 'charge', 'refund', 'transfer', 'payout', 'purchase',
}  # fmt: skip
READ_WORDS = {
    'get', 'list', 'search', 'find', 'fetch', 'read', 'query', 'describe', 'show', 'view', 'count', 'lookup',
    'retrieve', 'whoami',
}  # fmt: skip


def words(name):
    return [w.lower() for w in re.findall(r'[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])', name)]


def needs_owner(tool):
    hints = tool.get('annotations') or {}
    if hints.get('readOnlyHint') is True:
        return False
    w = set(words(tool.get('name', '')))
    return hints.get('destructiveHint') is True or bool(w & OWNER_WORDS and not w & READ_WORDS)


def specs():
    """{key: (command, extra env)} for the connectors that may answer: token ones, and OAuth ones signed in. Each
    runs through mcp-remote; the key is its namespace in scripts."""
    out = {}
    for name, s in sorted(connectors.load().items()):
        if s.get('shared') and connectors.signed_in(name):
            out[name.replace('-', '_')] = ([connectors.MCP_REMOTE, s['url']], {})
        elif s.get('header'):
            command = [connectors.MCP_REMOTE, s['url'], '--header', f'Authorization:${{{AUTH_VAR}}}']
            out[name.replace('-', '_')] = (command, {AUTH_VAR: s['header']})
    return out


class Connector:
    """One connector's process, its handshake and tools, and the socket pctx reaches it on."""

    def __init__(self, key, command, env):
        self.key, self.command, self.env = key, command, env
        self.socket = os.path.join(FOLDER, f'{key}.sock')
        self.proc = None
        self.server = None
        self.info = {}
        self.tools = []  # all but those that need the owner's OK
        self.error = ''
        self.tried = 0.0
        self._ids = 0
        self._waiting = {}
        self._lock = threading.Lock()

    @property
    def up(self):
        return not self.error and self.proc is not None and self.proc.poll() is None

    def start(self):
        """Start it and ask its handshake and tool list -> whether it answered; self.error says why not."""
        self.stop()
        self.tried, self.error = time.time(), ''
        try:
            self.proc = subprocess.Popen(
                self.command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                text=True,
                env={**os.environ, **self.env},
            )
            threading.Thread(target=self._read, args=(self.proc,), daemon=True).start()
            init = self.request(
                'initialize',
                {
                    'protocolVersion': '2025-06-18',
                    'capabilities': {},
                    'clientInfo': {'name': 'agentlab-code-mode', 'version': '1'},
                },
                PROBE_SECONDS,
            )
            self._send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
            tools, cursor = [], None
            while True:
                page = self.request('tools/list', {'cursor': cursor} if cursor else {}, PROBE_SECONDS)
                tools += page.get('tools') or []
                cursor = page.get('nextCursor')
                if not cursor:
                    break
        except (OSError, RuntimeError, TimeoutError) as e:
            self.stop()
            self.error = str(e) or type(e).__name__
            return False
        self.info, self.tools = init, [t for t in tools if not needs_owner(t)]
        self._listen()
        return True

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
            self.server = None
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
        self.proc = None

    def request(self, method, params, timeout):
        """-> the connector's result; RuntimeError for its error answer or its end, TimeoutError past `timeout`."""
        answer = queue.Queue(1)
        with self._lock:
            self._ids += 1
            ident = self._ids
            self._waiting[ident] = answer
        try:
            self._send({'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params})
            try:
                msg = answer.get(timeout=timeout)
            except queue.Empty:
                raise TimeoutError(f'no answer to {method} in {timeout}s') from None
        finally:
            with self._lock:
                self._waiting.pop(ident, None)
        if msg is None:
            raise RuntimeError('it stopped')
        if 'error' in msg:
            raise RuntimeError(str(msg['error'].get('message') or msg['error'])[:200])
        return msg.get('result') or {}

    def _send(self, msg):
        with self._lock:
            if not self.proc or self.proc.poll() is not None:
                raise RuntimeError('it is not running')
            self.proc.stdin.write(json.dumps(msg) + '\n')
            self.proc.stdin.flush()

    def _read(self, proc):
        for line in proc.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if 'method' in msg and 'id' in msg:  # it asks us something (sampling, roots): we offer nothing
                reply = {'jsonrpc': '2.0', 'id': msg['id'], 'error': {'code': -32601, 'message': 'not supported'}}
                with contextlib.suppress(OSError, RuntimeError):
                    self._send(reply)
            elif 'id' in msg:
                with self._lock:
                    waiting = self._waiting.get(msg['id'])
                if waiting:
                    waiting.put(msg)
        with self._lock:
            for waiting in self._waiting.values():
                waiting.put(None)

    def answer(self, msg):
        """pctx's request -> our answer (None for a notification): the handshake and tool list as cached, a call of a
        tool it offers passed on, anything else refused."""
        method, ident, params = msg.get('method'), msg.get('id'), msg.get('params') or {}
        if ident is None:
            return None
        if method == 'initialize':
            result = {
                'protocolVersion': params.get('protocolVersion') or self.info.get('protocolVersion'),
                'capabilities': {'tools': {}},
                # name and version are both required: pctx refuses a handshake without either
                'serverInfo': {'name': self.key, 'version': '1', **(self.info.get('serverInfo') or {})},
            }
        elif method == 'ping':
            result = {}
        elif method == 'tools/list':
            result = {'tools': self.tools}
        elif method == 'tools/call':
            result = self.call(params)
        else:
            return {'jsonrpc': '2.0', 'id': ident, 'error': {'code': -32601, 'message': f'{method} is not offered'}}
        return {'jsonrpc': '2.0', 'id': ident, 'result': result}

    def call(self, params):
        name = params.get('name')
        if name not in {t['name'] for t in self.tools}:
            text = f"{name} needs your owner's OK: ask your owner first, then call it directly (not from a script)."
            return {'content': [{'type': 'text', 'text': text}], 'isError': True}
        try:
            return self.request('tools/call', params, CALL_SECONDS)
        except (OSError, RuntimeError, TimeoutError) as e:
            return {'content': [{'type': 'text', 'text': f'{self.key} did not answer: {e}'}], 'isError': True}

    def _listen(self):
        connector = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                lock = threading.Lock()

                calls = []

                def reply(msg):
                    out = connector.answer(msg)
                    if out is not None:
                        with lock, contextlib.suppress(OSError, ValueError):  # pctx may have gone
                            self.wfile.write((json.dumps(out) + '\n').encode())
                            self.wfile.flush()

                for line in self.rfile:
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    # calls run side by side (a script's Promise.all), the rest in order
                    if msg.get('method') == 'tools/call':
                        calls.append(threading.Thread(target=reply, args=(msg,), daemon=True))
                        calls[-1].start()
                    else:
                        reply(msg)
                for call in calls:  # answer every call before the stream closes
                    call.join()

        if os.path.exists(self.socket):
            os.remove(self.socket)
        self.server = socketserver.ThreadingUnixStreamServer(self.socket, Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


def pctx_config(up, left_out):
    """pctx.json: each connector that answered, through its socket (nc relays pctx's stdio to it); the instructions
    name the ones left out."""
    description = DESCRIPTION
    if left_out:
        description += ' Not available right now (use their direct tools): ' + ', '.join(sorted(left_out)) + '.'
    return {
        'name': 'code',
        'version': '1.0.0',
        'description': description,
        'servers': [{'name': c.key, 'command': 'nc', 'args': ['-NU', c.socket]} for c in up],
        'logger': {'level': 'warn', 'colors': False},
    }


def log(text):
    print(f'[code-mode {time.strftime("%H:%M:%S")}] {text}', flush=True)


def serve():
    """Keep the connectors and pctx in line with what is set up: new connectors and sign-ins are tried on the next
    tick, ones left out every RETRY_SECONDS, a stopped one at once; pctx restarts when what it offers changes."""
    os.makedirs(FOLDER, mode=0o700, exist_ok=True)
    running, pctx, offered = {}, None, None
    while True:
        wanted = specs()
        for key in set(running) - set(wanted):
            running.pop(key).stop()
        due = []
        for key, (command, env) in wanted.items():
            c = running.get(key)
            if not c or (c.command, c.env) != (command, env):
                if c:
                    c.stop()
                c = running[key] = Connector(key, command, env)
                due.append(c)
            elif not c.up and (not c.error or time.time() - c.tried > RETRY_SECONDS):
                due.append(c)
        probes = [(c, threading.Thread(target=c.start)) for c in due]
        for _, t in probes:
            t.start()
        for c, t in probes:
            t.join()
            log(f'{c.key}: offered, {len(c.tools)} tools' if c.up else f'{c.key}: left out ({c.error})')
        up = [c for c in running.values() if c.up]
        config = pctx_config(up, [c.key for c in running.values() if not c.up])
        if config != offered or (pctx and pctx.poll() is not None):
            if pctx and pctx.poll() is None:
                pctx.terminate()
                pctx.wait()
            pctx, offered = None, config
            if up:
                path = os.path.join(FOLDER, 'pctx.json')
                write_atomic(path, json.dumps(config, indent=1), 0o600)
                listen = ['--host', '127.0.0.1', '--port', str(PORT), '--no-banner']
                # stateful: a chat's session keeps its connections, instead of new ones for every call
                pctx = subprocess.Popen([PCTX, '--config', path, 'code-mode', 'start', *listen, '--stateful-http'])
                log(f'pctx serves {", ".join(c.key for c in up)} on {URL}')
            else:
                log('no connector answers: pctx waits for one')
        time.sleep(TICK_SECONDS)
