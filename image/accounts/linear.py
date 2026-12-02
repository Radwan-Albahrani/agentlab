"""Docket <-> Linear, by polling (Linear delivers webhooks only to a public address, and agentlab has none): the only
code that calls Linear's API (scripts/archcheck.py).

Which issues: those in the owner's team (setting linear_team) assigned to the owner, made by the owner, or carrying
the agent's label (docket.label: the owner's choice, else the agent's id; the label says the agent works it, Linear's
delegate). Auth: the owner's personal API key (KEY, 0600, written by the hub's Docket settings and never read back),
so changes show as theirs.

Pull, every PULL_S (IDLE_S when nothing runs or changed lately): issues and comments updated since the cursor (the
last updatedAt seen, minus OVERLAP_S: applying one twice changes nothing), the team's states, labels and members each
TEAM_S, and a full re-read of every linked issue each RESYNC_S. Push: a person's or the pipeline's change puts the
field in the card's `pending` ({field: [value, at]}); the push sends only those fields and clears each one Linear
took. New cards and comments are created with their own id as Linear's, so a retried create never makes a second.

Statuses map to the team's workflow states: a status's own `linear` state when set, else the first state of its type
(a started status that is the review role prefers a started state named like review); a Linear state maps back to
the status that names it, else the first status of its type. Comments: the owner's go to Linear as theirs (people
@mentioned become Linear profile links, so Linear notifies them); a companion's or the agent's stay in Docket until
the owner shares one (docket COMMENT.local), except the pipeline's fixed status lines when linear_comments is on.

Conflicts, per field: content (title, body, priority, estimate, due, labels, assignee, parent, relations): Linear's
value wins unless ours is newer and not yet pushed; status <-> state and agent <-> label: whoever changed it last;
position <-> sortOrder: ours while a reorder waits. Errors: rate limited -> wait Linear's Retry-After; a network or
server error -> retry after 30 s, 2 min, 10 min, then the card says "Linear: not synced" (Retry on the card starts
over); any other refusal drops the field, logged on the card."""

import calendar
import json
import os
import re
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
SYNC = os.path.join(HOME, '.local', 'state', 'agent', 'linear-sync.json')  # cursor, team, states, labels, people
PULL_S, IDLE_S, QUIET_S = 30, 120, 600
RESYNC_S = 6 * 3600
TEAMS_S = 600  # how often the team list (the settings' picker) is re-read
TEAM_S = 600  # and the team's states, labels and members
OVERLAP_S = 120
BACKOFF_S = (30, 120, 600)
PAGE = 50
CONTENT = ('title', 'body', 'priority', 'estimate', 'due', 'labels', 'assignee', 'parent')
OUR_FIELDS = (*CONTENT, 'status', 'position', 'agent', 'relations')

ISSUE = (
    'id identifier url title description priority estimate dueDate sortOrder branchName updatedAt archivedAt'
    ' state { id type } assignee { id name } creator { id name } parent { id } labels { nodes { id name } }'
    ' relations { nodes { id type relatedIssue { id } } }'
)
COMMENT = (
    'id body createdAt updatedAt editedAt archivedAt user { id name } issue { id } parent { id }'
    ' reactions { id emoji user { id name } }'
)
Q_VIEWER = 'query Viewer { viewer { id name } teams(first: 100) { nodes { id key name } } }'
Q_TEAM = (
    'query Team($key: String!) { teams(filter: {key: {eq: $key}}) { nodes { id key name issueEstimationType'
    ' states { nodes { id name type color position } } labels(first: 250) { nodes { id name color } }'
    ' members(first: 250) { nodes { id name displayName url active } } } } }'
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
    'query Comments($team: String!, $since: DateTimeOrDuration!, $after: String) { comments(filter: {issue: {team:'
    ' {key: {eq: $team}}}, updatedAt: {gt: $since}}, first: 100, after: $after, includeArchived: true)'
    f' {{ nodes {{ {COMMENT} }} pageInfo {{ hasNextPage endCursor }} }} }}'
)
M_CREATE = f'mutation IssueCreate($input: IssueCreateInput!) {{ issueCreate(input: $input) {{ success issue {{ {ISSUE} }} }} }}'
M_UPDATE = (
    'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input)'
    f' {{ success issue {{ {ISSUE} }} }} }}'
)
M_COMMENT = (
    'mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }'
)
M_COMMENT_EDIT = (
    'mutation CommentUpdate($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input)'
    ' { success } }'
)
M_COMMENT_DELETE = 'mutation CommentDelete($id: String!) { commentDelete(id: $id) { success } }'
M_REACT = 'mutation ReactionCreate($input: ReactionCreateInput!) { reactionCreate(input: $input) { success reaction { id } } }'
M_UNREACT = 'mutation ReactionDelete($id: String!) { reactionDelete(id: $id) { success } }'
M_RELATE = (
    'mutation RelationCreate($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input)'
    ' { success issueRelation { id } } }'
)
M_UNRELATE = 'mutation RelationDelete($id: String!) { issueRelationDelete(id: $id) { success } }'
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
ESTIMATE_TYPES = {'notUsed': 'off', 'linear': 'linear', 'fibonacci': 'fibonacci', 'exponential': 'exponential',
                  'tShirt': 'tshirt'}  # fmt: skip

