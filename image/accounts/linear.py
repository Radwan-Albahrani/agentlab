"""Docket <-> Linear, by polling (Linear delivers webhooks only to a public address, and agentlab has none): the only
code that calls Linear's API (scripts/archcheck.py).

Which issues: those in the owner's team (setting linear_team) assigned to the owner (the key's own user). The label
(docket.label: the owner's choice, else the agent's id) says the issue is assigned to the agent. Auth: the owner's
personal API key (KEY, 0600, written by the hub's Docket settings and never read back), so changes show as theirs.

Pull, every PULL_S (IDLE_S when nothing runs or changed lately): issues updated since the cursor (the last updatedAt
seen, minus OVERLAP_S: applying an issue twice changes nothing), and a full re-read of every linked issue each
RESYNC_S. Push: a person's or the pipeline's change puts the field in the card's `pending` ({field: [value, at]});
the push sends only those fields and clears each one Linear took. A new card made with "Also in Linear" is created
with the card's own id as the issue id, so a retried create never makes a second issue.

Conflicts, per field: title, body, priority, labels: Linear's value wins unless ours is newer and not yet pushed;
column <-> state and agent <-> label: whoever changed it last; position <-> sortOrder: ours while a reorder waits.
Errors: rate limited -> wait Linear's Retry-After; a network or server error -> retry after 30 s, 2 min, 10 min, then
the card says "Linear: not synced" (Retry on the card starts over); any other refusal drops the field, logged on the
card."""

import calendar
import json
import os
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

import docket
from util import AGENT_ID, HOME, public_url, read_json, write_atomic

Json = dict[str, Any]
API = 'https://api.linear.app/graphql'
KEY = os.path.join(HOME, '.config', 'agent', 'linear-key')
SYNC = os.path.join(HOME, '.local', 'state', 'agent', 'linear-sync.json')  # cursor, team, states, label, viewer
PULL_S, IDLE_S, QUIET_S = 30, 120, 600
RESYNC_S = 6 * 3600
TEAMS_S = 600  # how often the team list (the settings' picker) is re-read
OVERLAP_S = 120
BACKOFF_S = (30, 120, 600)
PAGE = 50
CONTENT = ('title', 'body', 'priority')
OUR_FIELDS = (*CONTENT, 'column', 'position', 'agent')

ISSUE = (
    'id identifier url title description priority sortOrder branchName updatedAt archivedAt'
    ' state { id type } assignee { id } creator { id name } labels { nodes { id name } }'
)
Q_VIEWER = 'query Viewer { viewer { id name } teams(first: 100) { nodes { id key name } } }'
Q_TEAM = (
    'query Team($key: String!) { teams(filter: {key: {eq: $key}}) { nodes { id key name'
    ' states { nodes { id name type position } } labels(first: 250) { nodes { id name } } } } }'
)
Q_LABELS = 'query Labels($name: String!) { issueLabels(filter: {name: {eqIgnoreCase: $name}}) { nodes { id name team { id } } } }'
M_LABEL = 'mutation LabelCreate($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id name } } }'
Q_ISSUES = (
    'query Issues($team: String!, $since: DateTimeOrDuration!, $after: String) { issues(filter: {team: {key: {eq: $team}},'
    f' updatedAt: {{gt: $since}}}}, orderBy: updatedAt, first: {PAGE}, after: $after, includeArchived: true) {{'
    f' nodes {{ {ISSUE} }} pageInfo {{ hasNextPage endCursor }} }} }}'
)
Q_BY_IDS = (
    f'query IssuesByIds($ids: [ID!]!) {{ issues(filter: {{id: {{in: $ids}}}}, first: {PAGE}, includeArchived: true)'
    f' {{ nodes {{ {ISSUE} }} }} }}'
)
Q_ISSUE = f'query Issue($id: String!) {{ issue(id: $id) {{ {ISSUE} }} }}'
Q_COMMENTS = (
    'query Comments($ids: [ID!]!, $since: DateTimeOrDuration!) { comments(filter: {issue: {id: {in: $ids}},'
    ' updatedAt: {gt: $since}}, first: 100) { nodes { id body createdAt updatedAt user { id name } issue { id } } } }'
)
M_CREATE = f'mutation IssueCreate($input: IssueCreateInput!) {{ issueCreate(input: $input) {{ success issue {{ {ISSUE} }} }} }}'
M_UPDATE = (
    'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input)'
    f' {{ success issue {{ {ISSUE} }} }} }}'
)
M_COMMENT = 'mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success } }'
# one per issue and url: writing it again updates it
M_ATTACH = (
    'mutation AttachmentCreate($input: AttachmentCreateInput!) { attachmentCreate(input: $input)'
    ' { success attachment { id } } }'
)
STAGE_WORDS = {
    'queued': 'Queued', 'planning': 'Planning', 'plan_ok': 'Plan waits on you', 'working': 'Working',
    'pr_open': 'PR open', 'reviewing': 'In review', 'fixing': 'Fixing review findings', 'merge_ok': 'Ready to merge',
    'merging': 'Merging', 'merged': 'Merged', 'blocked': 'Asks you something', 'stopped': 'Stopped',
    'failed': 'Failed',
}  # fmt: skip
# the bot's fixed status comments (linear_comments): anything else the agent would say there is the owner's to send
COMMENTS = {
    'started': '{agent} started on this (Docket).',
    'pr': '{agent} opened a pull request: {pr}',
    'merged': 'Merged: {pr}',
}

