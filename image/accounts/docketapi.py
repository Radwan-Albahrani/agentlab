"""Docket's routes on the Accounts app (the hub proxies them to the agent's owner alone): the board as the hub shows
it, one issue with its comments, history and companion runs, counts for anyone who sees the agent, and the owner's
actions; and Docket's beat."""

import time
import uuid
from collections.abc import Callable
from typing import Any

import connectors
import docket
import docketmcp
import linear
import mentions
import pipeline
from util import AGENT_ID, AGENT_OWNER

Json = dict[str, Any]
TICK_S = 5
OWNER = {'kind': 'owner', 'id': 'owner', 'name': ''}


def people() -> list[Json]:
    """Who can be assigned and @mentioned: the owner first, then the Linear team's members."""
    me = {'id': 'owner', 'name': AGENT_OWNER.split('@')[0] or 'You', 'handle': docket.owner_handle(), 'me': True}
    return [me, *({**p, 'me': False} for p in linear.people())]


def labels(cards: list[docket.Card]) -> list[Json]:
    """Every label the board knows, with its colour: the owner's, Linear's team's, then any in use, A to Z."""
    out: dict[str, Json] = {}
    for lb in [*docket.settings()['labels'], *linear.team_labels()]:
        out.setdefault(lb['name'].lower(), lb)
    for c in cards:
        for name in c['labels']:
            out.setdefault(name.lower(), {'name': name, 'color': '#bec2c8'})
    return sorted(out.values(), key=lambda lb: lb['name'].lower())


def view() -> Json:
    every = docket.cards()
    s = docket.settings()
    counts: dict[str, int] = {}
    for c in docket.all_comments():
        if not c['deleted']:
            counts[c['card']] = counts.get(c['card'], 0) + 1
    statuses = docket.statuses()
    done_types = {st['id'] for st in statuses if st['type'] in ('completed', 'canceled')}
    shown = []
    for c in sorted(every, key=lambda c: (c['status'], c['position'])):
        kids = [k for k in every if k['parent'] == c['id']]
        blocked = any(r['type'] == 'blocked_by' and (docket.get(r['card']) or {}).get('status') not in done_types
                      for r in docket.relations_of(c, every))  # fmt: skip
        shown.append({**docket.shown(c), 'children': [sum(k['status'] in done_types for k in kids), len(kids)],
                      'comments': counts.get(c['id'], 0), 'blocked': blocked})  # fmt: skip
    unread = [n for n in docket.notices(100) if not n['read']]
    return {
        'agent': AGENT_ID,
        'settings': {
            **s,
            'linear_label': docket.label(AGENT_ID),
            'prefix': docket.prefix(),
            'owner_handle': docket.owner_handle(),
        },
        'linear': linear.status(),
        'statuses': [
            {
                **st,
                'means': docket.ROLE_MEANS.get(st['role'], ''),
                'count': sum(c['status'] == st['id'] for c in every),
                'limit': s['wip'] if st['role'] == 'working' else None,
            }
            for st in statuses
        ],
        'cards': shown,
        'labels': labels(every),
        'people': people(),
        'personas': companions(),
        'estimates': list(docket.ESTIMATES[s['estimates']]),
        'notices': {'unread': len(unread), 'items': unread[:30]},
        'paused_until': pipeline.paused_until(time.time()),
        'projects': pipeline.projects(),
        'tools': list(docket.TOOLS),
        'reactions': list(docket.REACTIONS),
    }


def companions() -> list[Json]:
    """The owner's companions, each with the chat apps its bot is on ([] : only T3 chats here, asked by @mention)."""
    apps = docket.live_apps()
    return [{**p, 'apps': apps.get(p['container'], []) if p['container'] else []} for p in docket.personas()]


