"""Where a message to the owner goes: the one module that picks it for a notice (an approval card, a question, a turn's
end, a review batch), by asking the policy (policy.py) with what the owner set on the hub. Answers never come here:
they go back where they were asked. Also the owner's DM when no conversation says, and the hub's test message."""

import policy
from policy import NoticeKind, Work

from . import cases, chat, config, machine
from .config import COMP, NAME, has_access, is_owner, log
from .shapes import Task
from .state import review_of


def about(
    conversation: str | None, work: Work, user: str | None = None, project: str = '', text: str = ''
) -> policy.Event:
    """Work as the rules read it: the app it came in on (no conversation: from the hub), its kind, who asked (None: the
    owner), the folder its chat works in and what was asked."""
    owner = user is None or is_owner(user)
    return {
        'origin': chat.app_of(conversation) if conversation else '',
        'work': work,
        'by': 'owner' if owner else 'person',
        'access': owner or has_access(user),
        'project': project,
        'text': text,
    }


def event(task: Task) -> policy.Event:
    """A task as the rules read it."""
    party, how = machine.party(task), task.get('audit')
    work: Work = (
        'review'
        if review_of(task)
        else 'errand'
        if party['kind'] == 'errand'
        else 'poll'
        if task.get('poll')
        else 'post'
        if how and how['via'] == 'from the hub'
        else 'task'
    )
    user = None if party['kind'] == 'owner' else party['user']
    return about(task['channel'], work, user, task['route']['project'], task.get('title') or '')


def rules() -> list[policy.Rule]:
    """The owner's routing rules, each checked; a refused one is logged and left out."""
    out: list[policy.Rule] = []
    for raw in config.rules():
        r, why = policy.rule(raw, chat.APP_IDS)
        if r:
            out.append(r)
        else:
            log('routing rule left out:', raw.get('id'), '; '.join(why))
    return out


def needs_approval(ev: policy.Event) -> bool:
    """Does a rule say this work's posts wait for the owner's preview, wherever they go?"""
    return policy.first(ev, rules(), 'approval') is not None


def _app(kind: NoticeKind, ev: policy.Event) -> str:
    """The app the policy sends this notice to; '' for where its work started."""
    to = policy.decide(
        kind,
        ev,
        rules(),
        policy.prefs(config.notice_prefs(), chat.APP_IDS),
        chat.home(),
        [a for a in chat.APP_IDS if chat.reachable(a)],
    )['to']
    return '' if to == policy.ORIGIN else to


def place(
    kind: NoticeKind, task: Task | None = None, where: str | None = None, ev: policy.Event | None = None
) -> tuple[str, str | None]:
    """(channel, thread) for a notice that moves whole (a card with its buttons): where its work started (the task's
    case or thread, else the owner's DM in the app of `where`), or the owner's DM in the app the policy names. ev: the
    work, when it isn't the task's (or there is no task: the owner's work in `where`)."""
    app = _app(kind, ev or (event(task) if task else about(where, 'task')))
    if app:
        return chat.dm_owner(app=app), None
    return cases.owner_place(task) if task else (dm(where), None)


def point(kind: NoticeKind, task: Task, at: tuple[str, str], what: str) -> None:
    """A notice that stays in its conversation (`at`: where the owner replies to it) gets a one-line pointer in the
    owner's DM on the app the policy names, when that is another app."""
    app = _app(kind, event(task))
    if not app or app == chat.app_of(at[0]):
        return
    link = chat.link(*at)
    chat.post(chat.dm_owner(app=app), None, what, md=f':bell: {what}' + (f' · [open]({link})' if link else ''))


def dm(where: str | None = None) -> str:
    """The owner's DM in the app of `where` (a conversation), else in the home app (work from the hub, old records)."""
    return chat.dm_owner(where or None)


def test(app: str) -> None:
    """The hub's "Send me a test": one message in the owner's DM on `app`, recorded either way."""
    if app not in chat.APP_IDS or app in chat.PAUSED:
        COMP.event('failed', 'Test message not sent', detail=f'{NAME} does not run {app or "that app"} now', ok=False)
        return
    where = chat.dm_owner(app=app)
    name = chat.app_name(where)
    text = f'A test from the hub: {NAME} reaches you here on {name}.'
    sent = chat.post(where, None, text, md=f':wave: {text}')
    if sent:
        COMP.event('sent', f'Test message on {name}', to='you')
    else:
        COMP.event('failed', f'Test message on {name} not sent', detail=chat.last_error(), ok=False)
