"""The one writer of each companion's config.db (companion_tables.ConfigBase): what its owner sets on the hub. The bot
reads it (Companion.config); companion.db stays the bot's alone."""

import os
import time
from functools import cache
from typing import TypedDict

from sqlalchemy import Engine, create_engine, inspect, select, update
from sqlalchemy.orm import Session
from sqlalchemy.pool import NullPool

import cluster
import policy
from policy import NoticeKind

from .companion_tables import ChannelSetting, ConfigBase, NoticePref

ROOT = os.environ.get('COMPANIONS_DIR', '/companions')


class Config(TypedDict):
    home: str  # the app the owner made home, else the first app in agentctl's list
    paused: list[str]  # the apps the owner turned off


class Routing(TypedDict):
    notices: dict[NoticeKind, str]  # every kind: 'origin', 'home' or one of its apps (policy.prefs)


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
    the work started."""
    raw: dict[str, str] = {}
    path = _path(name)
    if os.path.isfile(path):
        with Session(_engine(path)) as s:
            if 'notice_prefs' in inspect(s.connection()).get_table_names():
                raw = {p.kind: p.dest for p in s.scalars(select(NoticePref))}
    return {'notices': policy.prefs(raw, cluster.apps(name))}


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
