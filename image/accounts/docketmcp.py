"""Docket's MCP server: the board's operations as tools for the agent's T3 chats, on 127.0.0.1:PORT inside the
Accounts app (so a change made here reaches the Linear sync and the companions like any other). Each tool is a thin
wrapper over docket.py's own functions: there is no second write path, and merging, archiving, deleting, stopping a
run and the owner's decisions are not tools (they stay the owner's, on the hub).

Claude Code and Codex start it as `docket` (the relay /usr/local/bin/docket-mcp over stdio, registered here): each
message reaches this server with the agent's key and the T3 thread the chat runs in (T3CODE_THREAD_ID, which T3 puts
in each chat's environment). The tools a chat gets are decided here, per request: a thread Docket granted to a
companion (docket.grant, as it starts that companion's chat) gets that companion's tools; any other chat of the agent
gets the owner's set for the agent's own chats (docket.settings()['mcp_tools']). Only those are listed, and a call of
any other is refused."""

import hmac
import json
import os
import secrets
import tomllib
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, NamedTuple

import docket
from util import HOME, run, sh_quote, write_atomic

Json = dict[str, Any]
PORT = 8793
URL = f'http://127.0.0.1:{PORT}/mcp'
KEY = os.path.join(HOME, '.config', 'agent', 'docket-mcp-key')
RELAY = '/usr/local/bin/docket-mcp'
NAME = 'docket'  # connectors.RESERVED
PROTOCOL = '2025-06-18'
CODEX = os.path.join(HOME, '.codex', 'config.toml')
CODEX_BEGIN = '# BEGIN agent-docket (managed by the Accounts app; edits are overwritten)'
CODEX_END = '# END agent-docket'
INSTRUCTIONS = (
    "The owner's Docket, this agent's issue board. Issues are named by identifier (ENG-12, AGE-3). Read before you "
    'change: search_issues, get_issue, board_info. What you change shows under your name in the issue history. '
    "Merging, archiving and stopping work are the owner's, on the hub."
)


def key() -> str:
    """The agent's key (0600, made once): the relay sends it, so only this agent's chats reach its board."""
    try:
        with open(KEY) as f:
            found = f.read().strip()
    except OSError:
        found = ''
    if found:
        return found
    made = secrets.token_hex(32)
    write_atomic(KEY, made, 0o600)
    return made


class Caller(NamedTuple):
    who: Json  # the companion, or docket.agent_self()
    tools: tuple[str, ...]


def caller(thread: str) -> Caller:
    """Who a chat speaks for, from its T3 thread: a companion's granted chat, else the agent. A chat of a companion
    since removed, or one still starting, gets no tools."""
    cid = docket.grant_of(thread)
    if cid == '':
        me = docket.agent_self()
        return Caller(me, tuple(me['tools']))
    p = docket.persona(cid) if cid else None
    if p is None:
        return Caller({**docket.PERSONA, 'id': cid or '?', 'name': 'a removed companion'}, ())
    return Caller(p, tuple(p['tools']))


# --- the tools --------------------------------------------------------------------------------------------------------


def _issue(args: Json, key: str = 'issue') -> docket.Card:
    ref = str(args.get(key) or '').strip()
    if not ref:
        raise docket.DocketError(f'Say which issue ({key}).')
    card = docket.find(ref)
    if card is None or card['archived']:
        raise docket.DocketError(f'No issue {ref}.')
    return card


def _status(ref: Any) -> str:
    """A status id from its id or name."""
    found = next((s for s in docket.statuses() if str(ref).lower() in (s['id'].lower(), s['name'].lower())), None)
    if found is None:
        raise docket.DocketError(f'No status {ref}: board_info lists them.')
    return str(found['id'])


def _person(ref: Any) -> Json | None:
    """An assignee: the owner (owner, or their handle), someone already assigned on the board, or none ('')."""
    ref = str(ref or '').strip().lower()
    if not ref:
        return None
    if ref in ('owner', docket.owner_handle()):
        return {'id': 'owner', 'name': ''}
    for c in docket.cards(True):
        a = c['assignee']
        if a and ref in (str(a['id']).lower(), str(a['name']).lower()):
            return dict(a)
    raise docket.DocketError(f'No person {ref}: assign the owner, or someone already assigned on the board.')


