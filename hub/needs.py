"""What needs the owner's decision or a fix, most urgent first."""

import re
import time
from collections.abc import Iterable, Iterator
from typing import Any, Literal

import cluster
import domains
import scope
import store
from shapes import Json, epoch, link, post
from store.companions import Companion, ShownDecision

Need = tuple[str, Json]  # (the display key it is about, the item)

DAY = 86400
T3_WAIT_WARN_H = 6  # past the updater's own wait (wait_hours, 4 by default), after which it restarts T3 anyway
Tone = Literal['bad', 'warn', 'info']
TONE_ORDER: dict[Tone, int] = {'bad': 0, 'warn': 1, 'info': 2}
WAITING_LABEL = {
    'approval': 'Approve a change',
    'send': 'Send the reply',
    'login': 'Send a login',
    'answer': 'Answer a question',
}
WAITING_ICON = {'approval': 'alert', 'send': 'send', 'login': 'key', 'answer': 'chat'}
DECIDED_HERE = {'approval', 'send', 'login'}  # the companion page's Approvals take these (companion/bot/decisions.py)


def _item(
    about: str,
    tone: Tone,
    icon: str,
    title: str,
    detail: str,
    actions: Iterable[Json] = (),
    since: float | None = None,
    count: int = 0,
    to: str | None = None,
    who: str = '',
    companion: Companion | None = None,
) -> Need:
    """`about` is the display key the item concerns; it is dropped when that key is hidden. `count`: how many things
    waiting on the owner it stands for (see `count`); 0 for what is worth a look but waits on no one. `to`: where its
    row opens; `who`: the person it keeps waiting ('' when only the owner); `companion`: the one it is about."""
    return about, {
        'tone': tone,
        'icon': icon,
        'title': title,
        'detail': detail,
        'since': since,
        'actions': list(actions),
        'count': count,
        'to': to,
        'who': who,
        'companion': {'name': companion['name'], 'display': companion['display'], 'app': companion['app']}
        if companion
        else None,
    }


def _loose(c: Companion) -> int:
    """Requests and drafts waiting on the owner's OK with no task of their own; only the owner sees them."""
    return c['asks'] if scope.current().owns_companion(c['name']) else 0


def waiting(c: Companion) -> int:
    """What waits on the owner at a companion: its tasks waiting on them, and its loose decisions."""
    return sum(1 for t in c['tasks'] if t['status'] == 'waiting') + _loose(c)


def _down(c: Companion) -> bool:
    return c['state'] not in ('live', 'unconfigured')


# each of the viewer's own agents: how many T3 chats ask them something, and where to answer
Asking = dict[str, tuple[int, str]]


def _asking(chats: Asking) -> Iterator[Need]:
    for name, (n, chat) in chats.items():
        if n:
            title = f'{name}: {n} chat{"s" if n > 1 else ""} asking you'
            why = 'T3 waits for your answer or approval.'
            yield _item(
                f'profile.{name}', 'warn', 'chat', title, why, [link('Open T3', chat, 'arrow', True)], count=n, to=chat
            )


def _open_decisions(c: Companion) -> list[ShownDecision]:
    """The decisions waiting at the viewer's own companion (one being acted on too: it still counts), else none."""
    return c['decisions'] if scope.current().owns_companion(c['name']) and scope.shown('companion.approvals') else []


