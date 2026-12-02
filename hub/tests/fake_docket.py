"""A fake of the agent's Docket routes (image/accounts/docketapi.py) in memory, for the hub's tests and its throwaway
instance: fake_agent.py hands it every /api/docket* path. One agent (admin) has a seeded board: issues in every
status and pipeline state, Linear-linked and local, an epic with sub-issues, relations, comment threads, companions and
unread notices; every other agent's board is empty. Each op changes the board as the real one does (with the real
validation messages), so clicks in the e2e really change things. A companion @mentioned in a comment answers in its
thread SETTLE_S later, on the next read (the real one answers from a T3 chat). The op `reset` (fake only) puts the
seeded board back, so each e2e test starts from the same issues."""

import re
import threading
import time
import uuid
from typing import Any

Json = dict[str, Any]

SEEDED = 'admin'
# the agent's summary carries its Docket's counts (fake_agent.summary): on in the throwaway instance; the unit tests
# turn it on where they test it, so the golden screens stay as they were taken
IN_SUMMARY = False
SETTLE_S = 2.0  # a companion answers, and a pending Linear sync lands, this long after (tests set 0)
UNDO_S = 6.0  # a merge OK can be taken back this long

TYPES = ('backlog', 'unstarted', 'started', 'completed', 'canceled')
ROLES = ('backlog', 'ready', 'working', 'review', 'done', 'canceled')
ROLE_TYPE = {'backlog': 'backlog', 'ready': 'unstarted', 'working': 'started', 'review': 'started',
             'done': 'completed', 'canceled': 'canceled'}  # fmt: skip
ROLE_MEANS = {
    'backlog': 'Ideas and later work',
    'ready': 'Clear enough to start: the agent picks up here',
    'working': 'Planned and being built',
    'review': 'A pull request under review',
    'done': 'Merged, or closed',
    'canceled': "Won't be done",
}
ROLE_WORD = {'backlog': 'files later work', 'ready': 'picks up', 'working': 'works', 'review': 'has PRs reviewed',
             'done': 'puts done work', 'canceled': 'puts canceled work'}  # fmt: skip
DEFAULT_STATUSES: list[Json] = [
    {'id': 'backlog', 'name': 'Backlog', 'type': 'backlog', 'color': '#bec2c8', 'position': 0.0, 'role': 'backlog'},
    {'id': 'ready', 'name': 'Ready', 'type': 'unstarted', 'color': '#e2e2e2', 'position': 0.0, 'role': 'ready'},
    {'id': 'working', 'name': 'Working', 'type': 'started', 'color': '#f2c94c', 'position': 0.0, 'role': 'working'},
    {'id': 'review', 'name': 'Review', 'type': 'started', 'color': '#0f783c', 'position': 1.0, 'role': 'review'},
    {'id': 'done', 'name': 'Done', 'type': 'completed', 'color': '#5e6ad2', 'position': 0.0, 'role': 'done'},
    {'id': 'canceled', 'name': 'Canceled', 'type': 'canceled', 'color': '#95a2b3', 'position': 0.0,
     'role': 'canceled'},
]  # fmt: skip
ESTIMATES = {
    'off': (),
    'linear': (1, 2, 3, 4, 5),
    'fibonacci': (1, 2, 3, 5, 8),
    'exponential': (1, 2, 4, 8, 16),
    'tshirt': (1, 2, 3, 5, 8),
}
RELATIONS = ('blocks', 'related', 'duplicate')
REACTIONS = ('👍', '👎', '❤️', '🎉', '😄', '😕', '👀', '🚀')
READ_TOOLS = ('search_issues', 'get_issue', 'board_info')
TOOLS = (*READ_TOOLS, 'create_issue', 'update_issue', 'move_issue', 'comment', 'react', 'link_issues',
         'create_sub_issue', 'start_work')  # fmt: skip
LEGACY_TOOLS = {'status': 'move_issue', 'priority': 'update_issue', 'labels': 'update_issue',
                'estimate': 'update_issue', 'subissues': 'create_sub_issue', 'relations': 'link_issues'}  # fmt: skip
TOOL_TEXT = {  # docketmcp.TOOLS' titles and descriptions, shortened
    'search_issues': ('Search issues', 'Find issues by text, status, label or assignee.'),
    'get_issue': ('Read an issue', 'One issue: its fields, description, sub-issues, relations and comments.'),
    'board_info': ('Board info', "The board's statuses, labels, priorities, estimate scale and companions."),
    'create_issue': ('Create an issue', 'A new issue (in Backlog unless a status that is not done is given).'),
    'update_issue': ("Change an issue's fields", 'Title, description, priority, labels, assignee, estimate, due, '
                     'parent, project.'),
    'move_issue': ('Move an issue', 'To another status. Not while the agent works on it.'),
    'comment': ('Comment', 'A comment on an issue, signed with its name; it stays on Docket.'),
    'react': ('React', 'Toggle its reaction on a comment.'),
    'link_issues': ('Link issues', 'Blocks, blocked by, related, or duplicate.'),
    'create_sub_issue': ('Create a sub-issue', 'A new issue under another.'),
    'start_work': ('Start work', "Assign it to the agent and put it in Ready; pickup is the owner's setting."),
}  # fmt: skip
CONNECTORS = [
    {'name': 'linear', 'what': 'Issues, projects, comments'},
    {'name': 'sentry', 'what': 'Errors, issues, releases'},
]
MODELS = ('default', 'fast')
HANDLE = re.compile(r'^[a-z][a-z0-9_-]{1,29}$')
MENTION = re.compile(r'(?<![\w@/.])@([A-Za-z][\w.-]{0,40})')
HEX = re.compile(r'^#[0-9a-fA-F]{6}$')
DATE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
RUNNING = (
    'queued',
    'planning',
    'plan_ok',
    'working',
    'pr_open',
    'reviewing',
    'fixing',
    'merge_ok',
    'merging',
    'blocked',
)
ROLE_OF_STAGE = {
    'queued': 'working',
    'planning': 'working',
    'plan_ok': 'working',
    'working': 'working',
    'pr_open': 'review',
    'reviewing': 'review',
    'fixing': 'review',
    'merge_ok': 'review',
    'merging': 'review',
    'merged': 'done',
}
SETTING_DEFAULTS: Json = {
    'pickup': 'auto',
    'pickup_all': False,
    'wip': 1,
    'plans': 'risky',
    'merge': 'ask',
    'rounds': 3,
    'linear_team': '',
    'linear_label': '',
    'linear_comments': True,
    'prefix': '',
    'estimates': 'fibonacci',
    'owner_handle': '',
    'statuses': [],
    'labels': [],
    'views': [],
    'mcp_tools': list(TOOLS),
}
CHOICES = {
    'pickup': ('auto', 'ask', 'off'),
    'plans': ('always', 'risky', 'never'),
    'merge': ('ask', 'low_risk', 'never'),
    'estimates': tuple(ESTIMATES),
}
EDITABLE = ('title', 'body', 'priority', 'project', 'labels', 'assignee', 'estimate', 'due', 'parent', 'persona')
FIELDS = ('priority', 'labels', 'assignee', 'estimate', 'due', 'parent', 'project')
SHOWN = (
    'id', 'number', 'title', 'body', 'status', 'position', 'priority', 'labels', 'project', 'assignee', 'agent',
    'persona', 'estimate', 'due', 'parent', 'author', 'author_owner', 'origin', 'stage', 'ask', 'note', 'risk',
    'reasons', 'plan', 'thread', 'branch', 'pr', 'pr_url', 'verdict', 'rounds', 'ci', 'live', 'linear_key',
    'linear_url', 'created', 'updated', 'entered',
)  # fmt: skip