Post = Callable[[Json], tuple[int, Json | None, float | None]]  # body -> (HTTP status, JSON, Retry-After s)
_lock = threading.Lock()
_comment_listeners: list[Callable[[docket.Card, bool, str, str], None]] = []  # fn(card, by owner, who, text)


class LinearError(Exception):
    """A refused or failed call: `retry` says whether trying again later can help; `wait`: Linear's Retry-After."""

    def __init__(self, message: str, retry: bool = False, wait: float | None = None) -> None:
        super().__init__(message)
        self.retry, self.wait = retry, wait


def on_comment(fn: Callable[[docket.Card, bool, str, str], None]) -> Callable[[docket.Card, bool, str, str], None]:
    _comment_listeners.append(fn)
    return fn


# --- the key ------------------------------------------------------------------------------------------------------


def key() -> str:
    try:
        with open(KEY) as f:
            return f.read().strip()
    except OSError:
        return ''


def save_key(value: str) -> str:
    """Save the owner's personal API key (0600; '' removes it) -> the toast text."""
    value = value.strip()
    if not value:
        if os.path.exists(KEY):
            os.remove(KEY)
        _save_sync({})
        return 'Linear key removed: Docket stops syncing.'
    if len(value) > 200 or not value.isascii() or any(c.isspace() for c in value):
        raise docket.DocketError('That does not look like a Linear API key.')
    write_atomic(KEY, value + '\n', 0o600)
    _save_sync({})
    return 'Saved. Docket syncs with Linear within a minute.'


# --- the wire -----------------------------------------------------------------------------------------------------


def _post(body: Json) -> tuple[int, Json | None, float | None]:
    req = urllib.request.Request(
        API, json.dumps(body).encode(), {'Authorization': key(), 'Content-Type': 'application/json'}
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b'null'), None
    except urllib.error.HTTPError as e:
        wait = e.headers.get('Retry-After')
        try:
            payload = json.loads(e.read() or b'null')
        except ValueError:
            payload = None
        return e.code, payload, float(wait) if wait and wait.isdigit() else None
    except (OSError, ValueError) as e:
        return 0, {'errors': [{'message': f'{type(e).__name__}: {e}'}]}, None


post: Post = _post  # tests put a fake Linear here


def call(query: str, variables: Json | None = None) -> Json:
    """One GraphQL call -> its data; LinearError when refused."""
    status, out, wait = post({'query': query, 'variables': variables or {}})
    errors = (out or {}).get('errors') or []
    codes = {str((e.get('extensions') or {}).get('code') or '') for e in errors}
    message = '; '.join(str(e.get('message') or '') for e in errors)[:300] or f'HTTP {status}'
    if status == 429 or 'RATELIMITED' in codes:
        raise LinearError('Linear is rate limiting: waiting.', retry=True, wait=wait or 60)
    if status == 0 or status >= 500:
        raise LinearError(f'Linear did not answer: {message}', retry=True)
    if status == 401 or 'AUTHENTICATION_ERROR' in codes:
        raise LinearError('Linear refused the key: save a new one in Docket settings.')
    if errors or not out or out.get('data') is None:
        raise LinearError(message)
    return dict(out['data'])


