"""An in-memory Linear behind linear.post: the GraphQL operations the sync sends, answered in Linear's shapes
(teams with workflow states and labels, issues with their state, assignee, creator and labels, comments), with
Linear's rules where the sync depends on them: a client-chosen issue id is taken once, updatedAt moves on every
change, `updatedAt: {gt}` filters, pages of `first` with endCursor, archived issues only with includeArchived."""

import itertools
import re
import time
import uuid

OWNER = {'id': 'user-owner', 'name': 'Owner'}
SAM = {'id': 'user-sam', 'name': 'Sam'}


def stamp(epoch):
    return time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(epoch))


class FakeLinear:
    def __init__(self, now):
        self.now = now
        self.calls = []
        self.fail = []  # queued (operation, status, errors, retry_after): the next calls of that operation fail
        self.team = {'id': 'team-eng', 'key': 'ENG', 'name': 'Engineering'}
        self.states = [
            {'id': 's-triage', 'name': 'Triage', 'type': 'triage', 'position': 0},
            {'id': 's-backlog', 'name': 'Backlog', 'type': 'backlog', 'position': 1},
            {'id': 's-todo', 'name': 'Todo', 'type': 'unstarted', 'position': 2},
            {'id': 's-progress', 'name': 'In Progress', 'type': 'started', 'position': 3},
            {'id': 's-review', 'name': 'In Review', 'type': 'started', 'position': 4},
            {'id': 's-done', 'name': 'Done', 'type': 'completed', 'position': 5},
            {'id': 's-canceled', 'name': 'Canceled', 'type': 'canceled', 'position': 6},
        ]
        self.labels = [{'id': 'l-bug', 'name': 'Bug', 'team': None}]
        self.issues = {}
        self.comments = []
        self.attachments = []
        self.numbers = itertools.count(100)

    # --- the world, as people change it in Linear ---

    def tick(self, seconds=1):
        self.now += seconds

    def add(self, title, state='s-todo', assignee=OWNER, creator=OWNER, labels=(), priority=0, **extra):
        self.tick()
        issue_id = extra.pop('id', None) or str(uuid.uuid4())
        n = next(self.numbers)
        self.issues[issue_id] = {
            'id': issue_id,
            'identifier': f'ENG-{n}',
            'url': f'https://linear.app/acme/issue/ENG-{n}',
            'title': title,
            'description': extra.pop('description', ''),
            'priority': priority,
            'sortOrder': extra.pop('sortOrder', float(n)),
            'branchName': f'owner/eng-{n}-{re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")}',
            'updatedAt': stamp(self.now),
            'archivedAt': None,
            'state': self._state(state),
            'assignee': assignee,
            'creator': creator,
            'labels': {'nodes': [self._label(name) for name in labels]},
            'team': self.team['id'],
        }
        return self.issues[issue_id]

    def change(self, issue_id, **fields):
        self.tick()
        issue = self.issues[issue_id]
        for k, v in fields.items():
            if k == 'state':
                issue['state'] = self._state(v)
            elif k == 'labels':
                issue['labels'] = {'nodes': [self._label(name) for name in v]}
            else:
                issue[k] = v
        issue['updatedAt'] = stamp(self.now)
        return issue

    def comment(self, issue_id, user, body):
        self.tick()
        self.comments.append({'id': str(uuid.uuid4()), 'body': body, 'createdAt': stamp(self.now),
                              'updatedAt': stamp(self.now), 'user': user, 'issue': {'id': issue_id}})  # fmt: skip

    def _state(self, state_id):
        st = next(s for s in self.states if s['id'] == state_id)
        return {'id': st['id'], 'type': st['type']}

    def _label(self, name):
        found = next((lb for lb in self.labels if lb['name'].lower() == name.lower()), None)
        if found is None:
            found = {'id': f'l-{name.lower()}', 'name': name, 'team': {'id': self.team['id']}}
            self.labels.append(found)
        return {'id': found['id'], 'name': found['name']}

    # --- the wire ---

    def post(self, body):
        op = re.match(r'\s*(query|mutation)\s+(\w+)', body['query']).group(2)
        self.calls.append((op, body['variables']))
        if self.fail and self.fail[0][0] == op:
            _, status, errors, wait = self.fail.pop(0)
            return status, {'errors': errors} if errors else None, wait
        out = getattr(self, f'_op_{op.lower()}')(body['variables'])
        if isinstance(out, tuple):  # an error answer
            return 200, {'data': None, 'errors': [{'message': out[0], 'extensions': {'code': out[1]}}]}, None
        return 200, {'data': out}, None

    def ops(self):
        return [op for op, _ in self.calls]

    def _shown(self, issue):
        return {k: v for k, v in issue.items() if k != 'team'}

    def _op_viewer(self, v):
        return {'viewer': OWNER, 'teams': {'nodes': [self.team]}}

    def _op_team(self, v):
        if v['key'] != self.team['key']:
            return {'teams': {'nodes': []}}
        labels = [{'id': lb['id'], 'name': lb['name']} for lb in self.labels if lb['team']]
        return {'teams': {'nodes': [{**self.team, 'states': {'nodes': self.states}, 'labels': {'nodes': labels}}]}}

    def _op_labels(self, v):
        return {'issueLabels': {'nodes': [lb for lb in self.labels if lb['name'].lower() == v['name'].lower()]}}

    def _op_labelcreate(self, v):
        lb = {'id': f'l-{v["input"]["name"].lower()}', 'name': v['input']['name'], 'team': {'id': v['input']['teamId']}}
        self.labels.append(lb)
        return {'issueLabelCreate': {'success': True, 'issueLabel': {'id': lb['id'], 'name': lb['name']}}}

    def _op_issues(self, v):
        rows = sorted(
            (i for i in self.issues.values() if i['updatedAt'] > v['since']),
            key=lambda i: i['updatedAt'],
        )
        start = int(v['after'] or 0)
        page = rows[start : start + 50]
        more = start + 50 < len(rows)
        return {'issues': {'nodes': [self._shown(i) for i in page],
                           'pageInfo': {'hasNextPage': more, 'endCursor': str(start + 50) if more else None}}}  # fmt: skip

    def _op_issuesbyids(self, v):
        return {'issues': {'nodes': [self._shown(self.issues[i]) for i in v['ids'] if i in self.issues]}}

    def _op_issue(self, v):
        issue = self.issues.get(v['id'])
        return {'issue': self._shown(issue) if issue else None}

    def _op_comments(self, v):
        rows = [c for c in self.comments if c['issue']['id'] in v['ids'] and c['updatedAt'] > v['since']]
        return {'comments': {'nodes': rows}}

    def _op_issuecreate(self, v):
        data = v['input']
        if data.get('id') in self.issues:
            return ('Entity already exists', 'INVALID_INPUT')
        labels = [lb['name'] for lb in self.labels if lb['id'] in data.get('labelIds', [])]
        issue = self.add(data['title'], state=data.get('stateId', 's-backlog'), assignee=OWNER, labels=labels,
                         priority=data.get('priority', 0), id=data.get('id'), description=data.get('description', ''),
                         sortOrder=data.get('sortOrder', 0.0))  # fmt: skip
        return {'issueCreate': {'success': True, 'issue': self._shown(issue)}}

    def _op_issueupdate(self, v):
        issue = self.issues.get(v['id'])
        if issue is None:
            return ('Entity not found', 'INVALID_INPUT')
        data = v['input']
        fields = {}
        for ours, theirs in (('title', 'title'), ('description', 'description'), ('priority', 'priority'),
                             ('sortOrder', 'sortOrder')):  # fmt: skip
            if ours in data:
                fields[theirs] = data[ours]
        if 'stateId' in data:
            fields['state'] = data['stateId']
        names = [lb['name'] for lb in issue['labels']['nodes']]
        for lid in data.get('addedLabelIds', []):
            names.append(next(lb['name'] for lb in self.labels if lb['id'] == lid))
        for lid in data.get('removedLabelIds', []):
            names = [n for n in names if next(lb['id'] for lb in self.labels if lb['name'] == n) != lid]
        if 'addedLabelIds' in data or 'removedLabelIds' in data:
            fields['labels'] = names
        return {'issueUpdate': {'success': True, 'issue': self._shown(self.change(v['id'], **fields))}}

    def _op_commentcreate(self, v):
        self.comment(v['input']['issueId'], OWNER, v['input']['body'])
        return {'commentCreate': {'success': True}}

    def _op_attachmentcreate(self, v):
        data = v['input']
        found = next((a for a in self.attachments if (a['issueId'], a['url']) == (data['issueId'], data['url'])), None)
        if found is None:  # one per issue and url: a second write updates it
            found = {'id': str(uuid.uuid4())}
            self.attachments.append(found)
        found.update(data)
        return {'attachmentCreate': {'success': True, 'attachment': {'id': found['id']}}}