def _brief(c: docket.Card) -> Json:
    parent = docket.get(c['parent']) if c['parent'] else None
    return {
        'identifier': docket.identifier(c),
        'title': c['title'],
        'status': docket.status_name(c['status']),
        'priority': c['priority'],
        'labels': c['labels'],
        'assignee': (c['assignee'] or {}).get('name') or (c['assignee'] or {}).get('id') or None,
        'agent': c['agent'],
        'estimate': c['estimate'],
        'due': c['due'] or None,
        'parent': docket.identifier(parent) if parent else None,
        'stage': c['stage'] or None,
        'updated': c['updated'],
    }


def search_issues(args: Json, who: Json) -> Any:
    query = str(args.get('query') or '').lower()
    status = _status(args['status']) if args.get('status') else ''
    label = str(args.get('label') or '').lower()
    person = _person(args['assignee']) if args.get('assignee') else None
    limit = max(1, min(int(args.get('limit') or 20), 50))
    found = []
    for c in sorted(docket.cards(), key=lambda c: -c['updated']):
        done = docket.type_of(c['status']) in ('completed', 'canceled')
        text = f'{docket.identifier(c)} {c["title"]} {c["body"]}'.lower()
        if (
            (query and query not in text)
            or (status and c['status'] != status)
            or (label and label not in (x.lower() for x in c['labels']))
            or (person and (c['assignee'] or {}).get('id') != person['id'])
            or (done and not status and args.get('include_done') is not True)
        ):
            continue
        found.append(_brief(c))
    return {'issues': found[:limit], 'more': max(0, len(found) - limit)}


def get_issue(args: Json, who: Json) -> Any:
    card = _issue(args)
    every = docket.cards(True)
    names = {c['id']: docket.identifier(c) for c in every}
    said = [
        {'id': c['id'], 'reply_to': c['parent'] or None, 'author': c['author'].get('name') or c['author']['kind'],
         'author_kind': c['author']['kind'], 'body': c['body'], 'created': c['created'],
         'reactions': {e: len(p) for e, p in c['reactions'].items()}}
        for c in docket.comments(card['id'])
    ]  # fmt: skip
    return {
        **_brief(card),
        'description': card['body'],
        'project': card['project'] or None,
        'pull_request': card['pr_url'] or card['pr'] or None,
        'sub_issues': [names[c['id']] for c in every if c['parent'] == card['id'] and not c['archived']],
        'relations': [
            {'type': r['type'], 'issue': names.get(r['card'], r['card'])} for r in docket.relations_of(card, every)
        ],
        'comments': said,
    }


def board_info(args: Json, who: Json) -> Any:
    s = docket.settings()
    used = {x for c in docket.cards() for x in c['labels']}
    return {
        'statuses': [
            {'id': st['id'], 'name': st['name'], 'type': st['type'], 'role': st['role'] or None}
            for st in docket.statuses()
        ],
        'labels': sorted({lb['name'] for lb in s['labels']} | used, key=str.lower),
        'priorities': {'0': 'none', '1': 'urgent', '2': 'high', '3': 'medium', '4': 'low'},
        'estimates': list(docket.ESTIMATES[s['estimates']]),
        'owner': '@' + docket.owner_handle(),
        'companions': [{'handle': '@' + p['handle'], 'name': p['name'], 'role': p['role']} for p in docket.personas()],
        'you': who['name'],
    }


FIELDS = ('title', 'body', 'priority', 'labels', 'estimate', 'due', 'project')


def _fields(args: Json, card: docket.Card | None) -> Json:
    """The issue fields an args object sets, as docket.edit and new_card take them."""
    values = {k: args[k] for k in FIELDS if k in args}
    if 'assignee' in args:
        values['assignee'] = _person(args['assignee'])
    if 'parent' in args:
        values['parent'] = _issue(args, 'parent')['id'] if args['parent'] else ''
    if card is not None and ('add_labels' in args or 'remove_labels' in args):
        gone = {str(x).lower() for x in args.get('remove_labels') or []}
        base = values['labels'] if 'labels' in values else card['labels']
        values['labels'] = [x for x in base if str(x).lower() not in gone] + list(args.get('add_labels') or [])
    return values


