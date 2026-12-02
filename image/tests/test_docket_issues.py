"""Docket v2: issues like Linear's (statuses, identifiers, fields, sub-issues, relations, bulk edits), comments with
threads and reactions, the owner's notices, saved views, and the v1 -> v2 migration."""

import json
import os
import sqlite3

import docket
import docketapi
import pytest


@pytest.fixture(autouse=True)
def board(monkeypatch, tmp_path):
    monkeypatch.setattr(docket, 'STATE', str(tmp_path / 'state'))
    monkeypatch.setattr(docket, 'DB', str(tmp_path / 'state' / 'docket.db'))
    monkeypatch.setattr(docket, 'SETTINGS', str(tmp_path / 'config' / 'docket.json'))
    monkeypatch.setattr(docket, 'COMPANIONS', str(tmp_path / 'config' / 'companions.json'))
    monkeypatch.setattr(docket, 'OLD_PERSONAS', str(tmp_path / 'config' / 'docket-personas.json'))
    monkeypatch.setattr(docket, 'LIVE_COMPANIONS', str(tmp_path / 'agentlab' / 'companions.json'))
    monkeypatch.setattr(docket, '_listeners', [])
    monkeypatch.setattr(docket, '_comment_listeners', [])


def act(**body):
    status, out = docketapi.act(body)
    assert status == 200, out
    return out


def refused(**body):
    status, out = docketapi.act(body)
    assert status == 400, out
    return out['error']


def test_a_v1_board_migrates_once_its_columns_become_statuses_and_its_cards_get_numbers(tmp_path):
    os.makedirs(docket.STATE, exist_ok=True)
    with sqlite3.connect(docket.DB) as conn:
        conn.execute('create table cards (id text primary key, data text not null, updated real)')
        for n, (cid, col) in enumerate((('b', 'review'), ('a', 'ready'))):
            doc = {'id': cid, 'title': cid.upper(), 'column': col, 'position': 1.0, 'created': 10.0 - n}
            conn.execute('insert into cards values (?, ?, ?)', (cid, json.dumps(doc), 0))
    got = {c['id']: (c['status'], c['number']) for c in docket.cards()}
    assert got == {'a': ('ready', 1), 'b': ('review', 2)}  # by when they were made
    assert docket.identifier(docket.must('a')) == 'AGE-1'  # AGENT_ID 'agent' in tests
    assert docket.new_card('C', by='owner')['number'] == 3
    assert 'column' not in docket.must('a')


def test_statuses_are_the_boards_own_with_each_role_once_and_a_removed_one_moves_its_cards():
    c = docket.new_card('Polish', by='owner', status='review')
    rows = [s for s in docket.statuses() if s['id'] != 'review']
    assert 'has PRs reviewed' in refused(op='statuses', statuses=rows)
    rows.append({'id': 'qa', 'name': 'QA', 'type': 'started', 'color': '#ff0000', 'role': 'review'})
    rows.append({'name': 'Design', 'type': 'started', 'color': '#00ff00'})
    act(op='statuses', statuses=rows)
    assert [s['name'] for s in docket.statuses()] == ['Backlog', 'Ready', 'Working', 'QA', 'Design', 'Done', 'Canceled']
    assert docket.must(c['id'])['status'] == 'qa'  # its status went: the role's status of the same type
    assert 'Two statuses' in refused(
        op='statuses', statuses=[*rows, {'name': 'qa', 'type': 'started', 'color': '#000000'}]
    )
    bad = [{**s, 'role': 'done'} if s['name'] == 'Design' else s for s in rows]
    assert 'cannot be where' in refused(op='statuses', statuses=bad)


def test_an_issue_has_linears_fields_checked_and_each_change_in_its_history():
    docket.set_settings({'estimates': 'fibonacci'})
    c = act(op='create', title='Login loop', status='ready', priority=1, labels=['bug', 'Bug', ' auth '],
            estimate=3, due='2026-12-24')['card']  # fmt: skip
    assert (c['identifier'], c['labels'], c['estimate'], c['assignee']) == ('AGE-1', ['auth', 'bug'], 3,
                                                                         {'id': 'owner', 'name': ''})  # fmt: skip
    assert 'one of 1, 2, 3, 5, 8' in refused(op='edit', card=c['id'], estimate=4)
    assert 'YYYY-MM-DD' in refused(op='edit', card=c['id'], due='tomorrow')
    act(op='edit', card=c['id'], assignee={'id': 'user-sam', 'name': 'Sam'}, priority=2)
    log = [(e['detail'], e['from'], e['to']) for e in docket.history(c['id']) if e['kind'] == 'edited']
    assert ('assignee', 'owner', 'Sam') in log and ('priority', '1', '2') in log


def test_sub_issues_never_loop_and_the_view_counts_their_progress():
    parent = docket.new_card('Epic', by='owner')
    kid = docket.new_card('Part', by='owner', parent=parent['id'])
    docket.new_card('Done part', by='owner', parent=parent['id'], status='done')
    assert 'under this one' in refused(op='edit', card=parent['id'], parent=kid['id'])
    shown = {c['title']: c for c in docketapi.view()['cards']}
    assert shown['Epic']['children'] == [1, 2]
    assert [docket.must(k)['title'] for k in docketapi.card(parent['id'])['children']] == ['Part', 'Done part']


