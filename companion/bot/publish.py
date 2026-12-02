"""Writes what the hub shows (tables.py): heartbeat, each chat app's connection, task cards, open pull requests."""

import copy
import re
import threading
import time

from tables import CardRow, ChannelData, ChannelState, DecisionRow, ItemRow, PollRow, PullRow, TaskStatus

from . import chat, config, decisions, ledger, machine, mirror, polls, reviews, t3
from .config import COMP, MODES, is_owner, mode
from .fsm import CHANNEL, POLL
from .shapes import Phase, Task
from .state import lock, review_of, state

_last = 0.0
_writing = threading.Lock()
_mode: str | None = None
_channel_rows: dict[str, ChannelData] = {}  # each app's connection as the last beat left it
DOWN_AFTER = 60  # seconds an app may take to connect before it counts as down

STATUS: dict[Phase, TaskStatus] = {  # the hub's coarse status of each phase (machine.PHASES)
    'working': 'working',
    'waiting_owner': 'waiting',
    'waiting_answer': 'waiting',
    'paused': 'paused',
    'answered': 'done',
    'nothing_to_do': 'done',
    'stopped': 'stopped',
    'failed': 'failed',
}


WAITING: dict[decisions.ItemDecision, str] = {  # the task card's word for each decision (the hub reads these words)
    'approval': 'approval',
    'login': 'login',
    'edit': 'post',
    'post': 'post',
    'reply': 'send',
}


def _waiting(t: Task) -> str:
    """What the owner is asked for: the first item waiting on them, else an answer to the agent's question."""
    first = next(iter(ledger.pending(t)), None)
    if first:
        kind = decisions.kind_of(first)
        return WAITING[kind] if kind else ''
    return 'answer' if t.get('phase') == 'waiting_answer' else ''


def card(k: str, t: Task) -> CardRow:
    phase = t.get('phase') or machine.phase_of(t)
    poll = state['polls'].get(t.get('poll') or '')
    status = STATUS[phase]
    if status in ('done',) and poll and POLL.is_(poll.get('state'), 'open'):
        status = 'working'
    closed = re.sub(r':[a-z_]+:\s*', '', t.get('closed') or '')
    outcome = 'Paused for the usage limit' if phase == 'paused' else closed or machine.outcome(t).replace('_', ' ')
    p = machine.party(t)
    a = t.get('audit')
    by = a['by'] if a else ''
    asked_by = review_of(t).get('asked_by') or []
    if asked_by:
        requester = ', '.join(chat.name(u) for u in asked_by)
    else:
        requester = chat.name(p['user']) if p['kind'] != 'owner' else ''
    c = t.get('case')
    pause = machine.paused(t)
    return {
        'id': k,
        'title': t.get('headline') or t.get('title') or '',  # a case's own title once written, else the ask's start
        'kind': 'errand' if p['kind'] == 'errand' else 'review' if review_of(t) else 'task',
        'requester': requester,
        'status': status,
        'waiting': _waiting(t) if status == 'waiting' else '',
        'outcome': polls.summary(poll) if poll and POLL.is_(poll.get('state'), 'open') else outcome,
        'started': t.get('start') or '',
        'ended': t.get('ended') or '',
        'thread': t.get('thread') or '',
        'slack': chat.link(t.get('channel') or '', t.get('thread_ts') or ''),  # the hub's name, whatever the app
        'source': t.get('source') or '',
        'resumes_at': (pause.get('resumes_at') if pause else None) or '' if phase == 'paused' else '',
        'started_by': chat.name(by) if by and not is_owner(by) else '',
        'via': a['via'] if a else '',
        'approved_by': chat.name(a['approved_by']) if a and a['approved_by'] else '',
        'party': p['kind'],
        'phase': phase,
        'case_link': chat.link(c['private']['ch'], c['private']['ts']) if c else '',  # where the owner steers it
        'project': t['route']['project'],
        'route_by': t['route']['by'],
        'route_why': t['route']['why'],
        'summary': t['summary']['text'] if 'summary' in t else '',
        'copied': _copied(t),
        'clearing': _clearing(t),
    }


def tick() -> None:
    global _last
    if time.time() - _last < 5:
        return
    _last = time.time()
    with _writing:
        _publish()


def now() -> None:
    """Publish now instead of on the next beat. Never call it holding the state lock: the one lock order is `_writing`,
    then `lock`."""
    global _last
    _last = time.time()
    with _writing:
        _publish()