def _new(args: Json, who: Json, parent: docket.Card | None) -> Json:
    status = _status(args['status']) if args.get('status') else docket.role_status('backlog')
    if docket.type_of(status) in ('completed', 'canceled'):
        raise docket.DocketError('New issues go in a status that is not done.')
    values = {k: v for k, v in _fields(args, None).items() if k not in ('title', 'body')}
    if parent is not None:
        values = {'project': parent['project'], **values, 'parent': parent['id']}
    card = docket.new_card(str(args.get('title') or ''), by=who['name'], status=status, body=str(args.get('body') or ''),
                           origin='agent' if who['id'] == 'agent' else 'companion', author=who['name'],
                           author_owner=False, **values)  # fmt: skip
    return {'made': docket.identifier(card), **_brief(card)}


def create_issue(args: Json, who: Json) -> Any:
    return _new(args, who, None)


def create_sub_issue(args: Json, who: Json) -> Any:
    return _new(args, who, _issue(args, 'parent'))


def update_issue(args: Json, who: Json) -> Any:
    card = _issue(args)
    values = _fields(args, card)
    if not values:
        raise docket.DocketError('Nothing to change.')
    return _brief(docket.edit(card['id'], values, who['name']))


def move_issue(args: Json, who: Json) -> Any:
    card = _issue(args)
    if card['stage'] in docket.RUNNING:
        raise docket.DocketError('The agent is working on it: only the owner moves it now.')
    before = _issue(args, 'before')['id'] if args.get('before') else None
    return _brief(docket.move(card['id'], _status(args.get('status')), who['name'], before))


def comment(args: Json, who: Json) -> Any:
    card = _issue(args)
    c = docket.comment(card['id'], str(args.get('body') or ''), docket.author_of(who), by=who['name'],
                       parent=str(args.get('reply_to') or ''), local=True)  # fmt: skip
    return {'comment': c['id'], 'issue': docket.identifier(card)}


def react(args: Json, who: Json) -> Any:
    emoji = str(args.get('emoji') or '')
    if emoji not in docket.REACTIONS:
        raise docket.DocketError(f'An emoji is one of {" ".join(docket.REACTIONS)}.')
    author = docket.author_of(who)
    c = docket.react(str(args.get('comment') or ''), emoji, {'id': author['id'], 'name': author['name']}, who['name'])
    return {'comment': c['id'], 'reactions': {e: len(p) for e, p in c['reactions'].items()}}


def link_issues(args: Json, who: Json) -> Any:
    card, other = _issue(args), _issue(args, 'to')
    docket.relate(card['id'], str(args.get('type') or ''), other['id'], who['name'])
    return {'linked': f'{docket.identifier(card)} {args.get("type")} {docket.identifier(other)}'}


def start_work(args: Json, who: Json) -> Any:
    """Assign it to the agent (in a companion's role with `as`) and put it in Ready: the agent picks it up as the
    owner's pickup setting says (auto, ask first, or only their Start)."""
    card = _issue(args)
    if docket.type_of(card['status']) in ('completed', 'canceled'):
        raise docket.DocketError('It is done or canceled: the owner reopens it.')
    if card['stage'] in docket.RUNNING:
        raise docket.DocketError('The agent is already working on it.')
    as_ = docket.persona(str(args.get('as') or '').lstrip('@')) if args.get('as') else None
    if args.get('as') and as_ is None:
        raise docket.DocketError(f'No companion {args["as"]}.')
    docket.assign(card['id'], True, who['name'], as_['id'] if as_ else '')
    ready = docket.role_status('ready')
    card = docket.move(card['id'], ready, who['name']) if card['status'] != ready else docket.must(card['id'])
    return {**_brief(card), 'pickup': docket.settings()['pickup']}


class Tool(NamedTuple):
    run: Callable[[Json, Json], Any]
    title: str
    description: str
    params: Json  # JSON Schema properties
    required: tuple[str, ...] = ()


