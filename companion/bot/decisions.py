"""What waits for the owner's yes or no, gathered for the hub, and the hub's answers.

A decision lives where it always has: a ledger item awaiting the owner (an errand's change, a reply, a post or an edit,
a login), an ask in the requests inbox, a product update draft. rows() lists the ones waiting, each with the words
its card in the chat app shows. An answer from the hub (asks.py) runs the very handler the card's button runs, so the
card in Slack or Telegram updates the same way and nothing about the decision differs by where it was made. The
answer moves along fsm.DECISION, kept here for a day so the hub can say how it turned out.

Ids name where the decision lives: item|<task key>|<item id>, ask|<ask key>, draft|<draft key>."""

import json
import os
import re
import time

from tables import DecisionKind, DecisionRow, DecisionState

from . import cases, drafts, errands, inbox, ledger, posts, publish
from .config import log
from .fsm import ASK, DECISION, DRAFT
from .shapes import Item, Task
from .state import lock, state

KEEP_S = 86400  # how long a hub answer's outcome stays listed
_answers: dict[str, DecisionRow] = {}  # the hub's answers by id: deciding, then how it turned out (memory only)
EMOJI = re.compile(r':[a-z0-9_+-]+:\s?')


def _plain(md: str) -> str:
    """A card's Markdown without the chat app's emoji codes (the hub draws its own marks)."""
    return EMOJI.sub('', md or '').strip()


def _row(
    id_: str, kind: DecisionKind, at: float, title: str, body: str, who: str, task: str, yes: str, no: str
) -> DecisionRow:
    return {
        'id': id_,
        'kind': kind,
        'state': 'waiting',
        'at': at,
        'title': title[:300],
        'body': _plain(body)[:4000],
        'who': who,
        'task': task,
        'yes': yes,
        'no': no,
        'result': '',
    }


def _item_row(k: str, task: Task, it: Item) -> DecisionRow | None:
    who, at, id_ = cases.who(task), float(it.get('updated') or it['at']), f'item|{k}|{it["id"]}'
    md = it.get('md') or it.get('text') or ''
    if it['kind'] == 'approval':
        return _row(id_, 'approval', at, str(it.get('action') or 'A change'), md, who, k, 'Approve', 'Reject')
    if it['kind'] == 'credential':
        return _row(
            id_, 'login', at, f'Send {it.get("label") or who} their login?', md, who, k, 'Send login', "Don't send"
        )
    post = it.get('post')
    if post and post.get('edit'):
        return _row(id_, 'edit', at, 'Edit your message?', md, who, k, 'Edit it', "Don't edit")
    if post:
        title, yes, no = (
            ('Send this?', 'Send it', "Don't send") if post.get('to') else ('Post this?', 'Post it', "Don't post")
        )
        return _row(id_, 'post', at, title, md, who, k, yes, no)
    if it['kind'] == 'message':
        return _row(id_, 'reply', at, f'Send to {who}?', md, who, k, f'Send to {who}', "Don't send")
    return None


def _draft_row(key: str) -> DecisionRow | None:
    st = state['drafts'].get(key)
    if not st or not st.get('buttons') or not DRAFT.is_(st.get('status'), 'pending', 'editing'):
        return None
    d = os.path.join(drafts.DRAFTS, key)
    try:
        with open(os.path.join(d, 'ready.json')) as f:
            meta = json.load(f)
        text, _ = drafts._files(d, meta)
    except (OSError, ValueError):
        meta, text = {}, ''
    editing = DRAFT.is_(st.get('status'), 'editing')
    return _row(
        f'draft|{key}',
        'draft',
        float(st.get('mtime') or 0),
        f'Product update: {meta.get("title") or key}' + (' (edit of the post)' if editing else ''),
        text,
        '',
        '',
        'Update the post' if editing else 'Post it',
        'Keep it as it was' if editing else 'Discard',
    )


def waiting() -> list[DecisionRow]:
    """Every decision on the owner now, oldest first. It takes no lock: it runs inside publish.py's beat, which holds
    its own writing lock and reads the state without the state lock (taking it here deadlocked against publish.now,
    which takes the two the other way round); so it reads snapshots (list()) of what other threads change."""
    out: list[DecisionRow] = []
    for k, task in list(state['tasks'].items()):
        for it in ledger.pending(task):
            if 'card' in it and (row := _item_row(k, task, it)):
                out.append(row)
    for k, a in list(inbox._asks().items()):
        if ASK.is_(a.get('status'), 'pending') and a.get('card'):
            title = f'{a["name"]} asks'
            out.append(
                _row(f'ask|{k}', 'request', float(a['ts']), title, a['text'], a['name'], '', 'Approve', 'Decline')
            )
    out += [row for key in list(state['drafts']) if (row := _draft_row(key))]
    return sorted(out, key=lambda r: r['at'])


