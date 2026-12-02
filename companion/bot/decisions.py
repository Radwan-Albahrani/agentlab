"""What waits for the owner's yes or no, gathered for the hub, and the hub's answers.

A decision lives where it always has: a ledger item awaiting the owner (an errand's change, a reply, a post or an edit,
a login), an ask in the requests inbox, a product update draft. rows() lists the ones waiting, each with the words
its card in the chat app shows. An answer from the hub (asks.py) runs the very handler the card's button runs, so the
card in Slack or Telegram updates the same way and nothing about the decision differs by where it was made. The
answer moves along fsm.DECISION, kept here for a day so the hub can say how it turned out. Instead of a yes or no the
hub can send a one-line change (change(), on the kinds in CHANGEABLE): the draft or the agent redoes it, which raises a
new decision.

Ids name where the decision lives: item|<task key>|<item id>, ask|<ask key>, draft|<draft key>."""

import json
import os
import re
import time
from typing import Literal

from tables import DecisionKind, DecisionRow, DecisionState

from . import buttons, cases, chat, drafts, errands, inbox, jobs, ledger, posts, tasks
from .config import log
from .fsm import ASK, DECISION, DRAFT
from .shapes import Draft, Item, Task
from .state import lock, save, state
from .text import first_sentence
from .when import say

KEEP_S = 86400  # how long a hub answer's outcome stays listed
_answers: dict[str, DecisionRow] = {}  # the hub's answers by id: deciding, then how it turned out (memory only)
EMOJI = re.compile(r':[a-z0-9_+-]+:\s?')
# what change() can send back to be redone: not a login (nothing to reword) nor someone's ask (theirs, not ours)
CHANGEABLE: tuple[DecisionKind, ...] = ('approval', 'reply', 'post', 'edit', 'draft')


def _plain(md: str) -> str:
    """A card's Markdown without the chat app's emoji codes (the hub draws its own marks)."""
    return EMOJI.sub('', md or '').strip()


def _row(
    id_: str, kind: DecisionKind, at: float, title: str, body: str, who: str, task: str, yes: str, no: str
) -> DecisionRow:
    return {
        'id': id_,
        'kind': kind,
        'state': DECISION.first('waiting'),
        'at': at,
        'title': title[:300],
        'body': _plain(body)[:4000],
        'who': who,
        'task': task,
        'yes': yes,
        'no': no,
        'result': '',
        'change': kind in CHANGEABLE,
    }


ItemDecision = Literal['approval', 'login', 'edit', 'post', 'reply']  # the DecisionKinds a ledger item can be


def kind_of(it: Item) -> ItemDecision | None:
    """Which decision a ledger item waiting on the owner asks for (None: nothing a card decides). Its hub row, the
    handler a hub answer runs and its task's waiting word (publish.py) all follow from this."""
    if it['kind'] == 'approval':
        return 'approval'
    if it['kind'] == 'credential':
        return 'login'
    post = it.get('post')
    if post:
        return 'edit' if post.get('edit') else 'post'
    if it['kind'] == 'message':
        return 'reply'  # to an errand's requester (errands.offer_reply)
    return None


def _item_row(k: str, task: Task, it: Item) -> DecisionRow | None:
    who, at, id_ = cases.who(task), float(it.get('updated') or it['at']), f'item|{k}|{it["id"]}'
    md = it.get('md') or it.get('text') or ''
    match kind_of(it):
        case 'approval':
            return _row(id_, 'approval', at, str(it.get('action') or 'A change'), md, who, k, 'Approve', 'Reject')
        case 'login':
            title = f'Send {it.get("label") or who} their login?'
            return _row(id_, 'login', at, title, md, who, k, 'Send login', "Don't send")
        case 'edit':
            return _row(id_, 'edit', at, 'Edit your message?', md, who, k, 'Edit it', "Don't edit")
        case 'post':
            to_people = 'post' in it and bool(it['post'].get('to'))
            title, yes, no = (
                ('Send this?', 'Send it', "Don't send") if to_people else ('Post this?', 'Post it', "Don't post")
            )
            return _row(id_, 'post', at, title, md, who, k, yes, no)
        case 'reply':
            return _row(id_, 'reply', at, f'Send to {who}?', md, who, k, f'Send to {who}', "Don't send")
        case None:
            return None


