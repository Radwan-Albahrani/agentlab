import json
import os
import threading
import time
from contextlib import contextmanager

import pytest
from conftest import COMPANION_DIR, ROUTE, set_settings
from sqlalchemy import Column, Float, MetaData, Table, Text, create_engine, func, insert, select
from sqlalchemy.orm import Session

import companion
from bot import config, ledger, machine, projects, prompts, publish, state
from companion import Companion, engine_for, no_config
from tables import (
    ChannelFeature,
    ChannelRow,
    ChannelSetting,
    ConfigBase,
    Decision,
    Event,
    Instructions,
    Item,
    NoticePref,
    Pull,
    RoutingRule,
    Stored,
    TaskCard,
)


def test_save_writes_only_the_task_that_changed():
    a = state.new_task('C1', '1.1', 'T1', 'First', 'f1', '1.1', None, ROUTE)
    state.new_task('C1', '2.1', 'T2', 'Second', 'f2', '2.1', None, ROUTE)
    with config.COMP.session() as s:
        before = s.scalar(select(func.max(Stored.updated)))
    time.sleep(0.01)
    a['title'] = 'First (edited)'
    state.save()
    with config.COMP.session() as s:
        changed = list(s.scalars(select(Stored.key).where(Stored.updated > before)))
    assert changed == ['task:C1:1.1']


def test_the_page_gets_a_heartbeat_settings_schema_and_task_cards():
    machine.begin_turn(
        state.new_task('C1', '3.1', 'T3', 'Check the queue', 'f3', '3.1', None, ROUTE), 'owner', 'thread'
    )
    publish.tick()
    with open(os.path.join(COMPANION_DIR, 'heartbeat.json')) as f:
        heartbeat = json.load(f)
    with open(os.path.join(COMPANION_DIR, 'settings-schema.json')) as f:
        schema = json.load(f)
    assert heartbeat['name'] == 'companion' and heartbeat['agent'] == 'agent' and heartbeat['mode'] == 'tag'
    assert [p['name'] for p in heartbeat['people']] == ['Ali', 'Ali Khan']
    assert [(field['group'], field['key']) for field in schema] == [  # in the hub's order, each in its group
        ('who', 'mode'),
        ('who', 'access'),
        ('who', 'requests_channel'),
        ('reviews', 'review_requests'),
        ('reviews', 'review_slots'),
        ('reviews', 'github_user'),
        ('reviews', 'github_people'),
        ('reviews', 'qa_evidence_repo'),
        ('posts', 'publish_channel'),
        ('advanced', 'org'),
        ('advanced', 'default_project'),
        ('advanced', 'auto_retry'),
        ('advanced', 'fast_start'),
    ]
    with config.COMP.session() as s:
        row = s.get_one(TaskCard, 'C1:3.1')
    assert (row.title, row.status, row.kind, row.party, row.phase) == (
        'Check the queue',
        'working',
        'task',
        'owner',
        'working',
    )


def events():
    with config.COMP.session() as s:
        return s.scalar(select(func.count()).select_from(Event))


def test_events_are_appended():
    before = events()
    config.COMP.event('sent', 'Message to Salah', to='Salah', detail='Here you go')
    assert events() == before + 1


def test_a_card_reflects_the_phase_and_what_the_task_waits_for():
    t = state.new_task('C1', '4.1', 'T4', 'x', 'f4', '4.1', None, ROUTE)
    machine.begin_turn(t, 'owner', 'thread')
    a = ledger.add(t, 'approval', action='Merge')
    ledger.move(t, a, 'awaiting_owner')
    card = publish.card('k', t)
    assert (card['status'], card['phase'], card['waiting']) == ('waiting', 'waiting_owner', 'approval')
    ledger.move(t, a, 'approved')
    assert (publish.card('k', t)['status'], publish.card('k', t)['waiting']) == ('working', '')
    machine.end_turn(t, 'failed')
    assert (publish.card('k', t)['status'], publish.card('k', t)['phase']) == ('failed', 'failed')


