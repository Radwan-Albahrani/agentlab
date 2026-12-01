"""The owner's decision buttons on a task's cards, wrapped for chat.on_action. Its own module, importing nothing that
imports back, because posts.py and errands.py register their buttons with it while they load."""

from collections.abc import Callable

from .config import is_owner
from .shapes import Action
from .state import key, lock, state


def owner_action(handler: Callable[..., None], locked: bool = True, card: bool = False) -> Callable[[Action], None]:
    """Wrap a button handler: owner only, resolve the task, run under the state lock if `locked`; `card`: also pass the
    pressed message's ts."""

    def run(a: Action) -> None:
        if not is_owner(a['user']):
            return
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

    return run