def _companions(comps: list[Companion]) -> Iterator[Need]:
    for c in comps:
        nice, about, app = c['display'], f'companion.{c["name"]}', c['app_name']
        if c['state'] == 'unconfigured':
            made = 'app' if c['app'] == 'slack' else 'bot'
            why = f'Its {app} {made} or secrets are missing. Your agent can set it up: ask it in T3.'
            settings = link('Secrets', f'{c["url"]}#secrets', 'key')
            yield _item(about, 'info', 'bot', f'{nice} is not set up yet', why, [settings], to=settings['href'])
        elif _down(c):
            down = ' and '.join(a['name'] for a in c['apps'] if a['state'] == 'down') or app
            where = 'offline' if c['state'] == 'offline' else f'disconnected from {down}'
            restart = post('Restart', f'/api/companions/{c["name"]}/restart', 'power')
            yield _item(
                about,
                'bad',
                'bot',
                f'{nice} is {where}',
                'It cannot take or finish tasks.',
                [restart],
                c['heartbeat'].get('at'),
                count=1,
                to=c['url'],
                companion=c,
            )
        else:
            for a in c['apps']:
                channels = link('Channels', f'{c["url"]}#channels', 'chat')
                to = channels['href']
                if a['state'] == 'needs_setup':
                    why = f'It works on its other apps meanwhile ({a["detail"]}).'
                    yield _item(about, 'info', 'bot', f'{nice} waits for its {a["name"]} setup', why, [channels], to=to)
                elif a['state'] == 'pairing':
                    why = f'Open your {a["name"]} bot and press Start: until then it cannot write to you there.'
                    yield _item(about, 'info', 'bot', f'{nice} waits for you on {a["name"]}', why, [channels], to=to)
        decisions = _open_decisions(c)
        faces = {p['name']: p.get('avatar') or '' for p in c['heartbeat'].get('people') or []}
        for t in c['tasks']:
            if t['status'] != 'waiting':
                continue
            by = 'for' if t.get('kind') == 'errand' else 'started by'
            who = f' · {by} {t["requester"]}' if t.get('requester') else ''
            title = f'{WAITING_LABEL.get(t["waiting"], "Needs you")}: {t["title"]}'
            open_slack = [link(f'Open in {app}', t['slack'], c['app'], True)] if t.get('slack') else []
            # approvals, replies and logins are decided on the companion's page; a question still needs the chat
            here = [link('Decide here', f'{c["url"]}#work', 'check')] if t['waiting'] in DECIDED_HERE else []
            yield _with_decisions(
                _item(
                    about,
                    'warn',
                    WAITING_ICON.get(t['waiting'], 'alert'),
                    title,
                    f'{nice}{who}',
                    [*here, *open_slack],
                    epoch(t['started']),
                    count=1,
                    to=f'{c["url"]}#work',
                    who=t.get('requester') or '',
                    companion=c,
                ),
                [d for d in decisions if d['task'] == t['id']],
                faces,
            )
        loose = _loose(c)
        if loose:
            title = f'{nice}: {loose} request{"s" if loose > 1 else ""} for your OK'
            decide = link('Decide here', f'{c["url"]}#work', 'check')
            why = 'Requests and drafts with no task of their own.'
            yield _with_decisions(
                _item(about, 'warn', 'alert', title, why, [decide], count=loose, to=decide['href'], companion=c),
                [d for d in decisions if not d['task']],
                faces,
            )
        waiting_tasks = {t['id'] for t in c['tasks'] if t['status'] == 'waiting'}
        ahead = [d for d in decisions if d['task'] and d['task'] not in waiting_tasks]
        if ahead:  # its task is not marked waiting yet: shown, not counted, until the companion catches up
            why = 'Its task is not marked as waiting yet.'
            decide = link('Decide here', f'{c["url"]}#work', 'check')
            title = f'{nice}: {len(ahead)} more for your OK'
            yield _with_decisions(
                _item(about, 'warn', 'alert', title, why, [decide], to=decide['href'], companion=c), ahead, faces
            )


def _with_decisions(need: Need, decisions: list[ShownDecision], faces: dict[str, str]) -> Need:
    """A counted item with the decisions it stands for, each its own row in the inbox (the count stays the item's),
    each with the picture of whom it is for or from (`faces`: the chat app's people by name; '' when none)."""
    if decisions:
        need[1]['decisions'] = [{**d, 'avatar': faces.get(d['who'], '')} for d in decisions]
    return need