Post = Callable[[Json], tuple[int, Json | None, float | None]]  # body -> (HTTP status, JSON, Retry-After s)
_lock = threading.Lock()


class LinearError(Exception):
    """A refused or failed call: `retry` says whether trying again later can help; `wait`: Linear's Retry-After."""

    def __init__(self, message: str, retry: bool = False, wait: float | None = None) -> None:
        super().__init__(message)
        self.retry, self.wait = retry, wait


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
    """What the hub's Docket settings show: whether a key is saved (never the key), the sync's state, the teams and
    the team's workflow states (to map statuses onto)."""
    s, team = _sync(), docket.settings()['linear_team']
    if not key():
        state, note = 'off', ''
    elif not team:
        state, note = 'setup', 'Pick the Linear team Docket syncs with.'
    else:
        state, note = s.get('state') or 'setup', s.get('note') or ''
    return {'key': bool(key()), 'state': state, 'note': note, 'team': team, 'at': s.get('pulled') or 0,
            'teams': s.get('teams') or [], 'states': s.get('states') or [],
            'estimates': s.get('estimates') or ''}  # fmt: skip


def people() -> list[Json]:
    """The Linear team's members (not the owner): who can be assigned and @mentioned; [] without Linear."""
    s = _sync()
    if not key() or not s.get('team_id'):
        return []
    return [p for p in s.get('people') or [] if p['id'] != s.get('viewer')]


def team_labels() -> list[Json]:
    return [{'name': lb['name'], 'color': lb.get('color') or '#bec2c8'} for lb in _sync().get('labels') or []]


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
    """The viewer, the team (states, labels, members) and the agent's label, read once per (team, label) and the
    team again each TEAM_S, kept in the record."""
    if s.get('team_key') == team_key and s.get('label_name') == label and s.get('label_id'):
        if now - float(s.get('team_at') or 0) >= TEAM_S:
            _team(s, call(Q_TEAM, {'key': team_key})['teams']['nodes'][0], now)
        return s
    data = call(Q_VIEWER)
    s = {'teams': [{'key': t['key'], 'name': t['name']} for t in data['teams']['nodes']], 'teams_at': now,
         'viewer': data['viewer']['id']}  # fmt: skip
    teams = call(Q_TEAM, {'key': team_key})['teams']['nodes']
    if not teams:
        raise LinearError(f'No Linear team with the key {team_key}.')
    t = teams[0]
    _team(s, t, now)
    label_id = next((lb['id'] for lb in t['labels']['nodes'] if lb['name'].lower() == label.lower()), '')
    if not label_id:  # a workspace label of that name, else one made for the team
        found = call(Q_LABELS, {'name': label})['issueLabels']['nodes']
        usable = [lb for lb in found if not lb.get('team') or lb['team']['id'] == t['id']]
        if usable:
            label_id = usable[0]['id']
        else:
            made = call(M_LABEL, {'input': {'name': label, 'teamId': t['id']}})['issueLabelCreate']
            label_id = made['issueLabel']['id']
    s.update(team_key=team_key, label_name=label, label_id=label_id, cursor='', resynced=now)
    return s


