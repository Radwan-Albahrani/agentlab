"""Docket's routes on the Accounts app (the hub proxies them to the agent's owner alone): the board as the hub shows
it, one card with its history, counts for anyone who sees the agent, and the owner's actions; and Docket's beat."""

import time
from collections.abc import Callable
from typing import Any

import docket
import linear
import pipeline
from util import AGENT_ID

Json = dict[str, Any]
TICK_S = 5


def view() -> Json:
    cards = [c for c in docket.cards() if c['column'] != 'canceled']
    s = docket.settings()
    wip = s['wip']
    return {
        'agent': AGENT_ID,
        'settings': {**s, 'linear_label': docket.label(AGENT_ID)},
        'linear': linear.status(),
        'columns': [
            {
                'id': col,
                'label': docket.LABELS[col],
                'done_means': docket.DONE_MEANS[col],
                'count': sum(c['column'] == col for c in cards),
                'limit': wip if col == 'working' else None,
            }
            for col in docket.SHOWN_COLUMNS
        ],
        'cards': [docket.shown(c) for c in sorted(cards, key=lambda c: (c['column'], c['position']))],
        'paused_until': pipeline.paused_until(time.time()),
        'projects': pipeline.projects(),
    }


def card(card_id: str) -> Json:
    found = docket.get(card_id)
    if found is None or found['archived']:
        return {'card': None, 'log': []}
    return {'card': docket.shown(found), 'log': docket.history(card_id)}


def counts() -> Json:
    return docket.counts()


def _need(body: Json, key: str) -> str:
    value = str(body.get(key) or '')
    if not value:
        raise docket.DocketError(f'Say which {key}.')
    return value


def _create(b: Json) -> tuple[str, docket.Card]:
    column = str(b.get('column') or 'backlog')
    if column not in ('backlog', 'ready'):
        raise docket.DocketError('New cards go in Backlog or Ready.')
    c = docket.new_card(
        str(b.get('title') or ''),
        by='owner',
        column=column,
        body=str(b.get('body') or ''),
        agent=b.get('agent') is True,
        linear_wanted=b.get('linear') is True,
    )
    return 'Added.', c


def _edit(b: Json) -> tuple[str, docket.Card]:
    values: Json = {k: b[k] for k in ('title', 'body', 'priority', 'project') if k in b}
    return 'Saved.', docket.edit(_need(b, 'card'), values, 'owner')


def _move(b: Json) -> tuple[str, docket.Card]:
    before = b.get('before')
    c = docket.move(_need(b, 'card'), _need(b, 'column'), 'owner', str(before) if before else None)
    return f'Moved to {docket.LABELS.get(c["column"], c["column"])}.', c


def _assign(b: Json) -> tuple[str, docket.Card]:
    on = b.get('on') is True
    c = docket.assign(_need(b, 'card'), on, 'owner')
    if on:
        return 'Assigned to the agent: it picks it up from Ready.', c
    return ('Taken off the agent. It asks you whether to stop the run.' if c['ask'] else 'Taken off the agent.'), c


def _archive(b: Json) -> tuple[str, docket.Card]:
    return 'Archived.', docket.archive(_need(b, 'card'), 'owner')


def _settings(b: Json) -> tuple[str, None]:
    values = b.get('values')
    if not isinstance(values, dict) or not values:
        raise docket.DocketError('Nothing to save.')
    docket.set_settings(values)
    return 'Saved.', None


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


ACTS: dict[str, Callable[[Json], tuple[str, docket.Card | None]]] = {
    'create': _create,
    'edit': _edit,
    'move': _move,
    'assign': _assign,
    'archive': _archive,
    'settings': _settings,
    'linear_key': _linear_key,
    'retry': _retry,
    'start': _start,
    'stop': _stop,
    'decide': _decide,
    'undo': _undo,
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
    """One beat: the Linear sync pushes and pulls, then the pipeline moves its cards."""
    busy = any(c['stage'] in docket.RUNNING for c in docket.cards())
    linear.tick(now, busy)
    pipeline.tick(now)


def loop() -> None:
    """Docket's own beat, every TICK_S."""
    while True:
        try:
            tick(time.time())
        except Exception as e:  # keep going: the next pass may work
            print(f'docket: {type(e).__name__}: {e}', flush=True)
        time.sleep(TICK_S)