# --- the sync record ------------------------------------------------------------------------------------------------


def _sync() -> Json:
    got = read_json(SYNC, {})
    return got if isinstance(got, dict) else {}


def _save_sync(s: Json) -> None:
    write_atomic(SYNC, json.dumps(s))


def status() -> Json:
    """What the hub's Docket settings show: whether a key is saved (never the key), the sync's state and the teams."""
    s, team = _sync(), docket.settings()['linear_team']
    if not key():
        state, note = 'off', ''
    elif not team:
        state, note = 'setup', 'Pick the Linear team Docket syncs with.'
    else:
        state, note = s.get('state') or 'setup', s.get('note') or ''
    return {'key': bool(key()), 'state': state, 'note': note, 'team': team, 'at': s.get('pulled') or 0,
            'teams': s.get('teams') or []}  # fmt: skip


def _epoch(stamp: str | None) -> float:
    if not stamp:
        return 0.0
    try:
        return float(calendar.timegm(time.strptime(stamp[:19], '%Y-%m-%dT%H:%M:%S')))
    except ValueError:
        return 0.0


def _stamp(epoch: float) -> str:
    return time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(epoch))


def _setup(s: Json, team_key: str, label: str, now: float) -> Json:
    """The viewer, the team's states and the agent's label, read once per (team, label) and kept in the record."""
    if s.get('team_key') == team_key and s.get('label_name') == label and s.get('label_id'):
        return s
    data = call(Q_VIEWER)
    s = {'teams': [{'key': t['key'], 'name': t['name']} for t in data['teams']['nodes']], 'teams_at': now,
         'viewer': data['viewer']['id']}  # fmt: skip
    teams = call(Q_TEAM, {'key': team_key})['teams']['nodes']
    if not teams:
        raise LinearError(f'No Linear team with the key {team_key}.')
    t = teams[0]
    states = sorted(t['states']['nodes'], key=lambda st: st['position'])
    label_id = next((lb['id'] for lb in t['labels']['nodes'] if lb['name'].lower() == label.lower()), '')
    if not label_id:  # a workspace label of that name, else one made for the team
        found = call(Q_LABELS, {'name': label})['issueLabels']['nodes']
        usable = [lb for lb in found if not lb.get('team') or lb['team']['id'] == t['id']]
        if usable:
            label_id = usable[0]['id']
        else:
            made = call(M_LABEL, {'input': {'name': label, 'teamId': t['id']}})['issueLabelCreate']
            label_id = made['issueLabel']['id']
    s.update(team_key=team_key, team_id=t['id'], states=states, label_name=label, label_id=label_id,
             columns=column_states(states), cursor='', resynced=now)  # fmt: skip
    return s


def column_states(states: list[Json]) -> dict[str, str]:
    """Each column's Linear state, by state type (and a started state named like review for Review)."""

    def first(kind: str) -> str:
        return next((st['id'] for st in states if st['type'] == kind), '')

    working = first('started')
    review = next((st['id'] for st in states if st['type'] == 'started' and 'review' in st['name'].lower()), working)
    return {
        'backlog': first('backlog') or first('triage') or first('unstarted'),
        'ready': first('unstarted'),
        'working': working,
        'review': review,
        'done': first('completed'),
        'canceled': first('canceled'),
    }


def column_of(state: Json, states: dict[str, str], current: str) -> str:
    """The column for a Linear state; the card's own column when it maps to the same state (Review shares In
    Progress when the team has no review state)."""
    if states.get(current) == state['id']:
        return current
    for col, sid in states.items():
        if sid == state['id']:
            return col
    return {'triage': 'backlog', 'backlog': 'backlog', 'unstarted': 'ready', 'started': 'working',
            'completed': 'done', 'canceled': 'canceled'}.get(state['type'], 'backlog')  # fmt: skip


# --- the beat -------------------------------------------------------------------------------------------------------


