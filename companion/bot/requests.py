"""The owner's tags on others' messages, and (team / dry-run modes) colleagues asking the owner, via their user token.

Slack-only (chat.ACTS_AS_OWNER): its callers in shared code reach it only on Slack; it reads the Slack transport
through chat.slack_module(), so it imports, unused, on other apps."""

import json
import re
import time
from typing import Any

from . import chat, errands, jobs, prompts, reviews, t3, tasks
from .config import COMP, REQ_SETTLE, dry_run, log, mode, owner_in
from .shapes import Json, Request
from .state import lock, save, state
from .text import first_sentence, quote

slack: Any = chat.slack_module()  # the Slack transport; None on other apps, where nothing here runs

_pending: dict[tuple[str, str], Request] = {}  # conversation -> request being collected
_known: dict[str, bool] = {}  # cached lookups: channel kinds, members (answers only, never a failed lookup)


def own_dm(ch: str) -> bool:
    """Is this DM the companion's own (not one the owner's token sees)? Failures are deliberately not cached."""
    if ch in _known:
        return _known[ch]
    try:
        if ch == slack.dm_owner():
            _known[ch] = True
            return True
    except Exception as e:
        log('owner DM lookup failed:', e)
    try:  # the bot token reads only DMs it is in (im:history; conversations.members would need im:read)
        slack.app.client.conversations_history(channel=ch, limit=1)
        _known[ch] = True
    except Exception as e:
        if 'channel_not_found' not in str(e) and 'not_in_channel' not in str(e):
            log('DM check failed:', ch, e)
            return False
        _known[ch] = False
    return _known[ch]


def _self_dm(ch: str) -> bool:
    k = 'self:' + ch
    if k not in _known:
        try:
            c = slack.owner_client().conversations_info(channel=ch)['channel']
            _known[k] = bool(c.get('is_im')) and c.get('user') == owner_in('slack')
        except Exception:
            return False  # not kept: the next call asks again
    return _known[k]


def team_member(uid: str) -> bool:
    """Not a bot, deactivated, guest or Slack Connect user."""
    k = 'member:' + uid
    if k not in _known:
        try:
            u = slack.app.client.users_info(user=uid)['user']
            _known[k] = not (
                u.get('is_bot') or u.get('deleted') or u.get('is_restricted') or u.get('is_ultra_restricted')
            )
        except Exception:
            return False  # not kept: the next call asks again
    return _known[k]


def thread_root_user(ch: str, tts: str) -> str | None:
    """Who started this thread, read with the owner's token."""
    try:
        m = slack.owner_client().conversations_replies(channel=ch, ts=tts, limit=1)['messages'][0]
        return None if m.get('bot_id') else m.get('user')
    except Exception:
        return None


def bare_tag(text: str | None) -> bool:
    """Just "@companion", maybe with punctuation (an errand, not a task)."""
    return not re.sub(r'<@[A-Z0-9]+>|[\s\W_]+', '', text or '')


def tagged_in_thread(ev: Json) -> None:
    """The owner tagged @companion under someone else's channel message: errand, review or task."""
    ch, thr = ev['channel'], ev['thread_ts']
    if bare_tag(ev.get('text')):
        log('bare tag in thread', ch, thr, '-> errand')
        owner_tagged(ev)
    elif not slack.bot_in(ch):
        await_invite(ev)
    elif not reviews.from_slack(ch, thr, ev['ts'], ev.get('text', '')):
        log('tag with instructions in thread', ch, thr, '-> task')
        tasks.start(ch, thr, ev['ts'], ev.get('text', ''))


def tagged_in_dm(ev: Json) -> None:
    """The owner tagged @companion in one of their DMs: errand, or a task run in the owner's DM with the companion."""
    if bare_tag(ev.get('text')):
        owner_tagged(ev)
        return
    msgs, c = _conversation(ev)
    who = slack.name(c['user']) if c.get('user') else c.get('name') or ('a group' if c else 'someone')
    ask = slack.ask(ev.get('text')).strip()
    dm = slack.dm_owner()
    head = slack.post(
        dm,
        None,
        f'From your DM with {who}: {first_sentence(ask, 120)}',
        md=f':inbox_tray: **From your DM with {who}**\n' + quote(ask),
        note='Working on it here. Reply in this thread to steer it.',
    )
    if head:
        log('tag with instructions in a DM', ev['channel'], '-> task')
        tasks.start(dm, head, head, ev.get('text', ''), elsewhere=(f'their Slack DM with {who}', _read(msgs)))


