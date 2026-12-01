"""Public button polls the companion runs in a channel; state['polls'][id].votes: user -> chosen option indexes."""

import re
import secrets
import time
from collections.abc import Mapping
from datetime import datetime
from typing import Any

from tables import PollRow

from . import chat
from .config import COMP, is_owner, log
from .fsm import POLL
from .shapes import Action, Button, Json, Poll, PollSpec, Post, Task
from .state import lock, save, state
from .when import say

BAR = 10  # characters of the longest bar


def describe(poll: PollSpec | Poll) -> str:
    """The poll as preview text."""
    when = say(poll['closes'], 'date')
    return (
        f':bar_chart: **{poll["question"]}**\n'
        + '\n'.join(f'- {o}' for o in poll['options'])
        + ('\n_People can pick as many as they like._' if poll.get('multiple') else '')
        + f'\n\nCloses {when}; the winner is announced in the channel.'
    )


def counts(poll: Poll) -> list[int]:
    n = [0] * len(poll['options'])
    for chosen in poll['votes'].values():
        for i in chosen:
            n[i] += 1
    return n


def voters(poll: Poll) -> int:
    return sum(1 for chosen in poll['votes'].values() if chosen)


def _people(k: int) -> str:
    return f'{k} {"person" if k == 1 else "people"}'


def who(poll: Poll, i: int) -> list[str]:
    """Voters for option i, in voting order."""
    return [u for u, chosen in poll['votes'].items() if i in chosen]


def voter(poll: Poll, u: str) -> str:
    """A voter's name, marked when the owner added the vote."""
    by = poll.get('added_by', {}).get(u)
    return chat.name(u) + (f' (added by {chat.name(by)})' if by else '')


Row = tuple[str, list[tuple[str, str]], str]  # an option's line, its voters' (name, avatar URL), their names


def _parts(poll: Poll) -> tuple[str, list[Row], str, list[Button]]:
    """The poll message: (intro, a row per option, the note, the vote buttons while open)."""
    n = counts(poll)
    top = max(n) or 1
    state_ = f'closes {say(poll["closes"], "day")}' if POLL.is_(poll.get('state'), 'open') else 'closed'
    intro = (poll['text'] + '\n\n' if poll['text'] else '') + f':bar_chart: **{poll["question"]}** · {state_}'
    rows: list[Row] = []
    for i, (o, c) in enumerate(zip(poll['options'], n, strict=True)):
        people = who(poll, i) if c else []
        rows.append(
            (
                f'**{o}**  `{"█" * round(BAR * c / top) or "·"}` {c} vote{"s" if c != 1 else ""}',
                [(chat.name(u), chat.avatar(u)) for u in people],
                ', '.join(voter(poll, u) for u in people),
            )
        )
    how = (
        'pick as many as you like, press one again to take it back'
        if poll.get('multiple')
        else 'press your choice again to take your vote back'
    )
    note = f'{_people(voters(poll))} voted' + (f' · {how}' if POLL.is_(poll.get('state'), 'open') else '')
    buttons: list[Button] = (
        [(f'poll_vote_{i}', o, f'{poll["id"]}:{i}', None) for i, o in enumerate(poll['options'])]
        if POLL.is_(poll.get('state'), 'open')
        else []
    )
    return intro, rows, note, buttons


def _blocks(poll: Poll) -> list[Json] | None:
    """The poll as Slack shows it (each option's voters with their pictures), or None on other apps."""
    sm = chat.slack_module(poll['channel'])
    return sm.poll_blocks(*_parts(poll)) if sm else None


def _md(poll: Poll) -> str:
    """The poll as Markdown: the intro, then each option with its voters."""
    intro, rows, _, _ = _parts(poll)
    return '\n\n'.join([intro, *(line + (f'\n_{names}_' if names else '') for line, _, names in rows)])


def _show(poll: Poll) -> str | None:
    """Post the poll (no ts yet) or bring its message up to date; its ts."""
    sm, blocks = chat.slack_module(poll['channel']), _blocks(poll)
    if sm and blocks is not None:
        if poll.get('ts'):
            sm.update_blocks(poll['channel'], poll['ts'], poll['question'], blocks)
            return poll['ts']
        return str(sm.post_blocks(poll['channel'], poll['question'], blocks))
    _, _, note, buttons = _parts(poll)
    if poll.get('ts'):
        chat.update(poll['channel'], poll['ts'], poll['question'], md=_md(poll), note=note, buttons=buttons or None)
        return poll['ts']
    ts = chat.post(poll['channel'], None, poll['question'], md=_md(poll), note=note, buttons=buttons or None)
    if not ts:
        raise RuntimeError(chat.last_error() or f'{chat.APP} refused the poll')
    return ts


def start(post: Post, task_key: str) -> Poll:
    """Post the poll in its channel; returns it with its message ts."""
    poll: Poll = {
        'id': secrets.token_hex(4),
        'channel': post['channel'],
        'text': post['text'],
        **post['poll'],
        'votes': {},
        'state': 'open',
        'task': task_key,
    }
    poll['ts'] = _show(poll) or ''
    with lock:
        state['polls'][poll['id']] = poll
    save()
    log('poll started', poll['id'], poll['channel'])
    return poll