def mcp() -> Json:
    """The Docket MCP tools for the hub to enable per companion: the catalogue, the agent's connectors a companion may
    be allowed (its prompt says so; T3 can't hide a connector from one chat), the set of the agent's own chats, and
    each companion's."""
    added = connectors.load()
    return {
        'tools': docketmcp.catalogue(),
        'connectors': [{'name': n, 'what': s['what']} for n, s in connectors.servers().items() if n in added],
        'default': docket.settings()['mcp_tools'],
        'companions': companions(),
    }


def card(card_id: str) -> Json:
    found = docket.find(card_id)
    if found is None or found['archived']:
        return {'card': None}
    every = docket.cards(True)
    said = docket.comments(found['id'], include_deleted=True)
    threads = {c['parent'] for c in said if not c['deleted']}
    return {
        'card': docket.shown(found),
        'comments': [docket.shown_comment(c) for c in said if not c['deleted'] or c['id'] in threads],
        'log': docket.history(found['id']),
        'runs': [mentions.summary_of(r) for r in docket.runs(found['id'])],
        'relations': docket.relations_of(found, every),
        'children': [
            k['id']
            for k in sorted(every, key=lambda k: k['number'])
            if k['parent'] == found['id'] and not k['archived']
        ],
    }


def counts() -> Json:
    return docket.counts()


def _need(body: Json, key: str) -> str:
    value = str(body.get(key) or '')
    if not value:
        raise docket.DocketError(f'Say which {key}.')
    return value


FIELDS = ('priority', 'labels', 'assignee', 'estimate', 'due', 'parent', 'project')


def _create(b: Json) -> tuple[str, docket.Card]:
    status = str(b.get('status') or b.get('column') or docket.role_status('backlog'))
    if docket.type_of(status) in ('completed', 'canceled') or docket.status(status) is None:
        raise docket.DocketError('New issues go in a status that is not done.')
    persona_id = str(b.get('persona') or '')
    c = docket.new_card(
        str(b.get('title') or ''),
        by='owner',
        status=status,
        body=str(b.get('body') or ''),
        agent=b.get('agent') is True,
        linear_wanted=b.get('linear') is True,
        **{k: b[k] for k in FIELDS if k in b},
        **({'persona': persona_id} if b.get('agent') is True and persona_id else {}),
    )
    return f'Made {docket.identifier(c)}.', c


def _edit(b: Json) -> tuple[str, docket.Card]:
    values: Json = {k: b[k] for k in docket.EDITABLE if k in b and k != 'persona'}
    return 'Saved.', docket.edit(_need(b, 'card'), values, 'owner')


def _move(b: Json) -> tuple[str, docket.Card]:
    before = b.get('before')
    to = str(b.get('status') or b.get('column') or '')
    c = docket.move(_need(b, 'card'), to, 'owner', str(before) if before else None)
    return f'Moved to {docket.status_name(c["status"])}.', c


def _bulk(b: Json) -> tuple[str, None]:
    ids = b.get('cards')
    values = b.get('values')
    if not isinstance(ids, list) or not isinstance(values, dict):
        raise docket.DocketError('Pick the issues and the change.')
    out = docket.bulk([str(i) for i in ids], values, 'owner')
    return f'Changed {len(out)} issue{"s" if len(out) != 1 else ""}.', None


def _relate(b: Json) -> tuple[str, docket.Card]:
    other = docket.find(_need(b, 'to'))
    if other is None:
        raise docket.DocketError('No such issue.')
    return 'Related.', docket.relate(_need(b, 'card'), _need(b, 'type'), other['id'], 'owner')


def _unrelate(b: Json) -> tuple[str, docket.Card]:
    return 'Removed.', docket.unrelate(_need(b, 'card'), _need(b, 'relation'), 'owner')


def _assign(b: Json) -> tuple[str, docket.Card]:
    on = b.get('on') is True
    c = docket.assign(_need(b, 'card'), on, 'owner', str(b.get('persona') or ''))
    if on:
        who = (docket.persona(c['persona']) or {}).get('name')
        return (f'Assigned to the agent as {who}: it picks it up from Ready.' if who else
                'Assigned to the agent: it picks it up from Ready.'), c  # fmt: skip
    return ('Taken off the agent. It asks you whether to stop the run.' if c['ask'] else 'Taken off the agent.'), c