def test_the_ledger_is_published_for_the_hub():
    t = state.new_task('C1', '5.1', 'T5', 'x', 'f5', '5.1', None, ROUTE)
    machine.begin_turn(t, 'owner', 'thread')
    it = ledger.add(t, 'message', to='colleague', label='Salah', text='On it.')
    ledger.move(t, it, 'sent')
    publish._last = 0.0
    publish.tick()
    with config.COMP.session() as s:
        row = s.scalars(select(Item).where(Item.task == 'C1:5.1')).one()
    assert (row.kind, row.state, row.seq) == ('message', 'sent', 1)
    data = row.data
    assert data['label'] == 'Salah' and [h[0] for h in data['history']] == ['received', 'sent']


def test_where_the_owner_works_and_the_default_project_are_live_settings(monkeypatch):
    monkeypatch.setattr(projects, '_profiles', dict)
    assert projects.route('errand')['project'] == '/workspace'
    set_settings({'org': 'Example Co', 'default_project': '/workspace/app'})
    assert config.org() == 'Example Co'
    assert projects.route('errand') == projects.made('/workspace/app', 'default', 'nothing named a project')
    t = state.new_task('C9', '9.3', 'T9', 'Named', 'f9', '9.3', None, projects.made('/workspace/x', 'named', 'x'))
    assert t['route'] == {'project': '/workspace/x', 'by': 'named', 'why': 'x'} and 'project' not in t
    assert 'outside Example Co' in prompts.approvals('Sam', 'Ali', 'tell Ali')
    errand = prompts.errand('Ali', 'wrote', 'Sam', 'add me to the dashboard', [], [], '/files/x')
    assert errand.index('connected (MCP) tools') < errand.index("Needs Sam's OK first")
    keys = [s['key'] for s in config.SCHEMA]
    assert {'org', 'default_project'} <= set(keys)


def test_a_retired_task_field_is_dropped_on_load_and_on_the_next_save(monkeypatch):
    """A task saved by an older companion with a field newer ones don't keep still loads; the next save drops it."""
    state.new_task('C1', '7.1', 'T7', 'Old', 'f7', '7.1', None, ROUTE)
    state.save()
    row = config.COMP.store_all()['task:C1:7.1']
    config.COMP.store_put({'task:C1:7.1': {**row, 'nudged': 2}})
    monkeypatch.setattr(state, '_written', {})
    restarted = state._load()
    assert 'nudged' not in restarted['tasks']['C1:7.1'] and restarted['tasks']['C1:7.1']['title'] == 'Old'
    monkeypatch.setattr(state, 'state', restarted)
    state.save()
    assert 'nudged' not in config.COMP.store_all()['task:C1:7.1']


def test_transport_rows_survive_a_restart(monkeypatch):
    """Telegram keeps tg:* rows and WhatsApp wa:* rows in the same store: a restart loads past them, save() keeps them."""
    state.new_task('C1', '6.1', 'T6', 'Kept', 'f6', '6.1', None, ROUTE)
    wa = {'wa:meta': {'owner': '1@s.whatsapp.net'}, 'wa:sent': ['3EB0'], 'wa:seen': [], 'wa:log:1@s.whatsapp.net': []}
    config.COMP.store_put({'tg:meta': {'offset': 7}, 'tg:log:1:': [{'text': 'hi'}], **wa})
    try:
        monkeypatch.setattr(state, '_written', {})
        restarted = state._load()
        assert restarted['tasks']['C1:6.1']['title'] == 'Kept' and restarted['polls'] == {}
        monkeypatch.setattr(state, 'state', restarted)
        restarted['tasks']['C1:6.1']['title'] = 'Kept, renamed'
        state.save()
        rows = config.COMP.store_all()
        assert rows['tg:meta'] == {'offset': 7} and rows['tg:log:1:'] == [{'text': 'hi'}]
        assert {k: rows[k] for k in wa} == wa
        assert rows['task:C1:6.1']['title'] == 'Kept, renamed'
    finally:
        config.COMP.store_delete(['tg:meta', 'tg:log:1:', *wa])


def test_state_save_writes_changed_keys_and_deletes_gone_tasks():
    a = state.new_task('C1', '7.1', 'T7', 'Stays', 'f7', '7.1', None, ROUTE)
    state.new_task('C1', '7.2', 'T7b', 'Goes', 'f7b', '7.2', None, ROUTE)
    a['title'] = 'Stays, renamed'
    del state.state['tasks']['C1:7.2']
    state.save()
    rows = config.COMP.store_all()
    assert rows['task:C1:7.1']['title'] == 'Stays, renamed' and 'task:C1:7.2' not in rows


