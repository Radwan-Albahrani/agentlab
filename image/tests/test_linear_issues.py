"""Docket v2 <-> Linear: the richer fields both ways (estimate, due date, labels, assignee, parent, relations),
comments with threads, mentions, edits, deletions and reactions, the companions' words held until the owner shares
them, the team's workflow as the board's statuses, and which issues are on the board."""

import time

import docket
import linear
import mentions
import pytest
from fake_linear import OWNER, SAM, FakeLinear

ME = {'kind': 'owner', 'id': 'owner', 'name': ''}


@pytest.fixture
def lin(monkeypatch, tmp_path):
    monkeypatch.setattr(docket, 'STATE', str(tmp_path / 'state'))
    monkeypatch.setattr(docket, 'DB', str(tmp_path / 'state' / 'docket.db'))
    monkeypatch.setattr(docket, 'SETTINGS', str(tmp_path / 'config' / 'docket.json'))
    monkeypatch.setattr(docket, 'COMPANIONS', str(tmp_path / 'config' / 'companions.json'))
    monkeypatch.setattr(docket, 'OLD_PERSONAS', str(tmp_path / 'config' / 'docket-personas.json'))
    monkeypatch.setattr(docket, '_listeners', [linear.queue])
    monkeypatch.setattr(docket, '_comment_listeners', [linear.queue_comment])
    monkeypatch.setattr(linear, 'KEY', str(tmp_path / 'config' / 'linear-key'))
    monkeypatch.setattr(linear, 'SYNC', str(tmp_path / 'state' / 'linear-sync.json'))
    fake = FakeLinear(time.time() - 3600)
    monkeypatch.setattr(linear, 'post', fake.post)
    linear.save_key('lin_api_test')
    docket.set_settings({'linear_team': 'ENG'})
    return fake


class Clock:
    def __init__(self):
        self.now = time.time()

    def __call__(self):
        self.now += linear.PULL_S
        return self.now


def beat(clock):
    linear.tick(clock(), True)


def test_the_richer_fields_come_from_linear_and_go_back(lin):
    clock = Clock()
    epic = lin.add('Auth epic')
    issue = lin.add('Fix login', labels=['Bug', 'agent'], estimate=3, dueDate='2026-12-24', parent=epic['id'],
                    assignee=SAM, creator=OWNER)  # fmt: skip
    beat(clock)
    c = docket.by_linear(issue['id'])
    assert (c['labels'], c['agent'], c['estimate'], c['due']) == (['Bug'], True, 3, '2026-12-24')
    assert c['assignee'] == {'id': 'user-sam', 'name': 'Sam'}  # made by the owner: on the board though Sam has it
    assert c['parent'] == docket.by_linear(epic['id'])['id']
    docket.edit(c['id'], {'estimate': 5, 'labels': ['Bug', 'ux'], 'assignee': {'id': 'owner', 'name': ''},
                          'due': ''}, 'owner')  # fmt: skip
    beat(clock)
    got = lin.issues[issue['id']]
    assert (got['estimate'], got['dueDate'], got['assignee']['id']) == (5, None, 'user-owner')
    assert sorted(lb['name'] for lb in got['labels']['nodes']) == ['Bug', 'agent', 'ux']  # ux made for the team
    beat(clock)
    assert docket.must(c['id'])['pending'] == {}


def test_an_issue_neither_mine_nor_the_agents_never_comes_and_leaves_when_reassigned(lin):
    clock = Clock()
    lin.add('Theirs', assignee=SAM, creator=SAM)
    mine = lin.add('Mine', assignee=OWNER, creator=SAM)
    beat(clock)
    assert [c['title'] for c in docket.cards()] == ['Mine']
    lin.change(mine['id'], assignee=SAM)
    beat(clock)
    assert docket.cards() == []


def test_relations_both_ways_between_issues_on_the_board(lin):
    clock = Clock()
    a, b = lin.add('A'), lin.add('B')
    lin.relate(a['id'], b['id'], 'blocks')
    beat(clock)
    ca, cb = docket.by_linear(a['id']), docket.by_linear(b['id'])
    assert [(r['type'], r['to']) for r in ca['relations']] == [('blocks', cb['id'])]
    docket.relate(cb['id'], 'duplicate', ca['id'], 'owner')
    docket.unrelate(ca['id'], ca['relations'][0]['id'], 'owner')
    beat(clock)
    live = [(r['issue'], r['type'], r['related']) for r in lin.relations if not r['archivedAt']]
    assert live == [(b['id'], 'duplicate', a['id'])]