def tick(now: float, busy: bool = False) -> None:
    """Push what waits, then pull when due. busy: a card is running (pull at PULL_S, else IDLE_S once quiet)."""
    if not key():
        return
    with _lock:
        s = _sync()
        settings = docket.settings()
        if now < float(s.get('wait_until') or 0):
            return
        try:
            if not settings['linear_team']:
                if now - float(s.get('teams_at') or 0) > TEAMS_S:
                    data = call(Q_VIEWER)
                    s['teams'] = [{'key': t['key'], 'name': t['name']} for t in data['teams']['nodes']]
                    s['teams_at'], s['state'], s['note'] = now, 'setup', ''
                return
            s = _setup(s, settings['linear_team'], docket.label(AGENT_ID), now)
            push(s, now)
            attach(now)
            quiet = now - float(s.get('changed') or 0) > QUIET_S and not busy
            if now - float(s.get('pulled') or 0) >= (IDLE_S if quiet else PULL_S):
                pull(s, now)
            s['state'], s['note'] = 'ok', ''
        except LinearError as e:
            s['state'], s['note'] = 'error', str(e)
            if e.wait:
                s['wait_until'] = now + e.wait
        finally:
            _save_sync(s)


def pull(s: Json, now: float) -> None:
    since = s.get('cursor') or _stamp(now - 30 * 86400)
    after: str | None = None
    newest = _epoch(s.get('cursor')) + OVERLAP_S
    while True:
        page = call(Q_ISSUES, {'team': s['team_key'], 'since': since, 'after': after})['issues']
        for issue in page['nodes']:
            if apply(issue, s, now):
                s['changed'] = now
            newest = max(newest, _epoch(issue['updatedAt']))
        if not page['pageInfo']['hasNextPage']:
            break
        after = page['pageInfo']['endCursor']
    s['cursor'] = _stamp(newest - OVERLAP_S)
    if now - float(s.get('resynced') or 0) >= RESYNC_S:
        linked = [c['linear_id'] for c in docket.cards(True) if c['linear_id'] and not c['archived']]
        for i in range(0, len(linked), PAGE):
            for issue in call(Q_BY_IDS, {'ids': linked[i : i + PAGE]})['issues']['nodes']:
                apply(issue, s, now)
        s['resynced'] = now
    comments(s, since)
    s['pulled'] = now


def comments(s: Json, since: str) -> None:
    """Comments on the issues of running cards: the owner's steer the run, anyone else's only show on the card."""
    running = {c['linear_id']: c for c in docket.cards() if c['linear_id'] and c['stage'] in docket.RUNNING}
    if not running:
        return
    seen = set(s.get('comments_seen') or [])
    for c in call(Q_COMMENTS, {'ids': list(running), 'since': since})['comments']['nodes']:
        if c['id'] in seen:
            continue
        seen.add(c['id'])
        card = running.get(c['issue']['id'])
        if card is None:
            continue
        owner = (c.get('user') or {}).get('id') == s.get('viewer')
        who = (c.get('user') or {}).get('name') or 'someone'
        docket.log(card, 'comment', 'linear', detail=f'{who}: {c["body"][:1500]}')
        for fn in _comment_listeners:
            fn(card, owner, who, c['body'])
    s['comments_seen'] = sorted(seen)[-500:]


def apply(issue: Json, s: Json, now: float) -> bool:
    """One issue from Linear onto its card -> whether anything changed."""
    in_scope = (issue.get('assignee') or {}).get('id') == s['viewer']
    card = docket.by_linear(issue['id']) or docket.get(issue['id'])
    if card is None:
        if not in_scope or issue.get('archivedAt') or issue['state']['type'] in ('completed', 'canceled'):
            return False
        card = docket.new_card(
            issue['title'],
            by='linear',
            column=column_of(issue['state'], s['columns'], ''),
            id=issue['id'],
            origin='linear',
            author=(issue.get('creator') or {}).get('name') or '',
            author_owner=(issue.get('creator') or {}).get('id') == s['viewer'],
        )
        _link(card, issue)
        docket.edit(card['id'], {'body': issue.get('description') or '', 'priority': issue['priority']}, 'linear')
        _take(docket.must(card['id']), issue, s, now)
        return True
    if card['archived']:
        return False
    if issue.get('archivedAt') or not in_scope:
        docket.log(
            card, 'sync', 'linear', detail='archived in Linear' if issue.get('archivedAt') else 'reassigned in Linear'
        )
        docket.archive(card['id'], 'linear')
        return True
    _link(card, issue)
    return _take(docket.must(card['id']), issue, s, now)