def test_store_rows_are_unchanged():
    """The store's rows: task:<key> per task, every other state key as itself, the values as state holds them."""
    t = state.new_task('C1', '8.1', 'T8', 'Golden', 'f8', '8.1', None, ROUTE)
    others = {
        'drafts': {'d1': {'title': 'A draft'}},
        'polls': {'p1': {'question': 'Lunch?'}},
        'inbox': {'a1': {'text': 'May I?'}},
        'review_queue': [{'repo': 'o/r', 'number': 3}],
    }
    try:
        state.state.update(others)
        state.save()
        rows = config.COMP.store_all()
        assert rows['task:C1:8.1'] == json.loads(json.dumps(t))
        assert {k: rows[k] for k in others} == others and rows['refused'] == []
        assert not any(k.startswith('task:') and k[5:] not in state.state['tasks'] for k in rows)
    finally:
        state.state['drafts'].clear()
        state.state['polls'].clear()
        state.state.pop('inbox')
        state.state.pop('review_queue')
        state.save()


def _item(text):
    return {
        'id': 'store-1',
        'task': 'C1:9.1',
        'seq': 1,
        'kind': 'message',
        'state': 'sent',
        'at': 1.0,
        'data': {'text': text},
    }


def _stored(model, key):
    with config.COMP.session() as s:
        return s.get_one(model, key)


def test_unchanged_rows_are_not_rewritten():
    config.COMP.items([_item('hi')])
    before = _stored(Item, 'store-1').updated
    time.sleep(0.01)
    config.COMP.items([_item('hi')])
    assert _stored(Item, 'store-1').updated == before
    config.COMP.items([_item('hello')])
    assert _stored(Item, 'store-1').updated > before


def test_a_nested_change_in_place_is_published():
    """What the bot hands over may change in place later (a review's counts, a decision): the next write still sees it."""
    item = _item('hi')
    config.COMP.items([item])
    item['data']['text'] = 'edited'
    config.COMP.items([item])
    assert _stored(Item, 'store-1').data == {'text': 'edited'}
    pull = {'id': 'o/r#1', 'repo': 'o/r', 'number': 1, 'updated': 'u', 'review': {'counts': {'findings': 1}}}
    config.COMP.pulls([pull])
    pull['review']['counts']['findings'] = 3
    config.COMP.pulls([pull])
    assert _stored(Pull, 'o/r#1').data['review']['counts']['findings'] == 3
    decision = {'id': 'x|1', 'kind': 'approval', 'state': 'waiting', 'at': 1.0, 'title': 'Merge?'}
    decisions = [decision]
    config.COMP.decisions(decisions)
    decision['state'] = 'deciding'
    config.COMP.decisions(decisions)
    assert _stored(Decision, 'x|1').state == 'deciding'


def test_a_change_made_during_the_write_is_published_next_time(monkeypatch):
    """Another thread may change a row while it is being written: the cache must hold what was written, not that."""
    real = config.COMP.session
    changes = []

    @contextmanager
    def session_then_change():
        with real() as s:
            yield s
        while changes:
            changes.pop()()

    monkeypatch.setattr(config.COMP, 'session', session_then_change)
    decision = {'id': 'x|2', 'kind': 'approval', 'state': 'deciding', 'at': 1.0, 'title': 'Merge?'}
    decisions = [decision]
    changes.append(lambda: decision.update(state='approved'))
    config.COMP.decisions(decisions)
    config.COMP.decisions(decisions)
    assert _stored(Decision, 'x|2').state == 'approved'
    pull = {'id': 'o/r#2', 'repo': 'o/r', 'number': 2, 'updated': 'u', 'review': {'counts': {'findings': 1}}}
    changes.append(lambda: pull['review']['counts'].update(findings=4))
    config.COMP.pulls([pull])
    config.COMP.pulls([pull])
    assert _stored(Pull, 'o/r#2').data['review']['counts']['findings'] == 4
    item = _item('hi') | {'id': 'store-2'}
    changes.append(lambda: item['data'].update(text='changed meanwhile'))
    config.COMP.items([item])
    config.COMP.items([item])
    assert _stored(Item, 'store-2').data == {'text': 'changed meanwhile'}


