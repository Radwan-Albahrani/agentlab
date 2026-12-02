"""A fake of the agent's Docket routes (image/accounts/docketapi.py) in memory, for the hub's tests and its throwaway
instance: fake_agent.py hands it every /api/docket* path. One agent (admin) has a board with a card in every state;
every other agent's is empty. Each op changes the board as the real one does, so clicks in the e2e really move things.
The op `reset` (fake only) puts the seeded board back, so each e2e test starts from the same cards."""

import time
import uuid
from typing import Any

Json = dict[str, Any]

SEEDED = 'admin'
# the agent's summary carries its Docket's counts (fake_agent.summary): on in the throwaway instance; the unit tests
# turn it on where they test it, so the golden screens stay as they were taken
IN_SUMMARY = False
COLUMNS = ('backlog', 'ready', 'working', 'review', 'done')
LABELS = {'backlog': 'Backlog', 'ready': 'Ready', 'working': 'Working', 'review': 'Review', 'done': 'Done'}
DONE_MEANS = {
    'backlog': 'Ideas and later work',
    'ready': 'Clear enough to start',
    'working': 'Planned and being built',
    'review': 'A pull request under review',
    'done': 'Merged, or closed',
}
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
COLUMN_OF = {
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
UNDO_S = 6.0  # a merge OK can be taken back this long
DEFAULTS: Json = {
    'pickup': 'auto',
    'pickup_all': False,
    'wip': 1,
    'plans': 'risky',
    'merge': 'ask',
    'rounds': 3,
    'linear_team': '',
    'linear_label': '',
    'linear_comments': True,
}
CHOICES = {
    'pickup': ('auto', 'ask', 'off'),
    'plans': ('always', 'risky', 'never'),
    'merge': ('ask', 'low_risk', 'never'),
}
TEAMS = [{'key': 'ENG', 'name': 'Engineering'}, {'key': 'OPS', 'name': 'Operations'}]


class RefusedError(ValueError):
    """What the board refuses, said to the owner."""


def card(n: int, title: str, column: str, ago: float, **fields: Any) -> Json:
    now = time.time()
    c: Json = {
        'id': f'c{n}',
        'title': title,
        'body': '',
        'column': column,
        'position': float(n),
        'priority': 0,
        'labels': [],
        'project': 'app',
        'agent': False,
        'author': '',
        'author_owner': True,
        'origin': 'hub',
        'stage': '',
        'ask': None,
        'note': '',
        'risk': '',
        'reasons': [],
        'plan': [],
        'thread': '',
        'branch': '',
        'pr': '',
        'pr_url': '',
        'verdict': '',
        'rounds': 0,
        'ci': '',
        'live': 0.0,
        'linear_key': '',
        'linear_url': '',
        'created': now - ago - 3600,
        'updated': now - ago,
        'entered': now - ago,
        'sync': 'ok',
        'sync_note': '',
        'someone': False,
        'archived': False,
    }
    c.update(fields)
    return c


def linear(key: str) -> Json:
    return {'linear_key': key, 'linear_url': f'https://linear.app/example/issue/{key.lower()}'}


def ask(kind: str, text: str, yes: str, no: str, ago: float = 60) -> Json:
    return {'kind': kind, 'text': text, 'at': time.time() - ago, 'yes': yes, 'no': no, 'merge_at': 0.0}


def seed() -> list[Json]:
    """A card in every state the page draws: an empty Done is not seeded (Done has one card), and columns hold none,
    one and many."""
    now = time.time()
    plan = [
        {'text': 'Read the login handler and its tests', 'done': True},
        {'text': 'Add a rate limit per account', 'done': False},
        {'text': 'Cover it with a test', 'done': False},
    ]
    return [
        card(
            1,
            'Dark mode for the settings page',
            'backlog',
            9 * 86400,
            priority=4,
            labels=['design'],
            body='The settings page ignores the dark theme.\n\n- cards\n- inputs',
        ),
        card(2, 'Try a smaller base image for the agent', 'backlog', 4 * 86400, project=''),
        card(
            3,
            'Split the agent page into tabs once it holds more than five sections',
            'backlog',
            2 * 86400,
            priority=3,
            labels=['ui', 'later'],
            origin='agent',
            author='admin',
        ),
        card(
            4,
            'Retry failed webhook deliveries with backoff',
            'ready',
            3 * 3600,
            priority=2,
            labels=['backend'],
            agent=True,
            **linear('ENG-128'),
        ),
        card(
            5,
            'Export a month of invoices as CSV',
            'ready',
            5 * 3600,
            priority=1,
            labels=['billing'],
            agent=True,
            author='Sam Lee',
            author_owner=False,
            origin='linear',
            stage='',
            ask=ask('start', 'Start ENG-131 from Sam Lee? It runs on the text as it is now.', 'Start', 'Not now'),
            **linear('ENG-131'),
        ),
        card(
            6,
            'Write the release notes for 0.4',
            'ready',
            86400,
            priority=3,
            labels=['docs'],
            sync='pending',
            **linear('ENG-133'),
        ),
        card(
            7,
            'Rate-limit sign-in attempts',
            'working',
            25 * 60,
            priority=1,
            labels=['security', 'backend'],
            agent=True,
            stage='plan_ok',
            risk='high',
            reasons=['touches auth'],
            plan=plan,
            thread='thread-c7',
            live=now - 120,
            ask=ask(
                'plan',
                'Plan: read the login handler, add a per-account rate limit (5 a minute) in the auth middleware, '
                'cover it with a test. Risky: it touches auth.',
                'Approve',
                'Decline',
                ago=120,
            ),
            **linear('ENG-121'),
        ),
        card(
            8,
            'Paginate the audit log',
            'working',
            40 * 60,
            priority=2,
            labels=['backend'],
            agent=True,
            stage='working',
            risk='normal',
            plan=[{'text': 'Add a cursor to the audit query', 'done': True}, {'text': 'Page in the UI', 'done': False}],
            thread='thread-c8',
            branch='eng-119-paginate-the-audit-log',
            live=now - 90,
            **linear('ENG-119'),
        ),
        card(
            9,
            'Fix the flaky upload test',
            'review',
            3 * 3600,
            priority=2,
            labels=['tests'],
            agent=True,
            stage='merge_ok',
            risk='low',
            thread='thread-c9',
            branch='eng-117-flaky-upload',
            pr='example/app#41',
            pr_url='https://github.com/example/app/pull/41',
            verdict='approve',
            ci='passing',
            rounds=1,
            live=now - 600,
            ask=ask('merge', 'Merge example/app#41? Review approved, CI passing, low risk.', 'Merge', 'Not now'),
            **linear('ENG-117'),
        ),
        card(
            10,
            'Cache the pricing table',
            'review',
            5 * 3600,
            priority=3,
            agent=True,
            stage='reviewing',
            pr='example/app#39',
            pr_url='https://github.com/example/app/pull/39',
            ci='running',
            live=now - 300,
            thread='thread-c10',
            someone=True,
            note='Waiting on a review from Omar',
        ),
        card(
            11,
            'Move the cron jobs to the new scheduler',
            'review',
            2 * 86400,
            priority=2,
            labels=['infra'],
            agent=True,
            stage='failed',
            pr='example/app#36',
            pr_url='https://github.com/example/app/pull/36',
            verdict='changes',
            ci='failing',
            rounds=3,
            live=now - 2 * 86400,
            note='Stopped after 3 fix rounds: the review still asks for changes.',
            sync='error',
            sync_note='Linear: not synced (502 from Linear, tried 3 times)',
            **linear('ENG-104'),
        ),
        card(
            12,
            'Add a health check to the hub',
            'done',
            86400,
            priority=3,
            agent=True,
            stage='merged',
            pr='example/app#33',
            pr_url='https://github.com/example/app/pull/33',
            verdict='approve',
            ci='passing',
            **linear('ENG-99'),
        ),
    ]


def log_seed(cards: list[Json]) -> dict[str, list[Json]]:
    now = time.time()
    logs: dict[str, list[Json]] = {}
    for c in cards:
        logs[c['id']] = [entry(c['created'], 'created', 'owner' if c['author_owner'] else c['author'], to='backlog')]
        if c['column'] != 'backlog':
            logs[c['id']].append(entry(c['entered'], 'moved', 'owner', 'backlog', c['column']))
        if c['stage']:
            logs[c['id']].append(entry(c['live'] or now, 'stage', 'pipeline', 'queued', c['stage']))
    logs['c7'] += [
        entry(now - 600, 'comment', 'Sam Lee', detail='Keep the limit per account, not per IP.'),
        entry(now - 120, 'asked', 'pipeline', detail='plan: the plan touches auth'),
    ]
    logs['c11'].append(entry(now - 3600, 'sync', 'linear', detail='Linear: not synced (502)'))
    return logs


def entry(at: float, kind: str, by: str, frm: str = '', to: str = '', detail: str = '') -> Json:
    return {'at': at, 'kind': kind, 'by': by, 'from': frm, 'to': to, 'detail': detail}


class Board:
    def __init__(self, agent: str) -> None:
        self.agent = agent
        self.cards: dict[str, Json] = {}
        self.logs: dict[str, list[Json]] = {}
        self.settings: Json = dict(DEFAULTS)
        self.key = False
        self.reset()

    def reset(self) -> None:
        seeded = self.agent == SEEDED
        self.cards = {c['id']: c for c in seed()} if seeded else {}
        self.logs = log_seed(list(self.cards.values())) if seeded else {}
        self.settings = dict(DEFAULTS, linear_team='ENG') if seeded else dict(DEFAULTS)
        self.key = seeded

    # --- reads

    def live(self) -> list[Json]:
        self.settle()
        return sorted((c for c in self.cards.values() if not c['archived']), key=lambda c: (c['column'], c['position']))

    def settle(self) -> None:
        """A merge OK whose Undo window ran out merges (the pipeline's tick, run when the board is read)."""
        now = time.time()
        for c in self.cards.values():
            a = c['ask']
            if a and a['kind'] == 'merge' and 0 < a['merge_at'] <= now:
                c['ask'] = None
                self.stage(c, 'merged', 'pipeline')
                c['note'] = ''

    def view(self) -> Json:
        cards = self.live()
        s = self.settings
        team = s['linear_team']
        return {
            'agent': self.agent,
            'settings': {**s, 'linear_label': s['linear_label'] or self.agent},
            'linear': {
                'key': self.key,
                'state': 'off' if not self.key and not team else 'ok' if self.key and team else 'setup',
                'note': '' if self.key and team else 'Add your Linear key and pick a team to sync.',
                'team': team,
                'at': time.time() - 40 if self.key else 0,
                'teams': TEAMS if self.key else [],
            },
            'columns': [
                {
                    'id': col,
                    'label': LABELS[col],
                    'done_means': DONE_MEANS[col],
                    'count': sum(c['column'] == col for c in cards),
                    'limit': s['wip'] if col == 'working' else None,
                }
                for col in COLUMNS
            ],
            'cards': [shown(c) for c in cards],
            'paused_until': None,
            'projects': ['agentlab', 'app', 'site'] if self.agent == SEEDED else [],
        }

    def card(self, card_id: str) -> Json:
        self.settle()
        c = self.cards.get(card_id)
        if c is None or c['archived']:
            return {'card': None, 'log': []}
        return {'card': shown(c), 'log': sorted(self.logs.get(card_id, []), key=lambda e: -e['at'])}

    def counts(self) -> Json:
        cards = self.live()
        return {
            'ready': sum(c['column'] == 'ready' for c in cards),
            'working': sum(c['column'] == 'working' for c in cards),
            'review': sum(c['column'] == 'review' for c in cards),
            'waits_on_you': sum(waits_on(c) == 'you' for c in cards),
        }

    # --- changes

    def must(self, card_id: Any) -> Json:
        c = self.cards.get(str(card_id or ''))
        if c is None or c['archived']:
            raise RefusedError('No such card.')
        return c

    def log(self, c: Json, kind: str, by: str = 'owner', frm: str = '', to: str = '', detail: str = '') -> None:
        self.logs.setdefault(c['id'], []).append(entry(time.time(), kind, by, frm, to, detail))
        c['updated'] = time.time()

    def position(self, column: str, before: str | None, skip: str = '') -> float:
        peers = sorted(
            (c for c in self.cards.values() if c['column'] == column and c['id'] != skip and not c['archived']),
            key=lambda c: c['position'],
        )
        ids = [c['id'] for c in peers]
        if before is None or before not in ids:
            return (peers[-1]['position'] + 1.0) if peers else 1.0
        i = ids.index(before)
        hi = peers[i]['position']
        lo = peers[i - 1]['position'] if i else hi - 2.0
        return (lo + hi) / 2

    def stage(self, c: Json, stage: str, by: str, detail: str = '') -> None:
        old = c['stage']
        c['stage'], c['live'] = stage, time.time()
        if stage in ('stopped', 'failed', 'merged') and c['ask'] and c['ask']['kind'] != 'start':
            c['ask'] = None
        self.log(c, 'stage', by, old, stage, detail)
        column = COLUMN_OF.get(stage)
        if column and c['column'] != column:
            self.log(c, 'moved', by, c['column'], column)
            c['position'] = self.position(column, None, skip=c['id'])
            c['column'], c['entered'] = column, time.time()

    def act(self, b: Json) -> tuple[str, Json | None]:
        op = str(b.get('op') or '')
        if op == 'reset':
            self.reset()
            return 'Reset.', None
        if op == 'create':
            return self.create(b)
        if op == 'settings':
            return self.set_settings(b.get('values'))
        if op == 'linear_key':
            self.key = bool(str(b.get('key') or '').strip())
            return (
                'Saved. Docket syncs with Linear within a minute.'
                if self.key
                else 'Linear key removed: Docket stops syncing.'
            ), None
        c = self.must(b.get('card'))
        if op == 'edit':
            return self.edit(c, b)
        if op == 'move':
            return self.move(c, str(b.get('column') or ''), b.get('before'))
        if op == 'assign':
            return self.assign(c, b.get('on') is True)
        if op == 'archive':
            if c['stage'] in RUNNING:
                self.stage(c, 'stopped', 'owner', 'archived')
            c['archived'], c['ask'] = True, None
            self.log(c, 'archived')
            return 'Archived.', c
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
        if op == 'retry':
            c['sync'], c['sync_note'] = 'ok', ''
            self.log(c, 'sync', 'linear', detail='synced')
            return 'Syncing it with Linear again.', c
        raise RefusedError('Unknown action.')

    def create(self, b: Json) -> tuple[str, Json]:
        title = ' '.join(str(b.get('title') or '').split())
        column = str(b.get('column') or 'backlog')
        if not title:
            raise RefusedError('Give the card a title.')
        if column not in ('backlog', 'ready'):
            raise RefusedError('New cards go in Backlog or Ready.')
        n = len(self.cards) + 100
        c = card(n, title, column, 0, id=str(uuid.uuid4()), body=str(b.get('body') or ''), project='')
        c.update(agent=b.get('agent') is True, position=self.position(column, None))
        if b.get('linear') is True and self.settings['linear_team']:
            c.update(sync='pending', **linear(f'{self.settings["linear_team"]}-{n + 40}'))
        self.cards[c['id']] = c
        self.log(c, 'created', to=column, detail=title)
        return 'Added.', c

    def edit(self, c: Json, b: Json) -> tuple[str, Json]:
        for key in ('title', 'body', 'priority', 'project'):
            if key not in b:
                continue
            value = b[key]
            if key == 'title':
                value = ' '.join(str(value).split())
                if not value:
                    raise RefusedError('A card needs a title.')
            if key == 'priority' and value not in (0, 1, 2, 3, 4):
                raise RefusedError('Priority is 0 (none) to 4 (low).')
            if c[key] != value:
                self.log(c, 'edited', 'owner', str(c[key])[:200], str(value)[:200], key)
                c[key] = value
        return 'Saved.', c

    def move(self, c: Json, column: str, before: Any) -> tuple[str, Json]:
        if column not in COLUMNS:
            raise RefusedError('Not a column.')
        old = c['column']
        c['position'] = self.position(column, str(before) if before else None, skip=c['id'])
        if old == column:
            self.log(c, 'reordered', detail=column)
            return f'Moved to {LABELS[column]}.', c
        c['column'], c['entered'] = column, time.time()
        self.log(c, 'moved', 'owner', old, column)
        if c['stage'] in RUNNING and COLUMN_OF.get(c['stage']) != column:
            self.stage(c, 'stopped', 'owner', f'moved to {LABELS[column]}')
        elif column in ('ready', 'backlog') and c['stage'] in ('stopped', 'failed', 'merged'):
            self.stage(c, '', 'owner', 'moved back')
        return f'Moved to {LABELS[column]}.', c

    def assign(self, c: Json, on: bool) -> tuple[str, Json]:
        if c['agent'] == on:
            return ('Already on the agent.' if on else 'Not on the agent.'), c
        c['agent'] = on
        self.log(c, 'assigned' if on else 'unassigned')
        if not on and c['stage'] in RUNNING:
            c['ask'] = ask(
                'stop', 'You took it off the agent while it works on it. Stop the run?', 'Stop it', 'Let it finish', 0
            )
            return 'Taken off the agent. It asks you whether to stop the run.', c
        if on and c['ask'] and c['ask']['kind'] == 'stop':
            c['ask'] = None
        return ('Assigned to the agent: it picks it up from Ready.' if on else 'Taken off the agent.'), c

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
            return self.move(c, 'backlog', None)
        if kind == 'stop' and yes:
            self.stage(c, 'stopped', 'owner')
            return 'Stopped.', c
        if kind == 'project' and text:
            c['project'] = text
            return f'It works in {text}.', c
        return 'OK.', c

    def set_settings(self, values: Any) -> tuple[str, None]:
        if not isinstance(values, dict) or not values:
            raise RefusedError('Nothing to save.')
        for k, v in values.items():
            if k not in DEFAULTS:
                raise RefusedError(f'Unknown setting: {k}')
            ok = (
                v in CHOICES[k]
                if k in CHOICES
                else isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= 10
                if k in ('wip', 'rounds')
                else isinstance(v, bool)
                if k in ('pickup_all', 'linear_comments')
                else isinstance(v, str)
            )
            if not ok:
                raise RefusedError(f'Not a valid value for {k}.')
        self.settings.update(values)
        return 'Saved.', None


def waits_on(c: Json) -> str:
    if c['ask'] or c['stage'] == 'blocked':
        return 'you'
    if c['stage'] == 'failed' or c['sync'] == 'error':
        return 'stuck'
    return 'someone' if c['someone'] else ''


HIDDEN = ('sync', 'someone', 'archived')


def shown(c: Json) -> Json:
    out = {k: v for k, v in c.items() if k not in HIDDEN}
    out['ask'] = dict(c['ask']) if c['ask'] else None
    out['waits_on'] = waits_on(c)
    out['synced'] = c['sync']
    return out


BOARDS: dict[str, Board] = {}


def board(agent: str) -> Board:
    if agent not in BOARDS:
        BOARDS[agent] = Board(agent)
    return BOARDS[agent]


def answer(agent: str, method: str, path: str, body: Json | None = None) -> tuple[int, Json]:
    """(status, answer) for a /api/docket* path, as the agent's Accounts app gives it."""
    b = board(agent)
    if method == 'GET' and path == '/api/docket':
        return 200, b.view()
    if method == 'GET' and path == '/api/docket/counts':
        return 200, b.counts()
    if method == 'GET' and path.startswith('/api/docket/cards/'):
        return 200, b.card(path.rsplit('/', 1)[1])
    if method == 'POST' and path == '/api/docket/act':
        try:
            message, c = b.act(body or {})
        except RefusedError as e:
            return 400, {'ok': False, 'error': str(e)}
        return 200, {'ok': True, 'message': message, **({'card': shown(c)} if c else {})}
    return 404, {'error': 'not found'}
