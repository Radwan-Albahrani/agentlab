"""A case's mirror: the colleague's thread, copied message by message into the case's copy thread, so the owner
reads exactly what was said there, by whom, where and when: the colleague's words, the companion's replies, anyone
else's, and their files. A copy is never a summary.

The chat app is the source of truth. sync() reads the whole thread (chat.replies) and brings the copies in line with it
(new messages copied in order, edits applied, deletions shown), so running it again changes nothing. It runs whenever
the thread changes (chat.on_change: a message there, anyone's, new, edited or deleted, and the companion's own posts,
edits and uploads) and in a sweep of live threads (main.watch_mirrors) for anything those missed. Each copy is a record
in its own state (fsm.COPY), and its files in theirs (fsm.ATTACHMENT). On Slack a copy shows the message's own blocks
(slack_mirror.py); elsewhere its words as Markdown under a head line."""

import hashlib
import json
import re
import threading
import time
from types import ModuleType
from typing import Literal

from tables import LineData, LineKind, LineRow, LineSide, LineState

from . import attachments, chat, jobs, machine, summary
from .config import COMP, NAME, is_owner, log
from .fsm import ATTACHMENT, COPY
from .shapes import Attachment, Copy, CopyState, Json, Mirror, Task, ThreadMessage
from .state import key_of, lock, save, state
from .text import first_sentence, quote
from .when import say

SWEEP_EVERY = 60
ALIVE = 24 * 3600  # a thread quiet this long is no longer swept; its next message syncs it again
# Apps stream an answer by editing one message many times: a copy follows an edit once it has held this long
# (the sweep brings the last version over)
EDIT_SETTLE = 20
# At most this many new copies per case in RUNAWAY_WINDOW seconds; past it the case's copying is held, never a flood
RUNAWAY_POSTS, RUNAWAY_WINDOW = 150, 600

_busy: dict[str, bool] = {}  # task key -> another sync was asked for while one ran
_guard = threading.Lock()


def follows(task: Task) -> bool:
    """Is the task's thread mirrored: a case with a copy thread elsewhere (an errand's thread is the owner's)."""
    c = task.get('case')
    return bool(c and c['copy'] and (c['copy']['ch'], c['copy']['ts']) != (task['channel'], task['thread_ts']))


def begin(task: Task) -> None:
    """A new case: the mirror copies the whole thread, from its first message."""
    task['mirror'] = {'since': '', 'latest': 0.0, 'copies': {}}


def _task_at(channel: str, ts: str) -> Task | None:
    """The mirrored task whose thread is at `ts`, or holds the message `ts`, or whose private thread is at `ts` (kept
    in the database too)."""
    for t in list(state['tasks'].values()):
        if not follows(t):
            continue
        if _private_thread(t) == (channel, ts):
            return t
        m = t.get('mirror')
        if t.get('channel') == channel and (t['thread_ts'] == ts or (m is not None and ts in m['copies'])):
            return t
    return None


@chat.on_change
def _ours(channel: str, ts: str) -> None:
    """A message changed (anyone's, the companion's posts, edits and uploads too): if it is in a mirrored thread, sync
    it now."""
    task = _task_at(channel, ts) if ts else None
    if task:
        jobs.run_later(sync, task)


def sweep() -> None:
    """Sync every live mirrored thread (a running turn, a message within ALIVE, or a copy not finished yet), and resume
    the deletion of old copies a restart stopped."""
    now = time.time()
    for t in list(state['tasks'].values()):
        m = t.get('mirror')
        behind = m is not None and progress(t)[0] < progress(t)[1]  # a copy still filling (held, or copied again)
        if follows(t) and m is not None and (machine.running(t) or behind or now - m['latest'] < ALIVE):
            sync(t)
        if m is not None and 'clearing' in m and key_of(t) not in _clearing:  # a restart stopped it midway
            jobs.run_later(clear, t)


def sync(task: Task) -> None:
    """Bring the case's copies in line with the thread. One sync per task at a time; one asked for meanwhile runs
    right after."""
    k = key_of(task)
    with _guard:
        if k in _busy:
            _busy[k] = True
            return
        _busy[k] = False
    try:
        again = True
        while again:
            _sync(task)
            with _guard:
                again, _busy[k] = _busy[k], False
    finally:
        with _guard:
            _busy.pop(k, None)