ISSUE = {'type': 'string', 'description': 'The identifier (ENG-12) or id'}
FIELD_PARAMS: Json = {
    'title': {'type': 'string'},
    'body': {'type': 'string', 'description': 'Markdown'},
    'priority': {'type': 'integer', 'description': '0 none, 1 urgent, 2 high, 3 medium, 4 low'},
    'labels': {'type': 'array', 'items': {'type': 'string'}, 'description': 'Replaces the labels'},
    'assignee': {'type': 'string', 'description': "'owner', someone assigned on the board, or '' for none"},
    'estimate': {'type': ['integer', 'null'], 'description': "Points on the board's scale (board_info)"},
    'due': {'type': 'string', 'description': "YYYY-MM-DD, or ''"},
    'project': {'type': 'string', 'description': 'The project folder under /workspace'},
}
TOOLS: dict[str, Tool] = {
    'search_issues': Tool(search_issues, 'Search issues', 'Find issues by text, status, label or assignee (open ones '
                          'unless include_done), newest first.',
                          {'query': {'type': 'string'}, 'status': {'type': 'string'}, 'label': {'type': 'string'},
                           'assignee': {'type': 'string'}, 'include_done': {'type': 'boolean'},
                           'limit': {'type': 'integer', 'maximum': 50}}),
    'get_issue': Tool(get_issue, 'Read an issue', 'One issue: its fields, description, sub-issues, relations and '
                      'comments (with their ids, for a reply or a reaction).', {'issue': ISSUE}, ('issue',)),
    'board_info': Tool(board_info, 'Board info', "The board's statuses, labels, priorities, estimate scale, the "
                       "owner's handle and the companions.", {}),
    'create_issue': Tool(create_issue, 'Create an issue', 'A new issue (in Backlog unless a status that is not done '
                         'is given). It stays on Docket.',
                         {**FIELD_PARAMS, 'status': {'type': 'string'}, 'parent': ISSUE}, ('title',)),
    'update_issue': Tool(update_issue, "Change an issue's fields", 'Title, description, priority, labels (or '
                         'add_labels / remove_labels), assignee, estimate, due date, parent, project. Its status is '
                         'move_issue.',
                         {'issue': ISSUE, **FIELD_PARAMS, 'parent': {'type': 'string', 'description': "An issue, or ''"},
                          'add_labels': {'type': 'array', 'items': {'type': 'string'}},
                          'remove_labels': {'type': 'array', 'items': {'type': 'string'}}}, ('issue',)),
    'move_issue': Tool(move_issue, 'Move an issue', 'To another status (board_info lists them), optionally before '
                       'another issue. Not while the agent works on it.',
                       {'issue': ISSUE, 'status': {'type': 'string'}, 'before': ISSUE}, ('issue', 'status')),
    'comment': Tool(comment, 'Comment', 'A comment on an issue, signed with your name, or a reply in a thread '
                    '(reply_to: a comment id). It stays on Docket: the owner shares it to Linear.',
                    {'issue': ISSUE, 'body': {'type': 'string', 'description': 'Markdown'},
                     'reply_to': {'type': 'string'}}, ('issue', 'body')),
    'react': Tool(react, 'React', 'Toggle your reaction on a comment.',
                  {'comment': {'type': 'string'}, 'emoji': {'type': 'string', 'enum': list(docket.REACTIONS)}},
                  ('comment', 'emoji')),
    'link_issues': Tool(link_issues, 'Link issues', 'A relation: this issue blocks, is blocked by, is related to, or '
                        'duplicates another.',
                        {'issue': ISSUE, 'type': {'type': 'string', 'enum': [*docket.RELATIONS, 'blocked_by']},
                         'to': ISSUE}, ('issue', 'type', 'to')),
    'create_sub_issue': Tool(create_sub_issue, 'Create a sub-issue', 'A new issue under another (its project kept).',
                             {'parent': ISSUE, **FIELD_PARAMS, 'status': {'type': 'string'}}, ('parent', 'title')),
    'start_work': Tool(start_work, 'Start work', "Assign it to the agent (as a companion's role with `as`) and put it "
                       "in Ready; the agent picks it up as the owner's pickup setting says.",
                       {'issue': ISSUE, 'as': {'type': 'string', 'description': 'A companion handle'}}, ('issue',)),
}  # fmt: skip
WRITES = frozenset(TOOLS) - frozenset(docket.READ_TOOLS)


def catalogue() -> list[Json]:
    """The tools as the hub lists them, to pick per companion."""
    return [
        {'name': n, 'title': t.title, 'description': t.description, 'writes': n in WRITES} for n, t in TOOLS.items()
    ]


def _schema(name: str) -> Json:
    t = TOOLS[name]
    return {'name': name, 'title': t.title, 'description': t.description,
            'inputSchema': {'type': 'object', 'properties': t.params, 'required': list(t.required)},
            'annotations': {'readOnlyHint': name not in WRITES, 'destructiveHint': False}}  # fmt: skip