def _full(pool: Json, about: str, title: str) -> Iterator[Need]:
    pct = 100 * pool['used'] / pool['size']
    if pct >= 80:
        free = f'{pool["avail"] / 2**30:.1f} GB left of {pool["size"] / 2**30:.0f} GB.'
        actions = [post('Clean up now', '/api/storage/cleanup', 'broom'), link('Storage', '/storage', 'arrow')]
        tone: Tone = 'bad' if pct >= 90 else 'warn'
        yield _item(about, tone, 'disk', f'{title} {pct:.0f}% full', free, actions, count=1, to='/storage')


def _storage() -> Iterator[Need]:
    usage = store.watch.usage()
    if not usage:
        return
    if cluster.storage_mode() == 'shared':
        if usage.get('pool'):
            yield from _full(usage['pool'], 'storage.manage', 'Agents pool')
        return
    disks = store.watch.people()
    for email in cluster.owners():
        disk, about = disks.get(email), f'person.{email}'
        whose = 'Your disk' if email == scope.current().email else f"{email}'s disk"
        if disk:
            yield from _full(disk, about, whose)
        else:
            why = 'Their agents cannot start without it (agentlab-disks.service mounts it).'
            yield _item(about, 'bad', 'disk', f'{whose} is not mounted', why)


def _watcher() -> Iterator[Need]:
    if not store.watch.alive():
        why = 'Storage numbers, secret changes and restarts wait for it (systemd agentlab-watch).'
        yield _item('page.services', 'bad', 'clock', 'The host watcher is not running', why)


def _started_after(stack: str, at: float) -> bool:
    """A container of the stack runs and (re)started after `at`, so it has read the secrets written by then (each
    reads its own at start: a companion its agent-key.txt and tokens)."""
    seen = store.watch.containers()
    ups = [domains.uptime(r) for r in seen.get('items') or [] if r.get('stack') == stack]
    return any(up is not None and (seen.get('at') or time.time()) - up > at for up in ups)


def _secrets() -> Iterator[Need]:
    """Secret changes that failed to apply in the last day and still have not: a restart that failed is fixed once
    that stack's container starts again. A container that does not exist yet (a new companion waiting for its setup)
    reads the secret when it starts: pending, not a problem (the watcher says "applies when … starts"; its older events
    said "no running …"). A companion that should run and does not is its own item (offline)."""
    events = store.watch.events({'secret'}, 20)
    for e in events:
        if e.get('ok', True) or time.time() - e['at'] >= DAY:
            continue
        failed = [p[2:] for p in str(e.get('detail') or '').split(' · ') if p.startswith('✗ ')]
        failed = [f for f in failed if not f.startswith('no running agentlab-')]
        stacks = {s for f in failed for s in re.findall(r'restarting (agentlab-[\w-]+) failed', f)}
        later = ' '.join(str(x.get('detail') or '') for x in events if x['at'] > e['at'])
        if (not failed and e.get('detail')) or (
            stacks and all(_started_after(s, e['at']) or f'✓ restarted {s}' in later for s in stacks)
        ):
            continue
        what = e['title'].rsplit(' ', 1)[0]
        todo = 'Restart its container from Services so it reads the new value, or save the secret again to retry.'
        why = f'{"; ".join(failed) or "It failed"}. {todo}'
        actions = [link('Services', '/services', 'arrow'), link('Secrets', '/secrets', 'key')]
        yield _item('page.secrets', 'bad', 'key', f'Secret not applied: {what}', why, actions)


def _containers() -> Iterator[Need]:
    for r in store.watch.containers().get('items') or []:
        if not domains.healthy(r):
            title = f'{r["service"]} is {r["status"] or r["state"]}'
            where = domains.stack_label(r.get('stack') or 'other')
            yield _item('page.services', 'bad', 'power', title, where, [link('Services', '/services', 'arrow')])


