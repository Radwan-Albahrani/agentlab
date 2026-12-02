"""What the agent may hand over in its outbox: the item types and "to" words outbox.py accepts (prompts.py describes
these same values to the agent), and which files may leave: only files in its outbox folder, of an allowed type, under
the size cap."""

import os
from collections.abc import Iterable
from typing import Any

ITEM_TYPES = ('message', 'edit', 'approval', 'withdraw', 'credential', 'poll_change', 'review', 'escalate')
TYPE_ALIASES = {'reply': 'message', 'post': 'message', 'send': 'message', 'dm': 'message'}  # same meaning only
THREAD_WORDS = ('thread', 'here', 'this thread', 'the thread')  # "to" for the task's own thread
EXAMPLE = '{"type": "message", "to": "thread", "text": "..."}'
TO_HELP = '"to" is the person\'s name, "owner", "thread" (this task\'s own thread), or "#channel"'


def item_type(raw: dict[str, Any]) -> tuple[str, str]:
    """(one of ITEM_TYPES, '') for an item's "type", or ('', how to fix it)."""
    said = str(raw.get('type') or '').strip().lower().replace('-', '_')
    kind = TYPE_ALIASES.get(said, said)
    if kind in ITEM_TYPES:
        return kind, ''
    if not said and any(isinstance(v, list) and v and isinstance(v[0], dict) for v in raw.values()):
        return '', (
            'send.json holds the items themselves (one object, or a JSON list of them), each with its own "type",'
            f' not wrapped in an object like {{"messages": [...]}}. Example: [{EXAMPLE}]'
        )
    what = f'"type" "{said}" is unknown' if said else '"type" is missing'
    return '', f'{what}: every item names one of {", ".join(ITEM_TYPES)}. Example: {EXAMPLE}'


TYPES = {
    '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mov', '.webm',
    '.csv', '.xlsx', '.xls', '.docx', '.doc', '.txt', '.md', '.zip',
}  # fmt: skip
MAX = 50 * 1024 * 1024  # bytes per file


def one(box: str, name: str) -> tuple[str, str]:
    """(path, '') for a file the agent put in `box` that may leave, else ('', why not)."""
    p = os.path.realpath(os.path.join(box, os.path.basename(str(name))))
    if not p.startswith(os.path.realpath(box) + os.sep) or not os.path.isfile(p):
        return '', 'missing'
    if os.path.splitext(p)[1].lower() not in TYPES:
        return '', 'file type not allowed'
    if os.path.getsize(p) > MAX:
        return '', 'over 50 MB'
    return p, ''


def files(box: str, names: Iterable[str]) -> tuple[list[str], list[str]]:
    """(ok paths, refused reasons) for the file `names` the agent put in `box`."""
    checked = [(os.path.basename(str(n)), *one(box, n)) for n in names]
    return [p for _, p, _ in checked if p], [f'{n} ({why})' for n, p, why in checked if not p]