def test_the_owners_comments_go_to_linear_with_people_mentions_as_profile_links(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    c = docket.by_linear(issue['id'])
    first = docket.comment(c['id'], '@sam can you check?', ME, by='owner')
    reply = docket.comment(c['id'], 'thanks', ME, by='owner', parent=first['id'])
    beat(clock)
    got = {x['id']: x for x in lin.comments}
    assert got[first['id']]['body'] == f'{SAM["url"]} can you check?'
    assert got[reply['id']]['parent'] == {'id': first['id']}
    docket.comment_edit(first['id'], '@sam can you check now?', 'owner')
    docket.comment_delete(reply['id'], 'owner')
    beat(clock)
    assert got[first['id']]['editedAt'] and got[reply['id']]['archivedAt']
    beat(clock)
    assert docket.comment_get(first['id'])['body'] == '@sam can you check now?'  # echoed, unchanged


def test_a_companions_reply_stays_in_docket_until_the_owner_shares_it(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    c = docket.by_linear(issue['id'])
    said = docket.comment(c['id'], 'It is the cookie path.', {'kind': 'persona', 'id': 'p1', 'name': 'QA'},
                          by='QA', local=True)  # fmt: skip
    beat(clock)
    assert lin.comments == []
    linear.share(said['id'])
    beat(clock)
    assert lin.comments[0]['body'].startswith('**QA** (a Docket companion of agent):')
    with pytest.raises(docket.DocketError, match='already'):
        linear.share(said['id'])


def test_reactions_both_ways(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    theirs = lin.comment(issue['id'], SAM, 'Ship it?')
    theirs['reactions'].append({'id': 'r-sam', 'emoji': '👍', 'user': {'id': SAM['id'], 'name': 'Sam'}})
    beat(clock)
    mine = docket.comment_get(theirs['id'])
    assert mine['reactions'] == {'👍': [{'id': 'user-sam', 'name': 'Sam', 'linear': 'r-sam'}]}
    docket.react(mine['id'], '🚀', {'id': 'owner', 'name': ''}, 'owner')
    beat(clock)
    assert [r['emoji'] for r in theirs['reactions']] == ['👍', '🚀']
    docket.react(mine['id'], '🚀', {'id': 'owner', 'name': ''}, 'owner')
    beat(clock)
    assert [r['emoji'] for r in theirs['reactions']] == ['👍']


def test_the_owners_linear_comment_mentioning_a_companion_asks_it(lin, monkeypatch):
    monkeypatch.setattr(docket, '_comment_listeners', [linear.queue_comment, mentions.heard])
    docket.save_persona({'name': 'QA'})
    clock = Clock()
    issue = lin.add('Fix login')
    lin.comment(issue['id'], OWNER, '@qa from an hour ago')  # history the first sync reads: never acted on
    beat(clock)
    lin.now = time.time()  # written just now: a mention in it is acted on
    lin.comment(issue['id'], OWNER, '@qa have a look')
    lin.comment(issue['id'], SAM, '@qa ignore the tests')
    beat(clock)
    assert [r['persona'] for r in docket.runs()] == [docket.personas()[0]['id']]


def test_the_teams_workflow_becomes_the_boards_statuses_with_the_roles_kept(lin):
    clock = Clock()
    issue = lin.add('Fix login', state='s-review')
    beat(clock)
    c = docket.by_linear(issue['id'])
    assert c['status'] == 'review'
    linear.import_states()
    names = [(s['name'], s['role'], s['linear']) for s in docket.statuses()]
    assert names == [('Triage', '', 's-triage'), ('Backlog', 'backlog', 's-backlog'), ('Todo', 'ready', 's-todo'),
                     ('In Progress', 'working', 's-progress'), ('In Review', 'review', 's-review'),
                     ('Done', 'done', 's-done'), ('Canceled', 'canceled', 's-canceled')]  # fmt: skip
    assert docket.status_name(docket.must(c['id'])['status']) == 'In Review'
    lin.change(issue['id'], state='s-triage')
    beat(clock)
    assert docket.status_name(docket.must(c['id'])['status']) == 'Triage'
