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


class Docket(unittest.TestCase):
    def setUp(self) -> None:
        for agent in test_hub.fixtures.AGENTS:
            fake_docket.board(agent).reset()

    def tearDown(self) -> None:
        scope.use(scope.ADMIN)

    def test_the_owner_gets_their_docket_with_links_to_each_cards_chat(self) -> None:
        as_person('admin@example.com')
        env = f'{notify.t3.userdata("admin")}/environment-id'
        with open(env, 'w') as f:
            f.write('env-1')
        self.addCleanup(os.remove, env)
        d = get('/api/agents/admin/docket')
        self.assertEqual([c['id'] for c in d['columns']], ['backlog', 'ready', 'working', 'review', 'done'])
        self.assertEqual(d['columns'][2]['limit'], 1)
        cards = {c['id']: c for c in d['cards']}
        self.assertEqual(cards['c7']['thread_link'], 't3code://threads/env-1/thread-c7')
        self.assertEqual(cards['c1']['thread_link'], '')  # no chat yet
        self.assertEqual(cards['c7']['waits_on'], 'you')
        one = get('/api/agents/admin/docket/cards/c7')
        self.assertEqual(one['card']['thread_link'], 't3code://threads/env-1/thread-c7')
        self.assertEqual(one['log'], sorted(one['log'], key=lambda e: -e['at']))  # newest first
        with self.assertRaises(routes.NotFoundError):
            get('/api/agents/admin/docket/cards/nope')

    def test_the_owners_actions_change_the_board_and_say_why_not(self) -> None:
        as_person('admin@example.com')
        moved = act('admin', {'op': 'move', 'card': 'c4', 'column': 'ready', 'before': 'c5'})
        self.assertEqual((moved['message'], moved['card']['column']), ('Moved to Ready.', 'ready'))
        ready = [c['id'] for c in get('/api/agents/admin/docket')['cards'] if c['column'] == 'ready']
        self.assertEqual(ready, ['c4', 'c5', 'c6'])
        act('admin', {'op': 'move', 'card': 'c4', 'column': 'ready', 'before': None})
        ready = [c['id'] for c in get('/api/agents/admin/docket')['cards'] if c['column'] == 'ready']
        self.assertEqual(ready, ['c5', 'c6', 'c4'])
        self.assertEqual(act('admin', {'op': 'decide', 'card': 'c7', 'yes': True})['card']['stage'], 'working')
        merge = act('admin', {'op': 'decide', 'card': 'c9', 'yes': True})['card']
        self.assertGreater(merge['ask']['merge_at'], 0)
        self.assertEqual(act('admin', {'op': 'undo', 'card': 'c9'})['message'], 'Undone: nothing was merged.')
        self.assertIn('thread_link', act('admin', {'op': 'assign', 'card': 'c1', 'on': True})['card'])
        with self.assertRaisesRegex(ValueError, 'No such card'):
            act('admin', {'op': 'archive', 'card': 'nope'})

    def test_an_admin_sees_how_much_is_on_someone_elses_docket_never_what(self) -> None:
        as_person('sara@example.com')
        act('sara', {'op': 'create', 'title': 'Private plans', 'column': 'ready'})
        as_person('admin@example.com')
        for path in ('/api/agents/sara/docket', '/api/agents/sara/docket/cards/c1'):
            with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                routes.resolve(routes.GET, path)
        with self.assertRaises(routes.ForbiddenError):
            routes.resolve(routes.POST, '/api/agents/sara/docket/act')
        counts = get('/api/agents/sara/docket/counts')
        self.assertEqual(counts, {'ready': 1, 'working': 0, 'review': 0, 'waits_on_you': 0})
        self.assertTrue(all(isinstance(v, int) for v in counts.values()))

    def test_cards_waiting_on_their_owner_are_in_the_owners_needs_you_alone(self) -> None:
        fake_docket.IN_SUMMARY = True
        lab = fake_docket.board('lab')
        lab.cards = {c['id']: c for c in fake_docket.seed()}  # sara's lab agent, with three cards waiting on her
        for agent in test_hub.fixtures.AGENTS:
            test_hub.cluster.forget_summary(agent)

        def restore() -> None:
            fake_docket.IN_SUMMARY = False
            for agent in test_hub.fixtures.AGENTS:
                test_hub.cluster.forget_summary(agent)

        self.addCleanup(restore)

        def titles(who: str) -> list[str]:
            as_person(who)
            return [n['title'] for n in test_hub.screens.overview()['needs'] if 'Docket' in n['title']]

        self.assertEqual(titles('admin@example.com'), ['admin: 3 Docket cards wait on you'])
        self.assertEqual(titles('sara@example.com'), ['lab: 3 Docket cards wait on you'])
        need = next(n for n in test_hub.screens.overview()['needs'] if 'Docket' in n['title'])
        self.assertEqual(need['to'], '/agents/lab/docket')

    def test_two_owners_never_see_each_others_docket(self) -> None:
        as_person('sara@example.com')
        for path in (
            '/api/agents/admin/docket',
            '/api/agents/admin/docket/cards/c7',
            '/api/agents/admin/docket/counts',
        ):
            with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                routes.resolve(routes.GET, path)
        with self.assertRaises(routes.ForbiddenError):
            routes.resolve(routes.POST, '/api/agents/admin/docket/act')
        # her own agents' boards are hers, and hold none of the admin's cards
        self.assertEqual(get('/api/agents/lab/docket')['cards'], [])
        with self.assertRaises(routes.NotFoundError):
            get('/api/agents/sara/docket/cards/c7')


if __name__ == '__main__':
    unittest.main()