def _draft_row(key: str, st: Draft) -> DecisionRow:
    d = os.path.join(drafts.DRAFTS, key)
    try:
        with open(os.path.join(d, 'ready.json')) as f:
            meta = json.load(f)
        text = drafts.text_of(d)
    except OSError, ValueError:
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
    """Every decision on the owner now, oldest first."""
    out: list[DecisionRow] = []
    with lock:
        for k, task in state['tasks'].items():
            for it in ledger.pending(task):
                if 'card' in it and (row := _item_row(k, task, it)):
                    out.append(row)
        for k, a in inbox.asks().items():
            if ASK.is_(a.get('status'), 'pending') and a.get('card'):
                title = f'{a["name"]} asks'
                out.append(
                    _row(f'ask|{k}', 'request', float(a['ts']), title, a['text'], a['name'], '', 'Approve', 'Decline')
                )
        out += [_draft_row(key, st) for key, st in drafts.waiting().items()]
    return sorted(out, key=lambda r: r['at'])


def rows() -> list[DecisionRow]:
    """What the hub shows: the decisions waiting (one the hub is acting on as deciding), then the hub's answers of the
    last day (older ones are dropped by answer())."""
    with lock:
        open_ = [_shown(r, _answers) for r in waiting()]
        shown = {r['id'] for r in open_}
        now = time.time()
        recent = [
            r for i, r in _answers.items() if i not in shown and (r['state'] == 'deciding' or now - r['at'] <= KEEP_S)
        ]
    return open_ + recent


def _shown(r: DecisionRow, answers: dict[str, DecisionRow]) -> DecisionRow:
    """A waiting decision as the hub sees it: deciding while the hub's answer runs; after a failed answer it waits
    again (so the owner can answer again), saying what went wrong."""
    a = answers.get(r['id'])
    if a is None:
        return r
    if a['state'] == 'failed':
        return {**r, 'result': a['result']}
    if a['state'] == 'deciding':
        return a
    return r  # settled before it waited again: a draft's next revision


def _move(row: DecisionRow, to: DecisionState, result: str) -> None:
    row['state'] = DECISION.to(row['state'], to)
    row['result'] = result
    row['at'] = time.time()


def _begin(id_: str, said: str, changing: bool = False) -> DecisionRow | None:
    """Mark decision `id_` deciding on the hub's answer `said`; None when there is nothing to act on (already being
    acted on, no longer waiting, or a change to one that takes none), the last two kept saying why. Locked."""
    if id_ in _answers and _answers[id_]['state'] == 'deciding':
        return None  # already being acted on: a double tap
    _answers.pop(id_, None)  # a failed answer before this one: this is the owner's retry
    old = time.time() - KEEP_S
    for done in [i for i, r in _answers.items() if r['state'] != 'deciding' and r['at'] < old]:
        _answers.pop(done)
    row = next((r for r in waiting() if r['id'] == id_), None)
    to: DecisionState
    if row is None:  # decided in the chat app, replaced or withdrawn since the hub showed it
        to, why = 'stale', 'It was no longer waiting: decided, replaced or withdrawn.'
        where, _, rest = id_.partition('|')
        task = rest.rpartition('|')[0] if where == 'item' else ''
        row = _row(id_, 'approval', time.time(), 'A decision', '', '', task, '', '')
    elif changing and not row['change']:
        to, why = 'failed', 'It cannot take a change: approve or decline it.'  # failed: it still waits, saying so
    else:
        _move(row, 'deciding', said)
        _answers[id_] = row
        return row
    log('hub decision: not acted on', id_, why)
    _move(row, 'deciding', said)
    _move(row, to, why + (' Nothing was changed.' if changing else ''))
    _answers[id_] = row
    return None