def test_relations_show_both_ways_and_an_open_blocker_marks_the_issue_blocked():
    a, b, c = (docket.new_card(t, by='owner') for t in 'ABC')
    act(op='relate', card=b['id'], type='blocked_by', to=docket.identifier(a))
    act(op='relate', card=a['id'], type='related', to=c['id'])
    act(op='relate', card=c['id'], type='related', to=a['id'])  # already related: kept once
    assert sorted(r['type'] for r in docketapi.card(a['id'])['relations']) == ['blocks', 'related']
    assert [r['type'] for r in docketapi.card(b['id'])['relations']] == ['blocked_by']
    assert {x['title']: x['blocked'] for x in docketapi.view()['cards']}['B'] is True
    docket.move(a['id'], 'done', 'owner')
    assert {x['title']: x['blocked'] for x in docketapi.view()['cards']}['B'] is False
    rel = docketapi.card(b['id'])['relations'][0]
    assert refused(op='unrelate', card=c['id'], relation=rel['id']) == 'No such relation.'  # not C's
    act(op='unrelate', card=b['id'], relation=rel['id'])
    assert docketapi.card(b['id'])['relations'] == []


def test_bulk_edits_change_every_picked_issue_or_none():
    a, b = docket.new_card('A', by='owner', labels=['x']), docket.new_card('B', by='owner')
    assert refused(op='bulk', cards=[a['id'], 'nope'], values={'priority': 1}) == 'No such issue.'
    assert 'Priority' in refused(op='bulk', cards=[a['id'], b['id']], values={'status': 'ready', 'priority': 9})
    assert docket.must(a['id'])['status'] == 'backlog'  # nothing moved before the bad value was seen
    act(op='edit', card='AGE-2', priority=3)  # an identifier works wherever an id does
    assert docket.must(b['id'])['priority'] == 3
    act(op='bulk', cards=[a['id'], b['id']], values={'status': 'ready', 'priority': 2, 'add_labels': ['y'],
                                                      'remove_labels': ['X']})  # fmt: skip
    got = [(c['status'], c['priority'], c['labels']) for c in (docket.must(a['id']), docket.must(b['id']))]
    assert got == [('ready', 2, ['y']), ('ready', 2, ['y'])]


def test_comments_thread_one_level_and_only_the_owners_own_can_be_edited_or_deleted():
    c = docket.new_card('Login loop', by='owner')
    first = docket.comment(c['id'], 'Seen on Safari', {'kind': 'owner', 'id': 'owner', 'name': ''}, by='owner')
    reply = docket.comment(c['id'], 'Me too', {'kind': 'person', 'id': 'u1', 'name': 'Sam'}, by='linear',
                           parent=first['id'])  # fmt: skip
    deeper = act(op='comment', card=c['id'], body='Fixed in 2.1', parent=reply['id'])
    assert deeper['message'] == 'Commented.'
    got = docketapi.card(c['id'])['comments']
    assert [x['parent'] for x in got] == ['', first['id'], first['id']]
    assert 'only your own' in refused(op='comment_edit', comment=reply['id'], body='no')
    act(op='comment_edit', comment=first['id'], body='Seen on Safari 18')
    assert docket.comment_get(first['id'])['edited'] > 0
    act(op='comment_delete', comment=first['id'])
    shown = docketapi.card(c['id'])['comments']
    assert shown[0]['deleted'] is True and shown[0]['body'] == ''  # kept while it has replies
    assert {x['title']: x['comments'] for x in docketapi.view()['cards']}['Login loop'] == 2


def test_reactions_toggle_per_person():
    c = docket.new_card('A', by='owner')
    m = docket.comment(c['id'], 'Ship it', {'kind': 'person', 'id': 'u1', 'name': 'Sam'}, by='linear')
    act(op='react', comment=m['id'], emoji='🚀')
    docket.react(m['id'], '🚀', {'id': 'u1', 'name': 'Sam'}, 'linear')
    assert docketapi.card(c['id'])['comments'][0]['reactions'] == [
        {'emoji': '🚀', 'people': [{'id': 'owner', 'name': ''}, {'id': 'u1', 'name': 'Sam'}]}]  # fmt: skip
    act(op='react', comment=m['id'], emoji='🚀')
    assert docketapi.card(c['id'])['comments'][0]['reactions'][0]['people'] == [{'id': 'u1', 'name': 'Sam'}]


def test_notices_count_for_the_hub_and_are_read_per_issue():
    c = docket.new_card('A', by='owner')
    docket.notice(c['id'], 'mention', '', 'Sam')
    docket.notice(c['id'], 'reply', '', 'QA')
    counts = docket.counts()
    assert counts['mentions'] == 2 and counts['mention_at'] > 0
    assert docketapi.view()['notices']['unread'] == 2
    act(op='read', card=c['id'])
    assert docket.counts()['mentions'] == 0


def test_saved_views_and_personas_are_the_owners():
    act(op='view', view={'name': 'My bugs', 'filters': {'label': 'bug'}, 'layout': 'list'})
    views = docketapi.view()['settings']['views']
    assert [v['name'] for v in views] == ['My bugs']
    act(op='view_delete', view=views[0]['id'])
    assert docketapi.view()['settings']['views'] == []
    act(op='persona', persona={'name': 'QA', 'role': 'Tests things', 'prompt': 'Be thorough.',
                               'tools': ['get_issue', 'update_issue']})  # fmt: skip
    assert '@qa is taken' in refused(op='persona', persona={'name': 'Other', 'handle': 'qa'})
    assert 'taken' in refused(op='persona', persona={'name': 'Me', 'handle': 'agent'})  # the agent's own id
    assert 'Unknown tool' in refused(op='persona', persona={'name': 'Merger', 'tools': ['merge']})
    p = docketapi.view()['personas'][0]
    assert (p['handle'], p['model'], p['tools'], p['apps']) == ('qa', 'default', ['get_issue', 'update_issue'], [])
    act(op='persona_delete', persona=p['id'])
    assert docket.personas() == []
