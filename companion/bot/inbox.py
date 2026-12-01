"""The requests channel (a hub setting): colleagues post asks there, the owner approves or declines each in their DM.

An approved ask runs as the colleague's task in its thread (a pull request link: a review they follow); a declined one
is told so. The card is the ask's case (see cases.py): while it is pending the owner's replies under it go to the
colleague; once taken on they are the owner talking to the companion, privately."""

from collections.abc import Callable

from . import chat, jobs, machine, requests, reviews, tasks
from .config import COMP, is_owner, log, mode
from .fsm import ASK
from .shapes import Action, Ask, Button, Message
from .state import key, lock, save, state
from .text import first_sentence, quote


def _asks() -> dict[str, Ask]:
    return state.setdefault('inbox', {})


def _member(user: str) -> bool:
    """May this person ask here: on Slack a full member of the workspace (no guests or bots); elsewhere anyone in
    the requests group (the owner picks who is in it)."""
    return requests.team_member(user) if chat.slack_module(user) else True


def route(msg: Message) -> bool:
    """Handle a message in the requests channel; False leaves it to the usual routing.

    Only tags count, top level or in a thread: people discuss things there too."""
    ch, ts, user, thr = msg['channel'], msg['ts'], msg['user'], msg['thread']
    if not user or is_owner(user) or mode() == 'owner':
        return False
    if not msg['mentioned']:
        return True
    if not thr:
        if _member(user):
            jobs.run_later(ask, msg)
        return True
    task = state['tasks'].get(key(ch, thr))
    if task and machine.is_colleague(task) and machine.party(task)['user'] == user:
        jobs.run_later(tasks.follow_up, task, msg['raw_text'], msg['files'] or None, ts, 'thread', user)
        return True
    a = _asks().get(key(ch, thr))
    if a and a['user'] == user and ASK.is_(a.get('status'), 'pending'):
        jobs.run_later(_added, a, msg['raw_text'])
        return True
    return False


def ask(msg: Message) -> None:
    ch, ts, user = msg['channel'], msg['ts'], msg['user'] or ''
    text = chat.ask(msg['raw_text']).strip()
    who, owner = chat.name(user), chat.name(chat.owner(ch))
    link = chat.permalink(ch, ts)
    card, _ = chat.start_thread(
        chat.dm_owner(ch),
        f'📥 {who}',
        f'{who} asked: {first_sentence(text, 120)}',
        md=f':inbox_tray: **{who}** asked in {chat.channel_ref(ch)}'
        + (f' · [open]({link})' if link else '')
        + '\n'
        + quote(text),
    )
    if not card:
        chat.post(ch, ts, 'Not sent', md=f":warning: I couldn't pass this on to {owner}. Try again later.")
        return
    a: Ask = {'ch': ch, 'ts': ts, 'user': user, 'name': who, 'text': text, 'card': card}
    a['status'] = ASK.first('pending')
    with lock:
        _asks()[key(ch, ts)] = a
        _show(a)
    chat.react(ch, ts, 'hourglass_flowing_sand')
    a['ack'] = chat.note_only(ch, ts, f':hourglass_flowing_sand: Sent to {owner} for approval. I will reply here.')
    save()
    log('request from', user, 'in', ch)
    COMP.event('noticed', f'{who} asked: {first_sentence(text, 80)}', detail='waiting for your approval')


def _show(a: Ask) -> None:
    """The owner's card: the ask with Approve / Decline while pending, its outcome after."""
    head = f':inbox_tray: **{a["name"]}** asked in {chat.channel_ref(a["ch"])}\n' + quote(a['text'])
    k = key(a['ch'], a['ts'])
    if ASK.is_(a.get('status'), 'pending'):
        note = 'Reply in this thread to message them.'
        buttons: list[Button] = [('inbox_approve', 'Approve', k, 'primary'), ('inbox_decline', 'Decline', k, 'danger')]
        chat.update(chat.dm_owner(a['ch']), a['card'], f'{a["name"]} asked', md=head, note=note, buttons=buttons)
    else:
        note = {
            'approved': ':white_check_mark: Approved: working on it in their thread',
            'declined': ':no_entry_sign: Declined',
        }[ASK.of(a.get('status'))]
        tail = (
            ' · this thread is the copy of theirs; talk to me about it in 🔒 below, they see nothing of it'
            if ASK.is_(a.get('status'), 'approved')
            else ''
        )
        chat.update(chat.dm_owner(a['ch']), a['card'], f'{a["name"]} asked', md=head, note=note + tail)


def _added(a: Ask, text: str) -> None:
    """The colleague added to a pending ask: it joins the ask, and the owner sees it under the card."""
    more = chat.ask(text).strip()
    if not more:
        return
    with lock:
        a['text'] += '\n' + more
        _show(a)
        save()
    chat.post(
        chat.dm_owner(a['ch']),
        a['card'],
        f'{a["name"]} added: {more[:100]}',
        md=f'**{a["name"]}** added:\n' + quote(more),
    )


def decide(k: str, approve: bool) -> None:
    with lock:
        a = _asks().get(k)
        if not a or not ASK.is_(a.get('status'), 'pending'):
            return
        a['status'] = ASK.to(a.get('status'), 'approved' if approve else 'declined')
        _show(a)
        save()
    chat.react(a['ch'], a['ts'], 'hourglass_flowing_sand', remove=True)
    owner = chat.name(chat.owner(a['ch']))
    if not approve:
        chat.post(a['ch'], a['ts'], 'Declined', md=f':no_entry_sign: {owner} declined this request.')
        COMP.event('sent', f'Declined the request of {a["name"]}', to=a['name'], detail=first_sentence(a['text'], 120))
        return
    chat.note_only(a['ch'], a['ts'], f':white_check_mark: {owner} approved this. Starting now.')
    via = f'in the requests channel #{chat.channel_name(a["ch"])}'
    if not reviews.from_slack(
        a['ch'], a['ts'], a['ts'], a['text'], by=a['user'], any_words=True, approved_by=chat.owner(a['ch']), via=via
    ):
        tasks.start(a['ch'], a['ts'], a['ts'], a['text'], guest=a['user'], approved=a['card'], via=via)


def card_of(channel: str, thread_ts: str) -> Ask | None:
    """The ask whose card is this message in the owner's DM, or None."""
    if channel != chat.dm_owner(channel):
        return None
    return next((a for a in _asks().values() if a['card'] == thread_ts), None)


def relay(a: Ask, text: str, ts: str) -> None:
    """The owner's reply under an ask's card, passed on to the colleague's thread."""
    said = chat.readable(text).strip()
    if said and chat.post(
        a['ch'],
        a['ts'],
        f'{chat.name(chat.owner(a["ch"]))}: {said[:100]}',
        md=f'**{chat.name(chat.owner(a["ch"]))}:** {said}',
    ):
        chat.react(chat.dm_owner(a['ch']), ts, 'white_check_mark')


def _decide_action(approve: bool) -> Callable[[Action], None]:
    def run(a: Action) -> None:
        if is_owner(a['user']):
            decide(a['value'], approve)

    return run


chat.on_action('inbox_approve', _decide_action(True))
chat.on_action('inbox_decline', _decide_action(False))
