"""Optional phone pushes through a Bark server (BARK_URL), driven by each agent's T3 database (read-only); each person
links their own iPhone and hears about their own agents only."""

import os

from .bark import BARK, history, registered, send, server_up
from .settings import DEFAULTS, load, save, update
from .t3 import T3, live, newest_chat_link, thread_link
from .watcher import Watcher

watcher: Watcher | None = None  # set by hub.py


def enabled() -> bool:
    return bool(BARK) and os.environ.get('HUB_PUSHES', '1') == '1'


__all__ = [
    'BARK',
    'DEFAULTS',
    'T3',
    'Watcher',
    'enabled',
    'history',
    'live',
    'load',
    'newest_chat_link',
    'registered',
    'save',
    'send',
    'server_up',
    'thread_link',
    'update',
    'watcher',
]