def _sync(task: Task) -> None:
    if not follows(task):
        return
    msgs = chat.replies(task['channel'], task['thread_ts'])
    if msgs is None:
        return
    with lock:
        m = task.get('mirror')
        if m is None:  # a case from before the mirror: it copies what comes from now on
            m = {'since': max((x['ts'] for x in msgs), key=float, default=''), 'latest': 0.0, 'copies': {}}
            task['mirror'] = m
        m['latest'] = max([m['latest'], *(chat.sent_at(x) for x in msgs)])
    here = _place(task)
    there = _where(task)
    present = {x['ts'] for x in msgs}
    for msg in msgs:
        ts = msg['ts']
        if (m['since'] and float(ts) <= float(m['since'])) or _skipped(msg, task['channel']):
            continue
        c = m['copies'].get(ts)
        if msg['deleted']:  # deleted, its replies kept
            if c and not COPY.is_(c['state'], 'deleted'):
                _deleted(here, c)
        elif c is None or COPY.is_(c['state'], 'failed'):
            if not _copy(task, m, here, there, msg, c):
                break  # the app refuses: the rest wait for the next sync, so the copies keep the thread's order
        elif not COPY.is_(c['state'], 'deleted') and _settled(c, _sig(msg, task['channel'])):
            _edited(task, here, there, msg, c)
    with lock:
        m['total'] = sum(
            1
            for x in msgs
            if not (m['since'] and float(x['ts']) <= float(m['since'])) and not _skipped(x, task['channel'])
        )
    lines = _publish(task, msgs, there)
    summary.maybe(task, lines, there)
    chat.keep(task['channel'], task['thread_ts'])  # a capped log must not forget what the copy is compared with
    for ts, c in list(m['copies'].items()):
        # only an app that reports deletions can tell "deleted" from "no longer in what we kept" (Telegram's capped log)
        if chat.knows_deletions(task['channel']) and ts not in present and not COPY.is_(c['state'], 'deleted'):
            _deleted(here, c)
    save()


def backfill() -> None:
    """Give the hub every case's conversation, old ones the sweep no longer visits too: read from the app and published
    (with a summary when long); nothing is copied or posted. Paced, at start."""
    for t in list(state['tasks'].values()):
        if not t.get('case') or not t.get('channel') or not t.get('thread_ts'):
            continue
        msgs = chat.replies(t['channel'], t['thread_ts'])
        if msgs:
            there = _where(t)
            lines = _publish(t, msgs, there)
            summary.maybe(t, lines, there)
        time.sleep(1)  # one thread a second: the app's read limits, and the agent's quick model, stay calm
    log('case conversations published for the hub')


def progress(task: Task) -> tuple[int, int]:
    """(messages copied, messages in the thread) at the last sync; (0, 0) for a task without a mirror."""
    m = task.get('mirror')
    if m is None:
        return 0, 0
    copied = sum(1 for c in m['copies'].values() if not COPY.is_(c['state'], 'failed'))
    return copied, max(m.get('total', 0), copied)


def _mine(ch: str, head: str) -> list[str]:
    """The companion's own messages in a copy thread, its head excluded."""
    return [x['ts'] for x in chat.replies(ch, head) or [] if x['me'] and x['ts'] != head]


def start_clearing(task: Task, ch: str, heads: list[str]) -> None:
    """Delete old copy threads of the case (it was copied again under a new head): recorded in the mirror, so the hub
    shows how far it got and a restart resumes it (sweep), then run in the background."""
    total = sum(len(_mine(ch, h)) + 1 for h in heads)
    with lock:
        task['mirror']['clearing'] = {'ch': ch, 'heads': heads, 'done': 0, 'total': total}
    save()
    jobs.run_later(clear, task)


_clearing: set[str] = set()  # tasks whose old copies are being deleted right now


def clear(task: Task) -> None:
    """Delete what the mirror's clearing record names: every message the companion posted in each old thread, then its
    head, paced to the app's limits (chat.delete), the count saved as it goes. One run per task at a time."""
    k = key_of(task)
    with _guard:
        if k in _clearing:
            return
        _clearing.add(k)
    try:
        c = task['mirror'].get('clearing')
        while c and c['heads']:
            head = c['heads'][0]
            for ts in _mine(c['ch'], head):
                chat.delete(c['ch'], ts)
                with lock:
                    c['done'] += 1
                if c['done'] % 25 == 0:
                    save()
            chat.delete(c['ch'], head)
            with lock:
                c['done'] += 1
                c['heads'] = c['heads'][1:]
                case = task.get('case')
                if case and case['private']['ts'] == head and case['copy']:  # an old one-thread case: copy is both now
                    case['private'] = {**case['private'], 'ts': case['copy']['ts']}
            save()
            log('old copy thread deleted:', c['ch'], head)
        with lock:
            task['mirror'].pop('clearing', None)
        save()
    finally:
        with _guard:
            _clearing.discard(k)


