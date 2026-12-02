"""The owner's buttons: wrapped for chat.on_action (owner_only is the one gate every owner button passes), and a task
card's taken off once decided. Its own module, importing nothing that imports back, because the modules with owner
buttons register them with it while they load."""

from collections.abc import Callable

from . import cases, chat
from .config import is_owner, log
from .shapes import Action, Item, Task
from .state import key, key_of, lock, state


def owner_only(handler: Callable[[Action], None]) -> Callable[[Action], None]:
    """Wrap a button handler so that only the owner's presses (from any of their apps) reach it; others are dropped."""

    def run(a: Action) -> None:
        if is_owner(a['user']):
            handler(a)

    return run


def owner_action(handler: Callable[..., None], locked: bool = True, card: bool = False) -> Callable[[Action], None]:
    """Wrap a task's button handler: owner only, resolve the task, run under the state lock if `locked`; `card`: also
    pass the pressed message's ts."""

    def run(a: Action) -> None:
        k = a['value']
        if k not in state['tasks']:
            k = key(a['channel'], a['ts'])
        task = state['tasks'].get(k)
        if not task:
            return
        args = (task, k, a['ts']) if card else (task, k)
        if locked:
            with lock:
                handler(*args)
        else:
            handler(*args)

    return owner_only(run)


def update_card(task: Task, it: Item, card: str, text: str, line: str) -> bool:
    """Rewrite the owner's card without its buttons. chat.update returns False when the app refuses (it doesn't raise):
    then the card still shows its buttons, so log it and tell the owner where they decide."""
    if chat.update(it['card']['ch'], card, text, md=it['md'], note=line):
        return True
    log('could not update the card', key_of(task), it['id'], chat.last_error() or '')
    at: tuple[str, str | None] = cases.owner_place(task)
    if it['card']['ch'] != at[0]:  # the card went to another app (notices.place): the warning goes beside it
        at = (it['card']['ch'], None)
    chat.note_only(*at, f":warning: Couldn't update the card above, so its buttons are still there. {line}"[:300])
    return False