def published(monkeypatch):
    """What each publish hands the store, by table (the latest call of each)."""
    got = {}
    for table in ('tasks', 'items', 'polls', 'decisions', 'pulls'):
        monkeypatch.setattr(config.COMP, table, lambda rows, table=table: got.__setitem__(table, list(rows)))
    return got


def waiting_task():
    t = state.new_task('C1', '10.1', 'T10', 'Merge it', 'f10', '10.1', None, ROUTE)
    machine.begin_turn(t, 'owner', 'thread')
    a = ledger.add(t, 'approval', action='Merge', text='Merge the branch')
    ledger.move(t, a, 'awaiting_owner', card={'ch': 'C1', 'ts': '10.2'}, md='Merge the branch?')
    return t


def test_publish_rows_are_unchanged(monkeypatch):
    t = waiting_task()
    state.state['polls']['p1'] = {
        'id': 'p1', 'channel': 'C1', 'ts': '10.3', 'text': 'Lunch?', 'question': 'Lunch?', 'options': ['Pizza', 'Soup'], 'votes': {},
        'state': 'open', 'task': 'C1:10.1', 'closes': time.time() + 3600, 'multiple': False,
    }  # fmt: skip
    got = published(monkeypatch)
    publish.tick()
    (c,) = got['tasks']
    assert (c['id'], c['title'], c['kind'], c['status'], c['waiting'], c['phase'], c['party']) == (
        'C1:10.1', 'Merge it', 'task', 'waiting', 'approval', 'waiting_owner', 'owner',
    )  # fmt: skip
    assert c == publish.card('C1:10.1', t)
    assert [(r['id'], r['kind'], r['state'], r['data']['action']) for r in got['items']] == [
        ('C1:10.1#1', 'approval', 'awaiting_owner', 'Merge')
    ]
    assert [(p['id'], p['open'], [o['label'] for o in p['options']]) for p in got['polls']] == [
        ('p1', True, ['Pizza', 'Soup'])
    ]
    assert [(d['id'], d['kind'], d['state'], d['title'], d['yes']) for d in got['decisions']] == [
        ('item|C1:10.1|1', 'approval', 'waiting', 'Merge', 'Approve')
    ]
    assert got['pulls'] == []


def test_publish_never_deadlocks():
    """The beat, a publish now (the hub's asks) and readers holding the state lock, all at once, all finish."""
    waiting_task()

    def beat():
        for _ in range(20):
            publish._last = 0.0
            publish.tick()

    def now():
        for _ in range(20):
            publish.now()

    def holder():
        for _ in range(200):
            with state.lock:
                time.sleep(0.0005)

    threads = [threading.Thread(target=f, daemon=True) for f in (beat, now, holder)]
    for th in threads:
        th.start()
    for th in threads:
        th.join(timeout=60)
    assert not any(th.is_alive() for th in threads), 'publish deadlocked'


def test_publish_survives_tasks_added_meanwhile(monkeypatch):
    """Tasks come and go from other threads (under the state lock) while the beat gathers them."""
    base = waiting_task()
    done = threading.Event()
    failed = []

    def churn():
        i = 0
        while not done.is_set():
            k = f'C2:{i}.1'
            with state.lock:
                state.state['tasks'][k] = {**base, 'key': k, 'items': []}
            with state.lock:
                del state.state['tasks'][k]
            i += 1

    monkeypatch.setattr(config.COMP, 'event', lambda *a, **kw: None)
    th = threading.Thread(target=churn, daemon=True)
    th.start()
    try:
        for _ in range(30):
            publish._last = 0.0
            try:
                publish.tick()
            except RuntimeError as e:  # dictionary changed size during iteration
                failed.append(e)
    finally:
        done.set()
        th.join(timeout=10)
    assert not failed


def test_heartbeat_refreshes_when_a_card_raises(monkeypatch):
    """heartbeat.json's mtime is the container's healthcheck: a row that fails to build must not stop it."""
    waiting_task()
    path = os.path.join(COMPANION_DIR, 'heartbeat.json')
    publish.tick()
    os.utime(path, (1, 1))

    def broken(k, t):
        raise KeyError('route')

    monkeypatch.setattr(publish, 'card', broken)
    publish._last = 0.0
    with pytest.raises(KeyError):
        publish.tick()
    assert os.path.getmtime(path) > 1