# the Linear workspace the seeded board syncs with
TEAMS = [{'key': 'ENG', 'name': 'Engineering'}, {'key': 'OPS', 'name': 'Operations'}]
LINEAR_STATES: list[Json] = [
    {'id': 'st-backlog', 'name': 'Backlog', 'type': 'backlog', 'color': '#bec2c8', 'position': 0.0},
    {'id': 'st-todo', 'name': 'Todo', 'type': 'unstarted', 'color': '#e2e2e2', 'position': 1.0},
    {'id': 'st-progress', 'name': 'In Progress', 'type': 'started', 'color': '#f2c94c', 'position': 2.0},
    {'id': 'st-review', 'name': 'In Review', 'type': 'started', 'color': '#0f783c', 'position': 3.0},
    {'id': 'st-done', 'name': 'Done', 'type': 'completed', 'color': '#5e6ad2', 'position': 4.0},
    {'id': 'st-canceled', 'name': 'Canceled', 'type': 'canceled', 'color': '#95a2b3', 'position': 5.0},
    {'id': 'st-duplicate', 'name': 'Duplicate', 'type': 'canceled', 'color': '#95a2b3', 'position': 6.0},
]
TEAM_LABELS = [
    {'name': 'Bug', 'color': '#eb5757'},
    {'name': 'Feature', 'color': '#bb87fc'},
    {'name': 'Improvement', 'color': '#4ea7fc'},
]
SAM = {'id': 'user-sam', 'name': 'Sam Lee', 'handle': 'sam', 'url': 'https://linear.app/example/profiles/sam'}
MAYA = {'id': 'user-maya', 'name': 'Maya Chen', 'handle': 'maya', 'url': 'https://linear.app/example/profiles/maya'}
CANNED = {  # what a companion answers, by handle ('' : the agent itself)
    'qa': 'Here is how I would test it:\n\n- [ ] the happy path, end to end\n- [ ] an empty and a huge input\n'
    '- [ ] two at once (the race the flaky tests usually hide)\n\nI would add the race as a sub-issue if you want.',
    'designer': 'A first take: keep it in the existing list style, one row each, the state as a coloured dot on the '
    'left and the action on the right. On a phone the action moves into the row menu.',
    'release': 'It can ship in the next release: nothing depends on it and it is behind no flag. I would keep the '
    'priority as it is.',
    '': 'I read the issue and the thread. It is clear enough to start: assign it to me when you want it done.',
}

_lock = threading.RLock()


class RefusedError(ValueError):
    """What the board refuses, said to the owner."""


def day(now: float, days: int) -> str:
    return time.strftime('%Y-%m-%d', time.localtime(now + days * 86400))


def handles_in(body: str) -> list[str]:
    out: list[str] = []
    for m in MENTION.finditer(body):
        h = m.group(1).lower().rstrip('.')
        if h not in out:
            out.append(h)
    return out


def entry(at: float, kind: str, by: str, frm: str = '', to: str = '', detail: str = '') -> Json:
    return {'at': at, 'kind': kind, 'by': by, 'from': frm, 'to': to, 'detail': detail}


def blank_card() -> Json:
    """Every field of a card (the shown ones, then the fake's own) and its default."""
    return {
        'id': '', 'number': 0, 'title': '', 'body': '', 'status': 'backlog', 'position': 0.0, 'priority': 0,
        'labels': [], 'project': '', 'assignee': None, 'agent': False, 'persona': '', 'estimate': None, 'due': '',
        'parent': '', 'author': '', 'author_owner': True, 'origin': 'hub', 'stage': '', 'ask': None, 'note': '',
        'risk': '', 'reasons': [], 'plan': [], 'thread': '', 'branch': '', 'pr': '', 'pr_url': '', 'verdict': '',
        'rounds': 0, 'ci': '', 'live': 0.0, 'linear_key': '', 'linear_url': '', 'created': 0.0, 'updated': 0.0,
        'entered': 0.0,
        'relations': [],  # [{id, type, to}]
        'archived': False,
        'sync': 'ok',  # ok | pending | error
        'sync_note': '',
        'sync_at': 0.0,  # a pending sync lands then (0: never on its own)
    }  # fmt: skip


def blank_comment() -> Json:
    return {'id': '', 'card': '', 'parent': '', 'body': '', 'author': {'kind': 'owner', 'id': 'owner', 'name': ''},
            'created': 0.0, 'edited': 0.0, 'deleted': False, 'reactions': {}, 'mentions': [], 'local': False,
            'run': '', 'linear_id': '', 'pending': '', 'pending_at': 0.0, 'sync_note': ''}  # fmt: skip


def linked(key: str) -> Json:
    return {'linear_key': key, 'linear_url': f'https://linear.app/example/issue/{key.lower()}'}


def ask(kind: str, text: str, yes: str, no: str, at: float) -> Json:
    return {'kind': kind, 'text': text, 'at': at, 'yes': yes, 'no': no, 'merge_at': 0.0}


def person(p: Json) -> Json:
    return {'id': p['id'], 'name': p['name']}


def seed_cards(agent: str, now: float) -> list[Json]:
    """v1's twelve cards (same ids, statuses, stages and asks) and an epic with three sub-issues and an issue the
    sign-in work blocks: every status holds some, every pipeline state is drawn."""
    me = {'id': 'owner', 'name': ''}
    plan = [
        {'text': 'Read the login handler and its tests', 'done': True},
        {'text': 'Add a rate limit per account', 'done': False},
        {'text': 'Cover it with a test', 'done': False},
    ]

    def issue(n: int, title: str, status: str, ago: float, **fields: Any) -> Json:
        c = blank_card()
        c.update(id=f'c{n}', number=n, title=title, status=status, position=float(n), project='app', assignee=me,
                 created=now - ago - 3600, updated=now - ago, entered=now - ago)  # fmt: skip
        c.update(fields)
        return c

    invites = (
        'Let a team admin invite people with a link instead of one email at a time.\n\n'
        '## Scope\n\n- a link per team, revocable\n- links expire\n- pending invites are listed on the team page\n\n'
        'Out of scope: SSO-provisioned teams.'
    )
    return [
        issue(1, 'Dark mode for the settings page', 'backlog', 9 * 86400, priority=4, labels=['Improvement', 'ux'],
              estimate=3, body='The settings page ignores the dark theme.\n\n- cards\n- inputs'),
        issue(2, 'Try a smaller base image for the agent', 'backlog', 4 * 86400, project='', assignee=None),
        issue(3, 'Split the agent page into tabs once it holds more than five sections', 'backlog', 2 * 86400,
              priority=3, labels=['Feature', 'ui'], origin='agent', author=agent, author_owner=False, assignee=None),
        issue(4, 'Retry failed webhook deliveries with backoff', 'ready', 3 * 3600, priority=2,
              labels=['Bug', 'backend'], agent=True, estimate=3, **linked('ENG-128'),
              body='Deliveries that get a 5xx are dropped. Retry them 5 times, backing off from 30 s to an hour.'),
        issue(5, 'Export a month of invoices as CSV', 'ready', 5 * 3600, priority=1, labels=['Feature', 'billing'],
              agent=True, author='Sam Lee', author_owner=False, origin='linear', assignee=person(SAM), estimate=5,
              due=day(now, -2), ask=ask('start', 'Start ENG-131 from Sam Lee? It runs on the text as it is now.',
                                        'Start', 'Not now', now - 60), **linked('ENG-131')),
        issue(6, 'Write the release notes for 0.4', 'ready', 86400, priority=3, labels=['docs'], estimate=1,
              due=day(now, 5), sync='pending', **linked('ENG-133')),
        issue(7, 'Rate-limit sign-in attempts', 'working', 25 * 60, priority=1, labels=['backend', 'security'],
              agent=True, estimate=3, stage='plan_ok', risk='high', reasons=['touches auth'], plan=plan,
              thread='thread-c7', live=now - 120, relations=[{'id': 'rel-1', 'type': 'blocks', 'to': 'c17'}],
              ask=ask('plan', 'Plan: read the login handler, add a per-account rate limit (5 a minute) in the auth '
                      'middleware, cover it with a test. Risky: it touches auth.', 'Approve', 'Decline', now - 120),
              **linked('ENG-121')),
        issue(8, 'Paginate the audit log', 'working', 40 * 60, priority=2, labels=['Improvement', 'backend'],
              agent=True, estimate=5, stage='working', risk='normal', thread='thread-c8',
              plan=[{'text': 'Add a cursor to the audit query', 'done': True}, {'text': 'Page in the UI', 'done': False}],
              branch='eng-119-paginate-the-audit-log', live=now - 90, **linked('ENG-119')),
        issue(9, 'Fix the flaky upload test', 'review', 3 * 3600, priority=2, labels=['Bug', 'tests'], agent=True,
              estimate=2, stage='merge_ok', risk='low', thread='thread-c9', branch='eng-117-flaky-upload',
              pr='example/app#41', pr_url='https://github.com/example/app/pull/41', verdict='approve', ci='passing',
              rounds=1, live=now - 600, relations=[{'id': 'rel-2', 'type': 'related', 'to': 'c11'}],
              ask=ask('merge', 'Merge example/app#41? Review approved, CI passing, low risk.', 'Merge', 'Not now',
                      now - 60), **linked('ENG-117')),
        issue(10, 'Cache the pricing table', 'review', 5 * 3600, priority=3, labels=['Improvement'], agent=True,
              estimate=2, stage='reviewing', pr='example/app#39', pr_url='https://github.com/example/app/pull/39',
              ci='running', live=now - 300, thread='thread-c10', note='Waiting on a review from Omar'),
        issue(11, 'Move the cron jobs to the new scheduler', 'review', 2 * 86400, priority=2, labels=['infra'],
              agent=True, estimate=8, stage='failed', pr='example/app#36', verdict='changes', ci='failing', rounds=3,
              pr_url='https://github.com/example/app/pull/36', live=now - 2 * 86400,
              note='Stopped after 3 fix rounds: the review still asks for changes.', sync='error',
              sync_note='Linear: not synced (502 from Linear, tried 3 times)', **linked('ENG-104')),
        issue(12, 'Add a health check to the hub', 'done', 86400, priority=3, labels=['Feature'], agent=True,
              estimate=1, stage='merged', pr='example/app#33', pr_url='https://github.com/example/app/pull/33',
              verdict='approve', ci='passing', **linked('ENG-99')),
        issue(13, 'Team invites by link', 'backlog', 6 * 86400, priority=2, labels=['Feature'], estimate=8,
              body=invites, **linked('ENG-112')),
        issue(14, 'Make invite links expire after 7 days', 'done', 3 * 86400, priority=2, estimate=2, parent='c13',
              assignee=person(SAM), author='Sam Lee', author_owner=False, origin='linear', **linked('ENG-113')),
        issue(15, 'Invite email template', 'backlog', 5 * 86400, priority=3, labels=['ux'], estimate=3,
              parent='c13', assignee=person(MAYA), **linked('ENG-114')),
        issue(16, 'Show pending invites on the team page', 'ready', 4 * 86400, priority=3, estimate=2, parent='c13',
              body='A list under the members: who was invited, by whom, when it expires, and Revoke.'),
        issue(17, 'Lock an account after repeated failed sign-ins', 'backlog', 86400, priority=2,
              labels=['security'], estimate=3, assignee=person(MAYA)),
    ]  # fmt: skip


