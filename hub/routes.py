"""The JSON API: one table per method, each route with the display key(s) it needs ('{0}' is the first path group)."""

import re
from collections.abc import Callable
from typing import Any
from urllib.parse import unquote

import actions
import cluster
import display
import notify
import scope
import screens
import store
from notify import webpush
from shapes import Json

Groups = tuple[str, ...]  # the path's groups
Handler = Callable[[Groups, Json, str], Any]  # (groups, query or body, Host header) -> the JSON answer
Route = tuple[str, str | tuple[str, ...] | None, Handler]  # (path pattern, display key(s) it needs, handler)


class NotFoundError(Exception):
    pass


class ForbiddenError(Exception):
    pass


def _agent(agent: str, path: str, body: Json | None = None) -> Any:
    """The answer of the agent's Accounts app to a GET (no body) or a POST of `body`. ValueError when it is not
    reachable: no JSON answer, or a gateway error; a GET's other error statuses too (a POST's carry the agent's why)."""
    status, out = cluster.call(agent, path, body)
    if out is None or status == 502 or (body is None and status != 200):
        raise ValueError(f'{agent} is not reachable right now.')
    return out


def _agent_get(path: str) -> Handler:

    def handler(m: Groups, q: Json, host: str) -> Any:
        return _agent(m[0], path)

    return handler


def _page_host() -> Json:
    return {'host': cluster.request_host()}


def _agent_post(
    path: str, fields: tuple[str, ...], done: str | None = None, extra: Callable[[], Json] | None = None
) -> Handler:
    """A POST of only `fields` (plus `extra()`) to the agent's Accounts app; answers `done`, else the agent's answer."""

    def handler(m: Groups, b: Json, host: str) -> Any:
        out = _agent(m[0], path, {**{k: b[k] for k in fields if k in b}, **(extra() if extra else {})})
        if out.get('ok') is False:
            raise ValueError(out.get('error') or 'That did not work.')
        return done or out

    return handler


def _nudges(m: Groups, q: Json, host: str) -> Json:
    """The agent's chats a usage limit stopped and the "continue" each gets (its resumer), each with a link to open
    the chat in the T3 app."""
    out = _agent(m[0], '/api/nudges')
    return {'nudges': [{**n, 'link': notify.t3.thread_link(m[0], n['thread'])} for n in out.get('nudges') or []]}


def _docket_links(agent: str, card: Json) -> Json:
    """A Docket card with the link that opens its chat in the T3 app."""
    return {**card, 'thread_link': notify.t3.thread_link(agent, card['thread']) if card.get('thread') else ''}


def _docket(m: Groups, q: Json, host: str) -> Json:
    """The agent's Docket (image/accounts/docket.py): its owner's alone, like the agent's sign-ins."""
    out = _agent(m[0], '/api/docket')
    return {**out, 'cards': [_docket_links(m[0], c) for c in out.get('cards') or []]}


def _docket_card(m: Groups, q: Json, host: str) -> Json:
    out = _agent(m[0], f'/api/docket/cards/{m[1]}')
    if not out.get('card'):
        raise NotFoundError
    runs = [{**r, 'link': notify.t3.thread_link(m[0], r['thread']) if r.get('thread') else ''}
            for r in out.get('runs') or []]  # fmt: skip
    return {**out, 'card': _docket_links(m[0], out['card']), 'runs': runs}


def _docket_act(m: Groups, b: Json, host: str) -> Json:
    out = _agent(m[0], '/api/docket/act', b)
    if out.get('ok') is False:
        raise ValueError(out.get('error') or 'That did not work.')
    return {**out, 'card': _docket_links(m[0], out['card'])} if out.get('card') else out


def _agent_page(m: Groups, q: Json, host: str) -> Json:
    return screens.accounts(host, m[0], _agent(m[0], '/api/page'))


def _env_value(m: Groups, q: Json, host: str) -> Any:
    try:
        return _agent(m[0], '/api/env/value?k=' + re.sub(r'[^\w]', '', q.get('k', '')))
    except ValueError:
        raise ValueError('Not available.') from None


def _config(m: Groups, q: Json, host: str) -> Json:
    try:
        return screens.config(q.get('id', ''))
    except LookupError:
        raise NotFoundError from None


def _secret_value(m: Groups, q: Json, host: str) -> Json:
    try:
        return {'value': store.secrets.value(q.get('name', ''))}
    except OSError, ValueError:
        raise NotFoundError from None


def _companion_cases(m: Groups, q: Json, host: str) -> Json:
    """?show=you|open|all&limit=25: a page of the cases and every filter's count."""
    try:
        limit = int(q.get('limit') or 25)
    except ValueError:
        limit = 25
    return screens.companion_cases(m[0], str(q.get('show') or 'all'), limit)


