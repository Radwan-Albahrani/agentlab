import json
import os
import time
from contextlib import contextmanager

from conftest import COMPANION_DIR, ROUTE, set_settings
from sqlalchemy import func, select

from bot import config, ledger, machine, projects, prompts, publish, state
from tables import Decision, Event, Item, Pull, Stored, TaskCard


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


def test_transport_rows_survive_a_restart(monkeypatch):
    """Telegram keeps its tg:* rows in the same store (bot/telegram.py): a restart loads past them, save() keeps them."""
    state.new_task('C1', '6.1', 'T6', 'Kept', 'f6', '6.1', None, ROUTE)
    config.COMP.store_put({'tg:meta': {'offset': 7}, 'tg:log:1:': [{'text': 'hi'}]})
    try:
        monkeypatch.setattr(state, '_written', {})
        restarted = state._load()
        assert restarted['tasks']['C1:6.1']['title'] == 'Kept' and restarted['polls'] == {}
        monkeypatch.setattr(state, 'state', restarted)
        restarted['tasks']['C1:6.1']['title'] = 'Kept, renamed'
        state.save()
        rows = config.COMP.store_all()
        assert rows['tg:meta'] == {'offset': 7} and rows['tg:log:1:'] == [{'text': 'hi'}]
        assert rows['task:C1:6.1']['title'] == 'Kept, renamed'
    finally:
        config.COMP.store_delete(['tg:meta', 'tg:log:1:'])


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


def test_settings_and_receipts_keep_their_bytes():
    """settings.json as the companion merges it (compact) and receipts.json (indent 1), non-ASCII kept as it is."""
    config.COMP.set_settings({'org': 'Café Ölmüller'})
    with open(os.path.join(COMPANION_DIR, 'settings.json'), encoding='utf-8') as f:
        raw = f.read()
    assert raw == json.dumps({'org': 'Café Ölmüller'}, ensure_ascii=False)
    t = state.new_task('C1', '9.2', 'T9', 'x', 'f92', '9.2', None, ROUTE)
    machine.begin_turn(t, 'owner', 'thread')
    it = ledger.add(t, 'message', to='colleague', label='Salah', text='Merci, ça marche')
    ledger.move(t, it, 'sent')
    with open(os.path.join(config.FILES, 'outbox', 'f92', 'receipts.json'), encoding='utf-8') as f:
        raw = f.read()
    assert raw == json.dumps(json.loads(raw), indent=1, ensure_ascii=False) and 'ça marche' in raw
