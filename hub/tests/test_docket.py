"""The hub's Docket routes over the fake agent (fake_docket.py): the owner's alone, counts for whoever sees the agent."""

import os
import unittest
from typing import Any

import test_hub  # sets up the hub's environment, the fake agents and the example data on import

# through test_hub: these read the environment it sets as they are imported
as_person, routes, scope, notify = test_hub.as_person, test_hub.routes, test_hub.scope, test_hub.notify
fake_docket = test_hub.fake_agent.fake_docket


def get(path: str) -> Any:
    handler, groups = routes.resolve(routes.GET, path)
    return handler(groups, {}, '')


def act(agent: str, body: dict[str, Any]) -> Any:
    handler, groups = routes.resolve(routes.POST, f'/api/agents/{agent}/docket/act')
    return handler(groups, body, '')


def in_status(status: str) -> list[str]:
    return [c['id'] for c in get('/api/agents/admin/docket')['cards'] if c['status'] == status]


class Docket(unittest.TestCase):
    def setUp(self) -> None:
        for agent in test_hub.fixtures.AGENTS:
            fake_docket.board(agent).reset()

    def tearDown(self) -> None:
        scope.use(scope.ADMIN)

    def t3_environment(self) -> None:
        env = f'{notify.t3.userdata("admin")}/environment-id'
        with open(env, 'w') as f:
            f.write('env-1')
        self.addCleanup(os.remove, env)

    def settle_in(self, seconds: float) -> None:
        old = fake_docket.SETTLE_S
        fake_docket.SETTLE_S = seconds
        self.addCleanup(setattr, fake_docket, 'SETTLE_S', old)

    def test_the_owner_gets_their_docket_with_links_to_each_cards_chat(self) -> None:
        as_person('admin@example.com')
        self.t3_environment()
        d = get('/api/agents/admin/docket')
        statuses = [s['id'] for s in d['statuses']]
        self.assertEqual(statuses, ['backlog', 'ready', 'working', 'review', 'done', 'canceled'])
        self.assertEqual(d['statuses'][2]['limit'], 1)
        self.assertEqual(d['statuses'][2]['count'], 2)
        cards = {c['id']: c for c in d['cards']}
        self.assertEqual(cards['c7']['thread_link'], 't3code://threads/env-1/thread-c7')
        self.assertEqual(cards['c1']['thread_link'], '')  # no chat yet
        self.assertEqual(cards['c7']['waits_on'], 'you')
        self.assertEqual((cards['c8']['identifier'], cards['c10']['identifier']), ('ENG-119', 'ADM-10'))
        self.assertEqual(cards['c13']['children'], [1, 3])  # the epic: one of its three sub-issues is done
        self.assertTrue(cards['c17']['blocked'])  # the sign-in work blocks it and is not done
        self.assertEqual(cards['c7']['comments'], 3)
        one = get('/api/agents/admin/docket/cards/c7')
        self.assertEqual(one['card']['thread_link'], 't3code://threads/env-1/thread-c7')
        self.assertEqual(one['log'], sorted(one['log'], key=lambda e: -e['at']))  # newest first
        self.assertEqual(one['relations'], [{'id': 'rel-1', 'type': 'blocks', 'card': 'c17'}])
        self.assertEqual(get('/api/agents/admin/docket/cards/c17')['relations'][0]['type'], 'blocked_by')
        self.assertEqual(get('/api/agents/admin/docket/cards/c13')['children'], ['c14', 'c15', 'c16'])
        with self.assertRaises(routes.NotFoundError):
            get('/api/agents/admin/docket/cards/nope')

    def test_an_issue_opens_by_its_identifier_as_well_as_its_id(self) -> None:
        as_person('admin@example.com')
        for ref, cid in (('ENG-119', 'c8'), ('eng-119', 'c8'), ('ADM-16', 'c16'), ('adm-3', 'c3'), ('c9', 'c9')):
            with self.subTest(ref):
                self.assertEqual(get(f'/api/agents/admin/docket/cards/{ref}')['card']['id'], cid)
        with self.assertRaises(routes.NotFoundError):
            get('/api/agents/admin/docket/cards/ENG-1')

    def test_the_owners_actions_change_the_board_and_say_why_not(self) -> None:
        as_person('admin@example.com')
        moved = act('admin', {'op': 'move', 'card': 'c4', 'status': 'ready', 'before': 'c5'})
        self.assertEqual((moved['message'], moved['card']['status']), ('Moved to Ready.', 'ready'))
        self.assertEqual(in_status('ready'), ['c4', 'c5', 'c6', 'c16'])
        act('admin', {'op': 'move', 'card': 'c4', 'status': 'ready', 'before': None})
        self.assertEqual(in_status('ready'), ['c5', 'c6', 'c16', 'c4'])
        self.assertEqual(act('admin', {'op': 'decide', 'card': 'c7', 'yes': True})['card']['stage'], 'working')
        merge = act('admin', {'op': 'decide', 'card': 'c9', 'yes': True})['card']
        self.assertGreater(merge['ask']['merge_at'], 0)
        self.assertEqual(act('admin', {'op': 'undo', 'card': 'c9'})['message'], 'Undone: nothing was merged.')
        self.assertIn('thread_link', act('admin', {'op': 'assign', 'card': 'c1', 'on': True})['card'])
        made = act('admin', {'op': 'create', 'title': 'Invite by QR code', 'status': 'backlog', 'parent': 'c13',
                             'priority': 4, 'estimate': 2, 'labels': ['Feature'], 'linear': True})  # fmt: skip
        self.assertEqual(made['message'], f'Made {made["card"]["identifier"]}.')
        self.assertTrue(made['card']['identifier'].startswith('ENG-'))
        self.assertEqual(get('/api/agents/admin/docket/cards/c13')['children'][-1], made['card']['id'])
        with self.assertRaisesRegex(ValueError, 'No such issue'):
            act('admin', {'op': 'archive', 'card': 'nope'})
        with self.assertRaisesRegex(ValueError, 'An estimate is one of 1, 2, 3, 5, 8'):
            act('admin', {'op': 'edit', 'card': 'c1', 'estimate': 4})
        with self.assertRaisesRegex(ValueError, 'One status must be where the agent picks up'):
            act(
                'admin', {'op': 'statuses', 'statuses': [s for s in fake_docket.DEFAULT_STATUSES if s['id'] != 'ready']}
            )
        with self.assertRaisesRegex(ValueError, '@qa is taken'):
            act('admin', {'op': 'persona', 'persona': {'name': 'Tester', 'handle': 'qa'}})

    def test_a_comment_and_its_thread_round_trip(self) -> None:
        as_person('admin@example.com')
        said = act('admin', {'op': 'comment', 'card': 'c10', 'body': 'Omar is out this week.'})
        self.assertEqual(said['message'], 'Commented.')
        root = get('/api/agents/admin/docket/cards/c10')['comments'][-1]
        self.assertEqual(
            (root['body'], root['parent'], root['author']['kind']), ('Omar is out this week.', '', 'owner')
        )
        act('admin', {'op': 'comment', 'card': 'c10', 'body': 'Ask Sam instead.', 'parent': root['id']})
        reply = get('/api/agents/admin/docket/cards/c10')['comments'][-1]
        act(
            'admin', {'op': 'comment', 'card': 'c10', 'body': 'Or me.', 'parent': reply['id']}
        )  # one level, like Linear
        comments = get('/api/agents/admin/docket/cards/c10')['comments']
        self.assertEqual([c['parent'] for c in comments], ['', root['id'], root['id']])
        act('admin', {'op': 'comment_edit', 'comment': reply['id'], 'body': 'Ask @sam instead.'})
        act('admin', {'op': 'react', 'comment': root['id'], 'emoji': '👍'})
        one = get('/api/agents/admin/docket/cards/c10')
        self.assertEqual(one['comments'][1]['mentions'], ['sam'])
        self.assertEqual(one['comments'][0]['reactions'], [{'emoji': '👍', 'people': [{'id': 'owner', 'name': ''}]}])
        self.assertEqual(next(c for c in get('/api/agents/admin/docket')['cards'] if c['id'] == 'c10')['comments'], 3)
        act('admin', {'op': 'comment_delete', 'comment': root['id']})
        kept = get('/api/agents/admin/docket/cards/c10')['comments']
        self.assertEqual((kept[0]['deleted'], kept[0]['body']), (True, ''))  # kept: its thread has replies
        with self.assertRaisesRegex(ValueError, 'You can edit only your own comments'):
            act('admin', {'op': 'comment_edit', 'comment': 'm1', 'body': 'Not mine'})
        with self.assertRaisesRegex(ValueError, 'No such thread'):
            act('admin', {'op': 'comment', 'card': 'c10', 'body': 'Lost', 'parent': 'm1'})

    def test_a_companion_mentioned_in_a_comment_answers_in_its_thread(self) -> None:
        as_person('admin@example.com')
        self.t3_environment()
        self.settle_in(3600)
        asked = act('admin', {'op': 'comment', 'card': 'c16', 'body': '@designer how should the list look?'})
        self.assertEqual(asked['message'], 'Asked Designer.')
        one = get('/api/agents/admin/docket/cards/c16')
        run = one['runs'][-1]
        self.assertEqual((run['handle'], run['state']), ('designer', 'running'))
        self.assertEqual(run['link'], f't3code://threads/env-1/{run["thread"]}')  # the hub adds the chat's link
        fake_docket.SETTLE_S = 0
        one = get('/api/agents/admin/docket/cards/c16')
        self.assertEqual(one['runs'][-1]['state'], 'done')
        answer = one['comments'][-1]
        self.assertEqual(answer['author'], {'kind': 'persona', 'id': 'p-designer', 'name': 'Designer'})
        self.assertEqual((answer['parent'], answer['local'], answer['synced']), (run['root'], True, 'local'))
        notices = get('/api/agents/admin/docket')['notices']
        self.assertEqual((notices['unread'], notices['items'][0]['kind']), (3, 'reply'))
        # a reply in its thread, mentioning no one, goes on with the same companion
        act('admin', {'op': 'comment', 'card': 'c16', 'body': 'And on a phone?', 'parent': answer['id']})
        self.assertEqual([r['handle'] for r in get('/api/agents/admin/docket/cards/c16')['runs']], ['designer'] * 2)
        act('admin', {'op': 'read'})
        self.assertEqual(get('/api/agents/admin/docket')['notices']['unread'], 0)

    def test_the_seeded_companion_run_links_to_its_chat(self) -> None:
        as_person('admin@example.com')
        self.t3_environment()
        runs = get('/api/agents/admin/docket/cards/ENG-117')['runs']
        self.assertEqual([(r['handle'], r['state'], r['link']) for r in runs],
                         [('qa', 'done', 't3code://threads/env-1/thread-qa-1')])  # fmt: skip

    def test_the_owner_enables_docket_tools_per_companion_and_for_the_agents_own_chats(self) -> None:
        as_person('admin@example.com')
        m = get('/api/agents/admin/docket/mcp')
        self.assertEqual(
            [t['name'] for t in m['tools'] if not t['writes']], ['search_issues', 'get_issue', 'board_info']
        )
        self.assertEqual(m['default'], [t['name'] for t in m['tools']])
        apps = {c['handle']: c['apps'] for c in m['companions']}
        self.assertEqual(apps, {'qa': [], 'designer': [], 'release': ['slack', 'telegram']})
        act('admin', {'op': 'companion_tools', 'companion': 'p-qa', 'tools': ['get_issue'], 'connectors': []})
        act('admin', {'op': 'companion_tools', 'companion': 'agent', 'tools': ['search_issues', 'comment']})
        m = get('/api/agents/admin/docket/mcp')
        self.assertEqual((m['default'], m['companions'][0]['tools']), (['search_issues', 'comment'], ['get_issue']))
        with self.assertRaisesRegex(ValueError, 'Unknown tool'):
            act('admin', {'op': 'companion_tools', 'companion': 'p-qa', 'tools': ['merge']})
        saved = act('admin', {'op': 'persona', 'persona': {'id': 'p-designer', 'tools': ['labels']}})  # an old screen
        self.assertEqual(saved['message'], 'Saved @designer.')
        self.assertIn('update_issue', get('/api/agents/admin/docket/mcp')['companions'][1]['tools'])

    def test_an_admin_sees_how_much_is_on_someone_elses_docket_never_what(self) -> None:
        as_person('sara@example.com')
        act('sara', {'op': 'create', 'title': 'Private plans', 'status': 'ready'})
        as_person('admin@example.com')
        for path in ('/api/agents/sara/docket', '/api/agents/sara/docket/cards/c1', '/api/agents/sara/docket/mcp'):
            with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                routes.resolve(routes.GET, path)
        with self.assertRaises(routes.ForbiddenError):
            routes.resolve(routes.POST, '/api/agents/sara/docket/act')
        counts = get('/api/agents/sara/docket/counts')
        self.assertEqual(counts, {'ready': 1, 'working': 0, 'review': 0, 'waits_on_you': 0, 'mentions': 0,
                                  'mention_at': 0.0})  # fmt: skip
        self.assertTrue(all(isinstance(v, (int, float)) for v in counts.values()))

    def test_cards_waiting_on_their_owner_are_in_the_owners_needs_you_alone(self) -> None:
        fake_docket.IN_SUMMARY = True
        fake_docket.board('lab').reset(seeded=True)  # sara's lab agent: three issues and two notices wait on her
        for agent in test_hub.fixtures.AGENTS:
            test_hub.cluster.forget_summary(agent)

        def restore() -> None:
            fake_docket.IN_SUMMARY = False
            for agent in test_hub.fixtures.AGENTS:
                test_hub.cluster.forget_summary(agent)

        self.addCleanup(restore)

        def needs(who: str) -> list[Any]:
            as_person(who)
            return [n for n in test_hub.screens.overview()['needs'] if 'Docket' in n['title']]

        self.assertCountEqual([n['title'] for n in needs('admin@example.com')],
                              ['admin: 3 Docket issues wait on you', 'admin: 2 new on Docket for you'])  # fmt: skip
        hers = {n['title']: n for n in needs('sara@example.com')}
        self.assertEqual(set(hers), {'lab: 3 Docket issues wait on you', 'lab: 2 new on Docket for you'})
        self.assertEqual(hers['lab: 3 Docket issues wait on you']['to'], '/agents/lab/docket')
        self.assertEqual(hers['lab: 2 new on Docket for you']['to'], '/agents/lab/docket?inbox=1')

        # one push per new mention or reply, never its text
        at = fake_docket.board('lab').counts()['mention_at']
        cases = test_hub.screens.waiting_cases('sara@example.com')
        self.assertEqual(cases[f'docket/lab/{at}'], {'title': 'Docket on lab',
                                                     'body': 'Someone mentioned you, or a companion answered you',
                                                     'url': '/agents/lab/docket?inbox=1'})  # fmt: skip
        self.assertNotIn(f'docket/lab/{at}', test_hub.screens.waiting_cases('admin@example.com'))
        self.assertIn(f'docket/admin/{fake_docket.board("admin").counts()["mention_at"]}',
                      test_hub.screens.waiting_cases('admin@example.com'))  # fmt: skip

        as_person('sara@example.com')
        act('lab', {'op': 'read'})
        test_hub.cluster.forget_summary('lab')
        self.assertEqual([n['title'] for n in needs('sara@example.com')], ['lab: 3 Docket issues wait on you'])
        self.assertFalse(any(k.startswith('docket/lab/') for k in test_hub.screens.waiting_cases('sara@example.com')))

    def test_two_owners_never_see_each_others_docket(self) -> None:
        as_person('sara@example.com')
        for path in (
            '/api/agents/admin/docket',
            '/api/agents/admin/docket/cards/c7',
            '/api/agents/admin/docket/cards/ENG-121',
            '/api/agents/admin/docket/counts',
            '/api/agents/admin/docket/mcp',
        ):
            with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                routes.resolve(routes.GET, path)
        with self.assertRaises(routes.ForbiddenError):
            routes.resolve(routes.POST, '/api/agents/admin/docket/act')
        # her own agents' boards are hers, and hold none of the admin's issues
        self.assertEqual(get('/api/agents/lab/docket')['cards'], [])
        with self.assertRaises(routes.NotFoundError):
            get('/api/agents/sara/docket/cards/c7')


if __name__ == '__main__':
    unittest.main()