@pytest.fixture
def beat(monkeypatch):
    """Each app's connection as the bot sees it ({app: connected}, the unpaired ones), and a beat that publishes it."""
    seen = {'connected': {'slack': True}, 'unpaired': set()}
    monkeypatch.setattr(publish, '_channel_rows', {})
    monkeypatch.setattr(publish.chat, 'connected', lambda app=None: seen['connected'].get(app, False))
    monkeypatch.setattr(publish.chat, 'paired', lambda app: app not in seen['unpaired'])
    monkeypatch.setattr(publish.chat, 'connection_error', lambda app: '' if seen['connected'].get(app) else 'refused')

    def run(at):
        return {r['app']: (r['state'], r['detail'], r['since']) for r in publish._channels(at)}

    seen['run'] = run
    return seen


def test_each_app_is_live_once_connected_and_paired(beat):
    publish.now()
    with config.COMP.session() as s:
        assert [(r.app, r.state) for r in s.scalars(select(ChannelRow))] == [('slack', 'live')]
    assert beat['run'](1000.0) == {'slack': ('live', '', publish._channel_rows['slack']['since'])}
    beat['unpaired'].add('slack')  # as Telegram before the owner pressed Start
    assert beat['run'](1001.0)['slack'] == ('pairing', '', 1001.0)


def test_a_lost_connection_is_down_since_it_went_and_comes_back_through_connecting(beat):
    beat['run'](1000.0)
    beat['connected']['slack'] = False
    assert beat['run'](1005.0)['slack'] == ('down', 'refused', 1005.0)
    assert beat['run'](1100.0)['slack'] == ('down', 'refused', 1005.0)  # since when, not since the last beat
    beat['connected']['slack'] = True
    beat['unpaired'].add('slack')
    assert beat['run'](1200.0)['slack'][0] == 'connecting'  # down never jumps straight to pairing
    assert beat['run'](1205.0)['slack'][0] == 'pairing'


def test_an_app_that_never_connects_is_down_after_a_minute(beat):
    beat['connected']['slack'] = False
    assert beat['run'](1000.0)['slack'][0] == 'connecting'
    assert beat['run'](1000.0 + publish.DOWN_AFTER + 1)['slack'][0] == 'down'


def test_an_app_waiting_for_its_secrets_needs_setup(beat, monkeypatch):
    monkeypatch.setattr(config, 'NEEDS_SETUP', ('telegram',))
    rows = beat['run'](1000.0)
    assert rows == {'slack': ('live', '', 1000.0), 'telegram': ('needs_setup', '', 1000.0)}
    monkeypatch.setattr(config, 'NEEDS_SETUP', ())
    assert set(beat['run'](1001.0)) == {'slack'}  # its secrets came with a restart: the table is replaced whole


def test_a_paused_app_is_paused_from_the_start(beat, monkeypatch):
    monkeypatch.setattr(publish.chat, 'PAUSED', frozenset({'slack'}))
    assert beat['run'](1000.0) == {'slack': ('paused', '', 1000.0)}
    assert beat['run'](1010.0) == {'slack': ('paused', '', 1000.0)}


def test_an_older_database_gains_the_channels_table_and_keeps_its_rows(tmp_path):
    tasks = Table('tasks', MetaData(), Column('id', Text, primary_key=True), Column('title', Text))
    engine = engine_for(str(tmp_path / 'companion.db'))
    tasks.create(engine)
    with engine.begin() as con:
        con.execute(insert(tasks).values(id='t1', title='Old'))
    comp = Companion('x', 'agent', str(tmp_path))
    comp.channels([{'app': 'slack', 'state': 'live', 'detail': '', 'since': 1.0, 'link': 'https://example'}])
    with comp.session() as s:
        assert s.get_one(TaskCard, 't1').title == 'Old'
        assert [(r.app, r.state, r.link) for r in s.scalars(select(ChannelRow))] == [
            ('slack', 'live', 'https://example')
        ]


