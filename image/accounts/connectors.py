"""MCP connectors for Claude Code and Codex; OAuth servers run through mcp-remote so both share one token."""

import glob
import hashlib
import json
import os
import pathlib
import re
from urllib.parse import urlparse

from util import (
    HOME,
    active,
    http,
    read_json,
    run,
    screen,
    sh_quote,
    start_session,
    stop_session,
    write_atomic,
)

STORE = os.path.join(HOME, '.config', 'agent', 'mcp.json')
MCP_REMOTE = os.path.join(HOME, '.bun', 'bin', 'mcp-remote')
MCP_REMOTE_CLIENT = os.path.join(HOME, '.bun', 'bin', 'mcp-remote-client')
MCP_AUTH = os.path.join(HOME, '.mcp-auth')
GITHUB_MCP = 'https://api.githubcopilot.com/mcp/'
CATALOG = {
    'linear': {'name': 'Linear', 'url': 'https://mcp.linear.app/mcp', 'what': 'Issues, projects, comments'},
    'sentry': {'name': 'Sentry', 'url': 'https://mcp.sentry.dev/mcp', 'what': 'Errors, issues, releases'},
    'notion': {'name': 'Notion', 'url': 'https://mcp.notion.com/mcp', 'what': 'Pages and databases'},
    'atlassian': {'name': 'Atlassian', 'url': 'https://mcp.atlassian.com/v1/mcp', 'what': 'Jira and Confluence'},
    'vercel': {'name': 'Vercel', 'url': 'https://mcp.vercel.com', 'what': 'Projects, deployments, logs'},
    'axiom': {'name': 'Axiom', 'url': 'https://mcp.axiom.co/mcp', 'what': 'Logs, traces, datasets (APL queries)'},
    'posthog': {
        'name': 'PostHog',
        'url': 'https://mcp.posthog.com/mcp',
        'what': 'Product analytics, flags, experiments (US or EU, by account)',
    },
}
NAME_RE = re.compile(r'^[a-z][a-z0-9-]{1,30}$')
RESERVED = {'playwright', 'github', 'code', 'docket'}  # code: code mode's server (codemode.py); docket: docketmcp.py
URL_RE = re.compile(r'https://\S+')
LOCAL_CALLBACK_RE = re.compile(r'^(https?://)?(localhost|127\.0\.0\.1):\d+/\S+$')


def load():
    return read_json(STORE, {})


def save(d):
    write_atomic(STORE, json.dumps(d, indent=1), 0o600)  # it holds the connectors' tokens
    write_codex_block(d)


def write_codex_block(d):
    cfg = os.path.join(HOME, '.codex', 'config.toml')
    text = pathlib.Path(cfg).read_text() if os.path.exists(cfg) else ''
    text = re.sub(r'\n?# BEGIN agent-connections.*?# END agent-connections\n?', '\n', text, flags=re.S)
    block = ['# BEGIN agent-connections (managed by the Accounts page; edits are overwritten)']
    for name, s in sorted(d.items()):
        block.append(f'[mcp_servers.{name}]')
        if s.get('shared'):
            block += [
                f'command = {json.dumps(MCP_REMOTE)}',
                f'args = {json.dumps([s["url"]])}',
                'startup_timeout_sec = 60',
            ]
        else:
            block += [
                f'url = {json.dumps(s["url"])}',
                f'http_headers = {{ "Authorization" = {json.dumps(s["header"])} }}',
            ]
        block.append('')
    block.append('# END agent-connections')
    with open(cfg, 'w') as f:
        f.write(text.rstrip() + '\n\n' + '\n'.join(block) + '\n')


def _claude_add(name, cfg):
    run(f'claude mcp remove {name} -s user')
    rc, out = run(f'claude mcp add-json {name} {sh_quote(json.dumps(cfg))} -s user')
    return rc == 0, out


def register_token(name, url, header, who):
    d = load()
    d[name] = {'url': url, 'header': header, 'who': who}
    save(d)
    return _claude_add(name, {'type': 'http', 'url': url, 'headers': {'Authorization': header}})


def unregister(name):
    d = load()
    d.pop(name, None)
    save(d)
    run(f'claude mcp remove {name} -s user')


def add_shared(name, url):
    d = load()
    d[name] = {'url': url, 'shared': True, 'command': MCP_REMOTE}
    save(d)
    return _claude_add(name, {'type': 'stdio', 'command': MCP_REMOTE, 'args': [url]})


def token_works(url, header):
    body = json.dumps(
        {
            'jsonrpc': '2.0',
            'id': 1,
            'method': 'initialize',
            'params': {
                'protocolVersion': '2025-06-18',
                'capabilities': {},
                'clientInfo': {'name': 'accounts-check', 'version': '1'},
            },
        }
    ).encode()
    code, _ = http(
        url,
        {'Authorization': header, 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'},
        body,
    )
    return code == 200


def _token_files(url):
    key = hashlib.md5(url.encode()).hexdigest()
    return glob.glob(os.path.join(MCP_AUTH, 'mcp-remote-*', f'{key}_*'))


def signed_in(name):
    s = load().get(name)
    return bool(s) and any(f.endswith('_tokens.json') for f in _token_files(s['url']))


def flow(name):
    return f'mcp-{name}'


def start_login(name):
    start_session(flow(name), f'BROWSER=true {MCP_REMOTE_CLIENT} {sh_quote(load()[name]["url"])}')


def login_state(name):
    scr = screen(flow(name)) if active(flow(name)) else ''
    found = [u.rstrip('.,)') for u in URL_RE.findall(scr)]
    # the sign-in link itself, not the auth server mcp-remote names first (https://oauth.posthog.com is empty)
    urls = [u for u in found if 'response_type=' in u] or [u for u in found if 'authorize' in u or 'oauth' in u]
    ok = signed_in(name) and bool(scr)
    finished = ok or '[login finished]' in scr
    url = urls[0] if urls else ''
    return {'active': active(flow(name)), 'url': url, 'finished': finished, 'ok': ok, 'screen': scr[-3000:]}


def remove(name):
    stop_session(flow(name))
    s = load().get(name)
    for f in _token_files(s['url']) if s else []:
        os.remove(f)
    unregister(name)


def servers():
    d = load()
    out = {k: {**v, 'added': k in d} for k, v in CATALOG.items()}
    for k, v in d.items():
        if (v.get('shared') or v.get('oauth')) and k not in out:
            out[k] = {'name': k, 'url': v['url'], 'what': urlparse(v['url']).netloc, 'added': True}
    return out


def add_custom(name, url):
    """-> error message, or '' on success."""
    if not NAME_RE.match(name) or name in RESERVED or name in CATALOG:
        return (
            'Name: 2-31 lowercase letters, digits or dashes, starting with a letter (not playwright, github, code or '
            'docket).'
        )
    if not re.match(r'^https://\S+$', url):
        return 'The address must start with https://'
    ok, out = add_shared(name, url)
    if not ok:
        return f'Could not add {name}: {out[:200]}'
    start_login(name)
    return ''


def migrate():
    """Converts connectors from before the shared sign-in to shared ones, and re-registers shared ones made with another
    mcp-remote (npm's, before Bun); their sign-ins in ~/.mcp-auth stay."""
    for name, s in list(load().items()):
        if s.get('oauth') and not s.get('shared'):
            run(f'claude mcp logout {name}')
            run(f'codex mcp logout {name}')
            add_shared(name, s['url'])
        elif s.get('shared') and s.get('command') != MCP_REMOTE:
            add_shared(name, s['url'])
