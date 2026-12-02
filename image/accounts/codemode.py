"""Code mode, opt-in per agent (a switch on the hub's Sign-ins page, off by default): one more MCP server, `code`, in
front of this agent's own connectors, so the model can run many read-only tool calls as one TypeScript script in
pctx's Deno sandbox (no files, environment, network or processes: only the connectors' functions). The direct tools
stay. This module owns the switch: the setting, the `code` server in Claude Code and Codex, the service that serves
it (codeservice.py, supervisord's `code-mode`) and the notes that say when to use it.

`codemode.py serve` is the service's command: it runs only while code mode is on."""

import json
import os
import pathlib
import re
import subprocess
import sys
import tomllib

import codeservice
from util import AGENT_ID, HOME, read_json, run, sh_quote, write_atomic

SETTINGS = os.path.join(HOME, '.config', 'agent', 'settings.json')  # agent-config reads code_mode here for the notes
CODEX = os.path.join(HOME, '.codex', 'config.toml')
NAME = 'code'  # connectors.RESERVED
SERVICE = 'code-mode'
SUPERVISOR = ['supervisorctl', '-c', '/etc/agent-supervisord.conf']
CODEX_BEGIN = '# BEGIN agent-code-mode (managed by the Accounts page; edits are overwritten)'
# our block, and any [mcp_servers.code] table left after `codex mcp` rewrote the file without our markers
CODEX_OURS = (
    re.compile(r'\n?# BEGIN agent-code-mode.*?# END agent-code-mode\n?', re.S),
    re.compile(rf'^\[mcp_servers\.{NAME}(\.[^\]]+)?\]\n(?:(?![\[#])[^\n]*\n?)*', re.M),
)


def on():
    return read_json(SETTINGS, {}).get('code_mode') is True


def turn(want):
    """Save the setting, start or stop the service, add or remove the `code` server in Claude Code and Codex, rewrite
    the agent's notes (they say when to use it) -> '' or what went wrong."""
    settings = read_json(SETTINGS, {})
    settings['code_mode'] = bool(want)
    write_atomic(SETTINGS, json.dumps(settings, indent=1))
    supervise()
    write_codex(bool(want))
    run(f'claude mcp remove {NAME} -s user')
    if want:
        server = {'type': 'http', 'url': codeservice.URL}
        rc, out = run(f'claude mcp add-json {NAME} {sh_quote(json.dumps(server))} -s user')
        if rc:
            return f'Claude Code did not take the code tool: {out[:200]}'
    rc, out = run(f'agent-config notes {sh_quote(AGENT_ID)}')
    return f'The agent notes were not updated: {out[:200]}' if rc else ''


def supervise():
    """The service runs exactly while code mode is on (the Accounts app calls this at start too)."""
    state = subprocess.run([*SUPERVISOR, 'status', SERVICE], capture_output=True, text=True, check=False).stdout
    running = 'RUNNING' in state or 'STARTING' in state
    if on() != running:
        subprocess.run([*SUPERVISOR, 'start' if on() else 'stop', SERVICE], capture_output=True, check=False)


def write_codex(want):
    if not want and not os.path.exists(CODEX):
        return
    text = pathlib.Path(CODEX).read_text() if os.path.exists(CODEX) else ''
    for ours in CODEX_OURS:
        text = ours.sub('\n', text)
    text = re.sub(r'\n{3,}', '\n\n', text).strip()
    if want:
        block = [CODEX_BEGIN, f'[mcp_servers.{NAME}]', f'url = {json.dumps(codeservice.URL)}', '# END agent-code-mode']
        text = (text + '\n\n' if text else '') + '\n'.join(block)
    tomllib.loads(text)  # never write a config Codex can't read
    write_atomic(CODEX, text + '\n')


def serve():
    if not on():
        sys.exit('Code mode is off: the Sign-ins page turns it on.')
    codeservice.serve()


if __name__ == '__main__':
    if sys.argv[1:] != ['serve']:
        sys.exit(f'usage: {sys.argv[0]} serve')
    serve()