def _refresh(poll: Poll) -> None:
    _show(poll)


def vote(poll: Poll, user: str, i: int) -> None:
    if not POLL.is_(poll.get('state'), 'open') or not 0 <= i < len(poll['options']):
        return
    mine = poll['votes'].get(user, [])
    if i in mine:
        mine = [x for x in mine if x != i]
    elif poll.get('multiple'):
        mine = [*mine, i]  # keep pick order: switching to single choice keeps the latest
    else:
        mine = [i]
    if mine:
        poll['votes'][user] = mine
    else:
        poll['votes'].pop(user, None)
    save()
    _refresh(poll)


def for_prompt(channel: str = '', thread_ts: str = '') -> str:
    """The open polls as prompt text for the agent."""
    open_polls = [p for p in state['polls'].values() if POLL.is_(p.get('state'), 'open')]
    if not open_polls:
        return ''
    lines = [
        f'- {p["id"]}: "{p["question"]}" in channel {p["channel"]}, '
        + ('multiple choice' if p.get('multiple') else 'single choice')
        + f', closes {say(p["closes"], "date")}'
        + datetime.fromtimestamp(p['closes']).astimezone().strftime(' (%Y-%m-%dT%H:%M%z)')
        + (' (THIS thread is under it)' if p['channel'] == channel and p['ts'] == thread_ts else '')
        for p in open_polls
    ]
    return '\n\nOpen polls the companion is running:\n' + '\n'.join(lines)


def _thread_for(poll: Poll) -> tuple[str, str | None]:
    """The poll's task thread, else the owner's DM."""
    task = state['tasks'].get(poll['task'])
    return (task['channel'], task['thread_ts']) if task else (chat.dm_owner(poll['channel']), None)


def change(c: Mapping[str, Any], task: Task | None = None) -> str:
    """Apply a poll change from the agent (a ledger poll_change) or the hub (task None): choice mode, closing time,
    close now. -> '' once applied (or nothing needed changing), else why not."""
    poll = state['polls'].get(str(c.get('poll') or ''))
    if not poll:
        return f'there is no poll {c.get("poll")!r}'
    ch, tts = (task['channel'], task['thread_ts']) if task else _thread_for(poll)
    if c.get('close') and POLL.is_(poll.get('state'), 'open'):
        close(poll, by=chat.owner(poll['channel']))
        return ''
    if not POLL.is_(poll.get('state'), 'open'):
        chat.post(ch, tts, 'Poll not changed', md=':warning: That poll is already closed.')
        return 'that poll is already closed'
    closes: float | None = None
    if c.get('closes'):
        try:  # epoch from the hub, ISO 8601 from the agent
            closes = (
                float(c['closes'])
                if isinstance(c['closes'], int | float)
                else datetime.fromisoformat(str(c['closes'])).timestamp()
            )
        except ValueError:
            closes = 0
        if closes <= time.time():
            chat.post(ch, tts, 'Poll not changed', md=':warning: The new closing time must be in the future.')
            return 'the new closing time must be in the future'
    done: list[str] = []
    if 'multiple' in c and bool(c['multiple']) != bool(poll.get('multiple')):
        poll['multiple'] = bool(c['multiple'])
        trimmed = 0
        if not poll['multiple']:
            for u, chosen in poll['votes'].items():
                if len(chosen) > 1:
                    poll['votes'][u], trimmed = chosen[-1:], trimmed + 1
        done.append(
            ('now multiple choice' if poll['multiple'] else 'now single choice')
            + (f' ({_people(trimmed)} had several picks; their latest was kept)' if trimmed else '')
        )
    if closes and closes != poll['closes']:
        poll['closes'] = closes
        done.append(f'now closes {say(closes, "day")}')
    if 'text' in c and str(c['text'] or '').strip()[:3000] != poll['text']:
        poll['text'] = str(c['text'] or '').strip()[:3000]
        done.append('new intro')
    if c.get('vote'):
        line, ok = _vote_for(poll, c['vote'])
        if not ok:
            chat.post(ch, tts, 'Vote not added', md=f':warning: {line}')
            return line
        done.append(line)
    if not done:
        chat.note_only(ch, tts, f':bar_chart: "{poll["question"]}" already is like that; nothing changed.')
        return ''
    save()
    _refresh(poll)
    where = '#' + (chat.channel_name(poll['channel']) or poll['channel'])
    line = f':bar_chart: Poll in {where} updated: ' + '; '.join(done) + ('' if task else ' (from the hub)')
    chat.note_only(ch, tts, line)
    COMP.event('settings', f'Poll changed: {" and ".join(done)}', task=poll['task'], to=where, detail=poll['question'])
    log('poll changed', poll['id'], done)
    return ''