def rows() -> list[DecisionRow]:
    """What the hub shows: the decisions waiting (one the hub is acting on as deciding), then the hub's answers of the
    last day. No lock, like waiting(); answers older than a day are dropped by answer()."""
    answers = dict(_answers)  # a snapshot: answer() changes it from another thread
    open_ = [_shown(r, answers) for r in waiting()]
    shown = {r['id'] for r in open_}
    now = time.time()
    recent = [r for i, r in answers.items() if i not in shown and (r['state'] == 'deciding' or now - r['at'] <= KEEP_S)]
    # copies: COMP.decisions compares with what it last wrote, and _answers' rows change in place
    return [r.copy() for r in open_] + [r.copy() for r in recent]


def _shown(r: DecisionRow, answers: dict[str, DecisionRow]) -> DecisionRow:
    """A waiting decision as the hub sees it: deciding while the hub's answer runs; after a failed answer it waits
    again (so the owner can answer again), saying what went wrong."""
    a = answers.get(r['id'])
    if a is None:
        return r
    if a['state'] == 'failed':
        return {**r, 'result': a['result']}
    return a


def _move(row: DecisionRow, to: DecisionState, result: str) -> None:
    row['state'] = DECISION.to(row['state'], to)
    row['result'] = result
    row['at'] = time.time()


def answer(id_: str, approve: bool) -> None:
    """The hub's yes or no on decision `id_`: the chat app's own handler runs it, and the outcome is kept for the hub."""
    with lock:
        if id_ in _answers and _answers[id_]['state'] == 'deciding':
            return  # already being acted on: a double tap
        _answers.pop(id_, None)  # a failed answer before this one: this is the owner's retry
        old = time.time() - KEEP_S
        for done in [i for i, r in _answers.items() if r['state'] != 'deciding' and r['at'] < old]:
            _answers.pop(done)
        row = next((r for r in waiting() if r['id'] == id_), None)
        if row is None:  # decided in the chat app, replaced or withdrawn since the hub showed it
            log('hub decision: not waiting', id_)
            where, _, rest = id_.partition('|')
            task = rest.rpartition('|')[0] if where == 'item' else ''
            gone = _row(id_, 'approval', time.time(), 'A decision', '', '', task, '', '')
            _move(gone, 'deciding', 'Yes' if approve else 'No')
            _move(gone, 'stale', 'It was no longer waiting: decided, replaced or withdrawn.')
            _answers[id_] = gone
            return
        _move(row, 'deciding', 'Yes' if approve else 'No')
        _answers[id_] = row
    try:
        took = _run(id_, approve)
    except Exception as e:
        log('hub decision failed:', id_, e)
        with lock:
            _move(row, 'failed', f'It could not be done: {str(e)[:200]}. It still waits in the chat app.')
        return
    with lock:
        if took:
            _move(row, 'approved' if approve else 'declined', f'{row["yes"] if approve else row["no"]}: done.')
        else:
            _move(row, 'stale', 'It was decided in the chat app first: nothing more was done.')


def _run(id_: str, approve: bool) -> bool:
    """Run the button's handler for decision `id_`; True if it took (the decision left waiting)."""
    where, _, rest = id_.partition('|')
    if where == 'ask':
        inbox.decide(rest, approve)  # takes the lock itself
        with lock:
            a = inbox._asks().get(rest)
            return a is not None and not ASK.is_(a.get('status'), 'pending')
    if where == 'draft':
        drafts.finish(rest, approve)  # takes the lock itself
        with lock:
            st = state['drafts'].get(rest)
            return not st or not DRAFT.is_(st.get('status'), 'pending', 'editing')
    k, _, item_id = rest.rpartition('|')
    with lock:
        task = state['tasks'].get(k)
        it = ledger.get(task, item_id) if task else None
        if not task or not it or it['state'] != 'awaiting_owner' or 'card' not in it:
            return False
        card = it['card']['ts']
        if it['kind'] == 'approval':
            errands.decide(task, k, approve, card)
        elif it['kind'] == 'credential':
            errands.decide_credential(task, k, approve, card)
        elif it.get('post'):
            posts.decide(task, k, approve, card)
        else:
            errands.decide_reply(task, k, approve, card)
        return it['state'] != 'awaiting_owner'


publish.decisions_from(rows)