class Board:
    def __init__(self, agent: str) -> None:
        self.agent = agent
        self.cards: dict[str, Json] = {}
        self.comments: dict[str, Json] = {}
        self.logs: dict[str, list[Json]] = {}
        self.notices: list[Json] = []
        self.runs: list[Json] = []
        self.personas: list[Json] = []
        self.settings: Json = {}
        self.key = False
        self.number = 0
        self.linear_number = 140
        self.reset()

    def reset(self, seeded: bool | None = None) -> None:
        """The board as it starts: seeded for SEEDED (or when asked), else empty."""
        now = time.time()
        self.cards, self.comments, self.logs, self.notices, self.runs, self.personas = {}, {}, {}, [], [], []
        self.settings = {**SETTING_DEFAULTS, 'statuses': [dict(s, linear='') for s in DEFAULT_STATUSES]}
        self.key, self.number = False, 0
        if seeded if seeded is not None else self.agent == SEEDED:
            self.seed(now)

    def seed(self, now: float) -> None:
        self.key = True
        self.settings.update(
            linear_team='ENG',
            labels=[{'name': 'ux', 'color': '#f2994a'}, {'name': 'backend', 'color': '#26b5ce'},
                    {'name': 'security', 'color': '#f7c8c1'}, {'name': 'docs', 'color': '#95a2b3'}],
            views=[{'id': 'v-bugs', 'name': 'Bugs', 'filters': {'labels': ['Bug']}, 'layout': 'list'}],
        )  # fmt: skip
        self.cards = {c['id']: c for c in seed_cards(self.agent, now)}
        self.number = len(self.cards)
        for c in self.cards.values():
            by = 'owner' if c['author_owner'] else c['author']
            self.logs[c['id']] = [entry(c['created'], 'created', by, to='backlog', detail=c['title'])]
            if c['status'] != 'backlog':
                self.logs[c['id']].append(entry(c['entered'], 'moved', 'owner', 'backlog', c['status']))
            if c['stage']:
                self.logs[c['id']].append(entry(c['live'] or now, 'stage', 'pipeline', 'queued', c['stage']))
        self.logs['c7'].append(entry(now - 120, 'asked', 'pipeline', detail='plan: the plan touches auth'))
        self.logs['c7'].append(entry(now - 3000, 'related', 'owner', 'blocks', 'c17'))
        self.logs['c11'].append(entry(now - 3600, 'sync', 'linear', detail='Linear: not synced (502)'))
        self.personas = [
            {'id': 'p-qa', 'name': 'QA', 'handle': 'qa', 'role': 'Tests and edge cases', 'model': 'fast',
             'tools': [*READ_TOOLS, 'update_issue', 'create_sub_issue'], 'connectors': ['sentry'], 'container': '',
             'color': '#4ea7fc', 'created': now - 20 * 86400,
             'prompt': 'You look for what breaks: edge cases, races, missing tests. Answer with a short checklist of '
                       'what to test, and file a sub-issue for anything that needs its own work.'},
            {'id': 'p-designer', 'name': 'Designer', 'handle': 'designer', 'role': 'Interface and copy',
             'model': 'default', 'tools': [*READ_TOOLS, 'update_issue', 'comment'], 'connectors': [],
             'container': '', 'color': '#bb87fc', 'created': now - 20 * 86400,
             'prompt': 'You care about how it looks and reads: layout, states, copy, phones. Propose the smallest '
                       'change that fits the existing UI, and label issues ux when they are about the interface.'},
            {'id': 'p-release', 'name': 'Release', 'handle': 'release', 'role': 'Release manager',
             'model': 'default', 'tools': [*READ_TOOLS, 'update_issue', 'move_issue'], 'connectors': [],
             'container': 'release', 'color': '#f2994a', 'created': now - 10 * 86400,
             'prompt': 'You decide what ships when. Say whether an issue belongs in the next release, what it '
                       'depends on, and set its priority and status when the owner asks.'},
        ]  # fmt: skip
        sam = {'kind': 'person', **person(SAM)}
        maya = {'kind': 'person', **person(MAYA)}
        agent = {'kind': 'agent', 'id': self.agent, 'name': self.agent}
        qa = {'kind': 'persona', 'id': 'p-qa', 'name': 'QA'}
        plan = ('**Plan** (waits for your OK)\n\n- [x] Read the login handler and its tests\n'
                '- [ ] Add a rate limit per account (5 a minute) in the auth middleware\n- [ ] Cover it with a test\n\n'
                'Risky: it touches auth.')  # fmt: skip
        for cid, mid, parent, author, body, ago, extra in (
            ('c7', 'm1', '', sam, 'Keep the limit per account, not per IP: the office shares one address.', 600,
             {'reactions': {'👍': [{'id': 'owner', 'name': ''}]}}),
            ('c7', 'm2', 'm1', None, 'Agreed: per account, 5 a minute.', 540, {}),
            ('c7', 'm3', '', agent, plan, 120, {'run': 'status', 'reactions': {'👀': [person(SAM)]}}),
            ('c9', 'm4', '', None, '@qa what else could make this flaky besides the shared temp dir?', 2400, {}),
            ('c9', 'm5', 'm4', qa, CANNED['qa'], 900, {'local': True, 'run': 'run-1'}),
            ('c13', 'm6', '', maya, f'@{self.owner_handle()} should invites from outside the workspace need an '
             'admin OK? Product says yes for now.', 1800, {}),
            ('c1', 'm7', '', None, 'Check the inputs in Safari too: they keep the light background.', 86400, {}),
        ):  # fmt: skip
            c = {**blank_comment(), 'id': mid, 'card': cid, 'parent': parent, 'body': body,
                 'author': author or {'kind': 'owner', 'id': 'owner', 'name': ''}, 'created': now - ago,
                 'mentions': handles_in(body), **extra}  # fmt: skip
            if self.cards[cid]['linear_key'] and not c['local']:
                c['linear_id'] = f'lin-{mid}'
            self.comments[mid] = c
            self.logs[cid].append(entry(now - ago, 'commented', author['name'] if author else 'owner',
                                        detail=f'{author["name"] if author else "owner"}: {body[:200]}'))  # fmt: skip
        self.logs['c9'].append(entry(now - 2400, 'asked_companion', 'owner', detail='QA'))
        self.runs = [{'id': 'run-1', 'card': 'c9', 'comment': 'm4', 'root': 'm4', 'persona': 'p-qa',
                      'thread': 'thread-qa-1', 'state': 'done', 'asked': now - 2400, 'started': now - 2390,
                      'ended': now - 900, 'note': '', 'reply': 'm5'}]  # fmt: skip
        self.notices = [
            {'id': 1, 'card': 'c13', 'at': now - 1800, 'kind': 'mention', 'comment': 'm6', 'who': MAYA['name'],
             'read': False},
            {'id': 2, 'card': 'c9', 'at': now - 900, 'kind': 'reply', 'comment': 'm5', 'who': 'QA', 'read': False},
        ]  # fmt: skip

    # --- the board's words

    def owner_handle(self) -> str:
        own = str(self.settings['owner_handle'])
        if own:
            return own
        name = 'sara' if self.agent == 'lab' else re.sub(r'[^a-z0-9_-]', '', self.agent.lower())  # fake_agent's owners
        return name if HANDLE.match(name or '') else 'owner'

    def prefix(self) -> str:
        return str(self.settings['prefix'] or (re.sub(r'[^A-Za-z0-9]', '', self.agent).upper()[:3] or 'DK'))

    def identifier(self, c: Json) -> str:
        return str(c['linear_key'] or f'{self.prefix()}-{c["number"]}')

    def team(self) -> str:
        return str(self.settings['linear_team']) if self.key else ''

    def statuses(self) -> list[Json]:
        return sorted(self.settings['statuses'], key=lambda s: (TYPES.index(s['type']), s['position'], s['name']))

    def status(self, status_id: str) -> Json | None:
        return next((s for s in self.statuses() if s['id'] == status_id), None)

    def role_status(self, role: str) -> str:
        return str(next(s['id'] for s in self.statuses() if s['role'] == role))

    def role_of(self, status_id: str) -> str:
        return str((self.status(status_id) or {}).get('role') or '')

    def type_of(self, status_id: str) -> str:
        return str((self.status(status_id) or {}).get('type') or 'backlog')

    def status_name(self, status_id: str) -> str:
        return str((self.status(status_id) or {}).get('name') or status_id)

    def persona(self, ref: str) -> Json | None:
        ref = ref.lower()
        return next((p for p in self.personas if p['id'] == ref or p['handle'] == ref), None)

    def who_is(self, ref: str) -> Json | None:
        """A companion by handle or id: a persona, or the agent itself (its id, or 'agent')."""
        if ref in (self.agent.lower(), 'agent'):
            return {'id': 'agent', 'name': self.agent, 'handle': self.agent.lower()}
        return self.persona(ref)

    def people(self) -> list[Json]:
        me = {'id': 'owner', 'name': self.owner_handle(), 'handle': self.owner_handle(), 'me': True}
        return [me, *({**p, 'me': False} for p in ((SAM, MAYA) if self.team() else ()))]

    def labels(self) -> list[Json]:
        out: dict[str, Json] = {}
        for lb in [*self.settings['labels'], *(TEAM_LABELS if self.team() else [])]:
            out.setdefault(lb['name'].lower(), lb)
        for c in self.cards.values():
            for name in c['labels']:
                out.setdefault(name.lower(), {'name': name, 'color': '#bec2c8'})
        return sorted(out.values(), key=lambda lb: lb['name'].lower())

    def linear(self) -> Json:
        team = self.settings['linear_team']
        if not self.key:
            state, note = 'off', ''
        elif not team:
            state, note = 'setup', 'Pick the Linear team Docket syncs with.'
        else:
            state, note = 'ok', ''
        on = bool(self.key and team)
        return {'key': self.key, 'state': state, 'note': note, 'team': team, 'at': time.time() - 40 if on else 0,
                'teams': TEAMS if self.key else [], 'states': LINEAR_STATES if on else [],
                'estimates': 'fibonacci' if on else ''}  # fmt: skip

    # --- reads

    def live(self) -> list[Json]:
        return [c for c in self.cards.values() if not c['archived']]

    def relations_of(self, c: Json, every: list[Json]) -> list[Json]:
        out = [{'id': r['id'], 'type': r['type'], 'card': r['to']} for r in c['relations']]
        for other in every:
            for r in other['relations']:
                if r['to'] == c['id']:
                    kind = {'blocks': 'blocked_by', 'duplicate': 'duplicated_by'}.get(r['type'], r['type'])
                    out.append({'id': r['id'], 'type': kind, 'card': other['id']})
        return out

    def shown(self, c: Json) -> Json:
        out = {k: c[k] for k in SHOWN}
        out['ask'] = dict(c['ask']) if c['ask'] else None
        out['identifier'] = self.identifier(c)
        out['waits_on'] = waits_on(c)
        out['synced'] = c['sync']
        out['sync_note'] = c['sync_note']
        return out

    def shown_comment(self, c: Json) -> Json:
        keys = ('id', 'parent', 'body', 'author', 'created', 'edited', 'deleted', 'mentions', 'local', 'run')
        out = {k: c[k] for k in keys}
        out['reactions'] = [{'emoji': e, 'people': [{'id': p['id'], 'name': p['name']} for p in who]}
                            for e, who in c['reactions'].items()]  # fmt: skip
        out['synced'] = 'local' if c['local'] else ('pending' if c['pending'] else ('linear' if c['linear_id'] else ''))
        out['sync_note'] = c['sync_note']
        return out

    def summary_of(self, run: Json) -> Json:
        p = self.who_is(run['persona']) or {'name': run['persona'], 'handle': run['persona']}
        return {'id': run['id'], 'persona': run['persona'], 'name': p['name'], 'handle': p['handle'],
                'state': run['state'], 'asked': run['asked'], 'ended': run['ended'], 'note': run['note'],
                'thread': run['thread'], 'comment': run['comment'], 'root': run['root']}  # fmt: skip

    def view(self) -> Json:
        self.settle()
        every = self.live()
        counts: dict[str, int] = {}
        for m in self.comments.values():
            if not m['deleted']:
                counts[m['card']] = counts.get(m['card'], 0) + 1
        statuses = self.statuses()
        done_types = {st['id'] for st in statuses if st['type'] in ('completed', 'canceled')}
        shown = []
        for c in sorted(every, key=lambda c: (c['status'], c['position'])):
            kids = [k for k in every if k['parent'] == c['id']]
            blocked = any(r['type'] == 'blocked_by' and self.cards.get(r['card'], {}).get('status') not in done_types
                          for r in self.relations_of(c, every))  # fmt: skip
            shown.append({**self.shown(c), 'children': [sum(k['status'] in done_types for k in kids), len(kids)],
                          'comments': counts.get(c['id'], 0), 'blocked': blocked})  # fmt: skip
        unread = [n for n in sorted(self.notices, key=lambda n: (-n['at'], -n['id'])) if not n['read']]
        s = self.settings
        return {
            'agent': self.agent,
            'settings': {
                **s,
                'linear_label': s['linear_label'] or self.agent,
                'prefix': self.prefix(),
                'owner_handle': self.owner_handle(),
            },
            'linear': self.linear(),
            'statuses': [
                {
                    **st,
                    'means': ROLE_MEANS.get(st['role'], ''),
                    'count': sum(c['status'] == st['id'] for c in every),
                    'limit': s['wip'] if st['role'] == 'working' else None,
                }
                for st in statuses
            ],
            'cards': shown,
            'labels': self.labels(),
            'people': self.people(),
            'personas': self.companions(),
            'estimates': list(ESTIMATES[s['estimates']]),
            'notices': {'unread': len(unread), 'items': [dict(n) for n in unread[:30]]},
            'paused_until': None,
            'projects': ['agentlab', 'app', 'site'] if self.agent == SEEDED else [],
            'tools': list(TOOLS),
            'reactions': list(REACTIONS),
        }

    def companions(self) -> list[Json]:
        """docketapi.companions: each with the chat apps its bot is on ([]: only T3 chats on the agent)."""
        return [{**p, 'apps': ['slack', 'telegram'] if p['container'] else []} for p in self.personas]

    def mcp(self) -> Json:
        """docketapi.mcp: the tool catalogue, the agent's connectors, the agent's own chats' set and each companion's."""
        return {
            'tools': [
                {'name': n, 'title': TOOL_TEXT[n][0], 'description': TOOL_TEXT[n][1], 'writes': n not in READ_TOOLS}
                for n in TOOLS
            ],
            'connectors': [dict(c) for c in CONNECTORS],
            'default': list(self.settings['mcp_tools']),
            'companions': self.companions(),
        }

    def companion_tools(self, b: Json) -> str:
        """docketapi._companion_tools."""
        who, tools = need(b, 'companion'), b.get('tools')
        if who == 'agent':
            if 'connectors' in b:
                raise RefusedError("The agent's own chats have all its connectors.")
            if not isinstance(tools, list) or any(t not in TOOLS for t in tools):
                raise RefusedError('Unknown tool.')
            self.settings['mcp_tools'] = [t for t in TOOLS if t in tools]
            return "Saved the tools of the agent's own chats."
        p = self.persona(who)
        if p is None:
            raise RefusedError('No such companion.')
        kept = self.save_persona({'id': p['id'], **{k: b[k] for k in ('tools', 'connectors') if k in b}})
        return f'Saved the tools of @{kept["handle"]}.'

    def find(self, ref: str) -> Json | None:
        ref = ref.strip()
        return self.cards.get(ref) or next(
            (c for c in self.cards.values() if self.identifier(c).lower() == ref.lower()), None
        )

    def card(self, ref: str) -> Json:
        self.settle()
        found = self.find(ref)
        if found is None or found['archived']:
            return {'card': None}
        every = list(self.cards.values())
        mine = sorted((m for m in self.comments.values() if m['card'] == found['id']), key=lambda m: m['created'])
        return {
            'card': self.shown(found),
            'comments': [
                self.shown_comment(m)
                for m in mine
                if not m['deleted'] or any(r['parent'] == m['id'] and not r['deleted'] for r in mine)
            ],
            'log': sorted(self.logs.get(found['id'], []), key=lambda e: -e['at']),
            'runs': [
                self.summary_of(r) for r in sorted(self.runs, key=lambda r: r['asked']) if r['card'] == found['id']
            ],
            'relations': self.relations_of(found, every),
            'children': [
                k['id']
                for k in sorted(every, key=lambda k: k['number'])
                if k['parent'] == found['id'] and not k['archived']
            ],
        }

    def counts(self) -> Json:
        with _lock:
            self.settle()
            live = [c for c in self.live() if self.type_of(c['status']) != 'canceled']
            role = {c['id']: self.role_of(c['status']) for c in live}
            unread = [n for n in self.notices if not n['read']]
            return {
                'ready': sum(role[c['id']] == 'ready' for c in live),
                'working': sum(role[c['id']] == 'working' for c in live),
                'review': sum(role[c['id']] == 'review' for c in live),
                'waits_on_you': sum(waits_on(c) == 'you' for c in live),
                'mentions': len(unread),
                'mention_at': float(max((n['at'] for n in unread), default=0)),
            }

    # --- what happens on its own (the agent's beat, run when the board is read)

    def settle(self) -> None:
        """A merge OK whose Undo window ran out merges, a companion asked SETTLE_S ago answers, and what waited on
        Linear that long lands."""
        now = time.time()
        for c in self.cards.values():
            a = c['ask']
            if a and a['kind'] == 'merge' and 0 < a['merge_at'] <= now:
                c['ask'] = None
                self.stage(c, 'merged', 'pipeline')
                c['note'] = ''
            if c['sync'] == 'pending' and 0 < c['sync_at'] <= now:
                c['sync'], c['sync_at'] = 'ok', 0.0
                self.log(c, 'sync', 'linear', detail='synced')
        for m in self.comments.values():
            if m['pending'] and m['pending_at'] + SETTLE_S <= now:
                m['linear_id'] = m['linear_id'] or f'lin-{m["id"]}'
                m['pending'] = ''
        for run in self.runs:
            if run['state'] == 'running' and run['started'] + SETTLE_S <= now:
                self.finish(run, now)

    def finish(self, run: Json, now: float) -> None:
        p = self.who_is(run['persona']) or {'id': 'agent', 'name': self.agent, 'handle': self.agent.lower()}
        author = ({'kind': 'agent', 'id': self.agent, 'name': self.agent} if p['id'] == 'agent' else
                  {'kind': 'persona', 'id': p['id'], 'name': p['name']})  # fmt: skip
        body = CANNED.get('' if p['id'] == 'agent' else p['handle'], CANNED[''])
        reply = self.add_comment(run['card'], body, author, p['name'], parent=run['root'], local=True, run=run['id'])
        self.notices.append({'id': len(self.notices) + 1, 'card': run['card'], 'at': now, 'kind': 'reply',
                             'comment': reply['id'], 'who': p['name'], 'read': False})  # fmt: skip
        run.update(state='done', ended=now, reply=reply['id'])

    # --- changes

    def must(self, card_id: str) -> Json:
        c = self.cards.get(card_id)
        if c is None:
            raise RefusedError('No such issue.')
        return c

    def log(self, c: Json, kind: str, by: str = 'owner', frm: str = '', to: str = '', detail: str = '') -> None:
        self.logs.setdefault(c['id'], []).append(entry(time.time(), kind, by, frm, to, detail[:2000]))
        c['updated'] = time.time()

    def position_before(self, status_id: str, before: str | None, skip: str = '') -> float:
        peers = sorted(
            (c for c in self.live() if c['status'] == status_id and c['id'] != skip),
            key=lambda c: (c['position'], c['created']),
        )
        ids = [c['id'] for c in peers]
        if before is None or before not in ids:
            return (peers[-1]['position'] + 1.0) if peers else 1.0
        i = ids.index(before)
        hi = peers[i]['position']
        lo = peers[i - 1]['position'] if i else hi - 2.0
        if hi - lo < 1e-6:
            for n, c in enumerate(peers, 1):
                c['position'] = float(n)
            return self.position_before(status_id, before, skip)
        return float((lo + hi) / 2)

    def stage(self, c: Json, stage: str, by: str, detail: str = '') -> None:
        old = c['stage']
        c['stage'], c['live'] = stage, time.time()
        if stage in ('stopped', 'failed', 'merged', '') and c['ask'] and c['ask']['kind'] != 'start':
            c['ask'] = None
        self.log(c, 'stage', by, old, stage, detail)
        role = ROLE_OF_STAGE.get(stage)
        target = self.role_status(role) if role else ''
        if target and c['status'] != target:
            self.log(c, 'moved', by, c['status'], target)
            c['position'] = self.position_before(target, None, skip=c['id'])
            c['status'], c['entered'] = target, time.time()

    def changed(self, c: Json) -> None:
        """A change to a Linear issue waits on Linear a moment, as the real sync's `pending` does."""
        if c['linear_key'] and self.team() and c['sync'] != 'error':
            c['sync'], c['sync_at'] = 'pending', time.time() + SETTLE_S

    def edited(self, key: str, value: Any, c: Json) -> Any:
        """An edited field's value as the card keeps it (docket._edited)."""
        if key == 'title':
            title = ' '.join(str(value).split())[:300]
            if not title:
                raise RefusedError('An issue needs a title.')
            return title
        if key == 'body':
            return str(value or '')[:50000]
        if key == 'priority':
            if value not in (0, 1, 2, 3, 4) or isinstance(value, bool):
                raise RefusedError('Priority is 0 (none) to 4 (low).')
            return value
        if key == 'project':
            return str(value or '')[:200]
        if key == 'labels':
            if not isinstance(value, list):
                raise RefusedError('Labels are a list.')
            names = [' '.join(str(v).split())[:60] for v in value]
            return sorted({n for n in names if n}, key=str.lower)[:30]
        if key == 'assignee':
            if value in (None, ''):
                return None
            if not isinstance(value, dict) or not value.get('id'):
                raise RefusedError('Assign it to a person.')
            return {'id': str(value['id'])[:80], 'name': str(value.get('name') or '')[:80]}
        if key == 'estimate':
            if value is None:
                return None
            scale = ESTIMATES[self.settings['estimates']]
            if value not in scale and value != 0:
                raise RefusedError(
                    f'An estimate is one of {", ".join(map(str, scale)) or "nothing (estimates are off)"}.'
                )
            return value
        if key == 'due':
            value = str(value or '')
            if value and not DATE.match(value):
                raise RefusedError('A due date is YYYY-MM-DD.')
            return value
        if key == 'parent':
            value = str(value or '')
            if not value:
                return ''
            if value == c['id'] or value not in self.cards:
                raise RefusedError('Not an issue it can be under.')
            up, seen = value, set()
            while up and up not in seen:
                if up == c['id']:
                    raise RefusedError('That issue is under this one.')
                seen.add(up)
                up = self.cards.get(up, {}).get('parent', '')
            return value
        if key == 'persona':
            value = str(value or '')
            if value and self.persona(value) is None:
                raise RefusedError('No such companion.')
            return (self.persona(value) or {}).get('id', '')
        raise RefusedError(f'{key} cannot be edited.')

    def edit(self, card_id: str, values: Json, by: str = 'owner') -> Json:
        c = self.must(card_id)
        changed = False
        for key, raw in values.items():
            value = self.edited(key, raw, c)
            if c[key] != value:
                self.log(c, 'edited', by, said(c[key]), said(value), key)
                c[key] = value
                changed = True
        if changed:
            self.changed(c)
        return c

    def move(self, card_id: str, status_id: str, before: str | None = None, by: str = 'owner') -> Json:
        if self.status(status_id) is None:
            raise RefusedError('Not a status.')
        c = self.must(card_id)
        old = c['status']
        c['position'] = self.position_before(status_id, before, skip=card_id)
        if old == status_id:
            self.log(c, 'reordered', by, detail=status_id)
        else:
            c['status'], c['entered'] = status_id, time.time()
            self.log(c, 'moved', by, old, status_id)
            role = self.role_of(status_id)
            if c['stage'] in RUNNING and ROLE_OF_STAGE.get(c['stage']) != role:
                self.stage(c, 'stopped', by, f'moved to {self.status_name(status_id)}')
            elif role in ('ready', 'backlog') and c['stage'] in ('stopped', 'failed', 'merged'):
                self.stage(c, '', by, 'moved back')
        self.changed(c)
        return c

    def assign(self, card_id: str, on: bool, persona_id: str = '') -> Json:
        c = self.must(card_id)
        pid = self.edited('persona', persona_id, c) if on else ''
        if c['agent'] == on and c['persona'] == pid:
            return c
        c['agent'], c['persona'] = on, pid
        self.log(c, 'assigned' if on else 'unassigned', detail=(self.persona(pid) or {}).get('name', ''))
        if not on and c['stage'] in RUNNING:
            c['ask'] = ask('stop', 'You took it off the agent while it works on it. Stop the run?', 'Stop it',
                           'Let it finish', time.time())  # fmt: skip
        elif on and c['ask'] and c['ask']['kind'] == 'stop':
            c['ask'] = None
        self.changed(c)
        return c

    def archive(self, card_id: str) -> Json:
        c = self.must(card_id)
        if c['stage'] in RUNNING:
            self.stage(c, 'stopped', 'owner', 'archived')
        c['archived'], c['ask'] = True, None
        self.log(c, 'archived')
        self.changed(c)
        return c

    def relate(self, card_id: str, kind: str, other: str) -> Json:
        if kind not in (*RELATIONS, 'blocked_by'):
            raise RefusedError('A relation is blocks, blocked by, related or duplicate.')
        if other == card_id or other not in self.cards:
            raise RefusedError('Pick another issue.')
        src, to = (other, card_id) if kind == 'blocked_by' else (card_id, other)
        kind = 'blocks' if kind == 'blocked_by' else kind
        c, back = self.must(src), self.must(to)
        if (kind, to) in {(r['type'], r['to']) for r in c['relations']} or (
            kind == 'related' and ('related', src) in {(r['type'], r['to']) for r in back['relations']}
        ):
            return self.must(card_id)
        c['relations'] = [*c['relations'], {'id': uuid.uuid4().hex[:12], 'type': kind, 'to': to}]
        self.log(c, 'related', 'owner', kind, to)
        return self.must(card_id)

    def unrelate(self, card_id: str, relation_id: str) -> Json:
        holder = next((c for c in self.cards.values() if any(r['id'] == relation_id for r in c['relations'])), None)
        if holder is None:
            raise RefusedError('No such relation.')
        gone = next(r for r in holder['relations'] if r['id'] == relation_id)
        holder['relations'] = [r for r in holder['relations'] if r['id'] != relation_id]
        self.log(holder, 'unrelated', 'owner', gone['type'], gone['to'])
        return self.must(card_id)

    def create(self, b: Json) -> Json:
        status = str(b.get('status') or b.get('column') or self.role_status('backlog'))
        if self.type_of(status) in ('completed', 'canceled') or self.status(status) is None:
            raise RefusedError('New issues go in a status that is not done.')
        title = ' '.join(str(b.get('title') or '').split())[:300]
        if not title:
            raise RefusedError('Give the issue a title.')
        now = time.time()
        c = blank_card()
        fields = {k: b[k] for k in FIELDS if k in b}
        if b.get('agent') is True and b.get('persona'):
            fields['persona'] = b['persona']
        for key, value in fields.items():
            c[key] = self.edited(key, value, c)
        if 'assignee' not in fields:
            c['assignee'] = {'id': 'owner', 'name': ''}
        self.number += 1
        c.update(id=str(uuid.uuid4()), number=self.number, title=title, body=str(b.get('body') or '')[:50000],
                 status=status, created=now, updated=now, entered=now, agent=b.get('agent') is True,
                 position=self.position_before(status, None))  # fmt: skip
        if b.get('linear') is True and self.team():  # the sync makes it in Linear and links it
            self.linear_number += 1
            c.update(sync='pending', sync_at=now + SETTLE_S, **linked(f'{self.team()}-{self.linear_number}'))
        self.cards[c['id']] = c
        self.log(c, 'created', to=status, detail=title)
        return c

    def bulk(self, ids: list[str], values: Json) -> list[Json]:
        if not ids or len(ids) > 500:
            raise RefusedError('Pick the issues first.')
        for cid in ids:
            self.must(cid)
        out = []
        for cid in ids:
            c = self.must(cid)
            if 'status' in values and values['status'] != c['status']:
                c = self.move(cid, str(values['status']))
            edits: Json = {k: values[k] for k in ('priority', 'assignee', 'estimate', 'due', 'project') if k in values}
            if 'add_labels' in values or 'remove_labels' in values:
                gone = {str(x).lower() for x in values.get('remove_labels') or []}
                edits['labels'] = [x for x in c['labels'] if x.lower() not in gone] + list(
                    values.get('add_labels') or []
                )
            if edits:
                c = self.edit(cid, edits)
            if 'agent' in values:
                c = self.assign(cid, values['agent'] is True, str(values.get('persona') or ''))
            if values.get('archive') is True:
                c = self.archive(cid)
            out.append(c)
        return out

    def check_statuses(self, rows: list[Any]) -> list[Json]:
        """docket._check_statuses: unique ids and names, a type, a colour, each role once on a status of its type."""
        out: list[Json] = []
        for r in rows:
            if not isinstance(r, dict):
                raise RefusedError('A status is {id, name, type, color}.')
            name = ' '.join(str(r.get('name') or '').split())[:40]
            sid = str(r.get('id') or '') or re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-') or uuid.uuid4().hex[:8]
            kind, color, role = r.get('type'), str(r.get('color') or '#bec2c8'), str(r.get('role') or '')
            if not name or kind not in TYPES or not HEX.match(color) or not re.fullmatch(r'[\w-]{1,40}', sid):
                raise RefusedError(f'"{name or sid}" needs a name, a type and a colour.')
            if role and (role not in ROLES or ROLE_TYPE[role] != kind):
                raise RefusedError(f'{name}: a {kind} status cannot be where the agent {role}s.')
            out.append({'id': sid, 'name': name, 'type': kind, 'color': color, 'position': float(len(out)),
                        'role': role, 'linear': str(r.get('linear') or '')})  # fmt: skip
        if len({s['id'] for s in out}) != len(out) or len({s['name'].lower() for s in out}) != len(out):
            raise RefusedError('Two statuses share a name.')
        for role in ROLES:
            if sum(s['role'] == role for s in out) != 1:
                raise RefusedError(f'One status must be where the agent {ROLE_WORD[role]}.')
        return out

    def set_statuses(self, rows: list[Any]) -> None:
        """A card in a status that went moves to the status of the same role, else of the same type."""
        new = self.check_statuses(rows)
        ids = {s['id'] for s in new}
        old = {s['id']: s for s in self.statuses()}
        self.settings['statuses'] = new
        for c in self.cards.values():
            if c['status'] in ids:
                continue
            gone = old.get(c['status']) or {'type': 'backlog', 'role': ''}
            to = next((s['id'] for s in new if gone['role'] and s['role'] == gone['role']), None) or next(
                (s['id'] for s in new if s['type'] == gone['type']), self.role_status('backlog')
            )
            self.log(c, 'moved', 'owner', c['status'], to, 'its status was removed')
            c['status'] = to

    def import_states(self) -> None:
        """linear.import_states: each of the team's states becomes a status; the roles stay on their type."""
        if not self.team():
            raise RefusedError('Connect Linear and pick a team first.')
        old = self.statuses()
        rows: list[Json] = []
        for st in LINEAR_STATES:
            mine = next((o for o in old if o['linear'] == st['id'] or o['name'].lower() == st['name'].lower()), None)
            rows.append({'id': mine['id'] if mine else re.sub(r'[^a-z0-9]+', '-', st['name'].lower()).strip('-'),
                         'name': st['name'], 'type': st['type'], 'color': st['color'], 'position': st['position'],
                         'role': '', 'linear': st['id']})  # fmt: skip
        for role in ROLES:
            was = next(o for o in old if o['role'] == role)
            kind = ROLE_TYPE[role]
            pick = next((r for r in rows if r['id'] == was['id'] and r['type'] == kind and not r['role']), None)
            if pick is None:
                free = [r for r in rows if r['type'] == kind and not r['role']]
                want = [r for r in free if ('review' in r['name'].lower()) == (role == 'review')]
                pick = next(iter(want or free), None)
            if pick is None:
                pick = {**was, 'linear': ''}
                rows.append(pick)
            pick['role'] = role
        self.set_statuses(rows)

    def set_settings(self, values: Any) -> None:
        if not isinstance(values, dict) or not values:
            raise RefusedError('Nothing to save.')
        if {'statuses', 'views'} & values.keys():
            raise RefusedError('Statuses and views have their own actions.')
        for k, v in values.items():
            if k not in SETTING_DEFAULTS:
                raise RefusedError(f'Unknown setting: {k}')
            if not valid(k, v):
                raise RefusedError(f'Not a valid value for {k}.')
        self.settings.update(values)

    def save_view(self, v: Any) -> str:
        if not isinstance(v, dict) or not str(v.get('name') or '').strip():
            raise RefusedError('Name the view.')
        views = self.settings['views']
        vid = str(v.get('id') or uuid.uuid4().hex[:10])
        kept = {'id': vid, 'name': ' '.join(str(v['name']).split())[:40]}
        for k in ('filters', 'group', 'sort', 'layout'):
            if k in v:
                kept[k] = v[k]
        views = [kept if x['id'] == vid else x for x in views] if any(x['id'] == vid for x in views) else [*views, kept]
        self.settings['views'] = views[:30]
        return str(kept['name'])

    def save_persona(self, values: Any) -> Json:
        """docket.save_persona: the handle is unique, and never the agent's or the owner's."""
        if not isinstance(values, dict):
            raise RefusedError('Send the companion.')
        pid = str(values.get('id') or '')
        old = next((p for p in self.personas if p['id'] == pid), None) if pid else None
        p = dict(old or {'id': uuid.uuid4().hex[:12], 'name': '', 'handle': '', 'role': '', 'prompt': '',
                         'model': 'default', 'tools': [], 'connectors': [], 'color': '#5e6ad2', 'container': '',
                         'created': time.time()})  # fmt: skip
        name = ' '.join(str(values.get('name', p['name'])).split())[:40]
        handle = str(values.get('handle') or p['handle'] or name).lower().replace(' ', '-')
        handle = re.sub(r'[^a-z0-9_-]', '', handle)[:30]
        if not name:
            raise RefusedError('Give the companion a name.')
        if not HANDLE.match(handle):
            raise RefusedError('A handle is 2 to 30 letters, digits, - or _, starting with a letter.')
        taken = {q['handle'] for q in self.personas if q['id'] != p['id']} | {self.agent.lower(), self.owner_handle()}
        if handle in taken:
            raise RefusedError(f'@{handle} is taken.')
        tools = values.get('tools', p['tools'])
        if isinstance(tools, list) and any(isinstance(t, str) and t in LEGACY_TOOLS for t in tools):
            tools = [*READ_TOOLS, *(LEGACY_TOOLS.get(t, t) for t in tools)]
        if not isinstance(tools, list) or any(t not in TOOLS for t in tools):
            raise RefusedError('Unknown tool.')
        connectors = values.get('connectors', p['connectors'])
        if not isinstance(connectors, list) or not all(isinstance(c, str) and c for c in connectors):
            raise RefusedError('Unknown connector.')
        model = values.get('model', p['model'])
        if model not in MODELS:
            raise RefusedError('The model is default or fast.')
        color = str(values.get('color', p['color']))
        if not HEX.match(color):
            raise RefusedError('Not a colour.')
        p.update(name=name, handle=handle, role=' '.join(str(values.get('role', p['role'])).split())[:120],
                 prompt=str(values.get('prompt', p['prompt']))[:8000], model=model,
                 tools=[t for t in TOOLS if t in tools], connectors=sorted(set(connectors)), color=color)  # fmt: skip
        self.personas = [p if q['id'] == p['id'] else q for q in self.personas] if old else [*self.personas, p]
        return p

    def add_comment(self, card_id: str, body: str, author: Json, by: str, parent: str = '', local: bool = False,
                    run: str = '', comment_id: str = '') -> Json:  # fmt: skip
        body = str(body).strip()[:20000]
        if not body:
            raise RefusedError('Write something first.')
        c = self.must(card_id)
        if parent:
            up = self.comments.get(parent)
            if up is None or up['card'] != card_id:
                raise RefusedError('No such thread.')
            parent = up['parent'] or up['id']
        if comment_id and (comment_id in self.comments or not re.fullmatch(r'[\w-]{8,64}', comment_id)):
            raise RefusedError('That comment exists.')
        now = time.time()
        m = {**blank_comment(), 'id': comment_id or str(uuid.uuid4()), 'card': card_id, 'parent': parent,
             'body': body, 'author': author, 'created': now, 'mentions': handles_in(body), 'local': local,
             'run': run}  # fmt: skip
        if c['linear_key'] and self.team() and not local and author['kind'] != 'person':
            m.update(pending='create', pending_at=now)
        self.comments[m['id']] = m
        self.log(c, 'commented', by, detail=f'{author.get("name") or author.get("kind")}: {body[:200]}')
        return m

    def comment(self, b: Json) -> tuple[str, Json]:
        """The owner's comment: the companions it @mentions (or the one whose thread it answers) start a run."""
        card_id = need(b, 'card')
        owner = {'kind': 'owner', 'id': 'owner', 'name': ''}
        m = self.add_comment(card_id, str(b.get('body') or ''), owner, 'owner', parent=str(b.get('parent') or ''),
                             comment_id=str(b.get('id') or ''))  # fmt: skip
        asked = [p for p in (self.who_is(h) for h in m['mentions']) if p]
        named = [p['name'] for p in asked]
        if not asked and m['parent']:  # a reply in a companion's thread goes on with it
            last = [r for r in self.runs if r['card'] == card_id and r['root'] == m['parent']]
            p = self.who_is(last[-1]['persona']) if last else None
            asked = [p] if p else []
        c = self.cards[card_id]
        if not asked and c['stage'] in RUNNING:
            self.log(c, 'steered', 'owner', detail=m['body'][:200])
        now = time.time()
        for p in asked[:3]:
            run_id = uuid.uuid4().hex[:12]
            self.runs.append({'id': run_id, 'card': card_id, 'comment': m['id'], 'root': m['parent'] or m['id'],
                              'persona': p['id'], 'thread': f'thread-run-{run_id}', 'state': 'running',
                              'asked': now, 'started': now, 'ended': 0.0, 'note': '', 'reply': ''})  # fmt: skip
            self.log(c, 'asked_companion', 'owner', detail=p['name'])
        return (f'Asked {", ".join(named)}.' if named else 'Commented.'), c

    def own_comment(self, comment_id: str, what: str) -> Json:
        m = self.comments.get(comment_id)
        if m is None or m['deleted']:
            raise RefusedError('No such comment.')
        if m['author'].get('id') != 'owner':
            raise RefusedError(f'You can {what} only your own comments.')
        return m

    def act(self, b: Json) -> tuple[str, Json | None]:
        op = str(b.get('op') or '')
        if op == 'reset':
            self.reset()
            return 'Reset.', None
        if op == 'create':
            c = self.create(b)
            return f'Made {self.identifier(c)}.', c
        if op == 'edit':
            return 'Saved.', self.edit(need(b, 'card'), {k: b[k] for k in EDITABLE if k in b and k != 'persona'})
        if op == 'move':
            before = b.get('before')
            c = self.move(
                need(b, 'card'), str(b.get('status') or b.get('column') or ''), str(before) if before else None
            )
            return f'Moved to {self.status_name(c["status"])}.', c
        if op == 'bulk':
            ids, values = b.get('cards'), b.get('values')
            if not isinstance(ids, list) or not isinstance(values, dict):
                raise RefusedError('Pick the issues and the change.')
            out = self.bulk([str(i) for i in ids], values)
            return f'Changed {len(out)} issue{"s" if len(out) != 1 else ""}.', None
        if op == 'relate':
            other = self.find(need(b, 'to'))
            if other is None:
                raise RefusedError('No such issue.')
            return 'Related.', self.relate(need(b, 'card'), need(b, 'type'), other['id'])
        if op == 'unrelate':
            return 'Removed.', self.unrelate(need(b, 'card'), need(b, 'relation'))
        if op == 'assign':
            on = b.get('on') is True
            c = self.assign(need(b, 'card'), on, str(b.get('persona') or ''))
            if on:
                who = (self.persona(c['persona']) or {}).get('name')
                return (f'Assigned to the agent as {who}: it picks it up from Ready.' if who else
                        'Assigned to the agent: it picks it up from Ready.'), c  # fmt: skip
            return ('Taken off the agent. It asks you whether to stop the run.' if c['ask'] else
                    'Taken off the agent.'), c  # fmt: skip
        if op == 'archive':
            return 'Archived.', self.archive(need(b, 'card'))
        if op == 'settings':
            self.set_settings(b.get('values'))
            return 'Saved.', None
        if op == 'statuses':
            rows = b.get('statuses')
            if not isinstance(rows, list):
                raise RefusedError('Send the statuses.')
            self.set_statuses(rows)
            return 'Statuses saved.', None
        if op == 'import_states':
            self.import_states()
            return "Statuses now follow your Linear team's workflow.", None
        if op == 'view':
            return f'Saved the view {self.save_view(b.get("view"))}.', None
        if op == 'view_delete':
            vid = need(b, 'view')
            self.settings['views'] = [x for x in self.settings['views'] if x['id'] != vid]
            return 'View removed.', None
        if op == 'persona':
            return f'Saved @{self.save_persona(b.get("persona"))["handle"]}.', None
        if op == 'companion_tools':
            return self.companion_tools(b), None
        if op == 'persona_delete':
            pid = need(b, 'persona')
            if not any(p['id'] == pid for p in self.personas):
                raise RefusedError('No such companion.')
            self.personas = [p for p in self.personas if p['id'] != pid]
            return 'Companion removed.', None
        if op == 'linear_key':
            value = str(b.get('key') or '').strip()
            if value and (len(value) > 200 or not value.isascii() or any(ch.isspace() for ch in value)):
                raise RefusedError('That does not look like a Linear API key.')
            self.key = bool(value)
            return ('Saved. Docket syncs with Linear within a minute.' if value else
                    'Linear key removed: Docket stops syncing.'), None  # fmt: skip
        if op == 'comment':
            return self.comment(b)
        if op == 'comment_edit':
            m = self.own_comment(need(b, 'comment'), 'edit')
            body = str(b.get('body') or '').strip()[:20000]
            if not body:
                raise RefusedError('Write something first, or delete it.')
            if m['body'] != body:
                m.update(body=body, edited=time.time(), mentions=handles_in(body))
                if m['linear_id'] and not m['pending']:
                    m.update(pending='update', pending_at=time.time())
            return 'Saved.', self.cards[m['card']]
        if op == 'comment_delete':
            m = self.own_comment(need(b, 'comment'), 'delete')
            m.update(deleted=True, body='')
            self.log(self.cards[m['card']], 'comment_deleted', 'owner')
            return 'Comment deleted.', self.cards[m['card']]
        if op == 'react':
            m = self.comments.get(need(b, 'comment')) or {}
            emoji = need(b, 'emoji')
            if len(emoji) > 16:
                raise RefusedError('Pick an emoji.')
            if not m or m['deleted']:
                raise RefusedError('No such comment.')
            people = list(m['reactions'].get(emoji) or [])
            mine = any(p['id'] == 'owner' for p in people)
            people = [p for p in people if p['id'] != 'owner'] if mine else [*people, {'id': 'owner', 'name': ''}]
            m['reactions'] = {k: v for k, v in {**m['reactions'], emoji: people}.items() if v}
            return '', self.cards[m['card']]
        if op == 'share':
            m = self.comments.get(need(b, 'comment')) or {}
            if not m or m['deleted']:
                raise RefusedError('No such comment.')
            if not self.must(m['card'])['linear_key']:
                raise RefusedError('This issue is not in Linear.')
            if not m['local']:
                raise RefusedError('It is already in Linear.')
            m.update(local=False, pending='create', pending_at=time.time())
            return 'It goes to Linear, as your comment naming who wrote it.', self.cards[m['card']]
        if op == 'read':
            card_id = str(b.get('card') or '')
            for n in self.notices:
                if not card_id or n['card'] == card_id:
                    n['read'] = True
            return '', None
        c = self.must(need(b, 'card'))
        if op == 'retry':
            c['sync'], c['sync_note'], c['sync_at'] = 'ok', '', 0.0
            self.log(c, 'sync', 'linear', detail='synced')
            return 'Syncing it with Linear again.', c
        if op == 'start':
            if c['stage'] in RUNNING:
                raise RefusedError('It is already running.')
            c['ask'] = None
            self.stage(c, 'planning', 'owner', 'started now')
            return 'Started: it plans first.', c
        if op == 'stop':
            if c['stage'] not in RUNNING:
                raise RefusedError('It is not running.')
            self.stage(c, 'stopped', 'owner')
            return 'Stopped. Its worktree is kept.', c
        if op == 'decide':
            return self.decide(c, b.get('yes') is True, str(b.get('text') or '').strip())
        if op == 'undo':
            a = c['ask']
            if not a or a['kind'] != 'merge' or a['merge_at'] <= time.time():
                raise RefusedError('Too late to undo: it is merging.')
            a['merge_at'] = 0.0
            self.log(c, 'decided', detail='merge: taken back')
            return 'Undone: nothing was merged.', c
        raise RefusedError('Unknown action.')

    def decide(self, c: Json, yes: bool, text: str) -> tuple[str, Json]:
        a = c['ask']
        if not a:
            raise RefusedError('Nothing waits on you here.')
        kind = a['kind']
        self.log(c, 'decided', detail=f'{kind}: {"yes" if yes else "no"}{": " + text if text else ""}')
        if kind == 'merge':
            if yes:
                a['merge_at'] = time.time() + UNDO_S
                return 'Merging in 6 s.', c
            c['ask'], c['note'] = None, 'Not merged. Merge it on GitHub when you want; Docket follows.'
            return 'Left open.', c
        c['ask'] = None
        if kind == 'plan':
            if text:
                c['plan'] = []
                self.stage(c, 'planning', 'owner', 'plan change asked')
                return 'Sent: it plans again.', c
            self.stage(c, 'working' if yes else 'stopped', 'owner', '' if yes else 'plan declined')
            return ('Approved: it starts the work.' if yes else 'Declined: the run stopped.'), c
        if kind == 'start':
            if yes:
                self.stage(c, 'queued', 'owner')
                return 'Queued.', c
            moved = self.move(c['id'], self.role_status('backlog'))
            return f'Moved to {self.status_name(moved["status"])}.', moved
        if kind == 'stop' and yes:
            self.stage(c, 'stopped', 'owner')
            return 'Stopped.', c
        if kind == 'project' and text:
            c['project'] = text
            return f'It works in {text}.', c
        return 'OK.', c