def _archive(b: Json) -> tuple[str, docket.Card]:
    return 'Archived.', docket.archive(_need(b, 'card'), 'owner')


def _settings(b: Json) -> tuple[str, None]:
    values = b.get('values')
    if not isinstance(values, dict) or not values:
        raise docket.DocketError('Nothing to save.')
    if {'statuses', 'views'} & values.keys():
        raise docket.DocketError('Statuses and views have their own actions.')
    docket.set_settings(values)
    return 'Saved.', None


def _statuses(b: Json) -> tuple[str, None]:
    rows = b.get('statuses')
    if not isinstance(rows, list):
        raise docket.DocketError('Send the statuses.')
    docket.set_statuses(rows, 'owner')
    return 'Statuses saved.', None


def _import_states(b: Json) -> tuple[str, None]:
    linear.import_states()
    return "Statuses now follow your Linear team's workflow.", None


def _view(b: Json) -> tuple[str, None]:
    v = b.get('view')
    if not isinstance(v, dict) or not str(v.get('name') or '').strip():
        raise docket.DocketError('Name the view.')
    views = docket.settings()['views']
    vid = str(v.get('id') or uuid.uuid4().hex[:10])
    kept = {'id': vid, 'name': ' '.join(str(v['name']).split())[:40]}
    for k in ('filters', 'group', 'sort', 'layout'):
        if k in v:
            kept[k] = v[k]
    views = [kept if x['id'] == vid else x for x in views] if any(x['id'] == vid for x in views) else [*views, kept]
    docket.set_settings({'views': views[:30]})
    return f'Saved the view {kept["name"]}.', None


def _view_delete(b: Json) -> tuple[str, None]:
    vid = _need(b, 'view')
    docket.set_settings({'views': [x for x in docket.settings()['views'] if x['id'] != vid]})
    return 'View removed.', None


def _persona(b: Json) -> tuple[str, None]:
    p = b.get('persona')
    if not isinstance(p, dict):
        raise docket.DocketError('Send the companion.')
    kept = docket.save_persona(p)
    return f'Saved @{kept["handle"]}.', None


def _persona_delete(b: Json) -> tuple[str, None]:
    docket.delete_persona(_need(b, 'persona'))
    return 'Companion removed.', None


def _companion_tools(b: Json) -> tuple[str, None]:
    """The Docket tools (and, for a companion, the agent's connectors) of one companion, or of the agent's own chats
    (companion 'agent')."""
    who, tools = _need(b, 'companion'), b.get('tools')
    if who == 'agent':
        if 'connectors' in b:
            raise docket.DocketError("The agent's own chats have all its connectors.")
        if not isinstance(tools, list) or any(t not in docket.TOOLS for t in tools):
            raise docket.DocketError('Unknown tool.')
        docket.set_settings({'mcp_tools': [t for t in docket.TOOLS if t in tools]})
        return "Saved the tools of the agent's own chats.", None
    p = docket.persona(who)
    if p is None:
        raise docket.DocketError('No such companion.')
    kept = docket.save_persona({'id': p['id'], **{k: b[k] for k in ('tools', 'connectors') if k in b}})
    return f'Saved the tools of @{kept["handle"]}.', None


def _linear_key(b: Json) -> tuple[str, None]:
    return linear.save_key(str(b.get('key') or '')), None


def _retry(b: Json) -> tuple[str, docket.Card]:
    return 'Syncing it with Linear again.', linear.retry(_need(b, 'card'))


def _start(b: Json) -> tuple[str, docket.Card]:
    return 'Started: it plans first.', pipeline.start_now(_need(b, 'card'))