def _companion_tasks(m: Groups, q: Json, host: str) -> Json:
    """?kind=all|task|review|errand&outcome=any|done|failed|working&who=*|me|@Name&page=0&limit=12: a page of the
    tasks (page counts from 0) and every filter's count."""

    def number(key: str, default: int) -> int:
        try:
            return int(q.get(key) or default)
        except ValueError:
            return default

    limit = min(max(number('limit', 12), 1), 100)
    page = max(number('page', 0), 0)
    kind, outcome, who = (str(q.get(k) or '') for k in ('kind', 'outcome', 'who'))
    return screens.companion_tasks(m[0], kind, outcome, who, page, limit)


def _companion_task(m: Groups, q: Json, host: str) -> Json:
    """One task with its whole ledger (its id is URL-encoded: 'C0ABC:1712.5')."""
    try:
        return screens.companion_task(m[0], unquote(m[1]))
    except LookupError:
        raise NotFoundError from None


def _companion_secret_value(m: Groups, q: Json, host: str) -> Json:
    try:
        return {'value': store.secrets.value(f'companions/{m[0]}/{q.get("file", "")}')}
    except OSError, ValueError:
        raise NotFoundError from None


def _whatsapp_card(m: Groups, q: Json, host: str) -> Json:
    """The QR code or pairing code that links the owner's phone: theirs alone, never an admin's (whoever links it is
    whom the companion acts as)."""
    if not scope.current().owns_companion(m[0]):
        raise ForbiddenError
    return {'link': store.companions.whatsapp_card(m[0])}


def _push(m: Groups, b: Json, host: str) -> str:
    if m[0] == 'subscribe':
        return webpush.subscribe(scope.current().email, b.get('subscription'))
    return webpush.unsubscribe(scope.current().email, str(b.get('endpoint') or ''))


def _activity(m: Groups, q: Json, host: str) -> Json:
    """?show=all|storage|companions|agents|deploys|failed&page=0: a page of the feed and every filter's count."""
    try:
        page = int(q.get('page') or 0)
    except ValueError:
        page = 0
    return screens.activity(str(q.get('show') or 'all'), page)


def _logs(m: Groups, q: Json, host: str) -> Json:
    text, at = store.watch.logs(q.get('name', ''))
    return {'text': text, 'at': at}


