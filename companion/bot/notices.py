"""Where a message to the owner goes when no conversation says: the owner's DM in an app, and the hub's test message."""

from . import chat
from .config import COMP, NAME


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