def need(b: Json, key: str) -> str:
    value = str(b.get(key) or '')
    if not value:
        raise RefusedError(f'Say which {key}.')
    return value


def said(value: Any) -> str:
    if isinstance(value, dict):
        return str(value.get('name') or value.get('id') or '')[:200]
    if isinstance(value, list):
        return ', '.join(str(v) for v in value)[:200]
    return '' if value is None else str(value)[:200]


def valid(key: str, value: Any) -> bool:
    """docket._valid, for the settings the settings op takes."""
    if key in CHOICES:
        return value in CHOICES[key]
    if key in ('wip', 'rounds'):
        return isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 10
    if key in ('pickup_all', 'linear_comments'):
        return isinstance(value, bool)
    if key == 'linear_team':
        return isinstance(value, str) and len(value) <= 20 and (value == '' or value.replace('-', '').isalnum())
    if key == 'linear_label':
        return isinstance(value, str) and len(value) <= 60 and '\n' not in value
    if key == 'prefix':
        return isinstance(value, str) and (value == '' or re.fullmatch(r'[A-Z][A-Z0-9]{0,4}', value) is not None)
    if key == 'owner_handle':
        return isinstance(value, str) and (value == '' or HANDLE.match(value) is not None)
    if key == 'labels':
        return isinstance(value, list) and all(
            isinstance(lb, dict) and isinstance(lb.get('name'), str) and HEX.match(str(lb.get('color'))) for lb in value
        )
    if key == 'mcp_tools':
        return isinstance(value, list) and all(t in TOOLS for t in value)
    return False