def _vote_for(poll: Poll, v: Json) -> tuple[str, bool]:
    """Owner adds/removes someone's vote -> (line, ok); the person is looked up by name, never an agent-given id."""
    uid, problem = chat.find_user(str(v.get('for') or ''))
    if not uid:
        return problem, False
    who_ = chat.name(uid)
    if v.get('remove'):
        poll['votes'].pop(uid, None)
        poll.get('added_by', {}).pop(uid, None)
        return f"removed {who_}'s vote", True
    labels = {o.casefold(): i for i, o in enumerate(poll['options'])}
    picks: list[int] = []
    for want in v.get('options') or []:
        w = str(want).strip().casefold()
        hits = [i for label, i in labels.items() if label == w] or [
            i for label, i in labels.items() if w and w in label
        ]
        if len(hits) != 1:
            return f'"{want}" is not one of the options ({", ".join(poll["options"])}).', False
        picks.append(hits[0])
    picks = list(dict.fromkeys(picks))
    if not picks or (len(picks) > 1 and not poll.get('multiple')):
        return 'Name one option (this poll is single choice).' if picks else 'Name the option to vote for.', False
    poll['votes'][uid] = picks
    poll.setdefault('added_by', {})[uid] = chat.owner(poll['channel'])
    return f"added {who_}'s vote for {', '.join(poll['options'][i] for i in picks)}", True


def result(poll: Poll) -> str:
    n, people = counts(poll), voters(poll)
    best = max(n)
    winners = [o for o, c in zip(poll['options'], n, strict=True) if c == best]
    if not people:
        return f':ballot_box_with_ballot: **{poll["question"]}**: no votes came in.'
    if len(winners) > 1:
        head = f':handshake: A tie between {" and ".join(f"**{w}**" for w in winners)}, {best} votes each.'
    elif poll.get('multiple'):
        head = f':trophy: **{winners[0]}** wins: {best} of the {_people(people)} who voted picked it.'
    else:
        head = f':trophy: **{winners[0]}** wins with {best} of {people} vote{"s" if people != 1 else ""}.'
    rows = sorted(enumerate(zip(poll['options'], n, strict=True)), key=lambda x: -x[1][1])
    table = '\n'.join(
        f'- {o}: {c}' + (f' ({", ".join(voter(poll, u) for u in who(poll, i))})' if c else '') for i, (o, c) in rows
    )
    return f'{head}\n\n_{poll["question"]}_\n{table}'


def close(poll: Poll, by: str = '') -> None:
    """Remove the buttons and announce the result."""
    if not POLL.is_(poll.get('state'), 'open'):
        return
    poll['state'] = POLL.to(poll.get('state'), 'closed')
    poll['closed'] = time.time()
    save()
    _refresh(poll)
    text = result(poll)
    chat.post(
        poll['channel'], poll['ts'], re.sub(r'[*_:]', '', text.split('\n')[0]), md=text, broadcast=True, previews=True
    )
    where = '#' + (chat.channel_name(poll['channel']) or poll['channel'])
    task = state['tasks'].get(poll['task'])
    line = f':bar_chart: Poll closed in {where}' + (' by you' if by else '') + ': ' + text.split('\n')[0]
    if task:
        chat.note_only(task['channel'], task['thread_ts'], line)
        task['closed'] = line
    COMP.event('sent', f'Poll result in {where}', task=poll['task'], to=where, detail=text)
    log('poll closed', poll['id'])
    save()


def card(poll: Poll) -> PollRow:
    """The hub's poll card (see companion.py)."""
    n = counts(poll)
    return {
        'id': poll['id'],
        'task': poll['task'],
        'open': POLL.is_(poll.get('state'), 'open'),
        'closes': poll['closes'],
        'closed': poll.get('closed'),
        'question': poll['question'],
        'channel': '#' + (chat.channel_name(poll['channel']) or poll['channel']),
        'link': chat.link(poll['channel'], poll['ts']),
        'multiple': bool(poll.get('multiple')),
        'options': [
            {
                'label': o,
                'votes': c,
                'voters': [{'name': voter(poll, u), 'avatar': chat.avatar(u)} for u in who(poll, i)],
            }
            for i, (o, c) in enumerate(zip(poll['options'], n, strict=True))
        ],
    }


def summary(poll: Poll) -> str:
    when = say(poll['closes'], 'day')
    return f'Poll open until {when} · {_people(voters(poll))} voted'


def tick() -> None:
    now = time.time()
    for poll in list(state['polls'].values()):
        if POLL.is_(poll.get('state'), 'open') and now >= poll['closes']:
            close(poll)


@chat.on_action(re.compile(r'^poll_vote_\d+$'))
def on_vote(a: Action) -> None:
    pid, _, i = a['value'].rpartition(':')
    with lock:
        poll = state['polls'].get(pid)
        if poll:
            vote(poll, a['user'], int(i))


@chat.on_action('poll_close')
def on_close(a: Action) -> None:
    if not is_owner(a['user']):
        return
    with lock:
        poll = state['polls'].get(a['value'])
        if poll and POLL.is_(poll.get('state'), 'open'):
            close(poll, by=a['user'])
            chat.update(a['channel'], a['ts'], 'Poll closed', note='Poll closed.')
