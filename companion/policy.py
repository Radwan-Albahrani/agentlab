"""Where a notice to the owner goes, and which routing rules apply to a piece of work: pure decisions, made by the bot
(bot/notices.py) and dry-run by the hub (its byte-for-byte copy, hub/policy.py). Standard library only. An answer is
never a notice: it goes back where it was asked (chat routes it by id), so nothing here can move one.

A destination is 'origin' (where the work started: the case's private thread, the task's own thread, or the owner's
DM in that app), 'home' (the app the owner made home), or an app id. A rule is when (a Match) and then (an Action);
for each kind of action the first enabled rule that matches decides, and a notify rule beats the kind's preference."""

import re
from collections.abc import Collection, Iterable, Mapping
from typing import Any, Literal, TypedDict, get_args

NoticeKind = Literal['approval', 'question', 'finished', 'failed', 'review']
KINDS: tuple[NoticeKind, ...] = get_args(NoticeKind)
Work = Literal['task', 'review', 'errand', 'post', 'poll']
WORKS: tuple[Work, ...] = get_args(Work)
From = Literal['owner', 'person', 'access']  # you, someone else, anyone you gave access (you included)
FROMS: tuple[From, ...] = get_args(From)
Do = Literal['notify', 'instructions', 'approval', 'post']
DOS: tuple[Do, ...] = get_args(Do)
ORIGIN, HOME = 'origin', 'home'
MAX_TEXT = 4000  # characters of instructions
MAX_RULES = 50


class Event(TypedDict):
    """A piece of work as the rules read it."""

    origin: str  # the app it came in on ('': from the hub)
    work: Work
    by: Literal['owner', 'person']
    access: bool  # the person who asked has access (the owner always has)
    project: str  # the folder its chat works in
    text: str  # what was asked


class Match(TypedDict, total=False):
    """When a rule applies: every part given must match; none given matches everything."""

    came_in_on: str  # an app id
    work: list[Work]
    by: From
    project: str  # a folder prefix
    words: list[str]  # any of them, case-insensitive


class Action(TypedDict, total=False):
    do: Do
    to: str  # notify: an app id or 'home'
    text: str  # instructions: added to the prompt
    channel: str  # post: the channel (an id) a turn's result is offered to, previewed like any post


class Rule(TypedDict):
    id: str
    position: int
    enabled: bool
    match: Match
    action: Action
    note: str  # the owner's name for it


class Destination(TypedDict):
    to: str  # 'origin' or an app id
    why: str  # 'rule <note>' | 'kind <kind>' | 'fallback: <app> is not reachable'


def prefs(raw: Mapping[str, str], apps: Iterable[str]) -> dict[NoticeKind, str]:
    """Each kind's destination: 'origin', 'home' or one of `apps`; an unknown kind is dropped, and a kind unset or set
    to an app it no longer runs reads as 'origin'."""
    allowed = {ORIGIN, HOME, *apps}
    return {k: raw[k] if raw.get(k) in allowed else ORIGIN for k in KINDS}


def _strings(v: Any) -> list[str] | None:
    return [s.strip() for s in v if isinstance(s, str) and s.strip()] if isinstance(v, list) else None


