"""Each screen's JSON; hidden or out-of-scope things are left out here, never sent to the browser."""

import hashlib
import json
import os
import re
import time
import urllib.parse
from typing import Literal

import cluster
import display
import domains
import needs
import notify
import policy
import scope
import store
from shapes import Json, epoch
from store.companion_tables import Heartbeat
from store.companions import AppLink, Companion

BARK_PUBLIC = os.environ.get('BARK_PUBLIC', '')  # Bark server address for the phone app
DAY = 86400


def shown_profiles() -> list[str]:
    return [p for p in cluster.ids() if scope.shown(f'profile.{p}')]


def shown_companions(profile: str | None = None) -> list[Companion]:
    """The viewer's companions (one agent's, or all) as list screens show them: each read once, without its ledger
    and threads. A screen reads them once and picks each agent's out."""
    return [
        store.companions.companion(n)
        for n, p in cluster.companions().items()
        if (profile is None or p == profile) and scope.shown_companion(n)
    ]


def asking_chats() -> needs.Asking:
    """The viewer's own agents' T3 chats asking them something (counts only, as the live board shows them)."""
    return {p: (notify.live(p)['waiting'], chat_link(p)) for p in shown_profiles() if scope.current().owns(p)}


def agent_states(sums: dict[str, Json | None]) -> dict[str, domains.AgentState]:
    """Each agent's one state (domains.agent_state) from its containers and whether it answered (its summary)."""
    items = store.watch.containers().get('items') or []
    return {p: domains.agent_state(p, items, s is not None) for p, s in sums.items()}


def _with_state(stack: Json, states: dict[str, domains.AgentState]) -> Json:
    """An agent's own stack carries the agent's state: its containers up is not yet "fine"."""
    if stack['role'] == 'agent' and stack['profile'] in states:
        return stack | {'state': states[stack['profile']]}
    return stack


def nav() -> Json:
    items = store.watch.containers().get('items') or []
    profiles, comps = shown_profiles(), shown_companions()
    states = agent_states(cluster.summaries(profiles))
    agents = []
    for p in profiles:
        up = (
            states[p] == 'online'
            if cluster.is_host_agent(p)
            else any(domains.healthy(r) for r in items if r.get('stack') == f'{domains.AGENT_STACK}{p}')
        )
        mine = [
            {
                'name': c['name'],
                'display': c['display'],
                'live': c['state'] == 'live',
                'waiting': needs.waiting(c),
            }
            for c in comps
            if c['profile'] == p
        ]
        # mine: the viewer's own agent (an admin sees others' too, without their insides)
        row: Json = {'name': p, 'up': up, 'state': states[p], 'companions': mine, 'mine': scope.current().owns(p)}
        if cluster.is_host_agent(p):
            row['host'] = True  # root on the machine, above the people's agents
        agents.append(row)
    disk, _ = my_disk()
    system = []
    for key, path, label in (
        ('manage', '/manage', 'Manage agents'),
        ('services', '/services', 'Services'),
        ('config', '/config', 'Configs'),
        ('storage', '/storage', 'Storage'),
        ('secrets', '/secrets', 'Secrets'),
        ('notifications', '/notifications', 'Notifications'),
    ):
        if not scope.shown(f'page.{key}'):
            continue
        entry: Json = {'key': key, 'path': path, 'label': label}
        if key == 'services':
            entry['count'] = sum(1 for r in items if not domains.healthy(r))
        if key == 'manage':
            entry['count'] = sum(1 for j in store.jobs.recent(5) if j.get('state') in ('queued', 'running'))
        if key == 'storage' and disk:
            entry['note'] = f'{100 * disk["used"] / disk["size"]:.0f}%'
        system.append(entry)
    if scope.shown('overview.activity'):
        system.append({'key': 'activity', 'path': '/activity', 'label': 'Activity'})
    return {
        'attention': needs.count(comps, asking_chats()),
        'agents': agents,
        'colors': {p: a['color'] for p, a in cluster.agents().items() if p in profiles and a.get('color')},
        'allAgents': scope.shown('page.agents'),
        'system': system,
        'display': not display.load()['presenting'],
    }


def pool_used(sums: dict[str, Json | None]) -> int:
    """The agents' shared memory in use: the host agent's memory is the machine's, not the pool's."""
    return sum(
        (s.get('resources') or {}).get('usedMB') or 0 for n, s in sums.items() if s and not cluster.is_host_agent(n)
    )


def overview() -> Json:
    sums = cluster.summaries(shown_profiles())
    states = agent_states(sums)
    comps = shown_companions()
    out: Json = {}
    if scope.shown('overview.tiles'):
        tiles: Json = {
            'agents': {
                'online': sum(1 for s in states.values() if s == 'online'),
                'total': len(sums),
                'link': scope.shown('page.agents'),
                'off': [{'name': p, 'state': s} for p, s in states.items() if s != 'online'],  # named on the tile
            }
        }
        if comps:
            tiles['companions'] = {
                'live': sum(1 for c in comps if c['state'] == 'live'),
                'total': len(comps),
                'waiting': sum(needs.waiting(c) for c in comps),
                'link': store.companions.url(comps[0]['name']),
                'apps': sorted({a['name'] for c in comps for a in c['apps'] if a['connected'] is not False}),
                # the apps they are on, for their icons (not the paused ones)
                'appIds': sorted({a['id'] for c in comps for a in c['apps'] if a['state'] != 'paused'}),
            }
        disk, label = my_disk()
        if label:
            tiles['disk'], tiles['diskLabel'] = disk, label
        if scope.shown('agent.resources'):
            tiles['memory'] = {
                'usedMB': pool_used(sums),
                'poolMB': cluster.pool_mb(),
            }
        out['tiles'] = tiles
        out['converts'] = converts()
    if scope.shown('overview.needs'):
        out['needs'] = needs.needs(sums, comps, asking_chats())
        out['snoozed'] = store.inbox.snoozed(scope.current().email)  # the rows this person put off for later
    if scope.shown('overview.activity'):
        out['activity'] = _activity(comps, 40)[:14]
    if scope.shown('companion.pulls'):
        out['reviews'] = [r for r in (review_summary(c) for c in comps) if r]
    if scope.shown('overview.stacks') and scope.shown('page.services'):
        groups = domains.by_stack()
        out['stacks'] = {
            'at': store.watch.containers().get('at'),
            'rows': [
                _with_state(domains.stack(sid, groups[sid]), states)
                for _, sids in domains.by_domain(list(groups))
                for sid in sids
            ],
        }
    return out