GET: list[Route] = [
    (r'/api/nav', None, lambda m, q, host: screens.nav()),
    (r'/api/overview', None, lambda m, q, host: screens.overview()),
    (r'/api/now', None, lambda m, q, host: screens.now()),
    (r'/api/activity', 'overview.activity', _activity),
    (
        r'/api/push',
        'overview.needs',
        lambda m, q, host: {'key': webpush.public_key(), 'devices': len(webpush.subscriptions(scope.current().email))},
    ),
    (r'/api/search', None, lambda m, q, host: screens.search(q.get('q', ''))),
    (r'/api/agents', 'page.agents', lambda m, q, host: screens.agents(host)),
    (r'/api/agents/([\w-]+)', 'profile.{0}', lambda m, q, host: screens.agent(host, m[0])),
    (r'/api/agents/([\w-]+)/accounts', ('profile.{0}', 'own.{0}'), _agent_page),
    (r'/api/agents/([\w-]+)/accounts/env-value', ('profile.{0}', 'own.{0}', 'agent.env'), _env_value),
    (r'/api/agents/([\w-]+)/onboarding', ('profile.{0}', 'own.{0}'), _agent_get('/api/onboarding')),
    (r'/api/agents/([\w-]+)/devices', ('profile.{0}', 'own.{0}', 'agent.pairing'), _agent_get('/api/devices')),
    (r'/api/agents/([\w-]+)/nudges', ('profile.{0}', 'own.{0}'), _nudges),
    (r'/api/agents/([\w-]+)/docket', ('profile.{0}', 'own.{0}'), _docket),
    (r'/api/agents/([\w-]+)/docket/cards/([\w-]+)', ('profile.{0}', 'own.{0}'), _docket_card),
    # the Docket MCP tools: the catalogue, the agent's own chats' set and each companion's
    (r'/api/agents/([\w-]+)/docket/mcp', ('profile.{0}', 'own.{0}'), _agent_get('/api/docket/mcp')),
    # an admin sees how much is on someone's Docket, never what
    (r'/api/agents/([\w-]+)/docket/counts', 'profile.{0}', _agent_get('/api/docket/counts')),
    (r'/api/companions/([\w-]+)', 'companion.{0}', lambda m, q, host: screens.companion(m[0])),
    (
        r'/api/companions/([\w-]+)/secrets',
        ('companion.{0}', 'owncompanion.{0}'),
        lambda m, q, host: screens.companion_secrets(m[0]),
    ),
    (r'/api/companions/([\w-]+)/cases', ('companion.{0}', 'owncompanion.{0}'), _companion_cases),
    (r'/api/companions/([\w-]+)/tasks', ('companion.{0}', 'owncompanion.{0}'), _companion_tasks),
    (r'/api/companions/([\w-]+)/tasks/([^/]+)', ('companion.{0}', 'owncompanion.{0}'), _companion_task),
    (r'/api/companions/([\w-]+)/secrets/value', ('companion.{0}', 'owncompanion.{0}'), _companion_secret_value),
    (
        r'/api/companions/([\w-]+)/logs',
        ('companion.{0}', 'owncompanion.{0}'),
        lambda m, q, host: screens.companion_logs(m[0]),
    ),
    (r'/api/companions/([\w-]+)/whatsapp', ('companion.{0}', 'owncompanion.{0}', 'companion.settings'), _whatsapp_card),
    (
        r'/api/companions/([\w-]+)/routing',
        ('companion.{0}', 'owncompanion.{0}', 'companion.settings'),
        lambda m, q, host: screens.companion_routing(m[0]),
    ),
    (
        r'/api/companions/([\w-]+)/instructions',
        ('companion.{0}', 'owncompanion.{0}', 'companion.settings'),
        lambda m, q, host: {'instructions': store.companion_config.instructions(m[0])},
    ),
    (r'/api/manage', 'page.manage', lambda m, q, host: screens.manage()),
    (r'/api/manage/jobs/(\d{10}-[0-9a-f]{8})/log', 'page.manage', lambda m, q, host: {'text': store.jobs.log(m[0])}),
    (r'/api/services', 'page.services', lambda m, q, host: screens.services()),
    (r'/api/logs', 'page.services', _logs),
    (r'/api/configs', 'page.config', lambda m, q, host: screens.configs()),
    (r'/api/config', 'page.config', _config),
    (r'/api/storage', 'page.storage', lambda m, q, host: screens.storage()),
    (r'/api/secrets', 'page.secrets', lambda m, q, host: screens.secrets()),
    (r'/api/secrets/value', 'page.secrets', _secret_value),
    (
        r'/api/secrets/versions',
        'page.secrets',
        lambda m, q, host: {'versions': store.secrets.secret_versions(q.get('name', ''))},
    ),
    (r'/api/notifications', 'page.notifications', lambda m, q, host: screens.notifications()),
    (r'/api/display', 'display', lambda m, q, host: screens.display_settings()),
]


def _account_act(m: Groups, b: Json, host: str) -> str:
    out = _agent(m[0], '/api/act', b)
    if not out.get('ok'):
        raise ValueError(out.get('error') or 'That did not work.')
    return out.get('message') or 'Done.'


def _env(m: Groups, b: Json, host: str) -> str:
    out = _agent(m[0], f'/api/env/{m[1]}', b)
    if not out.get('ok'):
        raise ValueError('; '.join(out.get('errors') or ['Not saved.']))
    return 'Saved.' if m[1] != 'delete' else 'Removed.'


def _companion(m: Groups, b: Json, host: str) -> str:
    return actions.companion(m[0], m[1], b)