def _publish(task: Task, msgs: list[ThreadMessage], there: str) -> list[LineRow]:
    """Keep the case in the database for the hub: the colleague's thread and, in a two-thread case, the owner's private
    thread with the companion; returns the colleague's thread."""
    lines = [_line(task, task['channel'], there, msg) for msg in msgs if not _skipped(msg, task['channel'])]
    private = _private_thread(task)
    # its replies, not its head (the "You ↔ Leafy about …" header the copy thread already explains)
    talk = [m for m in chat.replies(*private) or [] if m['ts'] != private[1]] if private else []
    mine = [
        _line(task, private[0], f'You ↔ {NAME}', m, 'private') for m in talk if private and not _skipped(m, private[0])
    ]
    # an app that gives a thread's whole history (Slack) makes these the case's whole conversation, so rows that no
    # longer belong (an old copy's private rows, a head) go; Telegram's log is capped, so its older rows stay
    COMP.lines(lines + mine, whole=key_of(task) if chat.knows_deletions(task['channel']) else None)
    return lines


def _private_thread(task: Task) -> tuple[str, str] | None:
    """The owner's private thread with the companion, only where it is a thread of its own (machine.split): an older
    case's one thread mixes the copies with private talk, and copying that in would repeat the conversation."""
    c, m = task.get('case'), task.get('mirror')
    clearing = m.get('clearing') if m else None
    if not c or not machine.split(task) or (clearing and c['private']['ts'] in clearing['heads']):
        return None  # one thread, or an old one-thread case's thread now being deleted: never private talk
    return c['private']['ch'], c['private']['ts']


def _line(task: Task, ch: str, there: str, msg: ThreadMessage, side: LineSide = 'thread') -> LineRow:
    """The message as the hub's case shows it, read from the app: the colleague's thread (the same conversation as the
    copy thread), or the owner's private thread with the companion in `ch`."""
    sm = _slack(ch)
    name, avatar = sm.who(_native(msg)) if sm else (_who(msg, ch), chat.avatar(msg['user']) if msg['user'] else '')
    kind: LineKind = (
        'companion' if msg['me'] else 'app' if msg['bot'] else 'owner' if is_owner(msg['user']) else 'person'
    )
    state: LineState = 'deleted' if msg['deleted'] else 'edited' if msg['edited'] else 'said'
    # the whole message in its own markup (Slack: from its blocks, not the preview text); elsewhere Markdown
    markup: Literal['markdown', 'slack'] = 'markdown'
    if sm:
        text, markup = sm.content(_native(msg))
    else:
        text = chat.readable(msg['raw_text'], ch).strip()
    data: LineData = {
        'ts': msg['ts'],
        'who': name,
        'kind': kind,
        'avatar': avatar,
        'app': chat.app_of(ch),
        'where': there,
        'text': '' if msg['deleted'] else text,
        'markup': markup,
        'files': [str(f.get('name') or 'file') for f in msg['files']],
        'state': state,
        'link': chat.link(ch, msg['ts']),
        'side': side,
    }
    return {'id': f'{key_of(task)}|{msg["ts"]}', 'task': key_of(task), 'at': chat.sent_at(msg), 'data': data}


def _settled(c: Copy, sig: str) -> bool:
    """Is the message changed from its copy and done changing (unchanged for EDIT_SETTLE)? A newer version restarts
    the wait, so a streamed answer is copied once it is whole, not at every word."""
    if sig == c['sig']:
        return False
    now = time.time()
    with lock:
        if c.get('seen') != sig:
            c['seen'], c['seen_at'] = sig, now
    return now - c.get('seen_at', now) >= EDIT_SETTLE


def _may_post(task: Task) -> bool:
    """Room for one more new copy in this case (RUNAWAY_POSTS per RUNAWAY_WINDOW); records it when there is."""
    m = task['mirror']
    now = time.time()
    with lock:
        recent = [t for t in m.get('posted', []) if now - t < RUNAWAY_WINDOW]
        if len(recent) >= RUNAWAY_POSTS:
            m['posted'] = recent
            return False
        m['posted'] = [*recent, now]
    return True