def _accounts(summaries: dict[str, Any]) -> Iterator[Need]:
    for name, s in summaries.items():
        if s is None:
            continue
        a = s['accounts']
        who = 'The host agent' if cluster.is_host_agent(name) else name
        open_accounts = [link('Open', f'/agents/{name}/accounts', 'arrow')]
        if not (a['claude']['signedIn'] or a['codex']['signedIn']):
            why = 'Sign in to Claude or Codex; the agent cannot work without one.'
            yield _item(f'profile.{name}', 'warn', 'key', f'{who} has no AI account', why, open_accounts)
        elif not a['github']['signedIn']:
            why = 'It cannot open pull requests until you do.'
            yield _item(f'profile.{name}', 'info', 'github', f'{who} is not signed in to GitHub', why, open_accounts)


def _docket(summaries: dict[str, Any]) -> Iterator[Need]:
    """Docket cards that wait on their owner (a plan, a merge, a start, a question): the owner's alone."""
    for name, s in summaries.items():
        d = (s or {}).get('docket') or {}
        n = d.get('waits_on_you') or 0
        open_docket = link('Open Docket', f'/agents/{name}/docket', 'arrow')
        if n:
            why = 'A plan, a merge, an issue to start or a question from the agent.'
            title = f'{name}: {n} Docket issue{"s" if n != 1 else ""} wait{"" if n != 1 else "s"} on you'
            yield _item(f'own.{name}', 'warn', 'alert', title, why, [open_docket], count=n, to=open_docket['href'])
        m = d.get('mentions') or 0
        if m:  # someone @mentioned the owner, or a companion answered them: counts only, the text stays on Docket
            why = 'Someone mentioned you, or a companion answered you.'
            title = f'{name}: {m} new on Docket for you'
            yield _item(f'own.{name}', 'info', 'chat', title, why, [open_docket], d.get('mention_at') or None,
                        to=f'/agents/{name}/docket?inbox=1')  # fmt: skip


def _t3_updates(summaries: dict[str, Any]) -> Iterator[Need]:
    for name, s in summaries.items():
        w = (s or {}).get('t3Update')
        if not w or time.time() - w['since'] < T3_WAIT_WARN_H * 3600:
            continue
        hours = (time.time() - w['since']) / 3600
        why = (
            f'It still runs {w["running"]} after {hours:.0f} h, past the automatic restart, so the updater '
            "may be down. Restarting the agent's container from Services also restarts T3."
        )
        title = f'{name}: T3 {w["installed"]} is waiting to start'
        yield _item(
            f'profile.{name}', 'warn', 'clock', title, why, [link('Services', '/services', 'arrow')], w['since']
        )


def needs(summaries: dict[str, Any], comps: list[Companion], chats: Asking) -> list[Json]:
    items = [
        *_asking(chats),
        *_companions(comps),
        *_storage(),
        *_watcher(),
        *_secrets(),
        *_containers(),
        *_accounts(summaries),
        *_t3_updates(summaries),
        *_docket(summaries),
    ]
    return sorted((i for about, i in items if scope.shown(about)), key=lambda i: TONE_ORDER[i['tone']])


def count(comps: list[Companion], chats: Asking) -> int:
    """The one "needs you" number (menu, phone title, status, Overview headline): companion tasks and requests waiting
    on the owner, T3 chats asking them, companions down and disks filling. The cheap sources only (no calls to the
    agents), so it is the sum of the counted items `needs` lists."""
    asks = sum(waiting(c) for c in comps) + sum(n for n, _ in chats.values())
    down = sum(1 for c in comps if _down(c))
    usage = store.watch.usage()
    disks = [(usage.get('pool'), 'storage.manage')] if cluster.storage_mode() == 'shared' else []
    disks += [(d, f'person.{email}') for email, d in store.watch.people().items()]
    full = sum(1 for d, about in disks if d and d['used'] / d['size'] >= 0.8 and scope.shown(about))
    return asks + down + full