POST: list[Route] = [
    (r'/api/agents/([\w-]+)/accounts/act', ('profile.{0}', 'own.{0}'), _account_act),
    (r'/api/agents/([\w-]+)/accounts/env/(set|delete|import)', ('profile.{0}', 'own.{0}', 'agent.env'), _env),
    (
        r'/api/agents/([\w-]+)/onboarding/finish',
        ('profile.{0}', 'own.{0}'),
        _agent_post('/api/onboarding/finish', (), 'All set.'),
    ),
    (
        r'/api/agents/([\w-]+)/pair',
        ('profile.{0}', 'own.{0}'),
        _agent_post('/api/pair', ('kind', 'label'), extra=_page_host),
    ),
    (
        r'/api/agents/([\w-]+)/nudges/now',
        ('profile.{0}', 'own.{0}'),
        _agent_post('/api/nudges/now', ('run',), 'Said continue.'),
    ),
    (r'/api/agents/([\w-]+)/docket/act', ('profile.{0}', 'own.{0}'), _docket_act),
    (
        r'/api/agents/([\w-]+)/devices/revoke',
        ('profile.{0}', 'own.{0}', 'agent.pairing'),
        _agent_post('/api/devices/revoke', ('id',), 'Signed out.'),
    ),
    # restarting keeps the lab running, so an admin may; everything else on a companion is its owner's
    (r'/api/companions/([\w-]+)/(restart)', 'companion.{0}', _companion),
    (
        r'/api/companions/([\w-]+)/(remove|settings|remirror|connect|disconnect)',
        ('companion.{0}', 'owncompanion.{0}'),
        _companion,
    ),
    (r'/api/companions/([\w-]+)/(ask)', ('companion.{0}', 'owncompanion.{0}', 'companion.ask'), _companion),
    (
        r'/api/companions/([\w-]+)/(decide|undo|change)',
        ('companion.{0}', 'owncompanion.{0}', 'companion.approvals'),
        _companion,
    ),
    (r'/api/companions/([\w-]+)/(poll)', ('companion.{0}', 'owncompanion.{0}', 'companion.polls'), _companion),
    (
        r'/api/companions/([\w-]+)/(pulls|review)',
        ('companion.{0}', 'owncompanion.{0}', 'companion.pulls'),
        _companion,
    ),
    (r'/api/companions/([\w-]+)/(secret)', ('companion.{0}', 'owncompanion.{0}', 'companion.settings'), _companion),
    (
        r'/api/companions/([\w-]+)/(channels|home|pause|test|whatsapp-link|whatsapp-allow|whatsapp-deny)',
        ('companion.{0}', 'owncompanion.{0}', 'companion.settings'),
        _companion,
    ),
    (
        r'/api/companions/([\w-]+)/(notice|rule|rule-delete|rule-move|instructions|feature)',
        ('companion.{0}', 'owncompanion.{0}', 'companion.settings'),
        _companion,
    ),
    (
        r'/api/companions/([\w-]+)/routing/try',
        ('companion.{0}', 'owncompanion.{0}', 'companion.settings'),
        lambda m, b, host: screens.companion_routing_try(m[0], b),
    ),
    (r'/api/manage/(add|resize|remove)', 'page.manage', lambda m, b, host: actions.manage(m[0], b)),
    (r'/api/manage/disks', 'page.manage', lambda m, b, host: actions.disk_sizes(b)),
    (r'/api/services/(restart|logs)', 'page.services', lambda m, b, host: actions.service(m[0], b)),
    (r'/api/config/deploy', 'page.config', lambda m, b, host: actions.config_deploy(b)),
    (r'/api/storage/(rescan|cleanup)', ('page.storage', 'storage.manage'), lambda m, b, host: actions.storage(m[0])),
    (
        r'/api/storage/convert/([a-z0-9-]+)/retry',
        ('page.storage', 'storage.manage'),
        lambda m, b, host: actions.convert_retry(m[0]),
    ),
    (
        r'/api/storage/disk/([a-z0-9-]+)/(peek|delete|archive)',
        ('page.storage', 'storage.manage'),
        lambda m, b, host: actions.disk_image(m[0], m[1]),
    ),
    (r'/api/secrets/(save|create|delete|restore)', 'page.secrets', lambda m, b, host: actions.secret(m[0], b)),
    (
        r'/api/notify/(test|mute|encrypt|minutes|enckey|key|unlink)',
        'page.notifications',
        lambda m, b, host: actions.notification(m[0], b),
    ),
    (r'/api/display/mode', 'display', lambda m, b, host: actions.display_mode(b)),
    (r'/api/display/presenting', 'display', lambda m, b, host: actions.presenting(b)),
    # this browser's push subscription, the signed-in person's own
    (r'/api/push/(subscribe|unsubscribe)', 'overview.needs', _push),
    # a row of your own inbox, put off (or brought back): never an answer to it
    (
        r'/api/inbox/snooze',
        'overview.needs',
        lambda m, b, host: store.inbox.snooze(scope.current().email, str(b.get('key') or ''), b.get('until') or 0),
    ),
]


def resolve(table: list[Route], path: str) -> tuple[Handler, Groups]:
    """(handler, groups) for a route this person may use, else NotFoundError / ForbiddenError."""
    for pattern, keys, handler in table:
        m = re.fullmatch(pattern, path)
        if m:
            for key in (keys,) if isinstance(keys, str) else keys or ():
                k = key.format(*m.groups())
                if not _known(key, m.groups()) or not display.visible(k):
                    raise NotFoundError
                # a companion by its name: one named like a part of the page ('ask') is still only its owner's
                viewer = scope.current()
                if not (viewer.sees_companion(m[1]) if key == 'companion.{0}' else viewer.sees(k)):
                    raise ForbiddenError
            return handler, m.groups()
    raise NotFoundError


def _known(key: str, groups: Groups) -> bool:
    if key in ('profile.{0}', 'own.{0}'):
        return groups[0] in cluster.agents()
    if key in ('companion.{0}', 'owncompanion.{0}'):
        return groups[0] in cluster.companions()
    return True
