"""Where a notice to the owner goes: one pure decision, made by the bot (bot/notices.py) and dry-run by the hub (its
byte-for-byte copy, hub/policy.py). Standard library only. An answer is never a notice: it goes back where it was
asked (chat routes it by id), so nothing here can move one.

A destination is 'origin' (where the work started: the case's private thread, the task's own thread, or the owner's
DM in that app), 'home' (the app the owner made home), or an app id."""

from collections.abc import Collection, Iterable, Mapping
from typing import Literal, TypedDict, get_args

NoticeKind = Literal['approval', 'question', 'finished', 'failed', 'review']
KINDS: tuple[NoticeKind, ...] = get_args(NoticeKind)
ORIGIN, HOME = 'origin', 'home'


class Event(TypedDict):
    """A notice about to go to the owner."""

    kind: NoticeKind
    origin: str  # the app the work came in on ('': from the hub)


class Destination(TypedDict):
    to: str  # 'origin' or an app id
    why: str  # 'kind <kind>' | 'fallback: <app> is not reachable'


def prefs(raw: Mapping[str, str], apps: Iterable[str]) -> dict[NoticeKind, str]:
    """Each kind's destination: 'origin', 'home' or one of `apps`; an unknown kind is dropped, and a kind unset or set
    to an app it no longer runs reads as 'origin'."""
    allowed = {ORIGIN, HOME, *apps}
    return {k: raw[k] if raw.get(k) in allowed else ORIGIN for k in KINDS}


def decide(event: Event, prefs: Mapping[NoticeKind, str], home: str, reachable: Collection[str]) -> Destination:
    """Where this notice goes: the kind's preference, 'home' read as the home app. A destination in the app the work
    came from is the origin (its own place there); one that can't be reached falls back to home, else to the origin.
    Work from the hub has no origin: its origin is home. Never an app outside `reachable` but the origin."""
    origin = event['origin'] or home
    want = prefs.get(event['kind'], ORIGIN)
    why = f'kind {event["kind"]}'
    to = home if want == HOME else origin if want == ORIGIN else want
    if to == origin:
        return {'to': ORIGIN, 'why': why}
    if to in reachable:
        return {'to': to, 'why': why}
    fallback = home if home in reachable else origin
    return {'to': ORIGIN if fallback == origin else fallback, 'why': f'fallback: {to} is not reachable'}
