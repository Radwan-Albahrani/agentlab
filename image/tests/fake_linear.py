"""An in-memory Linear behind linear.post: the GraphQL operations the sync sends, answered in Linear's shapes (from
its public schema, packages/sdk/src/schema.graphql): teams with workflow states (id name type color position), labels
and members (id name displayName url active); issues with state, assignee, creator, parent, labels, relations
(blocks | duplicate | related), estimate and dueDate; comments with parent, editedAt, archivedAt and reactions. Linear's
rules where the sync depends on them: a client-chosen id (issue, comment) is taken once, updatedAt moves on every
change, `updatedAt: {gt}` filters, pages of `first` with endCursor, archived rows only with includeArchived, a deleted
comment reads as archived, and a mention is the person's profile URL in the text."""

import itertools
import re
import time
import uuid

OWNER = {'id': 'user-owner', 'name': 'Owner', 'displayName': 'owner', 'url': 'https://linear.app/acme/profiles/owner'}
SAM = {'id': 'user-sam', 'name': 'Sam', 'displayName': 'sam', 'url': 'https://linear.app/acme/profiles/sam'}


def stamp(epoch):
    return time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(epoch))


def _user(u):
    return {'id': u['id'], 'name': u['name']} if u else None


class FakeLinear:
    def __init__(self, now):
        self.now = now
        self.calls = []
        self.fail = []  # queued (operation, status, errors, retry_after): the next calls of that operation fail
        self.team = {'id': 'team-eng', 'key': 'ENG', 'name': 'Engineering', 'issueEstimationType': 'fibonacci'}
        self.members = [{**OWNER, 'active': True}, {**SAM, 'active': True}]
        self.states = [
            {'id': 's-triage', 'name': 'Triage', 'type': 'triage', 'color': '#fc7840', 'position': 0},
            {'id': 's-backlog', 'name': 'Backlog', 'type': 'backlog', 'color': '#bec2c8', 'position': 1},
            {'id': 's-todo', 'name': 'Todo', 'type': 'unstarted', 'color': '#e2e2e2', 'position': 2},
            {'id': 's-progress', 'name': 'In Progress', 'type': 'started', 'color': '#f2c94c', 'position': 3},
            {'id': 's-review', 'name': 'In Review', 'type': 'started', 'color': '#0f783c', 'position': 4},
            {'id': 's-done', 'name': 'Done', 'type': 'completed', 'color': '#5e6ad2', 'position': 5},
            {'id': 's-canceled', 'name': 'Canceled', 'type': 'canceled', 'color': '#95a2b3', 'position': 6},
        ]
        self.labels = [{'id': 'l-bug', 'name': 'Bug', 'color': '#eb5757', 'team': None}]
        self.issues = {}
        self.comments = []
        self.relations = []  # {id, type, issue, related, archivedAt}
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
            'estimate': extra.pop('estimate', None),
            'dueDate': extra.pop('dueDate', None),
            'sortOrder': extra.pop('sortOrder', float(n)),
            'branchName': f'owner/eng-{n}-{re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")}',
            'updatedAt': stamp(self.now),
            'archivedAt': None,
            'state': self._state(state),
            'assignee': _user(assignee),
            'creator': _user(creator),
            'parent': {'id': extra.pop('parent')} if extra.get('parent') else None,
            'labels': {'nodes': [self._label(name) for name in labels]},
            'team': self.team['id'],
        }
        extra.pop('parent', None)
        return self.issues[issue_id]

    def change(self, issue_id, **fields):
        self.tick()
        issue = self.issues[issue_id]
        for k, v in fields.items():
            if k == 'state':
                issue['state'] = self._state(v)
            elif k == 'labels':
                issue['labels'] = {'nodes': [self._label(name) for name in v]}
            elif k in ('assignee', 'creator'):
                issue[k] = _user(v)
            elif k == 'parent':
                issue['parent'] = {'id': v} if v else None
            else:
                issue[k] = v
        issue['updatedAt'] = stamp(self.now)
        return issue

    def comment(self, issue_id, user, body, parent=None, cid=None):
        self.tick()
        c = {'id': cid or str(uuid.uuid4()), 'body': body, 'createdAt': stamp(self.now), 'updatedAt': stamp(self.now),
             'editedAt': None, 'archivedAt': None, 'user': _user(user), 'issue': {'id': issue_id},
             'parent': {'id': parent} if parent else None, 'reactions': []}  # fmt: skip
        self.comments.append(c)
        return c

    def touch(self, c):
        self.tick()
        c['updatedAt'] = stamp(self.now)

    def relate(self, issue, related, kind):
        self.tick()
        r = {'id': str(uuid.uuid4()), 'type': kind, 'issue': issue, 'related': related, 'archivedAt': None}
        self.relations.append(r)
        self.issues[issue]['updatedAt'] = stamp(self.now)
        return r

    def _state(self, state_id):
        st = next(s for s in self.states if s['id'] == state_id)
        return {'id': st['id'], 'type': st['type']}

    def _label(self, name):
        found = next((lb for lb in self.labels if lb['name'].lower() == name.lower()), None)
        if found is None:
            found = {'id': f'l-{name.lower()}', 'name': name, 'color': '#bec2c8', 'team': {'id': self.team['id']}}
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
        out = {k: v for k, v in issue.items() if k != 'team'}
        rels = [r for r in self.relations if r['issue'] == issue['id'] and not r['archivedAt']]
        out['relations'] = {'nodes': [{'id': r['id'], 'type': r['type'], 'relatedIssue': {'id': r['related']}}
                                      for r in rels]}  # fmt: skip
        return out

    def _op_viewer(self, v):
        return {'viewer': _user(OWNER), 'teams': {'nodes': [{k: self.team[k] for k in ('id', 'key', 'name')}]}}

    def _op_team(self, v):
        if v['key'] != self.team['key']:
            return {'teams': {'nodes': []}}
        labels = [{'id': lb['id'], 'name': lb['name'], 'color': lb['color']} for lb in self.labels if lb['team']]
        return {'teams': {'nodes': [{**self.team, 'states': {'nodes': self.states}, 'labels': {'nodes': labels},
                                     'members': {'nodes': self.members}}]}}  # fmt: skip

    def _op_labels(self, v):
        return {'issueLabels': {'nodes': [lb for lb in self.labels if lb['name'].lower() == v['name'].lower()]}}

    def _op_labelcreate(self, v):
        lb = {'id': f'l-{v["input"]["name"].lower()}', 'name': v['input']['name'], 'color': '#bec2c8',
              'team': {'id': v['input']['teamId']}}  # fmt: skip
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
        rows = [c for c in self.comments if c['updatedAt'] > v['since']
                and self.issues.get(c['issue']['id'], {}).get('team') == self.team['id']]  # fmt: skip
        start = int(v['after'] or 0)
        page = rows[start : start + 100]
        more = start + 100 < len(rows)
        return {'comments': {'nodes': page,
                             'pageInfo': {'hasNextPage': more, 'endCursor': str(start + 100) if more else None}}}  # fmt: skip

    def _fields(self, data):
        fields = {}
        for ours, theirs in (('title', 'title'), ('description', 'description'), ('priority', 'priority'),
                             ('sortOrder', 'sortOrder'), ('estimate', 'estimate'), ('dueDate', 'dueDate')):  # fmt: skip
            if ours in data:
                fields[theirs] = data[ours]
        if 'stateId' in data:
            fields['state'] = data['stateId']
        if 'assigneeId' in data:
            fields['assignee'] = next((m for m in self.members if m['id'] == data['assigneeId']), None)
        if 'parentId' in data:
            fields['parent'] = data['parentId']
        return fields

    def _op_issuecreate(self, v):
        data = v['input']
        if data.get('id') in self.issues:
            return ('Entity already exists', 'INVALID_INPUT')
        labels = [lb['name'] for lb in self.labels if lb['id'] in data.get('labelIds', [])]
        assignee = next((m for m in self.members if m['id'] == data.get('assigneeId')), None)
        issue = self.add(data['title'], state=data.get('stateId', 's-backlog'), assignee=assignee, labels=labels,
                         priority=data.get('priority', 0), id=data.get('id'), description=data.get('description', ''),
                         sortOrder=data.get('sortOrder', 0.0), estimate=data.get('estimate'),
                         dueDate=data.get('dueDate'), parent=data.get('parentId'))  # fmt: skip
        return {'issueCreate': {'success': True, 'issue': self._shown(issue)}}

    def _op_issueupdate(self, v):
        issue = self.issues.get(v['id'])
        if issue is None:
            return ('Entity not found', 'INVALID_INPUT')
        data = v['input']
        fields = self._fields(data)
        names = [lb['name'] for lb in issue['labels']['nodes']]
        if 'labelIds' in data:
            names = [lb['name'] for lb in self.labels if lb['id'] in data['labelIds']]
        for lid in data.get('addedLabelIds', []):
            names.append(next(lb['name'] for lb in self.labels if lb['id'] == lid))
        for lid in data.get('removedLabelIds', []):
            names = [n for n in names if next(lb['id'] for lb in self.labels if lb['name'] == n) != lid]
        if {'labelIds', 'addedLabelIds', 'removedLabelIds'} & data.keys():
            fields['labels'] = names
        return {'issueUpdate': {'success': True, 'issue': self._shown(self.change(v['id'], **fields))}}

    def _op_commentcreate(self, v):
        data = v['input']
        if any(c['id'] == data.get('id') for c in self.comments):
            return ('Entity already exists', 'INVALID_INPUT')
        c = self.comment(data['issueId'], OWNER, data['body'], data.get('parentId'), data.get('id'))
        return {'commentCreate': {'success': True, 'comment': {'id': c['id']}}}

    def _op_commentupdate(self, v):
        c = next((c for c in self.comments if c['id'] == v['id']), None)
        if c is None:
            return ('Entity not found', 'INVALID_INPUT')
        c['body'] = v['input']['body']
        c['editedAt'] = stamp(self.now)
        self.touch(c)
        return {'commentUpdate': {'success': True}}

    def _op_commentdelete(self, v):
        c = next((c for c in self.comments if c['id'] == v['id']), None)
        if c is None:
            return ('Entity not found', 'INVALID_INPUT')
        c['archivedAt'] = stamp(self.now)
        self.touch(c)
        return {'commentDelete': {'success': True}}

    def _op_reactioncreate(self, v):
        c = next(c for c in self.comments if c['id'] == v['input']['commentId'])
        r = {'id': str(uuid.uuid4()), 'emoji': v['input']['emoji'], 'user': _user(OWNER)}
        c['reactions'].append(r)
        self.touch(c)
        return {'reactionCreate': {'success': True, 'reaction': {'id': r['id']}}}

    def _op_reactiondelete(self, v):
        for c in self.comments:
            if any(r['id'] == v['id'] for r in c['reactions']):
                c['reactions'] = [r for r in c['reactions'] if r['id'] != v['id']]
                self.touch(c)
                return {'reactionDelete': {'success': True}}
        return ('Entity not found', 'INVALID_INPUT')

    def _op_relationcreate(self, v):
        data = v['input']
        if data['type'] not in ('blocks', 'duplicate', 'related', 'similar'):
            return ('Invalid relation type', 'INVALID_INPUT')
        r = self.relate(data['issueId'], data['relatedIssueId'], data['type'])
        return {'issueRelationCreate': {'success': True, 'issueRelation': {'id': r['id']}}}

    def _op_relationdelete(self, v):
        r = next((r for r in self.relations if r['id'] == v['id']), None)
        if r is None:
            return ('Entity not found', 'INVALID_INPUT')
        r['archivedAt'] = stamp(self.now)
        self.tick()
        self.issues[r['issue']]['updatedAt'] = stamp(self.now)
        return {'issueRelationDelete': {'success': True}}

    def _op_attachmentcreate(self, v):
        data = v['input']
        found = next((a for a in self.attachments if (a['issueId'], a['url']) == (data['issueId'], data['url'])), None)
        if found is None:  # one per issue and url: a second write updates it
            found = {'id': str(uuid.uuid4())}
            self.attachments.append(found)
        found.update(data)
        return {'attachmentCreate': {'success': True, 'attachment': {'id': found['id']}}}
