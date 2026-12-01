"""Writes what the hub shows (see companion.py): heartbeat, task cards, open pull requests."""

import re
import threading
import time
from collections.abc import Callable

from tables import CardRow, DecisionRow, TaskStatus

from . import chat, ledger, machine, mirror, polls, reviews, t3
from .config import COMP, MODES, is_owner, mode
from .fsm import POLL
from .shapes import Phase, Task
from .state import lock, review_of, state

_last = 0.0
_writing = threading.Lock()
_mode: str | None = None
# decisions.py lists what waits on the owner; it registers here because it imports the modules whose buttons it runs,
# which import this one
_decisions: Callable[[], list[DecisionRow]] = list


def decisions_from(source: Callable[[], list[DecisionRow]]) -> None:
    global _decisions
    _decisions = source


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


def _waiting(t: Task) -> str:
    """What the owner is asked for: the first item waiting on them, else an answer to the agent's question."""
    first = next(iter(ledger.pending(t)), None)
    if first:
        if first['kind'] == 'approval':
            return 'approval'
        if first['kind'] == 'credential':
            return 'login'
        return 'send' if first.get('to') == 'requester' else 'post'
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
    """Publish now instead of on the next beat."""
    global _last
    _last = time.time()
    with lock, _writing:
        _publish()


def _publish() -> None:
    global _mode
    m = mode()
    if _mode and m != _mode:
        label = next((o['label'] for o in MODES if o['value'] == m), m)
        COMP.event('settings', f'Mode is now {label}', detail=f'{_mode} -> {m}')
    _mode = m
    COMP.heartbeat(
        connected=chat.connected(),
        app=chat.HOME,
        apps=list(chat.APP_IDS),
        connections=chat.connections(),
        mode=m,
        workspace=chat.workspace(),
        channels=chat.channels(),
        people=chat.colleagues(),
        github=reviews.heartbeat(),
        agent_up=t3.agent_up(),  # the hub shows whether it reaches the agent's T3 ('agent' is its name)
    )
    cards = sorted((card(k, t) for k, t in state['tasks'].items()), key=lambda c: c['started'], reverse=True)
    COMP.tasks(cards[:300])
    shown = {c['id'] for c in cards[:300]}
    ledger.publish([t for k, t in state['tasks'].items() if k in shown])
    COMP.polls([polls.card(p) for p in state['polls'].values()])
    COMP.decisions(_decisions())
    COMP.pulls(reviews.rows(card))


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
