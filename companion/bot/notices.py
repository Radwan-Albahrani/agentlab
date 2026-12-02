"""Where a message to the owner goes: the one module that picks it for a notice (an approval card, a question, a turn's
end, a review batch), by asking the policy (policy.py) with what the owner set on the hub. Answers never come here:
they go back where they were asked. Also the owner's DM when no conversation says, and the hub's test message."""

import policy
from policy import NoticeKind

from . import cases, chat, config
from .config import COMP, NAME
from .shapes import Task


def event(kind: NoticeKind, task: Task | None = None, where: str | None = None) -> policy.Event:
    """The notice as the policy reads it: its kind and the app its work came from (none: work from the hub)."""
    conversation = task['channel'] if task else where
    return {'kind': kind, 'origin': chat.app_of(conversation) if conversation else ''}


def _app(kind: NoticeKind, task: Task | None, where: str | None) -> str:
    """The app the policy sends this notice to; '' for where its work started."""
    to = policy.decide(
        event(kind, task, where),
        policy.prefs(config.notice_prefs(), chat.APP_IDS),
        chat.home(),
        [a for a in chat.APP_IDS if chat.reachable(a)],
    )['to']
    return '' if to == policy.ORIGIN else to


def place(kind: NoticeKind, task: Task | None = None, where: str | None = None) -> tuple[str, str | None]:
    """(channel, thread) for a notice that moves whole (a card with its buttons): where its work started (the task's
    case or thread, else the owner's DM in the app of `where`), or the owner's DM in the app the policy names."""
    app = _app(kind, task, where)
    if app:
        return chat.dm_owner(app=app), None
    return cases.owner_place(task) if task else (dm(where), None)


def point(kind: NoticeKind, task: Task, at: tuple[str, str], what: str) -> None:
    """A notice that stays in its conversation (`at`: where the owner replies to it) gets a one-line pointer in the
    owner's DM on the app the policy names, when that is another app."""
    app = _app(kind, task, None)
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
