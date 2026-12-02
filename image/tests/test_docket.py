import json
import sqlite3

import docket
import docketapi
import pipeline
import pytest


@pytest.fixture(autouse=True)
def board(monkeypatch, tmp_path):
    monkeypatch.setattr(docket, 'STATE', str(tmp_path / 'state'))
    monkeypatch.setattr(docket, 'DB', str(tmp_path / 'state' / 'docket.db'))
    monkeypatch.setattr(docket, 'SETTINGS', str(tmp_path / 'config' / 'docket.json'))
    monkeypatch.setattr(docket, '_listeners', [])


def titles(column):
    return [c['title'] for c in sorted(docket.cards(), key=lambda c: c['position']) if c['status'] == column]


def act(**body):
    return docketapi.act(body)


def test_cards_are_added_at_the_end_of_their_column_and_moved_before_another():
    a, b, c = (docket.new_card(t, by='owner', status='ready') for t in 'ABC')
    assert titles('ready') == ['A', 'B', 'C']
    docket.move(c['id'], 'ready', 'owner', before=a['id'])
    assert titles('ready') == ['C', 'A', 'B']
    docket.move(a['id'], 'backlog', 'owner')
    assert (titles('ready'), titles('backlog')) == (['C', 'B'], ['A'])
    log = docket.history(a['id'])
    assert [(e['kind'], e['from'], e['to']) for e in log[:1]] == [('moved', 'ready', 'backlog')]
    assert docket.get(a['id'])['entered'] >= docket.get(a['id'])['created']
    del b


def test_a_gap_too_small_to_split_renumbers_the_column():
    a, b = docket.new_card('A', by='owner'), docket.new_card('B', by='owner')
    docket.update(docket.must(b['id']), position=a['position'] + 1e-9)
    c = docket.new_card('C', by='owner')
    docket.move(c['id'], 'backlog', 'owner', before=b['id'])
    assert titles('backlog') == ['A', 'C', 'B']
    assert len({c['position'] for c in docket.cards()}) == 3


def test_a_card_written_before_a_field_existed_loads_with_its_default_and_keeps_what_it_does_not_know():
    old = {'id': 'old-1', 'title': 'From an older Docket', 'column': 'ready', 'position': 1.0, 'someday': 'kept'}
    docket.new_card('Make the database', by='owner')  # creates the tables
    with sqlite3.connect(docket.DB) as conn:
        conn.execute('insert into cards (id, data, updated) values (?, ?, ?)', ('old-1', json.dumps(old), 0))
    card = docket.get('old-1')
    assert (card['stage'], card['agent'], card['ask'], card['plan'], card['someday']) == ('', False, None, [], 'kept')
    assert docket.shown(card)['waits_on'] == ''
    docket.assign('old-1', True, 'owner')  # and saves back fine
    assert docket.get('old-1')['agent'] is True


def test_stages_move_only_along_the_machine_and_the_column_follows():
    card = docket.new_card('Fix login', by='owner', status='ready')
    with pytest.raises(docket.DocketError):
        docket.set_stage(card, 'working')
    for stage, column in (
        ('queued', 'working'),
        ('planning', 'working'),
        ('working', 'working'),
        ('pr_open', 'review'),
    ):
        docket.set_stage(card, stage)
        assert docket.get(card['id'])['status'] == column
    docket.set_stage(card, 'reviewing')
    docket.set_stage(card, 'merge_ok')
    docket.set_stage(card, 'merging')
    docket.set_stage(card, 'merged')
    assert docket.get(card['id'])['status'] == 'done'
    every = set(docket.STAGES)
    assert all(set(to) <= every for to in docket.STAGES.values())


def test_a_person_moving_a_running_card_out_of_its_column_stops_it_and_a_move_back_to_ready_resets_it():
    card = docket.new_card('Fix login', by='owner', status='ready')
    docket.set_stage(card, 'queued')
    docket.set_stage(card, 'planning')
    docket.move(card['id'], 'backlog', 'owner')
    assert docket.get(card['id'])['stage'] == 'stopped'
    docket.move(card['id'], 'ready', 'owner')
    assert docket.get(card['id'])['stage'] == ''


def test_unassigning_a_running_card_asks_whether_to_stop_it_and_reassigning_drops_the_question():
    card = docket.new_card('Fix login', by='owner', status='ready', agent=True)
    docket.set_stage(card, 'queued')
    c = docket.assign(card['id'], False, 'owner')
    assert (c['stage'], c['ask']['kind'], docket.waits_on(c)) == ('queued', 'stop', 'you')
    c = docket.assign(card['id'], True, 'owner')
    assert c['ask'] is None


def test_settings_keep_their_defaults_refuse_bad_values_and_the_label_defaults_to_the_agent():
    assert docket.settings()['pickup_all'] is False and docket.settings()['wip'] == 1
    with pytest.raises(docket.DocketError):
        docket.set_settings({'wip': 0})
    with pytest.raises(docket.DocketError):
        docket.set_settings({'colour': 'red'})
    assert docket.label('scout') == 'scout'
    docket.set_settings({'linear_label': 'my-agent', 'pickup_all': True})
    assert docket.label('scout') == 'my-agent' and docket.settings()['pickup_all'] is True
    with open(docket.SETTINGS, 'w') as f:  # a hand-edited bad value reads as the default
        json.dump({'wip': 'lots', 'merge': 'low_risk'}, f)
    assert (docket.settings()['wip'], docket.settings()['merge']) == (1, 'low_risk')


def test_the_owner_acts_through_the_api_and_gets_the_card_back_or_why_not():
    code, out = act(op='create', title='  Fix   login ', status='ready', agent=True)
    assert code == 200 and out['card']['title'] == 'Fix login' and out['card']['agent'] is True
    card = out['card']['id']
    assert act(op='create', title='x', status='done') == (
        400,
        {'ok': False, 'error': 'New issues go in a status that is not done.'},
    )
    assert act(op='edit', card=card, priority=9)[0] == 400
    assert act(op='edit', card=card, priority=1, body='Steps')[1]['card']['priority'] == 1
    assert act(op='move', card=card, status='backlog')[1]['message'] == 'Moved to Backlog.'
    assert act(op='nope')[0] == 400
    assert act(op='move', card='missing', status='ready') == (400, {'ok': False, 'error': 'No such issue.'})
    assert act(op='archive', card=card)[0] == 200
    assert docketapi.view()['cards'] == [] and docketapi.card(card) == {'card': None}


def test_the_view_counts_each_status_and_admins_get_numbers_only():
    act(op='create', title='A', status='ready')
    act(op='create', title='B', status='ready', agent=True)
    view = docketapi.view()
    assert {c['id']: c['count'] for c in view['statuses']}['ready'] == 2
    assert [c['limit'] for c in view['statuses'] if c['role'] == 'working'] == [1]
    assert docketapi.counts() == {'ready': 2, 'working': 0, 'review': 0, 'waits_on_you': 0, 'mentions': 0,
                                  'mention_at': 0.0}  # fmt: skip
    assert view['settings']['linear_label'] == 'agent'  # AGENT_ID in tests


def test_projects_are_the_workspace_repositories(tmp_path):
    for name, git in (('app', True), ('notes', False), ('.hidden', True)):
        (tmp_path / name).mkdir()
        if git:
            (tmp_path / name / '.git').mkdir()
    assert pipeline.projects(str(tmp_path)) == ['app']