def answer(id_: str, approve: bool) -> None:
    """The hub's yes or no on decision `id_`: the chat app's own handler runs it, and the outcome is kept for the hub."""
    with lock:
        row = _begin(id_, 'Yes' if approve else 'No')
        if row is None:
            return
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


def change(id_: str, text: str) -> None:
    """The hub's one-line change to decision `id_` instead of a yes or no: the draft or the item is redone with it,
    which raises a new decision; this one ends declined, saying what was asked."""
    text = ' '.join(str(text).split())[:500]
    with lock:
        row = _begin(id_, f'Change: {text}', changing=True) if text else None
        if row is None:
            return
    try:
        took = _redo(id_, text)
    except Exception as e:
        log('hub change failed:', id_, e)
        with lock:
            _move(row, 'failed', f'It could not be changed: {str(e)[:200]}. It still waits in the chat app.')
        return
    with lock:
        if took:
            _move(row, 'declined', f'Changed: {text}')
        else:
            _move(row, 'stale', 'It was decided in the chat app first: nothing was changed.')


REDO: dict[ItemDecision, str] = {  # what the agent is told it is redoing, by the item's decision
    'approval': 'your approval request ({})',
    'reply': 'your reply to {}',
    'post': 'your message ({})',
    'edit': 'your edit of a sent message ({})',
}


def _redo(id_: str, text: str) -> bool:
    """Send decision `id_` back with the owner's change `text`; True if it took (the decision left waiting)."""
    where, _, rest = id_.partition('|')
    if where == 'draft':
        return drafts.change(rest, text)  # takes the lock itself
    k, _, item_id = rest.rpartition('|')
    with lock:
        task = state['tasks'].get(k)
        it = ledger.get(task, item_id) if task else None
        if not task or not it or it['state'] != 'awaiting_owner' or 'card' not in it:
            return False
        kind = kind_of(it)
        if kind is None or kind == 'login':
            return False
        card = it['card']['ts']
        buttons.update_card(task, it, card, 'Changed', f':pencil2: Changed by you at {say()}: {text}')
        ledger.move(task, it, 'replaced', note=f'Changed: {text}'[:300])
        save()
        owner = chat.name(chat.owner(task['channel']))
        about = (
            cases.who(task) if kind == 'reply' else first_sentence(str(it.get('action') or it.get('text') or ''), 80)
        )
        msg = (
            f'CHANGE asked by {owner} instead of a yes or no on {REDO[kind].format(about)}: {text}\n'
            f'Nothing was done or sent. Redo it with this change and ask again the same way, so {owner} sees the new one.'
        )
    jobs.run_later(tasks.follow_up, task, msg, None, card, 'thread', None, True)
    return True


def _run(id_: str, approve: bool) -> bool:
    """Run the button's handler for decision `id_`; True if it took (the decision left waiting)."""
    where, _, rest = id_.partition('|')
    if where == 'ask':
        inbox.decide(rest, approve)  # takes the lock itself
        with lock:
            a = inbox.asks().get(rest)
            return a is not None and not ASK.is_(a.get('status'), 'pending')
    if where == 'draft':
        drafts.finish(rest, approve)  # takes the lock itself
        return rest not in drafts.waiting()
    k, _, item_id = rest.rpartition('|')
    with lock:
        task = state['tasks'].get(k)
        it = ledger.get(task, item_id) if task else None
        if not task or not it or it['state'] != 'awaiting_owner' or 'card' not in it:
            return False
        card = it['card']['ts']
        match kind_of(it):
            case 'approval':
                errands.decide(task, k, approve, card)
            case 'login':
                errands.decide_credential(task, k, approve, card)
            case 'post' | 'edit':
                posts.decide(task, k, approve, card)
            case 'reply':
                errands.decide_reply(task, k, approve, card)
            case None:
                return False
        return it['state'] != 'awaiting_owner'