def _link(card: docket.Card, issue: Json) -> None:
    docket.update(card, linear_id=issue['id'], linear_key=issue['identifier'], linear_url=issue['url'],
                  linear_branch=issue.get('branchName') or '', linear_state=issue['state']['id'])  # fmt: skip


def _take(card: docket.Card, issue: Json, s: Json, now: float) -> bool:
    """Linear's values onto the card, field by field (the module's conflict rules)."""
    names = [lb['name'] for lb in issue['labels']['nodes']]
    theirs: Json = {
        'title': issue['title'],
        'body': issue.get('description') or '',
        'priority': issue['priority'],
        'column': column_of(issue['state'], s['columns'], card['column']),
        'position': float(issue['sortOrder']),
        'agent': s['label_name'].lower() in (n.lower() for n in names),
    }
    at = _epoch(issue['updatedAt'])
    pending = dict(card['pending'])
    pending.pop('create', None)  # Linear has it: a create whose answer was lost took
    changed = False
    for field, value in theirs.items():
        if field in pending:
            mine, when = pending[field][0], float(pending[field][1])
            if mine == value:
                del pending[field]  # our own change, echoed back
                continue
            if when > at:
                continue  # ours is newer: the push sends it
            del pending[field]
            docket.log(card, 'conflict', 'linear', str(mine)[:200], str(value)[:200], f'{field}: replaced by Linear')
        if card[field] == value:
            continue
        changed = True
        if field in CONTENT:
            docket.edit(card['id'], {field: value}, 'linear')
        elif field == 'column':
            if card['stage'] in docket.RUNNING and value in ('working', 'review', 'done'):
                docket.log(card, 'sync', 'linear', card['column'], value, 'moved in Linear; the run goes on')
            else:
                docket.move(card['id'], value, 'linear')
        elif field == 'agent':
            docket.assign(card['id'], value, 'linear')
        else:
            docket.update(docket.must(card['id']), position=value)
    fresh = docket.must(card['id'])
    docket.update(fresh, labels=names, pending=pending, linear_seen=issue['updatedAt'])
    return changed


# --- push -----------------------------------------------------------------------------------------------------------


@docket.on_change
def queue(card: docket.Card, why: str, by: str) -> None:
    """A change made here waits in the card's `pending` until Linear has it (never Linear's own, echoed)."""
    if by == 'linear' or not (card['linear_id'] or card['linear_wanted']) or not key():
        return
    now = time.time()
    fields = {
        'created': ('create',),
        'edited': CONTENT,
        'moved': ('column', 'position'),
        'reordered': ('position',),
        'assigned': ('agent',),
        'archived': ('column',),
    }.get(why, ())
    pending = dict(card['pending'])
    for f in fields:
        value = True if f == 'create' else 'canceled' if why == 'archived' else card[f]
        pending[f] = [value, now]
    docket.update(card, pending=pending)


def push(s: Json, now: float) -> None:
    for card in docket.cards(True):
        if not card['pending'] or float(card['sync']['next']) > now:
            continue
        try:
            if not card['linear_id']:
                _create(card, s)
            else:
                _update(card, s)
        except LinearError as e:
            if e.wait:
                raise
            _failed(card, e, now)
        else:
            if card['sync'] != docket.CARD['sync']:
                docket.update(docket.must(card['id']), sync=dict(docket.CARD['sync']))


def _failed(card: docket.Card, e: LinearError, now: float) -> None:
    card = docket.must(card['id'])
    sync = dict(card['sync'])
    if e.retry:
        sync['tries'] = int(sync['tries']) + 1
        sync['next'] = now + BACKOFF_S[min(sync['tries'], len(BACKOFF_S)) - 1]
        if sync['tries'] >= len(BACKOFF_S):
            sync.update(state='error', note=f'Linear: not synced ({e})'[:200])
        docket.update(card, sync=sync)
        return
    docket.log(card, 'sync', 'linear', detail=f'Linear refused it: {e}')
    docket.update(card, pending={}, sync={**sync, 'note': f'Linear refused the last change: {e}'[:200]})


def retry(card_id: str) -> docket.Card:
    card = docket.must(card_id)
    return docket.update(card, sync=dict(docket.CARD['sync']))


