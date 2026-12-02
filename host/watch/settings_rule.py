"""What a settings.json value may hold (tables.Field's types), entry by entry, and the file's one format.

Stdlib only, copied byte for byte (scripts/archcheck.py): the bot reads settings with it (keeping the good entries), the
hub writes them (refusing the value if anything was refused) and so does the host for an agent's request (naming what
it refused)."""

import json
import re
from collections.abc import Mapping
from typing import Any

# A person's id in the chat app: Slack U.., Telegram a number (a group chat's id may be negative), WhatsApp a person's
# JID (by number or hidden id); opaque otherwise. `_` too: the bot read any id before this rule (tests and saved files
# use ids like U_OWNER), so the hub takes it as well.
PERSON_ID = re.compile(r'^(?:-?[A-Za-z0-9_]{1,40}|\d{5,20}@(?:s\.whatsapp\.net|lid))$')
GITHUB_LOGIN = re.compile(r'^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$')


def normalise(field: Mapping[str, Any], value: Any, app: str = 'Slack') -> tuple[Any, list[str]]:
    """(the value as its field's type keeps it, why each part of it was refused). A choice that is not an option reads as
    the field's default; people and links keep their good entries (a value that is no list: none); bool is any value
    as a bool; text is taken as it is. `app` names the chat app in the reasons."""
    kind = field.get('type')
    if kind == 'choice':
        if value in [o['value'] for o in field.get('options') or []]:
            return value, []
        return field.get('default'), ['Not one of the options.']
    if kind == 'bool':
        return bool(value), []
    if kind == 'people':
        if not isinstance(value, list):
            return [], ['Expected a list of people.']
        people = [p for p in map(_id, value) if PERSON_ID.match(p)]
        return people, [f'Not a {app} person: {u!r:.60}' for u in value if _id(u) not in people]
    if kind == 'links':
        if not isinstance(value, list):
            return [], [f'Expected a list of GitHub and {app} pairs.']
        pairs, refused = [], []
        for pair in value:
            login, person = (_text(pair, k) for k in ('github', 'slack'))  # `slack`: any app's id (an older key)
            if GITHUB_LOGIN.match(login) and PERSON_ID.match(person):
                pairs.append({'github': login, 'slack': person})
            else:
                refused.append(f'Each pair needs a GitHub username and a {app} person.')
        return pairs, refused
    return value, []


def _text(pair: object, key: str) -> str:
    return _id(pair.get(key) if isinstance(pair, dict) else None).strip()


def _id(value: object) -> str:
    """An id as text: a number reads as its digits (Telegram ids saved as JSON numbers), anything else but text as ''."""
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    return value if isinstance(value, str) else ''


def dumps(settings: dict[str, Any]) -> str:
    """settings.json's text: whoever writes it, the same bytes for the same values."""
    return json.dumps(settings, indent=1) + '\n'