def _place(task: Task) -> tuple[str, str]:
    """The case's copy thread: the mirror writes nowhere else."""
    c = task.get('case')
    assert c and c['copy'], 'a mirror needs a case with a copy'
    return c['copy']['ch'], c['copy']['ts']


def _where(task: Task) -> str:
    ch = task['channel']
    name = chat.channel_name(ch)
    return f'#{name}' if name else (f'DM with {NAME}' if chat.is_dm(ch) else 'a private conversation')


def _slack(where: str) -> ModuleType | None:
    """The Slack copies (slack_mirror.py) for a case in a Slack conversation `where`, else None: the Markdown copies
    below (a companion on Slack and WhatsApp mirrors a WhatsApp case as Markdown)."""
    if chat.slack_module(where) is None:
        return None
    from . import slack_mirror  # noqa: PLC0415  (Slack only: it imports the Slack transport)

    return slack_mirror


def _native(msg: ThreadMessage) -> Json:
    assert msg['native'] is not None, 'a Slack message keeps its own'
    return msg['native']


def _skipped(msg: ThreadMessage, where: str) -> bool:
    """The app's notices (someone joined or left): nobody's words, never copied. where: the message's conversation."""
    sm = _slack(where)
    return sm.skipped(_native(msg)) if sm else msg['notice']


def _sig(msg: ThreadMessage, where: str) -> str:
    """What the message says, as its copy shows it (and its files). A change is an edit."""
    sm = _slack(where)
    if sm:
        return str(sm.sig(_native(msg)))
    said = [msg['raw_text'], [f.get('id') or f.get('name') for f in msg['files']]]
    return hashlib.sha1(json.dumps(said, sort_keys=True, default=str).encode()).hexdigest()[:16]


def _who(msg: ThreadMessage, where: str) -> str:
    """Whoever wrote the message: a person, the companion, or another app."""
    sm = _slack(where)
    if sm:
        return str(sm.who(_native(msg))[0])
    return NAME if msg['me'] else msg['name'] or 'An app'


def _md(task: Task, there: str, msg: ThreadMessage, mark: str = '') -> str:
    """A copy as Markdown: who, where (a link to the message), when, an edit mark; then the words, mentions as names."""
    link = chat.link(task['channel'], msg['ts'])
    place = f'[{there}]({link})' if link else there
    line = f'**{_who(msg, task["channel"])}**  ·  {place}  ·  {say(chat.sent_at(msg), "stamp")}' + (
        f'  ·  _{mark}_' if mark else ''
    )
    words = chat.readable(msg['raw_text']).strip()
    return line + ('\n' + quote(words) if words else '')


def _missed(files: list[Attachment]) -> str:
    """A line naming the files that didn't come through, and why ('' when all did)."""
    missed = [a for a in files if not ATTACHMENT.is_(a['state'], 'sent', 'ready')]
    said = ' · '.join(f'{a["name"]} {a["state"]}' + (f' ({a["note"]})' if a['note'] else '') for a in missed)
    return f':paperclip: _{said}_' if said else ''


def _summary(name: str, msg: ThreadMessage, where: str) -> str:
    """Notification text: 'Salah: the first sentence'."""
    sm = _slack(where)
    if sm:
        return str(sm.summary(name, _native(msg)))
    words = first_sentence(chat.readable(msg['raw_text']), 150)
    n = len(msg['files'])
    return f'{name}: {words}' if words else f'{name} sent {n} file{"s" if n != 1 else ""}' if n else name


def _post(
    task: Task, here: tuple[str, str], there: str, msg: ThreadMessage, files: list[Attachment], mark: str = ''
) -> str:
    """Post a copy, files and all: its ts ('' when the app doesn't say where an upload landed). Raises when refused,
    or when the case already posted RUNAWAY_POSTS copies lately (held: the next sweep goes on)."""
    if not _may_post(task):
        log('mirror held: too many copies lately in', key_of(task))
        raise RuntimeError(f'held: over {RUNAWAY_POSTS} copies in {RUNAWAY_WINDOW // 60} min')
    ch = task['channel']
    name = _who(msg, ch)
    sm = _slack(ch)
    if sm:
        native = _native(msg)
        blocks = [sm.head(task, there, native, mark), *sm.body(native)]
        return str(sm.post(here, _summary(name, msg, ch), blocks, sm.plain_body(native), files))
    md = _md(task, there, msg, mark)
    ready = [a for a in files if ATTACHMENT.is_(a['state'], 'ready')]
    if ready:
        try:
            ts = chat.upload(here[0], here[1], [a['path'] for a in ready], comment=md, find=True)
        except Exception as e:
            log('mirror upload failed:', e)
            for a in ready:
                a['state'], a['note'] = (
                    ATTACHMENT.to(a['state'], 'failed'),
                    f"{chat.APP} didn't take it: {str(e)[:120]}",
                )
        else:
            for a in ready:
                a['state'] = ATTACHMENT.to(a['state'], 'sent')
            return ts or ''
    note = _missed(files) or None
    return chat.must(chat.post(here[0], here[1], _summary(name, msg, task['channel']), md=md, note=note), 'the copy')