# the Activity page's filters: the feed's kinds by what they are about (anything else is the agents')
ACTIVITY_GROUPS = {
    'storage': {'storage', 'alert', 'cleanup'},
    'deploys': {'deploy', 'secret', 'restart'},
}
ACTIVITY_FILTERS = ('all', 'storage', 'companions', 'agents', 'deploys', 'failed')
ACTIVITY_PAGE = 25


def _group(e: Json) -> str:
    if e['source'] != 'server' or e.get('kind') == 'companion':
        return 'companions'
    return next((g for g, kinds in ACTIVITY_GROUPS.items() if e.get('kind') in kinds), 'agents')


def _activity(comps: list[Companion], each: int) -> list[Json]:
    """The feed, newest first: the viewer's companions' events and, for an admin, the server's (storage, deploys,
    secrets, restarts; never its rescans), at most `each` of every source, each with the filter it falls under."""
    events: list[Json] = [
        {**e, 'source': c['name']} for c in comps for e in c['events'][:each] if e.get('kind') != 'live'
    ]
    if scope.shown('page.services'):
        events += [dict(e, source='server') for e in store.watch.events(None, each) if e.get('kind') != 'scan']
    return sorted(({**e, 'group': _group(e)} for e in events), key=lambda e: e.get('at') or 0, reverse=True)


