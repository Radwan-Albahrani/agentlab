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

from .companion_tables import ChannelSetting, ConfigBase

ROOT = os.environ.get('COMPANIONS_DIR', '/companions')


class Config(TypedDict):
    home: str  # the app the owner made home, else the first app in agentctl's list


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
    path = _path(name)
    if os.path.isfile(path):
        with Session(_engine(path)) as s:
            if 'channel_settings' in inspect(s.connection()).get_table_names():
                home = s.scalar(select(ChannelSetting.app).where(ChannelSetting.home)) or ''
    return {'home': home if home in apps else apps[0]}


def set_home(name: str, app: str, by: str) -> None:
    """Make `app`, one of its apps, the home: the one home moves (the table allows one)."""
    if app not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on that app.')
    with Session(open_config(name)) as s, s.begin():
        s.execute(update(ChannelSetting).where(ChannelSetting.home).values(home=False, updated=time.time(), by=by))
        row = s.get(ChannelSetting, app) or ChannelSetting(app=app)
        row.home, row.updated, row.by = True, time.time(), by
        s.add(row)