def _folder(task: Task) -> str:
    return 'mirror/' + re.sub(r'[^\w.-]+', '_', key_of(task))


def _copy(task: Task, m: Mirror, here: tuple[str, str], there: str, msg: ThreadMessage, c: Copy | None) -> bool:
    """A message not copied yet (or whose copy failed): copy it. False when the app refused it."""
    name = _who(msg, task['channel'])
    files = attachments.fetched(msg['files'], _folder(task))
    outcome: CopyState = 'copied'
    ts = note = ''
    try:
        ts = _post(task, here, there, msg, files)
    except Exception as e:
        outcome, note = 'failed', str(e)[:200]
    with lock:
        m['copies'][msg['ts']] = {
            'ts': msg['ts'],
            'who': name,
            'copy': ts,
            'state': COPY.to(c['state'], outcome) if c else COPY.first(outcome),
            'sig': _sig(msg, task['channel']),
            'files': files,
            'note': note,
        }
    return outcome == 'copied'


def _edited(task: Task, here: tuple[str, str], there: str, msg: ThreadMessage, c: Copy) -> None:
    """The message changed: its copy is changed in place to show it as it is now (marked edited when the app marks
    it: a person's edit, not an app's update). It is posted again only when it can't be changed: its files changed,
    Slack never said where it landed, or the app says the copy is gone. Any other refusal (rate limits, a busy app)
    leaves the signature old, so a later sync tries in place again: an edit never becomes a second copy."""
    ch = task['channel']
    name = _who(msg, ch)
    mark = 'edited' if msg['edited'] else ''
    same_files = [f.get('name') for f in msg['files']] == [a['name'] for a in c['files']]
    files = c['files'] if same_files else attachments.fetched(msg['files'], _folder(task))
    ts = c['copy'] if same_files else ''
    if ts:
        try:
            sm = _slack(ch)
            if sm:
                native = _native(msg)
                head = sm.head(task, there, native, mark)
                sm.update(here, ts, _summary(name, msg, ch), [head, *sm.body(native)], [head, *sm.plain_body(native)])
            elif c['files']:
                chat.update_caption(here[0], ts, _md(task, there, msg, mark))
            else:
                chat.must(
                    chat.update(here[0], ts, _summary(name, msg, ch)[:3000], md=_md(task, there, msg, mark)), 'it'
                )
        except Exception as e:
            if not chat.gone(here[0], str(e)):
                log('mirror edit refused, trying again later:', str(e)[:160])
                return  # the signature stays old: the next sync tries in place again
            log('mirror copy gone, copying again:', str(e)[:160])
            ts = ''
    if not ts:
        try:
            ts = _post(task, here, there, msg, files if not same_files else [], mark)
        except Exception as e:
            log('mirror edit not copied:', e)
            return  # the signature stays old: the next sync tries again
    with lock:
        c.update(
            {'copy': ts or c['copy'], 'state': COPY.to(c['state'], 'edited'), 'sig': _sig(msg, ch), 'files': files}
        )


def _deleted(here: tuple[str, str], c: Copy) -> None:
    """The message is gone: its copy says so (or, never copied, it is just marked)."""
    if COPY.is_(c['state'], 'copied', 'edited'):
        try:
            sm = _slack(here[0])
            if sm:
                sm.gone(here, c['copy'], c['who'])
            else:
                md = f':wastebasket: _**{c["who"]}** deleted this message_'
                said = f'{c["who"]} deleted a message'
                done = chat.update(here[0], c['copy'], said, md=md) if c['copy'] else None
                if not done:
                    chat.must(chat.post(here[0], here[1], said, md=md), 'it')
        except Exception as e:
            log('mirror deletion not shown:', e)
            return  # the next sync tries again
    with lock:
        c['state'] = COPY.to(c['state'], 'deleted')