def _team(s: Json, t: Json, now: float) -> None:
    s['team_id'], s['team_at'] = t['id'], now
    s['states'] = [{k: st[k] for k in ('id', 'name', 'type', 'color', 'position')}
                   for st in sorted(t['states']['nodes'], key=lambda st: st['position'])]  # fmt: skip
    s['labels'] = [{'id': lb['id'], 'name': lb['name'], 'color': lb.get('color') or ''} for lb in t['labels']['nodes']]
    s['people'] = [{'id': u['id'], 'name': u['name'], 'handle': u['displayName'], 'url': u['url']}
                   for u in t['members']['nodes'] if u.get('active', True)]  # fmt: skip
    s['estimates'] = ESTIMATE_TYPES.get(t.get('issueEstimationType') or '', '')


def state_for(status_id: str, states: list[Json]) -> str:
    """The Linear state a Docket status maps onto ('' when the team has none of its type)."""
    st = docket.status(status_id)
    if st is None:
        return ''
    ids = {x['id'] for x in states}
    if st['linear'] in ids:
        return str(st['linear'])
    kind = 'triage' if st['type'] == 'backlog' and not any(x['type'] == 'backlog' for x in states) else st['type']
    same = [x for x in states if x['type'] == kind]
    if st['role'] == 'review':
        named = [x for x in same if 'review' in x['name'].lower()]
        same = named or same
    elif st['role'] == 'working':
        same = [x for x in same if 'review' not in x['name'].lower()] or same
    return str(same[0]['id']) if same else ''


def status_for(state: Json, states: list[Json], current: str) -> str:
    """The Docket status for a Linear state; the card's own when it maps to the same state (Review shares In
    Progress when the team has no review state)."""
    if current and state_for(current, states) == state['id']:
        return current
    every = docket.statuses()
    named = next((st['id'] for st in every if st['linear'] == state['id']), None)
    if named:
        return str(named)
    mapped = next((st['id'] for st in every if state_for(st['id'], states) == state['id']), None)
    if mapped:
        return str(mapped)
    kind = 'backlog' if state['type'] in ('triage', 'duplicate') else state['type']
    kind = 'canceled' if state['type'] == 'duplicate' else kind
    of_kind = [st for st in every if st['type'] == kind]
    return str(next((st['id'] for st in of_kind if st['role']), of_kind[0]['id'] if of_kind else every[0]['id']))


def import_states() -> list[Json]:
    """The team's workflow, as the board's statuses: each Linear state becomes a status (a status already mapped to
    it, or named like it, is kept with its role); the roles stay on statuses of their type."""
    s = _sync()
    if not s.get('states'):
        raise docket.DocketError('Connect Linear and pick a team first.')
    old = docket.statuses()
    rows: list[Json] = []
    for st in s['states']:
        kind = 'backlog' if st['type'] == 'triage' else st['type']
        if kind not in docket.TYPES:
            continue
        mine = next((o for o in old if o['linear'] == st['id'] or o['name'].lower() == st['name'].lower()), None)
        rows.append({'id': mine['id'] if mine else re.sub(r'[^a-z0-9]+', '-', st['name'].lower()).strip('-'),
                     'name': st['name'], 'type': kind, 'color': st['color'] or '#bec2c8',
                     'position': float(st['position']), 'role': '', 'linear': st['id']})  # fmt: skip
    for role in docket.ROLES:
        was = next(o for o in old if o['role'] == role)
        kind = docket.ROLE_TYPE[role]
        pick = next((r for r in rows if r['id'] == was['id'] and r['type'] == kind and not r['role']), None)
        if pick is None:
            free = [r for r in rows if r['type'] == kind and not r['role']]
            want = [r for r in free if ('review' in r['name'].lower()) == (role == 'review')]
            pick = next(iter(want or free), None)
        if pick is None:  # the team has no free state of that type: keep Docket's own status for the role
            pick = {**was, 'linear': ''}
            rows.append(pick)
        pick['role'] = role
    return docket.set_statuses(rows, 'owner')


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
            push_comments(s, now)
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
    later: list[Json] = []  # issues whose parent or relations name issues not read yet: applied again at the end
    while True:
        page = call(Q_ISSUES, {'team': s['team_key'], 'since': since, 'after': after})['issues']
        for issue in page['nodes']:
            if apply(issue, s, now):
                s['changed'] = now
            later.append(issue)
            newest = max(newest, _epoch(issue['updatedAt']))
        if not page['pageInfo']['hasNextPage']:
            break
        after = page['pageInfo']['endCursor']
    for issue in later:
        if issue.get('parent') or issue['relations']['nodes']:
            card = docket.by_linear(issue['id'])
            if card and not card['archived']:
                _links(card, issue)
    s['cursor'] = _stamp(newest - OVERLAP_S)
    if now - float(s.get('resynced') or 0) >= RESYNC_S:
        linked = [c['linear_id'] for c in docket.cards(True) if c['linear_id'] and not c['archived']]
        for i in range(0, len(linked), PAGE):
            for issue in call(Q_BY_IDS, {'ids': linked[i : i + PAGE]})['issues']['nodes']:
                apply(issue, s, now)
        s['resynced'] = now
    pull_comments(s, since)
    s['pulled'] = now