def call(params: Json, c: Caller) -> Json:
    name = str(params.get('name') or '')
    if name not in c.tools or name not in TOOLS:
        text = f'{name} is not one of your Docket tools: the owner has not enabled it for {c.who["name"]}.'
        return {'content': [{'type': 'text', 'text': text}], 'isError': True}
    args = params.get('arguments')
    try:
        out = TOOLS[name].run(args if isinstance(args, dict) else {}, c.who)
    except (docket.DocketError, ValueError, TypeError) as e:
        return {'content': [{'type': 'text', 'text': str(e) or type(e).__name__}], 'isError': True}
    return {'content': [{'type': 'text', 'text': json.dumps(out, ensure_ascii=False, default=str)}]}


def answer(msg: Json, c: Caller) -> Json | None:
    """One JSON-RPC message -> its answer (None for a notification)."""
    method, ident, params = msg.get('method'), msg.get('id'), msg.get('params') or {}
    if ident is None:
        return None
    if method == 'initialize':
        result: Json = {'protocolVersion': params.get('protocolVersion') or PROTOCOL,
                        'capabilities': {'tools': {'listChanged': False}},
                        'serverInfo': {'name': NAME, 'version': '1'}, 'instructions': INSTRUCTIONS}  # fmt: skip
    elif method == 'ping':
        result = {}
    elif method == 'tools/list':
        result = {'tools': [_schema(n) for n in TOOLS if n in c.tools]}
    elif method == 'tools/call':
        result = call(params, c)
    else:
        return {'jsonrpc': '2.0', 'id': ident, 'error': {'code': -32601, 'message': f'{method} is not offered'}}
    return {'jsonrpc': '2.0', 'id': ident, 'result': result}


class Handler(BaseHTTPRequestHandler):
    def reply(self, code: int, body: Json | None = None) -> None:
        raw = json.dumps(body).encode() if body is not None else b''
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self) -> None:
        if self.path != '/mcp':
            return self.reply(404, {'error': 'not found'})
        given = self.headers.get('Authorization', '').encode()
        if not hmac.compare_digest(given, f'Bearer {key()}'.encode()):
            return self.reply(401, {'error': "not this agent's key"})
        try:
            msg = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}')
        except ValueError:
            return self.reply(400, {'error': 'bad json'})
        if not isinstance(msg, dict):
            return self.reply(400, {'error': 'one message at a time'})
        out = answer(msg, caller(self.headers.get('X-Docket-Thread', '').strip()))
        return self.reply(202) if out is None else self.reply(200, out)

    def log_message(self, fmt: str, *args: Any) -> None:
        pass


def serve() -> None:
    key()
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()


# --- registration: Claude Code and Codex start the relay ------------------------------------------------------------


def register() -> str:
    """The `docket` server in Claude Code (user scope) and Codex, through the relay -> '' or what went wrong. The relay
    ships in the agent image only: without it (the host agent, which has no Docket of its own) the server is removed."""
    here = os.path.exists(RELAY)
    write_codex(here)
    run(f'claude mcp remove {NAME} -s user')
    if not here:
        return ''
    rc, out = run(f'claude mcp add-json {NAME} {sh_quote(json.dumps({"type": "stdio", "command": RELAY}))} -s user')
    return f'Claude Code did not take the docket tools: {out[:200]}' if rc else ''


def write_codex(add: bool = True) -> None:
    """Our block in Codex's config (or none); T3 hands a stdio server the chat's T3CODE_THREAD_ID, as the relay
    needs."""
    text = ''
    if os.path.exists(CODEX):
        with open(CODEX) as f:
            text = f.read()
    start, end = text.find(CODEX_BEGIN), text.find(CODEX_END)
    if start != -1 and end != -1:
        text = text[:start] + text[end + len(CODEX_END) :]
    block = f'{CODEX_BEGIN}\n[mcp_servers.{NAME}]\ncommand = {json.dumps(RELAY)}\nstartup_timeout_sec = 60\n{CODEX_END}'
    if add:
        text = (text.strip() + '\n\n' if text.strip() else '') + block + '\n'
    elif start == -1:
        return
    else:
        text = text.strip() + '\n' if text.strip() else ''
    tomllib.loads(text)  # never write a config Codex can't read
    write_atomic(CODEX, text)