def test_an_older_channels_table_gains_the_features_column(tmp_path):
    old = Table(
        'channels',
        MetaData(),
        *(Column(c, Text) for c in ('app', 'state', 'detail', 'link')),
        Column('since', Float),
        Column('updated', Float),
    )
    engine = engine_for(str(tmp_path / 'companion.db'))
    old.create(engine)
    with engine.begin() as con:
        con.execute(insert(old).values(app='slack', state='live', detail='', link='', since=1.0, updated=1.0))
    comp = Companion('x', 'agent', str(tmp_path))
    with comp.session() as s:
        assert [(r.app, r.features) for r in s.scalars(select(ChannelRow))] == [('slack', None)]
    field = config.FEATURES['TOPICS']
    comp.channels([{'app': 'telegram', 'state': 'live', 'detail': '', 'since': 2.0, 'link': '', 'features': [field]}])
    with comp.session() as s:
        assert [(r.app, r.features) for r in s.scalars(select(ChannelRow))] == [('telegram', [field])]


def test_the_hubs_config_reads_as_defaults_until_the_hub_writes_it(tmp_path, monkeypatch):
    comp = Companion('x', 'agent', str(tmp_path))
    monkeypatch.setattr(companion, 'CONFIG_EVERY', 0)  # read the file every time
    assert comp.config() == {
        'home': '',
        'paused': [],
        'notices': {},
        'rules': [],
        'instructions': {},
        'features': {},
    }  # no config.db: an older hub
    engine = create_engine(f'sqlite:///{tmp_path}/config.db')
    with engine.begin() as con:
        con.exec_driver_sql('create table unrelated (x)')
    assert comp.config() == no_config()  # none of its tables yet
    ConfigBase.metadata.create_all(engine)
    rule = {'id': 'a1', 'position': 0, 'enabled': True, 'match': {}, 'action': {'do': 'approval'}, 'note': ''}
    with Session(engine) as s, s.begin():
        s.add(ChannelSetting(app='telegram', home=True, updated=1.0, by='owner@example.com'))
        s.add(ChannelSetting(app='slack', paused=True, updated=1.0, by='owner@example.com'))
        s.add(NoticePref(kind='approval', dest='telegram', updated=1.0, by='owner@example.com'))
        s.add(RoutingRule(**rule, updated=1.0, by='owner@example.com'))
        s.add(Instructions(scope='companion', text='Be brief.', updated=1.0, by='owner@example.com'))
        s.add(ChannelFeature(app='telegram', feature='topics', value=False, updated=1.0, by='owner@example.com'))
    full = {
        'home': 'telegram',
        'paused': ['slack'],
        'notices': {'approval': 'telegram'},
        'rules': [rule],
        'instructions': {'companion': 'Be brief.'},
        'features': {'telegram': {'topics': False}},
    }
    assert comp.config() == full
    for table, default in (
        ('channel_features', {'features': {}}),
        ('instructions', {'instructions': {}}),
        ('routing_rules', {'rules': []}),
        ('notice_prefs', {'notices': {}}),
        ('channel_settings', {'home': '', 'paused': []}),
    ):
        with engine.begin() as con:  # an older hub's file, one table short each time
            con.exec_driver_sql(f'drop table {table}')
        full |= default
        assert comp.config() == full
    engine.dispose()
    assert not os.path.exists(f'{tmp_path}/config.db-wal')  # read-only: the bot never writes it


def test_settings_and_receipts_keep_their_bytes():
    """settings.json as the companion merges it (settings_rule.dumps, as the hub and the host write it) and
    receipts.json (indent 1, non-ASCII kept as it is)."""
    config.COMP.set_settings({'org': 'Café Ölmüller'})
    with open(os.path.join(COMPANION_DIR, 'settings.json'), encoding='utf-8') as f:
        raw = f.read()
    assert raw == '{\n "org": "Caf\\u00e9 \\u00d6lm\\u00fcller"\n}\n'
    t = state.new_task('C1', '9.2', 'T9', 'x', 'f92', '9.2', None, ROUTE)
    machine.begin_turn(t, 'owner', 'thread')
    it = ledger.add(t, 'message', to='colleague', label='Salah', text='Merci, ça marche')
    ledger.move(t, it, 'sent')
    with open(os.path.join(config.FILES, 'outbox', 'f92', 'receipts.json'), encoding='utf-8') as f:
        raw = f.read()
    assert raw == json.dumps(json.loads(raw), indent=1, ensure_ascii=False) and 'ça marche' in raw