def in_scope(issue: Json, s: Json) -> bool:
    """On the board: assigned to the owner, made by the owner, or the agent's (its label)."""
    names = {lb['name'].lower() for lb in issue['labels']['nodes']}
    return (
        (issue.get('assignee') or {}).get('id') == s['viewer']
        or (issue.get('creator') or {}).get('id') == s['viewer']
        or s['label_name'].lower() in names
    )


def apply(issue: Json, s: Json, now: float) -> bool:
    """One issue from Linear onto its card -> whether anything changed."""
    card = docket.by_linear(issue['id']) or docket.get(issue['id'])
    if card is None:
        if not in_scope(issue, s) or issue.get('archivedAt') or issue['state']['type'] in ('completed', 'canceled'):
            return False
        creator = issue.get('creator') or {}
        card = docket.new_card(
            issue['title'],
            by='linear',
            status=status_for(issue['state'], s['states'], ''),
            id=issue['id'],
            origin='linear',
            author=creator.get('name') or '',
            author_owner=creator.get('id') == s['viewer'],
        )
        _link(card, issue)
        _take(docket.must(card['id']), issue, s, now)
        return True
    if card['archived']:
        return False
    if issue.get('archivedAt') or not in_scope(issue, s):
        why = 'archived in Linear' if issue.get('archivedAt') else 'no longer yours in Linear'
        docket.log(card, 'sync', 'linear', detail=why)
        docket.archive(card['id'], 'linear')
        return True
    _link(card, issue)
    return _take(docket.must(card['id']), issue, s, now)


def _link(card: docket.Card, issue: Json) -> None:
    docket.update(card, linear_id=issue['id'], linear_key=issue['identifier'], linear_url=issue['url'],
                  linear_branch=issue.get('branchName') or '', linear_state=issue['state']['id'])  # fmt: skip


def _person(user: Json | None, s: Json) -> Json | None:
    if not user:
        return None
    return {'id': 'owner', 'name': ''} if user['id'] == s['viewer'] else {'id': user['id'], 'name': user['name']}


def _theirs(card: docket.Card, issue: Json, s: Json) -> Json:
    """Linear's values in the card's terms."""
    names = [lb['name'] for lb in issue['labels']['nodes']]
    agent_label = s['label_name'].lower()
    parent = (issue.get('parent') or {}).get('id')
    up = docket.by_linear(parent) if parent else None
    return {
        'title': issue['title'],
        'body': issue.get('description') or '',
        'priority': int(issue['priority']),
        'estimate': int(issue['estimate']) if issue.get('estimate') is not None else None,
        'due': issue.get('dueDate') or '',
        'labels': sorted((n for n in names if n.lower() != agent_label), key=str.lower),
        'assignee': _person(issue.get('assignee'), s),
        'parent': up['id'] if up else ('' if not parent else card['parent']),
        'status': status_for(issue['state'], s['states'], card['status']),
        'position': float(issue['sortOrder']),
        'agent': agent_label in (n.lower() for n in names),
    }


