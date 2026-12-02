"""The one writer of each companion's config.db (companion_tables.ConfigBase): what its owner sets on the hub. The bot
reads it (Companion.config); companion.db stays the bot's alone."""

import os
import secrets
import time
from functools import cache
from typing import Any, TypedDict, cast

from sqlalchemy import Engine, create_engine, inspect, select, update
from sqlalchemy.orm import Session
from sqlalchemy.pool import NullPool

import cluster
import policy
from policy import NoticeKind

from .companion_tables import (
    ChannelFeature,
    ChannelSetting,
    ConfigBase,
    Field,
    Instructions,
    NoticePref,
    RoutingRule,
)
from .settings_rule import normalise

ROOT = os.environ.get('COMPANIONS_DIR', '/companions')


class Config(TypedDict):
    home: str  # the app the owner made home, else the first app in agentctl's list
    paused: list[str]  # the apps the owner turned off


class Broken(TypedDict):
    id: str
    note: str
    why: str  # why the bot leaves it out


class Routing(TypedDict):
    notices: dict[NoticeKind, str]  # every kind: 'origin', 'home' or one of its apps (policy.prefs)
    rules: list[policy.Rule]  # in order
    broken: list[Broken]


def _path(name: str) -> str:
    return os.path.join(ROOT, name, 'config.db')


@cache
def _engine(path: str) -> Engine:
    """config.db in SQLite's default rollback journal: a WAL file made by the hub (root) can't be opened read-only by
    the bot."""
    return create_engine(f'sqlite:///{path}', poolclass=NullPool, connect_args={'timeout': 3})


def open_config(name: str) -> Engine:
    """config.db for writing: created with its tables on first use, its home seeded with the first app in agentctl's
    list (the home before there was one to pick). A second open changes nothing."""
    engine = _engine(_path(name))
    ConfigBase.metadata.create_all(engine)
    with Session(engine) as s, s.begin():
        if s.scalar(select(ChannelSetting.app).limit(1)) is None:
            s.add(ChannelSetting(app=cluster.app(name), home=True, updated=time.time(), by=''))
    return engine


def read(name: str) -> Config:
    """What the owner set, as the bot reads it; a companion whose config.db isn't made yet reads as it will be seeded.
    A home that is no longer among its apps reads as the first app, as the bot does."""
    apps = cluster.apps(name)
    home = ''
    paused: list[str] = []
    path = _path(name)
    if os.path.isfile(path):
        with Session(_engine(path)) as s:
            if 'channel_settings' in inspect(s.connection()).get_table_names():
                home = s.scalar(select(ChannelSetting.app).where(ChannelSetting.home)) or ''
                paused = list(s.scalars(select(ChannelSetting.app).where(ChannelSetting.paused)))
    return {'home': home if home in apps else apps[0], 'paused': [a for a in apps if a in paused]}


def routing(name: str) -> Routing:
    """Where each kind of notice goes, as the bot reads it (policy.prefs): unset, or an app it no longer runs, is where
    the work started. Then the rules in order, checked as the bot checks them; one it would leave out (it names an
    app it no longer runs) is listed apart, with why."""
    raw: dict[str, str] = {}
    stored: list[RoutingRule] = []
    path = _path(name)
    if os.path.isfile(path):
        with Session(_engine(path)) as s:
            tables = inspect(s.connection()).get_table_names()
            if 'notice_prefs' in tables:
                raw = {p.kind: p.dest for p in s.scalars(select(NoticePref))}
            if 'routing_rules' in tables:
                stored = list(s.scalars(select(RoutingRule).order_by(RoutingRule.position)))
    apps = cluster.apps(name)
    out: Routing = {'notices': policy.prefs(raw, apps), 'rules': [], 'broken': []}
    for row in stored:
        r, why = policy.rule(_raw(row), apps)
        if r:
            out['rules'].append(r)
        else:
            out['broken'].append({'id': row.id, 'note': row.note, 'why': '; '.join(why)})
    return out


def _raw(row: RoutingRule) -> dict[str, Any]:
    return {c: getattr(row, c) for c in ('id', 'position', 'enabled', 'match', 'action', 'note')}


def save_rule(name: str, raw: dict[str, Any], by: str) -> str:
    """Add a rule at the end, or replace the one with raw's id; refused with why when policy.rule refuses it. Its id."""
    with Session(open_config(name)) as s, s.begin():
        rows = list(s.scalars(select(RoutingRule).order_by(RoutingRule.position)))
        old = next((r for r in rows if r.id == raw.get('id')), None)
        if not old and len(rows) >= policy.MAX_RULES:
            raise ValueError(f'That is {policy.MAX_RULES} rules already: delete one first.')
        rid = old.id if old else secrets.token_hex(8)
        r, why = policy.rule({**raw, 'id': rid, 'position': old.position if old else len(rows)}, cluster.apps(name))
        if not r:
            raise ValueError(f'Not saved: {"; ".join(why)}.')
        row = old or RoutingRule(id=rid, position=r['position'])
        row.match, row.action = cast(dict[str, Any], r['match']), cast(dict[str, Any], r['action'])
        row.enabled, row.note = r['enabled'], r['note']
        row.updated, row.by = time.time(), by
        s.add(row)
    return rid