def activity(show: str, page: int) -> Json:
    """A page of the whole feed (25 to a page, counted from 0) under one filter, with every filter's count."""
    events = _activity(shown_companions(), 200)
    counts = {f: len(events) for f in ACTIVITY_FILTERS}
    for f in ACTIVITY_FILTERS[1:]:
        counts[f] = sum(1 for e in events if (e.get('ok') is False if f == 'failed' else e['group'] == f))
    if show == 'failed':
        events = [e for e in events if e.get('ok') is False]
    elif show in ACTIVITY_FILTERS[1:]:
        events = [e for e in events if e['group'] == show]
    last = max(0, (len(events) - 1) // ACTIVITY_PAGE)
    page = min(max(page, 0), last)
    return {
        'events': events[page * ACTIVITY_PAGE : (page + 1) * ACTIVITY_PAGE],
        'total': len(events),
        'page': page,
        'counts': counts,
    }


SEARCH_EACH = 6  # results of each kind per companion


def search(q: str) -> Json:
    """What the site search finds besides pages: the viewer's own companions' cases and tasks (title or who asked),
    the people who asked, and pull requests (number or title). Each with where it opens."""
    words = q.strip()
    found: list[Json] = []
    if len(words) < 2:
        return {'results': found}
    for name, profile in cluster.companions().items():
        if not (scope.shown_companion(name) and scope.current().owns_companion(name)):
            continue
        base, display = f'/agents/{profile}/{name}', cluster.display_name(name)
        for t in store.companions.find(name, words, SEARCH_EACH):
            kind = 'Task' if (t.get('party') or 'owner') == 'owner' else 'Case'
            found.append(
                {
                    'kind': kind,
                    'label': t['title'],
                    'hint': f'{t.get("requester") or "You"} · {display}',
                    'to': f'{base}/cases/{t["id"]}',
                }
            )
        people = store.companions.tasks(name, 'all', 'any', None, 0, 0)['counts']['who']
        for who in [w for w in people if w['name'] and words.lower() in w['name'].lower()][:SEARCH_EACH]:
            found.append(
                {
                    'kind': 'Person',
                    'label': who['name'],
                    'hint': f'{who["count"]} asked · {display}',
                    'to': f'{base}#history',
                }
            )
        number = words.lstrip('#')
        pulls = [
            p
            for p in store.companions.companion(name).get('pulls') or []
            if (number.isdigit() and str(p.get('number')) == number) or words.lower() in (p.get('title') or '').lower()
        ]
        for p in pulls[:SEARCH_EACH]:
            found.append(
                {
                    'kind': 'Pull request',
                    'label': f'#{p["number"]} {p.get("title") or ""}',
                    'hint': display,
                    'to': f'{base}/pulls?pr={p["number"]}',
                }
            )
    return {'results': found}


def chat_link(p: str) -> str:
    """Chat opens the T3 app (your newest chat) for your own agent; the web page otherwise or before any chat."""
    return (scope.current().owns(p) and notify.newest_chat_link(p)) or cluster.links(p)['chat']


def now() -> Json:
    """How busy each of the viewer's own agents is, as counts read from its T3 database (cheap: the page polls it every
    few seconds). Never what the chats are about, and never someone else's agent, admins included."""
    if not scope.shown('overview.now'):
        return {'agents': []}
    mine = [p for p in shown_profiles() if scope.current().owns(p)]
    return {
        'agents': [{'name': p, 'chat': chat_link(p), **notify.live(p)} for p in mine],
        'at': time.time(),
    }


def waiting_cases(person: str) -> dict[str, Json]:
    """The decisions waiting on this person at their own companions, one per case (its task, else the decision
    itself), as their phone's notification shows it: who waits and where, never the message; a tap opens it."""
    scope.use(scope.of(person))
    try:
        out: dict[str, Json] = {}
        for c in shown_companions():
            if not scope.current().owns_companion(c['name']):
                continue
            for d in c['decisions']:
                if d['state'] != 'waiting':
                    continue
                key = f'{c["name"]}/{d["id"]}'
                out[f'{c["name"]}/{d["task"] or d["id"]}'] = {
                    'title': f'{c["display"]} needs your OK',
                    'body': f'{d["who"]} is waiting' if d['who'] else 'Open it to decide',
                    'url': f'/?decision={urllib.parse.quote(key, safe="")}',
                }
        for name in shown_profiles():  # the owner's Docket: a new mention or reply, one push each (never the text)
            if not scope.shown(f'own.{name}'):
                continue
            counts = (cluster.summary(name) or {}).get('docket') or {}
            if counts.get('mentions'):
                out[f'docket/{name}/{counts.get("mention_at") or 0}'] = {
                    'title': f'Docket on {name}',
                    'body': 'Someone mentioned you, or a companion answered you',
                    'url': f'/agents/{name}/docket?inbox=1',
                }
        return out
    finally:
        scope.use(scope.ADMIN)


def _print(value: object) -> str:
    return hashlib.sha1(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


def changes() -> dict[str, str]:
    """A fingerprint of each live screen the viewer may have open (/api/events tells the page which changed, so it
    refetches only those): the menu, the live board, Home (with the activity, the agents' states and cards), and
    each of their companions' pages (its tasks, decisions and events; not its heartbeat's clock)."""
    out = {
        'nav': _print(nav()),
        'now': _print(now()['agents']),
        'overview': _print({k: v for k, v in overview().items() if k != 'stacks'} | {'stacks': _stacks_seen()}),
    }
    for c in shown_companions():
        mine = scope.current().owns_companion(c['name'])
        shown = {k: c[k] for k in ('state', 'apps', 'tasks', 'events', 'polls', 'pulls', 'asks')}
        out[f'companion:{c["name"]}'] = _print(shown | {'decisions': c['decisions'] if mine else []})
    return out


def _stacks_seen() -> object:
    """The containers as Health draws them (not when the watcher last looked)."""
    return [(r['name'], r['state'], domains.healthy(r)) for r in store.watch.containers().get('items') or []]


BUSY = ('queued', 'working', 'waiting', 'paused')  # paused: a usage limit T3 resumes from on its own
Outcome = Literal['blocking', 'findings', 'clean', 'reviewing', 'failed', 'unreviewed', 'draft']


def outcome(p: Json) -> Outcome:
    """Where a PR stands, one answer each: the page counts, filters and words its verdict by it (pulls[].outcome)."""
    r = p.get('review')
    if not r:
        return 'draft' if p.get('draft') else 'unreviewed'
    if r.get('status') in BUSY:
        return 'reviewing'
    if r.get('status') != 'done':
        return 'failed'
    c = r.get('counts') or {}
    if c.get('blocking') or c.get('open_blocking'):
        return 'blocking'
    return 'findings' if c.get('findings') or c.get('open') else 'clean'


def review_summary(c: Companion) -> Json | None:
    """A companion's PR reviews at a glance: outcome counts and the batch under way; None when it reviews none."""
    pulls = c.get('pulls') or []
    if not pulls:
        return None
    counts: dict[str, int] = {}
    for p in pulls:
        counts[outcome(p)] = counts.get(outcome(p), 0) + 1
    run = sorted(
        ((p['review']['run'], p) for p in pulls if (p.get('review') or {}).get('run')), key=lambda x: x[0]['n']
    )
    now = next((p for r, p in run if not r['done'] and p['review'].get('status') in ('working', 'waiting')), None)
    return {
        'name': c['name'],
        'display': c['display'],
        'profile': c['profile'],
        'open': len(pulls),
        'counts': counts,
        'batch': {
            'of': len(run),
            'done': sum(1 for r, _ in run if r['done']),
            'now': {'number': now['number'], 'title': now['title']} if now else None,
        }
        if len(run) > 1
        else None,
    }


def agent_card(n: str, s: Json | None, comps: list[Companion]) -> Json:
    """`comps`: the viewer's companions (shown_companions); the card lists this agent's."""
    host = {'host': True} if cluster.is_host_agent(n) else {}
    if s is None:
        return {'name': n, 'online': False} | host
    links = cluster.links(n)
    r = s.get('resources') or {}
    card = {
        'name': n,
        'online': True,
        'mine': scope.current().owns(n),  # an admin sees others' cards without their ways in
        'onboarded': s.get('onboarded', True),
        'accounts': [{'key': k, 'label': label, **s['accounts'][k]} for k, label in cluster.ACCOUNTS.items()],
        'connectors': [{'key': k, **c} for k, c in s['connectors'].items()],
        # the host agent is reached by its T3 alone: no terminal, files or browser view behind the gate
        'links': {'chat': chat_link(n)}
        if host
        else {
            'chat': chat_link(n),
            'terminal': links['terminal'],
            'files': links['files'],
            'browser': links['browser'] if s.get('browserUp') else None,
        },
        'companions': [
            {
                'name': c['name'],
                'display': c['display'],
                'app': c['app'],
                'apps': [a['id'] for a in c['apps']],
                'live': c['state'] == 'live',
            }
            for c in comps
            if c['profile'] == n
        ],
    } | host
    if scope.shown('agent.resources') and r.get('usedMB') is not None:
        card['resources'] = {
            'usedMB': r['usedMB'],
            'limitMB': r.get('limitMB'),
            'running': r.get('running') or [],
            'waiting': r.get('waiting') or [],
            'paused': r.get('paused') or 0,
        }
    return card


def agents(host: str) -> Json:
    sums, comps = cluster.summaries(shown_profiles()), shown_companions()
    states = agent_states(sums)
    out: Json = {'agents': [agent_card(n, s, comps) | {'state': states[n]} for n, s in sums.items()]}
    if scope.shown('agent.resources'):
        out['memory'] = {
            'usedMB': pool_used(sums),
            'poolMB': cluster.pool_mb(),
        }
    return out


def agent(host: str, prof: str) -> Json:
    s, comps = cluster.summary(prof), shown_companions(prof)
    states = agent_states({prof: s})
    groups = domains.by_stack()
    sids = sorted(
        (sid for sid in groups if domains.domain_of(sid)[0] == prof), key=lambda x: domains.domain_of(x)[1] != 'agent'
    )
    out: Json = {
        'agent': agent_card(prof, s, comps) | {'state': states[prof]},
        'up': bool(s)
        if cluster.is_host_agent(prof)
        else bool(sids) and all(domains.healthy(r) for sid in sids for r in groups[sid]),
        'companions': [
            {
                'name': c['name'],
                'display': c['display'],
                'app': c['app'],
                'apps': c['apps'],
                'state': c['state'],
                'tasks': c['task_count'],  # all of them, not the window
                'working': sum(1 for t in c['tasks'] if t['status'] == 'working'),
                'waiting': needs.waiting(c),
            }
            for c in comps
        ],
    }
    on_host = cluster.is_host_agent(prof)
    # the host agent has no container stack and no person's disk: its owner's disk is their container agent's
    if scope.shown('agent.containers') and not on_host:
        out['containers'] = [_with_state(domains.stack(sid, groups[sid]), states) for sid in sids]
    per_person = cluster.storage_mode() == 'per-person' and not on_host
    out['disk'] = store.watch.people().get(cluster.owner(prof)) if per_person else None
    out['convert'] = None if on_host else next(iter(converts(prof)), None)
    out['owner'] = (cluster.agents().get(prof) or {}).get('owner', '')
    out['mine'] = scope.current().owns(prof)  # as the routes' own.{0} gate decides it
    return out


def accounts(host: str, prof: str, page: Json) -> Json:
    """The agent's own Accounts page minus hidden items, plus its browser link."""
    if not scope.shown('agent.env'):
        page.pop('env', None)
    page['browserUrl'] = cluster.links(prof)['browser'] if page.get('browserUp') else None
    return page


CASE_ITEM = ('seq', 'kind', 'state', 'at', 'to', 'label', 'text', 'files', 'private', 'note', 'action', 'details',
             'side', 'question', 'where', 'attachments', 'history')  # fmt: skip


def _case_item(it: Json) -> Json:
    """A ledger item as the Cases tab shows it (contract: companion/bot/ledger.py); Slack ids stay behind."""
    out = {k: it[k] for k in CASE_ITEM if it.get(k) not in (None, '', [])}
    out['history'] = [[h[0], h[1]] for h in it.get('history') or []]
    return out


def _channel_names(name: str) -> dict[str, str]:
    """{channel id: its name} for the companion's chat app channels."""
    return {c['id']: c['name'] for c in store.companions.channels(name) or []}


SLACK_CHANNEL = re.compile(r'/archives/([A-Z0-9]+)/')


def asked_in(source: str, names: dict[str, str]) -> str:
    """Where someone asked, from the link to their message: '#ask-tech', 'a DM' or '' (unknown, or not Slack). An
    errand's own thread is in your DM, so its place is only ever this."""
    m = SLACK_CHANNEL.search(source)
    if not m:
        return ''
    ch = m[1]
    if ch.startswith('D'):
        return 'a DM'
    return f'#{names[ch]}' if ch in names else 'a channel' if ch.startswith('C') else 'a group DM'


def _task_view(task: store.companions.Task, profile: str, poll_of: dict[str, str], names: dict[str, str]) -> Json:
    """A task card as the page shows it: times as epochs, its T3 link, who and where, its ledger and route."""
    t: Json = {
        **task,
        'where': asked_in(task.get('source') or '', names),
        'startedAt': epoch(task.get('started')),
        'endedAt': epoch(task.get('ended')) or None,
        'resumesAt': float(task['resumes_at']) if task.get('resumes_at') else None,
        't3': notify.thread_link(profile, task['thread']) if task.get('thread') else '',
    }
    # who it is with and where it stands (companion/bot/machine.py), and its ledger: every message in and out
    t['party'], t['phase'], t['caseLink'] = (
        t.pop('party', None) or 'owner',
        t.pop('phase', None) or '',
        t.pop('case_link', None) or '',
    )
    t['items'] = [_case_item(it) for it in t.get('items') or []]
    # where its T3 chat started and why (companion/bot/projects.py)
    project, by, why = (t.pop(k, None) or '' for k in ('project', 'route_by', 'route_why'))
    t['route'] = {'project': project, 'by': by, 'why': why} if project else None
    t.pop('started', None), t.pop('ended', None), t.pop('resumes_at', None)
    # the audit (from a companion new enough to record it): who started it, how, who approved it
    t['startedBy'], t['via'], t['approvedBy'] = (t.pop(k, None) or '' for k in ('started_by', 'via', 'approved_by'))
    t['poll'] = poll_of.get(t['id'])
    return t


def companion_cases(name: str, show: str, limit: int) -> Json:
    """A page of the companion's cases (needs you, open or all, newest first) and every filter's count, counted in
    its database."""
    f: store.companions.CaseShow = 'you' if show == 'you' else 'open' if show == 'open' else 'all'
    page = store.companions.cases(name, f, limit)
    profile, names = cluster.companions().get(name, ''), _channel_names(name)
    cases = []
    for case in page['cases']:
        view = _task_view(case, profile, {}, names)
        view['needsYou'] = view.pop('needs_you')  # the open and needs-you filters' own test, per case
        cases.append(view)
    return {'counts': page['counts'], 'total': page['total'], 'cases': cases}


def companion_tasks(name: str, kind: str, outcome: str, who: str, page: int, limit: int) -> Json:
    """A page of the companion's tasks under History's filters (who: '*' anyone, 'me' you, '@Name' a person), and
    every filter's count over all its tasks, counted in its database. Its tasks come brief: …/tasks/:id has the rest."""
    k = kind if kind in store.companions.TASK_KINDS else 'all'
    o = outcome if outcome in store.companions.TASK_OUTCOMES else 'any'
    asker = '' if who == 'me' else who[1:] if who.startswith('@') else None
    found = store.companions.tasks(name, k, o, asker, page, limit)
    profile, names = cluster.companions().get(name, ''), _channel_names(name)
    tasks = [{**_task_view(t, profile, {}, names), 'brief': True} for t in found['tasks']]
    return {'counts': found['counts'], 'total': found['total'], 'page': found['page'], 'tasks': tasks}


def companion_task(name: str, task_id: str) -> Json:
    """One task as the companion page shows it, with its whole ledger and conversation (a brief one's, on demand)."""
    found = store.companions.task(name, task_id)
    if found is None:
        raise LookupError(task_id)
    task, polls = found
    polled = {p['task']: p['id'] for p in polls}
    return _task_view(task, cluster.companions().get(name, ''), polled, _channel_names(name))


LEDGER_SHOWN = 40  # the newest tasks the companion page carries whole (open ones always)
OPEN = ('working', 'waiting', 'paused')


def _brief(t: Json) -> Json:
    """An older closed task without its ledger: its last item (when it last moved) and `brief`."""
    return {**t, 'conversation': [], 'items': t['items'][-1:], 'brief': True}


def _faces(people: list[dict[str, str]], tasks: list[store.companions.Task]) -> Json:
    """The pictures the chat app has, for the case views: people by name (its people list, else their saved lines),
    the companion's own icon and the owner's (the newest saved lines'); '' where none."""
    out: Json = {'people': {}, 'companion': '', 'owner': ''}
    for t in tasks:  # newest first
        for line in reversed(t['conversation']):
            url, kind = line.get('avatar') or '', line.get('kind')
            if url and kind in ('companion', 'owner'):
                out[kind] = out[kind] or url
            elif url and kind == 'person':
                out['people'].setdefault(line.get('who') or '', url)
    out['people'].update({p['name']: p['avatar'] for p in people if p.get('avatar')})
    return out


def _companion_health(hb: Heartbeat, apps: list[AppLink]) -> Json:
    return {
        'connected': hb.get('connected'),  # to all its chat apps (false when any one is down)
        'down': [a['name'] for a in apps if a['state'] == 'down'],  # which of them, by their channel state
        'workspace': hb.get('workspace') or '',
        'channels': len(hb.get('channels') or []),
        'people': len(hb.get('people') or []),
        'agentUp': hb.get('agent_up'),  # reaches the agent's T3 (None: a companion too old to say)
    }


def companion(name: str) -> Json:
    c = store.companions.companion(name, detail=True)
    settings = store.companions.settings(name)
    poll_of = {p['task']: p['id'] for p in c['polls']}
    names = _channel_names(name)
    tasks = [_task_view(t, c['profile'], poll_of, names) for t in c['tasks']]
    tasks = [t if i < LEDGER_SHOWN or t['status'] in OPEN else _brief(t) for i, t in enumerate(tasks)]
    hb = c['heartbeat']
    mode = next(
        ({o['value']: o['label'] for o in f.get('options', [])}.get(v, v) for f, v in settings if f['key'] == 'mode'),
        hb.get('mode', ''),
    )
    out: Json = {
        'name': name,
        'app': c['app'],
        'apps': c['apps'],
        'display': c['display'],
        'problem': c['problem'],
        'profile': c['profile'],
        'state': c['state'],
        'needsYou': needs.waiting(c),  # the menu's count for it: tasks and requests waiting on the owner
        'since': hb.get('since'),
        'seen': hb.get('at'),
        'mode': mode,
        'templateUpdate': c['template_update'],
        'tasks': tasks,
        'caseCounts': store.companions.cases(name, 'all', 0)['counts'],  # counted, not loaded
        'taskCount': store.companions.tasks(name, 'all', 'any', None, 0, 0)[
            'total'
        ],  # all of them, not `tasks`' window
        'events': c['events'][:200],
        'sentThisWeek': [
            e for e in c['events'] if e.get('kind') in ('sent', 'files') and time.time() - e['at'] < 7 * DAY
        ],
        'mine': scope.current().owns_companion(name),
    }
    if not out['mine']:  # an admin checking on someone else's companion: its health and counts, not its work
        out.update(tasks=[], events=[], sentThisWeek=[])
        out['health'] = _companion_health(hb, c['apps'])
        return out
    if scope.shown('companion.delivered'):
        out['delivered'] = [e for e in c['events'] if e.get('kind') in ('sent', 'files')][:100]
    if scope.shown('companion.polls'):
        out['polls'] = c['polls']
    if scope.shown('companion.pulls') and hb.get('github'):
        by_id = {t['id']: t for t in tasks}
        for p in c['pulls']:
            reviewed = by_id.get((p.get('review') or {}).get('task'))
            if reviewed:
                p['review'].update(t3=reviewed['t3'], slack=reviewed['slack'])
        me = next((v for f, v in settings if f['key'] == 'github_user'), '') or ''
        out['pulls'] = {'github': hb['github'], 'me': me, 'items': [dict(p, outcome=outcome(p)) for p in c['pulls']]}
    if scope.shown('companion.approvals') and scope.current().owns_companion(name):  # theirs; never an admin's view
        out['decisions'] = store.companions.decisions(name)
    out['faces'] = _faces(hb.get('people') or [], c['tasks'])
    if scope.shown('companion.ask') and hb.get('channels') is not None:
        out['channels'] = hb.get('channels')
    out['health'] = _companion_health(hb, c['apps'])
    if scope.shown('companion.settings'):
        people = [{'value': p['id'], 'label': p['name'], 'avatar': p.get('avatar', '')} for p in hb.get('people') or []]
        out['settings'] = [
            dict(f, value=v, **({'options': people} if f['type'] in ('people', 'links') else {})) for f, v in settings
        ]
    return out


def companion_secrets(name: str) -> Json:
    """The companion's own secrets that its owner sets, by group (secrets-map.json: what each connects it to; one in no
    group, the agent bridge key agentctl makes, isn't shown on its page: admins still find it under Secrets)."""
    prefix = f'companions/{name}/'
    groups = store.secrets.companion_groups()
    items = [
        s for s in store.secrets.all_secrets() if s['name'].startswith(prefix) and s['name'][len(prefix) :] in groups
    ]
    present = {s['name'] for s in items}
    missing = [
        {'name': n, 'label': info.get('label', ''), 'about': info.get('about', ''), 'how': info.get('how', '')}
        for n, info in store.secrets.secrets_map().items()
        if n.startswith(prefix) and n not in present and n[len(prefix) :] in groups
    ]
    shown = ('name', 'label', 'about', 'how', 'modified')
    known = store.secrets.secrets_map()

    def item(s: Json, is_set: bool) -> Json:
        file = s['name'][len(prefix) :]
        # required: the map's own flag; an optional one missing stops nothing
        required = bool(known.get(s['name'], {}).get('required'))
        return {k: s.get(k) for k in shown} | {'file': file, 'set': is_set, 'group': groups[file], 'required': required}

    return {'items': [item(s, True) for s in items] + [item(m, False) for m in missing]}


def companion_routing(name: str) -> Json:
    """Where its notices to the owner go: each kind's destination, the rules in order (and any the bot leaves out),
    and the apps and home they can name."""
    r = store.companion_config.routing(name)
    return {
        'notices': r['notices'],
        'rules': r['rules'],
        'broken': r['broken'],
        'apps': cluster.apps(name),
        'home': store.companion_config.read(name)['home'],
    }


def companion_routing_try(name: str, b: Json) -> Json:
    """A dry run: where a notice of `kind` about the example work in `b` would go now, decided as the bot decides
    (policy.decide over the saved config; reachable: the channels live now). Also every kind's place (`notices`) and
    the rule that decides each kind of action (`first`: its id, or None). `b['rule']`: an unsaved rule, tried in place
    of the saved one with its id, else after the others; its id reads '' when it has none yet."""
    apps = cluster.apps(name)
    kind = b.get('kind')
    if kind not in policy.KINDS:
        raise ValueError('Pick a kind of notice.')
    by: Literal['owner', 'person'] = 'owner' if b.get('by') == 'owner' else 'person'
    event: policy.Event = {
        'origin': b['origin'] if b.get('origin') in apps else '',
        'work': b['work'] if b.get('work') in policy.WORKS else 'task',
        'by': by,
        'access': by == 'owner' or b.get('access') is True,
        'project': str(b.get('project') or ''),
        'text': str(b.get('text') or ''),
    }
    r = store.companion_config.routing(name)
    rules = r['rules']
    if isinstance(b.get('rule'), dict):
        old = next((x for x in rules if x['id'] == b['rule'].get('id')), None)
        at = old['position'] if old else max((x['position'] for x in rules), default=-1) + 1
        draft, why = policy.rule({**b['rule'], 'id': old['id'] if old else '0', 'position': at}, apps)
        if not draft:
            raise ValueError(f'Not a rule yet: {"; ".join(why)}.')
        if not old:
            draft['id'] = ''
        rules = [draft if x is old else x for x in rules] + ([] if old else [draft])
    live = [a['id'] for a in store.companions.companion(name)['apps'] if a['state'] == 'live']
    home = store.companion_config.read(name)['home']

    def where(k: policy.NoticeKind) -> Json:
        d = policy.decide(k, event, rules, r['notices'], home, live)
        to = (event['origin'] or home) if d['to'] == policy.ORIGIN else d['to']
        return {'to': to, 'origin': d['to'] == policy.ORIGIN, 'why': d['why']}

    first = {do: (x['id'] if (x := policy.first(event, rules, do)) else None) for do in policy.DOS}
    return where(kind) | {'notices': {k: where(k) for k in policy.KINDS}, 'first': first}


def companion_logs(name: str) -> Json:
    text, at = store.companions.log_tail(name)
    return {'text': text, 'at': at}


def services() -> Json:
    groups = domains.by_stack()
    out: Json = {'domains': [], 'other': []}
    for prof, sids in domains.by_domain(list(groups)):
        stacks = [domains.stack(sid, groups[sid]) for sid in sids]
        if prof:
            out['domains'].append({'profile': prof, 'stacks': stacks})
        else:
            out['other'] = stacks
    return out


def configs() -> Json:
    stacks = {s['id']: s for s in store.stacks.stacks()}
    out: Json = {'domains': [], 'other': []}
    for prof, sids in domains.by_domain(list(stacks)):
        rows = []
        for sid in sids:
            role = domains.domain_of(sid)[1]
            rows.append(
                {
                    'id': sid,
                    'label': domains.stack_label(sid),
                    'profile': prof,
                    'role': role,
                    'modified': stacks[sid]['modified'],
                    'companion': role if role not in (None, 'agent') and role in cluster.companions() else None,
                }
            )
        if prof:
            out['domains'].append({'profile': prof, 'stacks': rows})
        else:
            out['other'] = rows
    return out


def config(sid: str) -> Json:
    if sid not in {s['id'] for s in store.stacks.stacks()}:
        raise LookupError(sid)
    prof, role = domains.domain_of(sid)
    if prof and not scope.shown(f'profile.{prof}'):
        raise LookupError(sid)
    return {
        'id': sid,
        'label': domains.stack_label(sid),
        'role': role,
        'text': store.stacks.read(sid),
        'path': f'{cluster.data_dir()}/rendered/compose/{sid}/docker-compose.yml',
        'deploys': [e for e in store.watch.events({'deploy'}, 50) if e.get('title', '').startswith(sid + ' ')][:6],
    }


def people_disks() -> list[Json]:
    """[{email, agents, size?, ...}]: each person in scope with their disk and the agents on it."""
    disks, shown = store.watch.people(), set(shown_profiles())
    return [
        {'email': email, 'agents': [a for a in ids if a in shown], **(disks.get(email) or {})}
        for email, ids in cluster.owners().items()
        if scope.shown(f'person.{email}') and any(a in shown for a in ids)
    ]


def my_disk() -> tuple[Json | None, str]:
    """(disk, label) for the overview: the shared pool, or the person's own disk."""
    if cluster.storage_mode() == 'per-person':
        if scope.current().admin:
            return None, ''
        return store.watch.people().get(scope.current().email), 'Your disk'
    return (store.watch.usage().get('pool'), 'Server disk') if scope.shown('storage.manage') else (None, '')


CONVERT_FIELDS = ('state', 'at', 'why', 'data', 'copied', 'rate', 'eta', 'passes', 'fresh', 'busy', 'agents', 'running')


def disk_images() -> list[Json]:
    """Every disk image (an admin's: it's ops) with its real size; an unused one with what a look inside found."""
    out = []
    for i in store.watch.usage().get('images') or []:
        row = dict(i)
        if not i.get('used'):
            row['peek'] = store.watch.peek(i['person'])
        out.append(row)
    return out


def converts(agent: str | None = None) -> list[Json]:
    """The ext4 -> btrfs conversions under way that the viewer may see (an admin every disk: it's ops; a person their
    own), or only the one holding `agent`."""
    viewer, out = scope.current(), []
    for disk, c in sorted((store.watch.usage().get('converts') or {}).items()):
        if agent is not None and agent not in (c.get('agents') or []):
            continue
        if agent is None and not (viewer.admin or any(viewer.sees_person(o) for o in c.get('owners') or [])):
            continue
        out.append({'disk': disk, **{k: c[k] for k in CONVERT_FIELDS if k in c}})
    return out


def storage() -> Json:
    u = store.watch.usage()
    mode = cluster.storage_mode()
    out: Json = {
        'reported': bool(u),
        'mode': mode,
        'manage': scope.shown('storage.manage'),
        'pool': u.get('pool') if mode == 'shared' and scope.shown('storage.manage') else None,
        'people': people_disks() if mode == 'per-person' else [],
        'converts': converts(),
        'images': disk_images() if scope.shown('storage.manage') else [],
        'events': store.watch.events({'cleanup', 'alert', 'scan', 'restart', 'storage'}, 30)
        if scope.shown('storage.manage')
        else [],
    }
    scan = u.get('scan') or {}
    if scan.get('stored'):  # an older scan measured file sizes, not what they take on disk
        items, profs = scan.get('items') or [], []
        for prof in shown_profiles():
            mine = [i for i in items if i.get('agent', i.get('profile')) == prof]
            total = next((i['bytes'] for i in mine if i['path'] == ''), 0)
            if total:
                profs.append(
                    {
                        'name': prof,
                        'total': total,
                        'top': sorted(
                            (
                                {'path': i['path'], 'bytes': i['bytes']}
                                for i in mine
                                if i['path'] and '/' not in i['path']
                            ),
                            key=lambda i: -i['bytes'],
                        ),
                        'biggest': biggest(mine),
                    }
                )
        out['scan'] = {'at': scan.get('at'), 'took': scan.get('took', 0), 'profiles': profs}
        if out['pool'] and scope.shown('storage.manage'):
            out['scan']['reconcile'] = reconcile(out['pool'], scan)
    return out


FOLDER_HINTS = {
    'home/.local/share/docker': "Docker inside the agent: images, containers and volumes (cleanup prunes what's unused)",
    'home/.local/share': 'Tool data, including Docker inside the agent',
    'home/.cache': 'Tool and package caches; they rebuild themselves',
    'home/.bun': "Bun's package store, shared by every node_modules",
    'home/.t3': 'T3: chats, attachments and its runtime',
    'home/.codex': 'Codex sessions and history',
    'home/.npm': 'npm cache',
    'home/.claude': 'Claude Code sessions and settings',
    'workspace/worktrees': 'Worktrees for agent chats; idle ones are removed',
    'linuxbrew': 'Homebrew tools',
}


def folder_hint(path: str) -> str:
    """One line on what a folder is, for the Storage screen."""
    for prefix, hint in FOLDER_HINTS.items():
        if path == prefix or path.startswith(prefix + '/'):
            return hint
    parts = path.split('/')
    if parts[0] == 'home' and len(parts) > 1 and not parts[1].startswith('.'):
        return "A scratch folder in the agent's home; node_modules and venvs go after 2 days untouched"
    if parts[0] == 'workspace' and len(parts) == 2:
        return 'A repository the agent works in'
    return ''


def biggest(rows: list[Json], n: int = 6, dominant: float = 0.6) -> list[Json]:
    """The largest second-level folders, each named by the subfolder holding most of it (home/.local becomes
    home/.local/share/docker when that is 13 of its 14 GB)."""
    sizes = {i['path']: i['bytes'] for i in rows if i['path']}
    out = []
    for path, size in sizes.items():
        if path.count('/') != 1:
            continue
        name = path
        while True:
            kids = [
                (p, b) for p, b in sizes.items() if p.startswith(name + '/') and p.count('/') == name.count('/') + 1
            ]
            big = max(kids, key=lambda k: k[1], default=None)
            if not big or big[1] < dominant * size:
                break
            name = big[0]
        out.append({'path': name, 'bytes': sizes[name], 'hint': folder_hint(name)})
    return sorted(out, key=lambda i: -i['bytes'])[:n]


def reconcile(pool: Json, scan: Json) -> Json | None:
    """How the agents' stored bytes add up to the pool's used figure: the disk's own bookkeeping, and the change since
    the scan."""
    at_scan = sum((scan.get('units') or {}).values())
    folders = sum(i['bytes'] for i in scan.get('items') or [] if i.get('path') == '')
    if not at_scan or not folders:
        return None
    return {
        'now': pool['used'],
        'atScan': at_scan,
        'folders': folders,
        'overhead': max(0, at_scan - folders),
        'since': pool['used'] - at_scan,
    }


def manage() -> Json:
    """The admin's agent management: every agent with its limits and disk, disk sizing, and the jobs."""
    cfg, u = cluster.load(), store.watch.usage()
    st = cfg.get('storage') or {}
    per_person = st.get('mode') == 'per-person'
    defaults = cfg.get('defaults') or {}
    items = store.watch.containers().get('items') or []
    last = u.get('scan') or {}
    scan = {i.get('agent'): i['bytes'] for i in last.get('items') or [] if i.get('path') == '' and last.get('stored')}
    people = store.watch.people()
    agents = []
    for a in cfg.get('agents') or []:
        rows = [r for r in items if r.get('stack') == f'{domains.AGENT_STACK}{a["id"]}']
        state = 'up' if rows and all(domains.healthy(r) for r in rows) else 'starting' if rows else 'down'
        agents.append(
            {
                'id': a['id'],
                'owner': a.get('owner', ''),
                'memory': a.get('memory', ''),
                'cpus': a.get('cpus', 0),
                'customMemory': bool(defaults) and a.get('memory') != defaults.get('memory'),
                'customCpus': bool(defaults) and a.get('cpus') != defaults.get('cpus'),
                'state': state,
                'used': scan.get(a['id']),
                'disk': people.get((a.get('owner') or '').lower()) if per_person else None,
            }
        )
    return {
        'agents': agents,
        'owners': sorted({a['owner'] for a in agents if a['owner']}),
        'defaults': defaults,
        'storage': {
            'mode': st.get('mode', 'shared'),
            'personSize': st.get('person_size', ''),
            'hostReserve': st.get('host_reserve', '15%'),
            'host': u.get('pool') if per_person else None,
            'pool': None if per_person else u.get('pool'),
            'people': [{'email': e, 'agents': ids, **(people.get(e) or {})} for e, ids in cluster.owners().items()]
            if per_person
            else [],
        },
        'jobs': store.jobs.recent(),
        'watcher': store.watch.alive(),
        'access': access_setup(cfg),
    }


def access_setup(cfg: Json) -> Json:
    """What adding an agent involves here: who it can be for, and how people reach it."""
    auth = cfg.get('auth') or {}
    return {
        'mode': auth.get('mode', ''),
        'cloudflare': auth.get('mode') == 'cloudflare-access' or auth.get('ingress') == 'cloudflared',
        'published': cluster.any_published(cfg),
        'fixedOwner': cluster.fixed_owner(cfg),
    }


def effect(s: Json) -> str:
    if not s['known']:
        return 'Not mapped yet: nothing happens on change.'
    parts = []
    for r in s['apply']:
        if 'copy' in r:
            parts.append('copied into the agent')
        elif 'restart' in r:
            parts.append(f'restarts {r["restart"].rstrip("-")}')
    return ('On change: ' + ', '.join(parts) + '.') if parts else (s['note'] or 'Read when used: nothing to apply.')


def kinds(s: Json) -> list[str]:
    """What a change does, as filter categories: restart, copy, read or unmapped."""
    if not s['known']:
        return ['unmapped']
    found = set()
    for r in s['apply']:
        if 'copy' in r:
            found.add('copy')
        elif 'restart' in r:
            found.add('restart')
    return sorted(found) or ['read']


def secrets() -> Json:
    items = [
        {k: s[k] for k in ('name', 'label', 'used_by', 'about', 'how', 'modified', 'versions', 'group')}
        | {'effect': effect(s), 'kinds': kinds(s)}
        for s in store.secrets.all_secrets()
    ]
    return {'items': items, 'events': store.secrets.events(20)}


def notifications() -> Json:
    """The signed-in person's own phone: its settings, their agents being watched, and their own recent pushes."""
    person = scope.person()
    s = notify.load(person) if person else dict(notify.DEFAULTS)
    shown = [p for p in shown_profiles() if cluster.owner(p) == person]  # pings go to an agent's owner only
    watch = notify.watcher.status if notify.watcher else {}
    recent = [
        {
            'at': r['at'],
            'kind': 'sent' if r['ok'] else 'failed',
            'ok': r['ok'],
            'title': r['title'] + (f' · {r["subtitle"]}' if r.get('subtitle') else ''),
            'detail': r['body'] if r['ok'] else f'not sent: {r["detail"]}',
        }
        for r in (notify.history(person) if person else [])
    ][:15]
    return {
        'configured': bool(notify.BARK),
        'barkUp': notify.server_up(),
        'barkPublic': BARK_PUBLIC,
        'person': person,
        'agents': len(shown),
        'watching': sum(1 for n in shown if watch.get(n) == 'watching'),
        'settings': {
            'deviceKey': s['device_key'],
            'minMinutes': s['min_minutes'],
            'muted': s['muted'],
            'encrypt': s['encrypt'],
            'encKey': s['enc_key'],
        },
        'recent': recent,
    }


def display_settings() -> Json:
    s = display.load()
    groups: dict[str, list[Json]] = {}
    for g, key, label, _ in display.items():
        groups.setdefault(g, []).append({'key': key, 'label': label, 'mode': display.mode(key, s)})
    return {'presenting': s['presenting'], 'groups': [{'name': g, 'items': i} for g, i in groups.items()]}