def _take(card: docket.Card, issue: Json, s: Json, now: float) -> bool:
    """Linear's values onto the card, field by field (the module's conflict rules)."""
    theirs = _theirs(card, issue, s)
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
            docket.log(
                card, 'conflict', 'linear', docket.said(mine), docket.said(value), f'{field}: replaced by Linear'
            )
        if card[field] == value:
            continue
        changed = True
        if field in CONTENT:
            try:
                docket.edit(card['id'], {field: value}, 'linear')
            except docket.DocketError as e:  # e.g. an estimate off the board's scale: kept as Linear has it
                docket.update(docket.must(card['id']), **{field: value})
                docket.log(card, 'sync', 'linear', detail=f'{field}: {e}')
        elif field == 'status':
            running = card['stage'] in docket.RUNNING
            if running and docket.role_of(value) in ('working', 'review', 'done'):
                docket.log(card, 'sync', 'linear', card['status'], value, 'moved in Linear; the run goes on')
            else:
                docket.move(card['id'], value, 'linear')
        elif field == 'agent':
            docket.assign(card['id'], value, 'linear', card['persona'])
        else:
            docket.update(docket.must(card['id']), position=value)
    fresh = docket.must(card['id'])
    docket.update(fresh, pending=pending, linear_seen=issue['updatedAt'])
    _links(docket.must(card['id']), issue)
    return changed


def _links(card: docket.Card, issue: Json) -> None:
    """Linear's relations from this issue onto the card, unless ours wait to be pushed; the parent once both are
    on the board."""
    parent = (issue.get('parent') or {}).get('id')
    up = docket.by_linear(parent) if parent else None
    if up and card['parent'] != up['id'] and 'parent' not in card['pending']:
        docket.edit(card['id'], {'parent': up['id']}, 'linear')
        card = docket.must(card['id'])
    seen = {
        r['id']: [r['type'], r['relatedIssue']['id']]
        for r in issue['relations']['nodes']
        if r['type'] in docket.RELATIONS
    }
    if 'relations' in card['pending']:
        docket.update(card, linear_relations=seen)
        return
    rows = [r for r in card['relations'] if not (docket.get(r['to']) or {}).get('linear_id')]  # Docket's own
    for rid, (kind, other) in seen.items():
        to = docket.by_linear(other)
        if to:
            rows.append({'id': rid, 'type': kind, 'to': to['id']})
    if sorted((r['type'], r['to']) for r in rows) != sorted((r['type'], r['to']) for r in card['relations']):
        docket.log(card, 'related', 'linear', detail='relations from Linear')
    docket.update(card, relations=rows, linear_relations=seen)


# --- comments -------------------------------------------------------------------------------------------------------


def pull_comments(s: Json, since: str) -> None:
    """Comments on the board's issues, both ways: new ones, edits, deletions (archived) and reactions."""
    after: str | None = None
    while True:
        page = call(Q_COMMENTS, {'team': s['team_key'], 'since': since, 'after': after})['comments']
        for c in page['nodes']:
            card = docket.by_linear((c.get('issue') or {}).get('id') or '')
            if card is not None and not card['archived']:
                _take_comment(card, c, s)
        if not page['pageInfo']['hasNextPage']:
            break
        after = page['pageInfo']['endCursor']


def _take_comment(card: docket.Card, c: Json, s: Json) -> None:
    """One Linear comment onto Docket (a new one reaches the companions like one written here: mentions.py)."""
    mine = docket.comment_by_linear(c['id']) or docket.comment_get(c['id'])
    if c.get('archivedAt'):
        if mine and not mine['deleted'] and mine['pending'] != 'create':
            docket.comment_delete(mine['id'], 'linear')
        return
    body = _from_linear(c['body'], s)
    if mine is None:
        user = c.get('user') or {}
        owner = user.get('id') == s['viewer']
        author = {'kind': 'owner', 'id': 'owner', 'name': ''} if owner else (
            {'kind': 'person', 'id': user.get('id') or 'someone', 'name': user.get('name') or 'Someone'})  # fmt: skip
        parent = (c.get('parent') or {}).get('id')
        up = (docket.comment_by_linear(parent) or docket.comment_get(parent)) if parent else None
        mine = docket.comment(card['id'], body, author, by='linear', parent=up['id'] if up else '',
                              id=c['id'], linear_id=c['id'], created=_epoch(c['createdAt']))  # fmt: skip
        _take_reactions(mine, c, s)
        return
    if not mine['linear_id']:
        docket.comment_update(mine, linear_id=c['id'])
    if not mine['pending'] and mine['body'] != body and not mine['deleted']:
        docket.comment_edit(mine['id'], body, 'linear')
    _take_reactions(docket.comment_get(mine['id']) or mine, c, s)