def delete_rule(name: str, rid: str) -> None:
    with Session(open_config(name)) as s, s.begin():
        rows = list(s.scalars(select(RoutingRule).order_by(RoutingRule.position)))
        for r in rows:
            if r.id == rid:
                s.delete(r)
        for n, r in enumerate(r for r in rows if r.id != rid):  # positions stay 0..n-1
            r.position = n


def move_rule(name: str, rid: str, step: int) -> None:
    """Move a rule one place up (step -1) or down (+1); at either end it stays."""
    with Session(open_config(name)) as s, s.begin():
        rows = list(s.scalars(select(RoutingRule).order_by(RoutingRule.position)))
        at = next((n for n, r in enumerate(rows) if r.id == rid), None)
        if at is None:
            raise ValueError('That rule is gone.')
        to = max(0, min(len(rows) - 1, at + (1 if step > 0 else -1)))
        rows.insert(to, rows.pop(at))
        for n, r in enumerate(rows):
            r.position = n


def set_notice(name: str, kind: str, dest: str, by: str) -> None:
    """Send one kind of notice to `dest`: 'origin' (where the work started), 'home' or one of its apps."""
    if kind not in policy.KINDS:
        raise ValueError('That is not a kind of notice.')
    if dest not in (policy.ORIGIN, policy.HOME, *cluster.apps(name)):
        raise ValueError(f'{cluster.display_name(name)} is not on that app.')
    with Session(open_config(name)) as s, s.begin():
        row = s.get(NoticePref, kind) or NoticePref(kind=kind)
        row.dest, row.updated, row.by = dest, time.time(), by
        s.add(row)


def instructions(name: str) -> dict[str, str]:
    """{'companion' and each of its apps: the owner's instructions} ('' where none are set)."""
    stored: dict[str, str] = {}
    path = _path(name)
    if os.path.isfile(path):
        with Session(_engine(path)) as s:
            if 'instructions' in inspect(s.connection()).get_table_names():
                stored = {i.scope: i.text for i in s.scalars(select(Instructions))}
    return {scope: stored.get(scope, '') for scope in ('companion', *cluster.apps(name))}


def set_instructions(name: str, scope: str, text: str, by: str) -> None:
    """The companion's instructions (scope 'companion': everywhere) or one app's (its conversations only)."""
    if scope != 'companion' and scope not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on that app.')
    if len(text) > policy.MAX_TEXT:
        raise ValueError(f'That is longer than {policy.MAX_TEXT} characters.')
    with Session(open_config(name)) as s, s.begin():
        row = s.get(Instructions, scope) or Instructions(scope=scope)
        row.text, row.updated, row.by = text.strip(), time.time(), by
        s.add(row)


def features(name: str) -> dict[str, dict[str, Any]]:
    """{app: {feature: value}} as the owner set them (unchecked: each is read against its Field)."""
    out: dict[str, dict[str, Any]] = {}
    path = _path(name)
    if os.path.isfile(path):
        with Session(_engine(path)) as s:
            if 'channel_features' in inspect(s.connection()).get_table_names():
                for f in s.scalars(select(ChannelFeature)):
                    out.setdefault(f.app, {})[f.feature] = f.value
    return out


def set_feature(name: str, app: str, field: Field, value: Any, by: str) -> Any:
    """Turn one of an app's features (`field`, as its bot described it) on or off: checked with settings_rule as the
    bot reads it; refused whole if any of it is refused. The value saved."""
    if app not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on that app.')
    if field['type'] == 'bool' and not isinstance(value, bool):
        raise ValueError('Say on or off.')
    kept, refused = normalise(field, value)
    if refused:
        raise ValueError(' '.join(refused))
    with Session(open_config(name)) as s, s.begin():
        row = s.get(ChannelFeature, (app, field['key'])) or ChannelFeature(app=app, feature=field['key'])
        row.value, row.updated, row.by = kept, time.time(), by
        s.add(row)
    return kept


def set_home(name: str, app: str, by: str) -> None:
    """Make `app`, one of its apps, the home: the one home moves (the table allows one). A paused app can't be home."""
    if app not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on that app.')
    if app in read(name)['paused']:
        raise ValueError('Turn it on first: a paused app cannot be home.')
    with Session(open_config(name)) as s, s.begin():
        s.execute(update(ChannelSetting).where(ChannelSetting.home).values(home=False, updated=time.time(), by=by))
        row = s.get(ChannelSetting, app) or ChannelSetting(app=app)
        row.home, row.updated, row.by = True, time.time(), by
        s.add(row)


def set_paused(name: str, app: str, paused: bool, by: str) -> None:
    """Turn one of its apps off or on again. The home and the last app still on can't be turned off: what belongs to
    no conversation, and everyone's messages, would have nowhere to go."""
    if app not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on that app.')
    now = read(name)
    if paused and app == now['home']:
        raise ValueError('That is its home: make another app home first.')
    if paused and not [a for a in cluster.apps(name) if a != app and a not in now['paused']]:
        raise ValueError('That is the last app it is on: it needs one.')
    with Session(open_config(name)) as s, s.begin():
        row = s.get(ChannelSetting, app) or ChannelSetting(app=app)
        row.paused, row.updated, row.by = paused, time.time(), by
        s.add(row)