def _stop(b: Json) -> tuple[str, docket.Card]:
    return 'Stopped. Its worktree is kept.', pipeline.stop(_need(b, 'card'))


def _decide(b: Json) -> tuple[str, docket.Card]:
    return pipeline.decide(_need(b, 'card'), b.get('yes') is True, str(b.get('text') or ''))


def _undo(b: Json) -> tuple[str, docket.Card]:
    return 'Undone: nothing was merged.', pipeline.undo(_need(b, 'card'))


def _comment(b: Json) -> tuple[str, docket.Card]:
    c = docket.comment(_need(b, 'card'), str(b.get('body') or ''), dict(OWNER), by='owner',
                       parent=str(b.get('parent') or ''), id=str(b.get('id') or '') or None)  # fmt: skip
    asked = [p['name'] for p in (docket.who_is(h) for h in c['mentions']) if p]
    return (f'Asked {", ".join(asked)}.' if asked else 'Commented.'), docket.must(c['card'])


def _comment_edit(b: Json) -> tuple[str, docket.Card]:
    c = docket.comment_edit(_need(b, 'comment'), str(b.get('body') or ''), 'owner')
    return 'Saved.', docket.must(c['card'])


def _comment_delete(b: Json) -> tuple[str, docket.Card]:
    c = docket.comment_delete(_need(b, 'comment'), 'owner')
    return 'Comment deleted.', docket.must(c['card'])


def _react(b: Json) -> tuple[str, docket.Card]:
    c = docket.react(_need(b, 'comment'), _need(b, 'emoji'), {'id': 'owner', 'name': ''}, 'owner')
    return '', docket.must(c['card'])


def _share(b: Json) -> tuple[str, docket.Card]:
    c = linear.share(_need(b, 'comment'))
    return 'It goes to Linear, as your comment naming who wrote it.', docket.must(c['card'])


def _read(b: Json) -> tuple[str, None]:
    docket.read_notices(str(b.get('card') or ''))
    return '', None


ACTS: dict[str, Callable[[Json], tuple[str, docket.Card | None]]] = {
    'create': _create,
    'edit': _edit,
    'move': _move,
    'bulk': _bulk,
    'relate': _relate,
    'unrelate': _unrelate,
    'assign': _assign,
    'archive': _archive,
    'settings': _settings,
    'statuses': _statuses,
    'import_states': _import_states,
    'view': _view,
    'view_delete': _view_delete,
    'persona': _persona,
    'persona_delete': _persona_delete,
    'companion_tools': _companion_tools,
    'linear_key': _linear_key,
    'retry': _retry,
    'start': _start,
    'stop': _stop,
    'decide': _decide,
    'undo': _undo,
    'comment': _comment,
    'comment_edit': _comment_edit,
    'comment_delete': _comment_delete,
    'react': _react,
    'share': _share,
    'read': _read,
}


def act(body: Json) -> tuple[int, Json]:
    """The owner's action -> (HTTP status, {ok, message, card} or {ok: False, error})."""
    fn = ACTS.get(str(body.get('op') or ''))
    if fn is None:
        return 400, {'ok': False, 'error': 'Unknown action.'}
    try:
        message, c = fn(body)
    except docket.DocketError as e:
        return 400, {'ok': False, 'error': str(e)}
    return 200, {'ok': True, 'message': message, **({'card': docket.shown(c)} if c else {})}


def tick(now: float) -> None:
    """One beat: the Linear sync pushes and pulls, then the pipeline moves its cards and the companions answer."""
    busy = any(c['stage'] in docket.RUNNING for c in docket.cards())
    linear.tick(now, busy)
    pipeline.tick(now)
    mentions.tick(now)


def loop() -> None:
    """Docket's own beat, every TICK_S."""
    while True:
        try:
            tick(time.time())
        except Exception as e:  # keep going: the next pass may work
            print(f'docket: {type(e).__name__}: {e}', flush=True)
        time.sleep(TICK_S)