def _take_reactions(mine: Json, c: Json, s: Json) -> None:
    want: dict[str, list[Json]] = {}
    for r in c.get('reactions') or []:
        user = r.get('user') or {}
        who = 'owner' if user.get('id') == s['viewer'] else user.get('id') or 'someone'
        if who == 'owner' and mine['reacts']:
            continue
        want.setdefault(r['emoji'], []).append({'id': who, 'name': user.get('name') or '', 'linear': r['id']})
    if mine['reacts']:  # the owner's own wait to be pushed: as Docket has them
        for emoji, who in mine['reactions'].items():
            want.setdefault(emoji, []).extend(p for p in who if p['id'] == 'owner')
    want = {e: who for e, who in want.items() if who}
    if want != mine['reactions']:
        docket.comment_update(mine, reactions=want)


def _from_linear(body: str, s: Json) -> str:
    """Linear's profile links of mentioned people as @handles."""
    for p in s.get('people') or []:
        handle = docket.owner_handle() if p['id'] == s.get('viewer') else p['handle']
        body = body.replace(p['url'], f'@{handle}')
    return body


def _to_linear(body: str, s: Json) -> str:
    """@handles of the team's people as their Linear profile links (so Linear notifies them)."""
    by_handle = {p['handle'].lower(): p['url'] for p in s.get('people') or []}

    def link(m: re.Match[str]) -> str:
        return by_handle.get(m.group(1).lower(), m.group(0))

    return docket.MENTION.sub(link, body)


@docket.on_comment
def queue_comment(c: Json, why: str, by: str) -> None:
    """A comment change made here waits to be pushed: the owner's words, and the pipeline's status lines; never
    Linear's own, echoed, nor what stays in Docket."""
    if by == 'linear' or not key():
        return
    card = docket.get(c['card'])
    if card is None or not (card['linear_id'] or card['linear_wanted']):
        return
    if why == 'reacted':
        if not c['local']:
            docket.comment_update(c, reacts=True)
        return
    if c['local'] or c['author']['kind'] == 'person':
        return
    if why == 'created':
        docket.comment_update(c, pending='create')
    elif why == 'edited' and c['pending'] != 'create':
        docket.comment_update(c, pending='update')
    elif why == 'deleted':
        docket.comment_update(c, pending='delete' if c['linear_id'] else '')


def share(comment_id: str) -> Json:
    """The owner's OK to post a companion's or the agent's comment on Linear (as the owner, naming who wrote it)."""
    c = docket.comment_get(comment_id)
    if c is None or c['deleted']:
        raise docket.DocketError('No such comment.')
    card = docket.must(c['card'])
    if not card['linear_id']:
        raise docket.DocketError('This issue is not in Linear.')
    if not c['local']:
        raise docket.DocketError('It is already in Linear.')
    return docket.comment_update(c, local=False, pending='create')


def push_comments(s: Json, now: float) -> None:
    for c in docket.all_comments():
        if not c['pending'] and not c.get('reacts'):
            continue
        card = docket.get(c['card'])
        if card is None or not card['linear_id']:
            continue
        try:
            _push_comment(c, card, s)
        except LinearError as e:
            if e.retry:
                raise
            docket.comment_update(c, pending='', reacts=False, gone=[], sync_note=f'Linear refused it: {e}'[:200])