def waits_on(c: Json) -> str:
    """The badge: '' | you | stuck (docket.waits_on)."""
    if c['ask'] or c['stage'] == 'blocked':
        return 'you'
    if c['stage'] == 'failed' or c['sync'] == 'error':
        return 'stuck'
    if c['stage'] == 'merge_ok' and c['note']:
        return 'you'
    return ''


BOARDS: dict[str, Board] = {}


def board(agent: str) -> Board:
    with _lock:
        if agent not in BOARDS:
            BOARDS[agent] = Board(agent)
        return BOARDS[agent]


def answer(agent: str, method: str, path: str, body: Json | None = None) -> tuple[int, Json]:
    """(status, answer) for a /api/docket* path, as the agent's Accounts app gives it."""
    with _lock:
        b = board(agent)
        if method == 'GET' and path == '/api/docket':
            return 200, b.view()
        if method == 'GET' and path == '/api/docket/counts':
            return 200, b.counts()
        if method == 'GET' and path == '/api/docket/mcp':
            return 200, b.mcp()
        if method == 'GET' and path.startswith('/api/docket/cards/'):
            return 200, b.card(path.rsplit('/', 1)[1])
        if method == 'POST' and path == '/api/docket/act':
            try:
                message, c = b.act(body or {})
            except RefusedError as e:
                return 400, {'ok': False, 'error': str(e)}
            return 200, {'ok': True, 'message': message, **({'card': b.shown(c)} if c else {})}
        return 404, {'error': 'not found'}