def _publish() -> None:
    """The heartbeat first, on its own (its mtime is the container's healthcheck, so a row that fails to build never
    stops it); then the rows, gathered under the state lock and written outside it."""
    _heartbeat()
    COMP.channels(_channels(time.time()))
    with lock:
        cards, items, poll_cards, decision_rows, pulls = _gather()
    COMP.tasks(cards)
    COMP.items(items)
    COMP.polls(poll_cards)
    COMP.decisions(decision_rows)
    COMP.pulls(pulls)


def _heartbeat() -> None:
    global _mode
    m = mode()
    if _mode and m != _mode:
        label = next((o['label'] for o in MODES if o['value'] == m), m)
        COMP.event('settings', f'Mode is now {label}', detail=f'{_mode} -> {m}')
    _mode = m
    COMP.heartbeat(
        {
            'connected': chat.connected(),
            'app': chat.home(),
            'apps': list(chat.APP_IDS),
            'connections': chat.connections(),
            'mode': m,
            'workspace': chat.workspace(),
            'channels': chat.channels(),
            'people': chat.colleagues(),
            'github': reviews.heartbeat(),
            'agent_up': t3.agent_up(),  # the hub shows whether it reaches the agent's T3 ('agent' is its name)
        }
    )


def _channels(now: float) -> list[ChannelData]:
    """Each chat app's connection, moved through CHANNEL from where it stood on the last beat: the apps it runs, then
    those waiting for their secrets."""
    for app in (*chat.APP_IDS, *config.NEEDS_SETUP):
        start: ChannelState = (
            'needs_setup' if app in config.NEEDS_SETUP else 'paused' if app in chat.PAUSED else 'connecting'
        )
        row = _channel_rows.get(app) or ChannelData(app=app, state=start, detail='', since=now, link='', features=[])
        want, row['detail'] = _channel_state(app, row, now)
        if want != row['state']:
            # a lost connection comes back through connecting (CHANNEL): a later beat moves it on
            step = want if CHANNEL.can(row['state'], want) else 'connecting'
            row['state'], row['since'] = CHANNEL.to(row['state'], step), now
        row['link'] = chat.workspace(app) if app in chat.APP_IDS else ''
        row['features'] = chat.features(app)
        _channel_rows[app] = row
    return [_channel_rows[a] for a in (*chat.APP_IDS, *config.NEEDS_SETUP)]


def _channel_state(app: str, old: ChannelData, now: float) -> tuple[ChannelState, str]:
    """Where an app stands now, and why ('' when all is well)."""
    if app in config.NEEDS_SETUP:
        return 'needs_setup', ''
    if app in chat.PAUSED:
        return 'paused', ''
    if chat.connected(app):
        return ('live', '') if chat.paired(app) else ('pairing', chat.pairing_detail(app))
    why = chat.connection_error(app)
    was_up = old['state'] in ('live', 'pairing', 'down')
    return ('down' if was_up or now - old['since'] > DOWN_AFTER else 'connecting'), why


def _gather() -> tuple[list[CardRow], list[ItemRow], list[PollRow], list[DecisionRow], list[PullRow]]:
    """Every row the hub shows (task cards, ledger items, polls, decisions, pull requests), as a snapshot: deep copies,
    since other threads change the records in place once the state lock is let go."""
    cards = sorted((card(k, t) for k, t in state['tasks'].items()), key=lambda c: c['started'], reverse=True)[:300]
    shown = {c['id'] for c in cards}
    items = [r for k, t in state['tasks'].items() if k in shown for r in ledger.rows(t)]
    poll_cards = [polls.card(p) for p in state['polls'].values()]
    return copy.deepcopy((cards, items, poll_cards, decisions.rows(), reviews.rows(card)))


def _clearing(t: Task) -> str:
    """'700/8685' while an old copy thread is being deleted (mirror.clear), else ''."""
    c = t['mirror'].get('clearing') if 'mirror' in t else None
    return f'{c["done"]}/{c["total"]}' if c else ''


def _copied(t: Task) -> str:
    """'81/144': messages copied into a case's copy thread, of those in the colleague's thread ('' outside cases)."""
    if 'mirror' not in t:
        return ''
    done, total = mirror.progress(t)
    return f'{done}/{total}'