def _conversation(ev: Json) -> tuple[list[Json], Json]:
    """(messages oldest first, conversation info) up to the tag, read with the owner's token."""
    ch, ts, thr = ev['channel'], ev['ts'], ev.get('thread_ts')
    try:
        if thr:
            msgs = slack.owner_client().conversations_replies(channel=ch, ts=thr, latest=ts, inclusive=True, limit=60)[
                'messages'
            ]
        else:
            msgs = slack.owner_client().conversations_history(channel=ch, latest=ts, inclusive=True, limit=15)[
                'messages'
            ]
            msgs.reverse()
        return msgs, slack.owner_client().conversations_info(channel=ch)['channel']
    except Exception as e:
        log('tagged conversation unreadable:', e)
        return [], {}


def _read(msgs: list[Json]) -> list[Any]:
    """Slack messages read with the owner's token -> chat ThreadMessages, for tasks.start."""
    return [slack.thread_message(m) for m in msgs]


def guest_tagged(ev: Json) -> None:
    """Someone with access tagged @companion where it can't read or post (their DM with the owner, a channel it
    isn't in): the task runs in their DM with the companion."""
    user = ev['user']
    msgs, c = _conversation(ev)
    if c.get('is_im'):
        where = 'DM with ' + slack.name(owner_in('slack'))
    elif c.get('is_mpim') or not c:
        where = 'group DM'
    else:
        where = f'#{c.get("name")}'
    ask = slack.ask(ev.get('text')).strip()
    dm = slack.open_dm(user)
    head = slack.post(
        dm,
        None,
        f'From your {where}: {first_sentence(ask, 120)}',
        md=f':inbox_tray: **From your {where}**\n' + quote(ask),
        note='Working on it here. Reply in this thread to steer it.',
    )
    if head:
        log('guest tag where the bot is not', ev['channel'], '->', dm)
        tasks.start(dm, head, head, ev.get('text', ''), (f"{slack.name(user)}'s Slack {where}", _read(msgs)), user)


def owner_tagged(ev: Json) -> None:
    """Bare owner tag on someone else's request: start an errand on their messages since the owner's last one."""
    ch, ts, thr = ev['channel'], ev['ts'], ev.get('thread_ts')
    try:
        if thr:
            msgs = list(
                reversed(
                    slack.owner_client().conversations_replies(channel=ch, ts=thr, latest=ts, inclusive=True, limit=50)[
                        'messages'
                    ]
                )
            )
        else:
            msgs = slack.owner_client().conversations_history(channel=ch, latest=ts, inclusive=True, limit=15)[
                'messages'
            ]
    except Exception as e:
        log('tagged conversation unreadable:', e)
        msgs = []
    owner = owner_in('slack')
    theirs: list[Json] = []
    for m in msgs:
        if m.get('user') == owner:
            if theirs:
                break
            continue
        if m.get('user') and not m.get('bot_id'):
            theirs.append(m)
    own = slack.ask(ev.get('text')).strip()
    texts = [slack.readable(m.get('text') or '') for m in reversed(theirs)] or [own or '(see the conversation)']
    if own and theirs:
        texts.append(f'({slack.name(owner)} added: {own})')
    p: Request = {
        'ch': ch,
        'ts': theirs[0]['ts'] if theirs else ts,
        'thread_ts': thr,
        'user': theirs[0]['user'] if theirs else owner,
        'tagged': True,
        'im': ev.get('channel_type') in ('im', 'mpim'),
        'texts': texts,
        'files': [f for m in theirs for f in m.get('files') or []],
    }
    log('tagged by owner in', ch, 'for', p['user'])
    errands.start(p, own)