def _push_comment(c: Json, card: docket.Card, s: Json) -> None:
    if c['pending'] == 'create':
        parent = docket.comment_get(c['parent']) if c['parent'] else None
        if parent and not parent['linear_id']:
            return  # its thread goes first
        body = _to_linear(c['body'], s)
        if c['author']['kind'] in ('persona', 'agent') and c['run'] != 'status':
            body = f'**{c["author"]["name"]}** (a Docket companion of {AGENT_ID}):\n\n{body}'
        payload: Json = {'id': c['id'], 'issueId': card['linear_id'], 'body': body}
        if parent:
            payload['parentId'] = parent['linear_id']
        try:
            call(M_COMMENT, {'input': payload})
        except LinearError as e:
            if e.retry or 'exists' not in str(e).lower():
                raise
        docket.comment_update(c, linear_id=c['id'], pending='', sync_note='')
    elif c['pending'] == 'update' and c['linear_id']:
        call(M_COMMENT_EDIT, {'id': c['linear_id'], 'input': {'body': _to_linear(c['body'], s)}})
        docket.comment_update(c, pending='')
    elif c['pending'] == 'delete' and c['linear_id']:
        call(M_COMMENT_DELETE, {'id': c['linear_id']})
        docket.comment_update(c, pending='')
    fresh = docket.comment_get(c['id']) or c
    if not fresh['reacts'] or not fresh['linear_id']:
        return
    for emoji, who in fresh['reactions'].items():  # the owner's new ones, then the ones they took back
        if any(p['id'] == 'owner' and not p['linear'] for p in who):
            made = call(M_REACT, {'input': {'commentId': fresh['linear_id'], 'emoji': emoji}})
            docket.react(fresh['id'], emoji, {'id': 'owner'}, 'linear', on=True,
                         linear=made['reactionCreate']['reaction']['id'])  # fmt: skip
    for linear_id in fresh['gone']:
        call(M_UNREACT, {'id': linear_id})
    docket.comment_update(docket.comment_get(c['id']) or c, reacts=False, gone=[])


# --- push -----------------------------------------------------------------------------------------------------------


@docket.on_change
def queue(card: docket.Card, why: str, by: str) -> None:
    """A change made here waits in the card's `pending` until Linear has it (never Linear's own, echoed)."""
    if by == 'linear' or not (card['linear_id'] or card['linear_wanted']) or not key():
        return
    now = time.time()
    if why.startswith('edited:'):  # docket.edit names the fields it changed
        fields: tuple[str, ...] = tuple(f for f in why[7:].split(',') if f in CONTENT)
    else:
        fields = {
            'created': ('create',),
            'moved': ('status', 'position'),
            'reordered': ('position',),
            'assigned': ('agent',),
            'archived': ('status',),
            'related': ('relations',),
        }.get(why, ())
    pending = dict(card['pending'])
    for f in fields:
        value = True if f == 'create' else docket.role_status('canceled') if why == 'archived' else card[f]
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
            fresh = docket.must(card['id'])
            if fresh['sync'] != docket.CARD['sync']:
                docket.update(fresh, sync=dict(docket.CARD['sync']))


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


def _label_ids(names: list[str], agent: bool, s: Json) -> list[str]:
    """The Linear label ids of these names (a label the team lacks is made for it) and the agent's label."""
    known = {lb['name'].lower(): lb['id'] for lb in s.get('labels') or []}
    out = []
    for name in names:
        if name.lower() not in known:  # a workspace label of that name, else one made for the team
            found = call(Q_LABELS, {'name': name})['issueLabels']['nodes']
            usable = [lb for lb in found if not lb.get('team') or lb['team']['id'] == s['team_id']]
            made = usable[0] if usable else (
                call(M_LABEL, {'input': {'name': name, 'teamId': s['team_id']}})['issueLabelCreate']['issueLabel'])  # fmt: skip
            s.setdefault('labels', []).append({'id': made['id'], 'name': made['name'], 'color': ''})
            known[name.lower()] = made['id']
        out.append(known[name.lower()])
    return [*out, s['label_id']] if agent else out


def _input(card: docket.Card, fields: list[str], s: Json) -> Json:
    out: Json = {}
    for f in fields:
        value = card['pending'][f][0]
        if f in ('title', 'priority', 'estimate'):
            out[f] = value
        elif f == 'body':
            out['description'] = value
        elif f == 'due':
            out['dueDate'] = value or None
        elif f == 'status' and state_for(value, s['states']):
            out['stateId'] = state_for(value, s['states'])
        elif f == 'position':
            out['sortOrder'] = value
        elif f == 'assignee':
            out['assigneeId'] = None if not value else s['viewer'] if value['id'] == 'owner' else value['id']
        elif f == 'parent':
            up = docket.get(value) if value else None
            if not value or (up and up['linear_id']):
                out['parentId'] = up['linear_id'] if up else None
        elif f in ('labels', 'agent') and 'labelIds' not in out:
            out['labelIds'] = _label_ids(card['labels'], card['agent'], s)
    return out