def _input(card: docket.Card, fields: list[str], s: Json) -> Json:
    out: Json = {}
    for f in fields:
        value = card['pending'][f][0]
        if f == 'title':
            out['title'] = value
        elif f == 'body':
            out['description'] = value
        elif f == 'priority':
            out['priority'] = value
        elif f == 'column' and s['columns'].get(value):
            out['stateId'] = s['columns'][value]
        elif f == 'position':
            out['sortOrder'] = value
        elif f == 'agent':
            out['addedLabelIds' if value else 'removedLabelIds'] = [s['label_id']]
    return out


def _create(card: docket.Card, s: Json) -> None:
    payload: Json = {
        'id': card['id'],
        'teamId': s['team_id'],
        'title': card['title'],
        'description': card['body'],
        'priority': card['priority'],
        'assigneeId': s['viewer'],
        'sortOrder': card['position'],
        'labelIds': [s['label_id']] if card['agent'] else [],
    }
    if s['columns'].get(card['column']):
        payload['stateId'] = s['columns'][card['column']]
    try:
        issue = call(M_CREATE, {'input': payload})['issueCreate']['issue']
    except LinearError as e:
        if e.retry:
            raise
        issue = call(Q_ISSUE, {'id': card['id']}).get('issue')  # an earlier try that made it, its answer lost
        if not issue:
            raise
    _link(card, issue)
    fresh = docket.must(card['id'])
    docket.update(fresh, pending={}, linear_wanted=False, linear_seen=issue['updatedAt'])
    docket.log(fresh, 'sync', 'docket', detail=f'made {issue["identifier"]} in Linear')


def _update(card: docket.Card, s: Json) -> None:
    fields = [f for f in card['pending'] if f in OUR_FIELDS]
    payload = _input(card, fields, s)
    if payload:
        issue = call(M_UPDATE, {'id': card['linear_id'], 'input': payload})['issueUpdate']['issue']
        _link(card, issue)
    fresh = docket.must(card['id'])
    left = {f: v for f, v in fresh['pending'].items() if f != 'create' and (f not in fields or v != card['pending'][f])}
    docket.update(fresh, pending=left, linear_seen=issue['updatedAt'] if payload else fresh['linear_seen'])


# --- what Linear shows of a run ---------------------------------------------------------------------------------------


def subtitle(card: docket.Card) -> str:
    """The attachment's one line: "Working · PR #12 · review: changes asked"."""
    parts = [STAGE_WORDS.get(card['stage'], 'On the Docket')]
    if card['pr']:
        parts.append('PR #' + card['pr'].rsplit('#', 1)[1])
    if card['verdict']:
        parts.append('review: ' + ('approved' if card['verdict'] == 'approve' else 'changes asked'))
    return ' · '.join(parts)


def attach(now: float) -> None:
    """The run shows on its issue as one attachment, rewritten when its line changes (no comment noise)."""
    hub = public_url('hub')
    for card in docket.cards():
        if not card['linear_id'] or not card['stage']:
            continue
        line = subtitle(card)
        if card['attached'] == line:
            continue
        url = f'{hub}/agents/{AGENT_ID}/docket/{card["id"]}' if hub else f'docket:{AGENT_ID}/{card["id"]}'
        try:
            call(M_ATTACH, {'input': {'issueId': card['linear_id'], 'url': url, 'title': f'Docket: {card["title"]}'[:200],
                                      'subtitle': line}})  # fmt: skip
        except LinearError as e:
            if e.wait:
                raise
            docket.log(card, 'sync', 'linear', detail=f'attachment not written: {e}')
        docket.update(docket.must(card['id']), attached=line)


def status_comment(card: docket.Card, kind: str) -> None:
    """One of the fixed status comments on the card's issue, when the owner has them on; never fails the run."""
    if not key() or not card['linear_id'] or not docket.settings()['linear_comments']:
        return
    body = COMMENTS[kind].format(agent=AGENT_ID, pr=card['pr_url'] or card['pr'])
    try:
        call(M_COMMENT, {'input': {'issueId': card['linear_id'], 'body': body}})
    except LinearError as e:
        docket.log(card, 'sync', 'linear', detail=f'comment not posted: {e}')
