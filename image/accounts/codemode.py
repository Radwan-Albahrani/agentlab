"""Code mode, opt-in per agent (a switch on the hub's Sign-ins page, off by default): pctx as one more MCP server,
`code`, in front of this agent's own connectors, so the model can run many tool calls as one TypeScript script. The
script runs in pctx's Deno sandbox (no files, environment, network or processes: only the connectors' functions); the
connectors themselves run as they do for the direct tools, which stay.

`codemode.py serve` is the command Claude Code and Codex start: it writes pctx's config from the connectors that are
ready now (so a sign-in made later is picked up by the next chat), then becomes pctx."""

import json
import os
import pathlib
import re
import sys
import tomllib

import connectors
from util import AGENT_ID, HOME, read_json, run, sh_quote, write_atomic

SETTINGS = os.path.join(HOME, '.config', 'agent', 'settings.json')  # agent-config reads code_mode here for the notes
CONFIG = os.path.join(HOME, '.config', 'agent', 'pctx.json')
CODEX = os.path.join(HOME, '.codex', 'config.toml')
PCTX = '/usr/local/bin/pctx'
NAME = 'code'  # connectors.RESERVED
SERVE = [sys.executable, os.path.abspath(__file__), 'serve']
# the server's instructions to the model (pctx sends the description in place of its own)
DESCRIPTION = (
    "Your owner's connectors (GitHub, Linear, Sentry, ...) as TypeScript functions, for work that needs many calls. "
    'Find them with list_functions and get_function_details, then write ONE script for execute_typescript: define '
    '`async function run()`, await each `Namespace.function({...})`, filter in code and return only what you need. '
    'Use it for loops, bulk reads and joining results across services. For one or two calls, or any change that '
    "needs your owner's OK, call the connector's own tool directly."
)
CODEX_BEGIN = '# BEGIN agent-code-mode (managed by the Accounts page; edits are overwritten)'
# our block, and any [mcp_servers.code] table left after `codex mcp` rewrote the file without our markers
CODEX_OURS = (
    re.compile(r'\n?# BEGIN agent-code-mode.*?# END agent-code-mode\n?', re.S),
    re.compile(rf'^\[mcp_servers\.{NAME}(\.[^\]]+)?\]\n(?:(?![\[#])[^\n]*\n?)*', re.M),
)


def on():
    return read_json(SETTINGS, {}).get('code_mode') is True


def turn(want):
    """Save the setting, add or remove the `code` server in Claude Code and Codex, rewrite the agent's notes (they say
    when to use it) -> '' or what went wrong."""
    settings = read_json(SETTINGS, {})
    settings['code_mode'] = bool(want)
    write_atomic(SETTINGS, json.dumps(settings, indent=1))
    write_codex(bool(want))
    run(f'claude mcp remove {NAME} -s user')
    if want:
        server = {'type': 'stdio', 'command': SERVE[0], 'args': SERVE[1:]}
        rc, out = run(f'claude mcp add-json {NAME} {sh_quote(json.dumps(server))} -s user')
        if rc:
            return f'Claude Code did not take the code tool: {out[:200]}'
    rc, out = run(f'agent-config notes {sh_quote(AGENT_ID)}')
    return f'The agent notes were not updated: {out[:200]}' if rc else ''


def write_codex(want):
    if not want and not os.path.exists(CODEX):
        return
    text = pathlib.Path(CODEX).read_text() if os.path.exists(CODEX) else ''
    for ours in CODEX_OURS:
        text = ours.sub('\n', text)
    text = re.sub(r'\n{3,}', '\n\n', text).strip()
    if want:
        block = [
            CODEX_BEGIN,
            f'[mcp_servers.{NAME}]',
            f'command = {json.dumps(SERVE[0])}',
            f'args = {json.dumps(SERVE[1:])}',
            'startup_timeout_sec = 60',
            '# END agent-code-mode',
        ]
        text = (text + '\n\n' if text else '') + '\n'.join(block)
    tomllib.loads(text)  # never write a config Codex can't read
    write_atomic(CODEX, text + '\n')


def pctx_config():
    """pctx.json: the connectors that can answer now (one that can't would stop pctx from starting), each a namespace
    of TypeScript functions named after it."""
    servers = []
    for name, s in sorted(connectors.load().items()):
        key = name.replace('-', '_')
        if s.get('shared') and connectors.signed_in(name):
            servers.append({'name': key, 'command': connectors.MCP_REMOTE, 'args': [s['url']]})
        elif s.get('header'):
            auth = {'type': 'headers', 'headers': {'Authorization': s['header']}}
            servers.append({'name': key, 'url': s['url'], 'auth': auth})
    return {
        'name': NAME,
        'version': '1.0.0',
        'description': DESCRIPTION,
        'servers': servers,
        'logger': {'level': 'warn', 'colors': False},
    }


def serve():
    if not on():
        sys.exit('Code mode is off: the Sign-ins page turns it on.')
    write_atomic(CONFIG, json.dumps(pctx_config(), indent=1), 0o600)  # it holds the token connectors' headers
    os.execv(PCTX, [PCTX, '--config', CONFIG, 'code-mode', 'start', '--stdio', '--no-banner'])


if __name__ == '__main__':
    if sys.argv[1:] != ['serve']:
        sys.exit(f'usage: {sys.argv[0]} serve')
    serve()