def rule(raw: Mapping[str, Any], apps: Collection[str]) -> tuple[Rule | None, list[str]]:
    """A stored or submitted rule, checked: (the rule, []) or (None, why it was refused)."""
    why: list[str] = []
    m, a = raw.get('match'), raw.get('action')
    if not isinstance(m, dict) or not isinstance(a, dict):
        return None, ['a rule needs a match and an action']
    match: Match = {}
    for key in m:
        if key not in Match.__annotations__:
            why.append(f'unknown match part {key!r}')
    if 'came_in_on' in m:
        if m['came_in_on'] in apps:
            match['came_in_on'] = m['came_in_on']
        else:
            why.append('it came in on an app it does not run')
    if 'work' in m:
        work = _strings(m['work'])
        if work and all(w in WORKS for w in work):
            match['work'] = [w for w in WORKS if w in work]
        else:
            why.append('kind of work must be some of ' + ', '.join(WORKS))
    if 'by' in m:
        if m['by'] in FROMS:
            match['by'] = m['by']
        else:
            why.append('from must be owner, person or access')
    if 'project' in m:
        if isinstance(m['project'], str) and m['project'].strip():
            match['project'] = m['project'].strip()
        else:
            why.append('the project folder is empty')
    if 'words' in m:
        words = _strings(m['words'])
        if words:
            match['words'] = words
        else:
            why.append('words needs at least one word')
    do = a.get('do')
    action: Action = {}
    if do == 'notify':
        if a.get('to') == HOME or a.get('to') in apps:
            action = {'do': 'notify', 'to': a['to']}
        else:
            why.append('notices go home or to an app it runs')
    elif do == 'instructions':
        text = a.get('text')
        if not isinstance(text, str) or not text.strip():
            why.append('the instructions are empty')
        elif len(text) > MAX_TEXT:
            why.append(f'the instructions are longer than {MAX_TEXT} characters')
        else:
            action = {'do': 'instructions', 'text': text.strip()}
    elif do == 'approval':
        action = {'do': 'approval'}
    elif do == 'post':
        channel = a.get('channel')
        if isinstance(channel, str) and re.fullmatch(r'-?[\w-]{1,64}', channel.strip()):
            action = {'do': 'post', 'channel': channel.strip()}
        else:
            why.append('a post needs a channel')
    else:
        why.append('then must be one of ' + ', '.join(DOS))
    note = raw.get('note', '')
    if not isinstance(note, str) or len(note) > 200:
        why.append('the note is not text of at most 200 characters')
    rid, position = raw.get('id'), raw.get('position', 0)
    if not isinstance(rid, str) or not re.fullmatch(r'[0-9a-f]{1,32}', rid):
        why.append('its id is not hex')
    if not isinstance(position, int) or isinstance(position, bool):
        why.append('its position is not a number')
    if why:
        return None, why
    return {
        'id': str(rid),
        'position': int(position),
        'enabled': raw.get('enabled') is not False,
        'match': match,
        'action': action,
        'note': str(note).strip(),
    }, []


def matches(event: Event, match: Match) -> bool:
    """Does every part of `match` hold for this work?"""
    if 'came_in_on' in match and event['origin'] != match['came_in_on']:
        return False
    if 'work' in match and event['work'] not in match['work']:
        return False
    if 'by' in match and not (event['access'] if match['by'] == 'access' else event['by'] == match['by']):
        return False
    if 'project' in match and not event['project'].startswith(match['project']):
        return False
    text = event['text'].casefold()
    return 'words' not in match or any(w.casefold() in text for w in match['words'])


def first(event: Event, rules: Iterable[Rule], do: Do) -> Rule | None:
    """The first enabled rule, by position, that matches and has action `do`."""
    ordered = sorted(rules, key=lambda r: r['position'])
    return next((r for r in ordered if r['enabled'] and r['action']['do'] == do and matches(event, r['match'])), None)


def named(r: Rule) -> str:
    return f'rule "{r["note"]}"' if r['note'] else f'rule {r["position"] + 1}'


def decide(
    kind: NoticeKind,
    event: Event,
    rules: Iterable[Rule],
    prefs: Mapping[NoticeKind, str],
    home: str,
    reachable: Collection[str],
) -> Destination:
    """Where a notice of this kind about this work goes: the first notify rule that matches, else the kind's
    preference, 'home' read as the home app. A destination in the app the work came from is the origin (its own place
    there); one that can't be reached falls back to home, else to the origin. Work from the hub has no origin: its
    origin is home. Never an app outside `reachable` but the origin."""
    origin = event['origin'] or home
    r = first(event, rules, 'notify')
    want, why = (r['action']['to'], named(r)) if r else (prefs.get(kind, ORIGIN), f'kind {kind}')
    to = home if want == HOME else origin if want == ORIGIN else want
    if to == origin:
        return {'to': ORIGIN, 'why': why}
    if to in reachable:
        return {'to': to, 'why': why}
    fallback = home if home in reachable else origin
    return {'to': ORIGIN if fallback == origin else fallback, 'why': f'fallback: {to} is not reachable'}