def await_invite(ev: Json) -> None:
    """Tagged in a channel it isn't in: keep the tag until invited (invite_tick), for up to a day."""
    with lock:
        state.setdefault('awaiting_invite', {})[ev['ts']] = {
            'ch': ev['channel'],
            'thread_ts': ev.get('thread_ts'),
            'ts': ev['ts'],
            'text': ev.get('text', ''),
            'at': time.time(),
        }
    save()
    log('tagged in', ev['channel'], 'but not a member: waiting for the invite')


def invite_tick() -> None:
    waiting = state.get('awaiting_invite') or {}
    if not waiting or time.time() < state.get('_invite_check', 0):
        return
    state['_invite_check'] = time.time() + 15
    for ts, w in list(waiting.items()):
        if time.time() - w['at'] > 86400:
            waiting.pop(ts, None)
        elif chat.bot_in(w['ch']):
            waiting.pop(ts, None)
            log('invited to', w['ch'], ': starting the waiting tag')
            jobs.run_later(tasks.start, w['ch'], w['thread_ts'] or ts, ts, w['text'])


def notice(ev: Json) -> None:
    """Collect a message not addressed to the companion if it may be someone asking the owner."""
    dry = dry_run()
    if not (dry or mode() == 'team') or not slack.USER:
        return
    ch, ts, user, text = ev['channel'], ev['ts'], ev.get('user') or '', ev.get('text') or ''
    im = ch.startswith('D')
    owner = owner_in('slack')
    if dry:
        ok = user == owner and ((im and _self_dm(ch)) or (not im and f'<@{owner}>' in text))
    else:
        ok = user != owner and (im or f'<@{owner}>' in text) and team_member(user)
    if not ok:
        return
    conv = (ch, ev.get('thread_ts') or ('dm' if im else ts))
    with lock:
        p = _pending.setdefault(
            conv,
            {'ch': ch, 'ts': ts, 'thread_ts': ev.get('thread_ts'), 'user': user, 'im': im, 'texts': [], 'files': []},
        )
        p['texts'].append(slack.readable(text))
        p['files'] += ev.get('files') or []
        p['last'] = time.time()
    log('request seen from', user, 'in', ch)


def pending_tick() -> None:
    now = time.time()
    for conv, p in list(_pending.items()):
        if now - p['last'] >= REQ_SETTLE:
            _pending.pop(conv, None)
            jobs.run_later(triage, p)


def triage(p: Request) -> None:
    """One model call classifies the request: errand, task (heads-up) or nothing."""
    who, owner = slack.name(p['user']), slack.name(owner_in('slack'))
    try:
        msgs = list(
            reversed(slack.owner_client().conversations_history(channel=p['ch'], latest=p['ts'], limit=8)['messages'])
        )
    except Exception:
        msgs = []
    convo = '\n'.join(f'{slack.name(m.get("user", "?"))}: {slack.readable(m.get("text") or "")[:400]}' for m in msgs)
    res = t3.triage(prompts.triage(owner, who, convo, p['texts']))
    found = re.search(r'\{.*\}', str(res.get('result') or ''), re.S)
    try:
        verdict = json.loads(found.group(0)) if found else {}
    except ValueError:
        verdict = {}
    kind = verdict.get('kind') or ('errand' if verdict.get('act') else 'nothing' if verdict else '')
    what = verdict.get('what') or ''
    log('triage', p['user'], p['ch'], kind or res.get('result'))
    if kind == 'errand':
        errands.start(p, what)
    elif kind == 'task':
        _heads_up(p, who, what)
    elif not kind:
        slack.post(
            slack.dm_owner(),
            None,
            f'{who} messaged you',
            md=f":grey_question: Couldn't check whether **{who}**'s"
            ' message needs anything. Tag me in that conversation if it does.',
        )


def _heads_up(p: Request, who: str, what: str) -> None:
    link = slack.permalink(p['ch'], p['ts'], slack.USER)
    slack.post(
        slack.dm_owner(),
        None,
        f'{who} asked you: {what}',
        md=f':bulb: **{who}** asked you: {what or "(see the message)"}' + (f' · <{link}|open>' if link else ''),
        note='Looks like a bigger task, so I left it to you. Tag me there if you want me on it.',
    )
    COMP.event('noticed', f'{who} asked you: {what}'[:200], to=None, detail='heads-up only; left to you')