def _create(card: docket.Card, s: Json) -> None:
    payload: Json = {
        'id': card['id'],
        'teamId': s['team_id'],
        'title': card['title'],
        'description': card['body'],
        'priority': card['priority'],
        'sortOrder': card['position'],
        'labelIds': _label_ids(card['labels'], card['agent'], s),
    }
    who = card['assignee']
    payload['assigneeId'] = None if not who else s['viewer'] if who['id'] == 'owner' else who['id']
    if card['estimate'] is not None:
        payload['estimate'] = card['estimate']
    if card['due']:
        payload['dueDate'] = card['due']
    up = docket.get(card['parent']) if card['parent'] else None
    if up and up['linear_id']:
        payload['parentId'] = up['linear_id']
    if state_for(card['status'], s['states']):
        payload['stateId'] = state_for(card['status'], s['states'])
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
    left = {'relations': [fresh['relations'], time.time()]} if fresh['relations'] else {}  # sent once it exists
    docket.update(fresh, pending=left, linear_wanted=False, linear_seen=issue['updatedAt'])
    docket.log(fresh, 'sync', 'docket', detail=f'made {issue["identifier"]} in Linear')
    for child in docket.cards(True):  # sub-issues made before it: their parent can be set now
        if child['parent'] == card['id'] and child['linear_id']:
            docket.update(child, pending={**child['pending'], 'parent': [card['id'], time.time()]})


def _update(card: docket.Card, s: Json) -> None:
    fields = [f for f in card['pending'] if f in OUR_FIELDS and f != 'relations']
    payload = _input(card, fields, s)
    issue = None
    if payload:
        issue = call(M_UPDATE, {'id': card['linear_id'], 'input': payload})['issueUpdate']['issue']
        _link(card, issue)
    if 'relations' in card['pending']:
        _push_relations(docket.must(card['id']))
    fresh = docket.must(card['id'])
    sent = [*fields, 'relations']
    left = {f: v for f, v in fresh['pending'].items()
            if f != 'create' and (f not in sent or v != card['pending'].get(f))}  # fmt: skip
    docket.update(fresh, pending=left, linear_seen=issue['updatedAt'] if issue else fresh['linear_seen'])


def _push_relations(card: docket.Card) -> None:
    """Make Linear's relations from this issue match the card's: create the missing, delete the ones Docket
    removed (only between issues both on the board)."""
    have = dict(card['linear_relations'])
    want = []
    for r in card['relations']:
        to = docket.get(r['to'])
        if to and to['linear_id']:
            want.append((r['type'], to['linear_id']))
    for kind, other in want:
        if [kind, other] not in have.values():
            made = call(M_RELATE, {'input': {'issueId': card['linear_id'], 'relatedIssueId': other, 'type': kind}})
            have[made['issueRelationCreate']['issueRelation']['id']] = [kind, other]
    for rid, (kind, other) in list(have.items()):
        if (kind, other) not in want and docket.by_linear(other):
            call(M_UNRELATE, {'id': rid})
            del have[rid]
    rows = [{'id': rid, 'type': kind, 'to': docket.by_linear(other)['id']}  # type: ignore[index]
            for rid, (kind, other) in have.items() if docket.by_linear(other)]  # fmt: skip
    docket.update(card, linear_relations=have, relations=rows)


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
    """One of the pipeline's fixed status lines, as the agent's comment on the issue: in Docket always, on Linear
    too when the owner has them on (pushed with the other comments)."""
    body = COMMENTS[kind].format(agent=AGENT_ID, pr=card['pr_url'] or card['pr'])
    to_linear = bool(key() and docket.settings()['linear_comments'])
    docket.comment(card['id'], body, {'kind': 'agent', 'id': AGENT_ID, 'name': AGENT_ID}, by='pipeline',
                   local=not to_linear, run='status')  # fmt: skip
