"""Hub backend tests; run from hub/: python3 -m unittest discover -s tests"""

import contextlib
import gzip
import json
import os
import re
import stat
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from collections.abc import Iterator
from datetime import datetime
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, ClassVar, cast, get_args
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = tempfile.mkdtemp(prefix='hub-test-')
sys.path[:0] = [os.path.dirname(HERE), HERE]
import fake_agent  # noqa: E402

AGENTS = ThreadingHTTPServer(('127.0.0.1', 0), fake_agent.Handler)
threading.Thread(target=AGENTS.serve_forever, daemon=True).start()
os.environ.update(
    HUB_CONFIG=f'{ROOT}/cluster.json',
    HUB_AGENT_URL=f'http://127.0.0.1:{AGENTS.server_port}/{{id}}',
    HUB_GATE_KEY=f'{ROOT}/gate-session.key',
    WATCH_DIR=f'{ROOT}/watch',
    RENDERED_DIR=f'{ROOT}/rendered',
    COMPANIONS_DIR=f'{ROOT}/companions',
    SECRETS_DIR=f'{ROOT}/secrets',
    NOTIFY_DATA=f'{ROOT}/data',
    NOTIFY_T3=f'{ROOT}/agents/{{id}}/home/.t3/userdata',
    AGENTS_DIR=f'{ROOT}/agents',
)
# after the environment: fixtures imports the hub's models, whose modules read it
import fixtures  # noqa: E402

fixtures.main(ROOT)
fake_agent.NOW = fixtures.NOW
from sqlalchemy import Column, Float, MetaData, Table, Text, create_engine, delete, insert  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

import access  # noqa: E402
import actions  # noqa: E402
import cluster  # noqa: E402
import display  # noqa: E402
import domains  # noqa: E402
import hub  # noqa: E402
import needs  # noqa: E402
import notify  # noqa: E402
import policy  # noqa: E402
import proof  # noqa: E402
import routes  # noqa: E402
import scope  # noqa: E402
import screens  # noqa: E402
import store  # noqa: E402
from notify.t3schema import Base as T3Base  # noqa: E402
from notify.t3schema import Message, Project, Request, Run, Thread, TurnItem, epoch  # noqa: E402
from store import companion_tables as tables  # noqa: E402
from store.companion_tables import CARD  # noqa: E402

REPO = Path(HERE).parent.parent
# settings_rule's one table: the bot and the host run it too
SETTINGS_TABLE = json.loads((REPO / 'companion' / 'tests' / 'settings_table.json').read_text(encoding='utf-8'))


def use_access(mode: str = 'cloudflare-access') -> None:
    path = f'{ROOT}/cluster.json'
    conf = json.loads(Path(path).read_text())
    conf['auth'].update(mode=mode, cloudflare={'team': 'example', 'audience': 'aud-example'})
    Path(path).write_text(json.dumps(conf))
    os.utime(path, (time.time() + 1, time.time() + 1))  # a new mtime even within the same second
    cluster.load()


GATE_KEY = proof.key_bytes('ab' * 32)  # the gate's session.key (HUB_GATE_KEY)
Path(access.GATE_KEY).write_text('ab' * 32)
# the gate's X-Agentlab-Proof for sara (admin '0', agent 'sara') under GATE_KEY, made at 1_700_000_000;
# gate/tests/test_oidc.py pins the same literal
GOLDEN_PROOF = '1700000120.voQ8HSUKZ4MMvP-VyHa5zA1FiD23o22vO6YejBhCJ2c'


def proved(
    user: str = 'admin@example.com', admin: str = '0', agent: str = '', now: float | None = None
) -> dict[str, str]:
    """The headers the gate sends after a sign-in: who, and its proof over them (it lowercases the email)."""
    signature = proof.proof(GATE_KEY, user.strip().lower(), admin, agent, now)
    return {
        'X-Agentlab-User': user,
        'X-Agentlab-Admin': admin,
        'X-Agentlab-Agent': agent,
        'X-Agentlab-Proof': signature,
    }


class Access(unittest.TestCase):
    def setUp(self) -> None:
        use_access()

    def tearDown(self) -> None:
        use_access('none')

    def test_admin(self) -> None:
        who = access.viewer(proved(admin='1', agent='admin'))
        self.assertEqual((who.email, who.admin, who.agents), ('admin@example.com', True, {'admin'}))

    def test_the_host_agent_is_the_first_admins_and_reached_on_the_host(self) -> None:
        path = Path(f'{ROOT}/cluster.json')
        before = path.read_text()
        conf = json.loads(before)
        host = {'id': 'host', 'owner': 'admin@example.com', 'upstream': 'http://10.207.0.1', 'publish': {'t3': 7181}}
        path.write_text(json.dumps({**conf, 'host_agent': host}))
        os.utime(path, (time.time() + 2, time.time() + 2))
        try:
            self.assertIn('host', cluster.agents())
            self.assertEqual(scope.of('admin@example.com').agents, frozenset({'admin', 'host'}))
            self.assertFalse(scope.of('sara@example.com').sees_agent('host'))
            # it has no container stack, so it is up when it answers, not when containers run
            self.assertTrue(cluster.is_host_agent('host'))
            self.assertFalse(cluster.is_host_agent('admin'))
            answering = cluster.summary('admin')
            self.assertTrue(answering)
            with mock.patch.object(cluster, 'summary', return_value=answering):
                page = screens.agent('h', 'host')
                self.assertTrue(page['up'])
                # the web tells it apart and shows none of a container agent's parts
                self.assertTrue(page['agent']['host'])
                self.assertNotIn('host', screens.agent('h', 'admin')['agent'])
                self.assertNotIn('containers', page)
                self.assertIsNone(page['disk'])
                nav = {a['name']: a for a in screens.nav()['agents']}
                self.assertTrue(nav['host']['host'])
                self.assertNotIn('host', nav['admin'])
                # its way in is its own T3 port; no terminal, files or browser behind the gate
                cluster.use_host('homebox.tail.ts.net:7190')
                links = screens.agent('h', 'host')['agent']['links']
                self.assertEqual(links, {'chat': 'http://homebox.tail.ts.net:7181/'})
                cluster.use_host('')
            with mock.patch.object(cluster, 'summary', return_value=None):
                self.assertFalse(screens.agent('h', 'host')['up'])
            with mock.patch.object(cluster, 'AGENT_URL', ''):
                self.assertEqual(cluster.accounts_url('host'), 'http://10.207.0.1:8790')
        finally:
            path.write_text(before)
            os.utime(path, (time.time() + 3, time.time() + 3))
            cluster.load()

    def test_owner(self) -> None:
        who = access.viewer(proved('Sara@example.com', agent='sara'))
        self.assertEqual((who.email, who.admin, who.agents), ('sara@example.com', False, {'sara', 'lab'}))

    def test_refused(self) -> None:
        sara = proved('sara@example.com', agent='sara')
        cases = {
            'no headers': {},
            'no user header': {k: v for k, v in sara.items() if k != 'X-Agentlab-User'},
            'no proof': {'X-Agentlab-User': 'sara@example.com'},
            "an Access token is the gate's to check": {
                'X-Agentlab-User': 'sara@example.com',
                'Cf-Access-Jwt-Assertion': 'a.b.c',
            },
            'someone else': {**sara, 'X-Agentlab-User': 'admin@example.com'},
            'expired': proved('sara@example.com', agent='sara', now=time.time() - proof.TTL - 1),
            'tampered': {**sara, 'X-Agentlab-Agent': 'lab'},
            'garbage': {**sara, 'X-Agentlab-Proof': 'a.b'},
            'nobody with an agent': proved('stranger@example.com'),
        }
        for why, headers in cases.items():
            with self.subTest(why), self.assertRaises(access.DeniedError):
                access.viewer(headers)
        with mock.patch.object(access, 'GATE_KEY', f'{ROOT}/missing.key'), self.assertRaises(access.DeniedError):
            access.viewer(sara)  # no session key: nobody gets in

    def test_the_gates_proof_format_is_pinned(self) -> None:
        self.assertEqual(proof.proof(GATE_KEY, 'sara@example.com', '0', 'sara', now=1_700_000_000), GOLDEN_PROOF)
        headers = {'X-Agentlab-Admin': '0', 'X-Agentlab-Agent': 'sara', 'X-Agentlab-Proof': GOLDEN_PROOF}
        self.assertTrue(access.proof_ok(headers, 'sara@example.com', now=1_700_000_000))
        self.assertFalse(access.proof_ok(headers, 'sara@example.com', now=1_700_000_121))

    def test_tailscale_mode_needs_the_gates_proof(self) -> None:
        use_access('tailscale')
        with self.assertRaises(access.DeniedError):
            access.viewer({'X-Agentlab-User': 'sara@example.com'})
        self.assertEqual(access.viewer(proved('sara@example.com')).email, 'sara@example.com')

    def test_every_signed_in_mode_takes_only_the_gates_proof(self) -> None:
        for mode in access.MODES:
            use_access(mode)
            with self.subTest(mode):
                self.assertTrue(access.viewer(proved()).admin)
                with self.assertRaises(access.DeniedError):
                    access.viewer({'X-Agentlab-User': 'admin@example.com', 'Remote-Email': 'admin@example.com'})

    def test_published_port_one_owner(self) -> None:
        os.environ['HUB_PUBLISHED_OWNER'] = 'Sara@example.com'
        try:
            who = access.viewer({})
            self.assertEqual((who.email, who.admin, who.agents), ('sara@example.com', True, {'sara', 'lab'}))
            with self.assertRaises(access.DeniedError):
                access.viewer({'X-Agentlab-User': 'sara@example.com'})
        finally:
            del os.environ['HUB_PUBLISHED_OWNER']
        with self.assertRaises(access.DeniedError):
            access.viewer({})

    def test_none_needs_the_switch(self) -> None:
        use_access('none')
        os.environ.pop('HUB_ALLOW_NONE', None)
        with self.assertRaises(access.DeniedError):
            access.viewer({})
        os.environ['HUB_ALLOW_NONE'] = '1'
        self.assertTrue(access.viewer({}).admin)
        self.assertEqual(access.viewer({'X-Agentlab-User': 'sara@example.com'}).agents, {'sara', 'lab'})

    def test_http(self) -> None:
        server = ThreadingHTTPServer(('127.0.0.1', 0), hub.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f'http://127.0.0.1:{server.server_port}'

        def status(path: str, headers: dict[str, str] | None = None) -> tuple[int, Any]:
            try:
                with urllib.request.urlopen(urllib.request.Request(base + path, headers=headers or {})) as r:
                    return r.status, json.loads(r.read()) if path.startswith('/api/') else None
            except urllib.error.HTTPError as e:
                e.close()
                return e.code, None

        try:
            self.assertEqual(status('/health')[0], 200)
            for path in ('/api/nav', '/', '/agents'):
                with self.subTest(path):
                    self.assertEqual(status(path)[0], 403)
            code, nav = status('/api/nav', proved())
            self.assertEqual((code, [a['name'] for a in nav['agents']]), (200, ['admin', 'sara', 'lab']))
            code, nav = status('/api/nav', proved('sara@example.com'))
            self.assertEqual((code, [a['name'] for a in nav['agents']]), (200, ['sara', 'lab']))
            for path in ('/api/agents/admin', '/api/companions/scout', '/api/services', '/api/secrets'):
                with self.subTest(path):
                    self.assertEqual(status(path, proved('sara@example.com'))[0], 403)
            # gzipped for a client that takes it, the same JSON
            zipped = urllib.request.Request(
                base + '/api/companions/scout', headers={**proved(), 'Accept-Encoding': 'gzip'}
            )
            with urllib.request.urlopen(zipped) as r:
                body = r.read()
                said = (r.headers['Content-Encoding'], r.headers['Vary'], int(r.headers['Content-Length']))
            self.assertEqual(said, ('gzip', 'Accept-Encoding', len(body)))
            self.assertEqual(json.loads(gzip.decompress(body)), status('/api/companions/scout', proved())[1])
            self.assertEqual(status('/api/companions/scout/tasks/nope', proved())[0], 404)
            # a bundle gzipped at build time goes out as it is, to a client that takes gzip only
            static = tempfile.mkdtemp(prefix='hub-static-')
            Path(static, 'assets').mkdir()
            Path(static, 'assets', 'a.js').write_text('let a = 1;')
            Path(static, 'assets', 'a.js.gz').write_bytes(gzip.compress(b'let a = 2;'))
            with mock.patch.object(hub, 'STATIC', static):
                for accept, want in (('gzip', 'let a = 2;'), ('', 'let a = 1;')):
                    req = urllib.request.Request(base + '/assets/a.js', headers={**proved(), 'Accept-Encoding': accept})
                    with urllib.request.urlopen(req) as r:
                        raw = r.read()
                        text = gzip.decompress(raw) if r.headers['Content-Encoding'] == 'gzip' else raw
                    self.assertEqual(text.decode(), want)
        finally:
            server.shutdown()
            server.server_close()

    def test_a_case_says_where_they_asked_from_the_link_to_their_message(self) -> None:
        names = {'C0ASK': 'ask-tech', 'G0OPS': 'ops'}
        link = 'https://acme.slack.com/archives/{}/p1796209944606219'
        for ch, where in (('C0ASK', '#ask-tech'), ('G0OPS', '#ops'), ('C0GONE', 'a channel'), ('D0DM', 'a DM')):
            with self.subTest(ch):
                self.assertEqual(screens.asked_in(link.format(ch), names), where)
        # an errand's own thread is in your DM: its place is where they asked, never that DM
        self.assertEqual(screens.asked_in('slack', names), '')
        self.assertEqual(screens.asked_in('https://wa.me/123', names), '')

    def test_search_finds_cases_people_and_pull_requests_of_your_own_companions(self) -> None:
        scope.use(scope.ADMIN)
        found = screens.search('incident')['results']
        self.assertIn(
            {
                'kind': 'Case',
                'label': 'Summarise the incident thread',
                'hint': 'Sara · Scout',
                'to': '/agents/admin/scout/cases/t2',
            },
            found,
        )
        self.assertIn('Person', [r['kind'] for r in screens.search('sar')['results']])
        self.assertIn('/agents/admin/scout/pulls?pr=12', [r['to'] for r in screens.search('#12')['results']])
        self.assertEqual(screens.search('i')['results'], [])  # one letter finds pages only
        as_person('sara@example.com')
        self.addCleanup(scope.use, scope.ADMIN)
        self.assertEqual(screens.search('incident')['results'], [])  # scout is admin's

    def test_agent_summary_is_kept_and_dropped_after_a_change(self) -> None:
        answers = iter(range(100))
        self.addCleanup(cluster.forget_summary, 'lab')
        with mock.patch.object(cluster, 'call', side_effect=lambda *a, **k: (200, next(answers))):
            cluster.forget_summary('lab')
            first = cluster.summary('lab')
            self.assertEqual(cluster.summary('lab'), first)  # fresh: asked once
            cluster.forget_summary('lab')  # what a POST to the agent does
            self.assertEqual(cluster.summary('lab'), first + 1)


def as_person(email: str) -> None:
    scope.use(scope.of(email))


class Scope(unittest.TestCase):
    def tearDown(self) -> None:
        scope.use(scope.ADMIN)

    def test_the_owner_answers_their_companions_approvals_and_nobody_elses(self) -> None:
        as_person('admin@example.com')  # scout works for the admin agent
        page = screens.companion(fixtures.COMPANION)
        waiting = [(d['id'], d['state']) for d in page['decisions']]
        self.assertIn(('item|t2|4', 'waiting'), waiting)
        decide, groups = routes.resolve(routes.POST, f'/api/companions/{fixtures.COMPANION}/decide')
        folder = os.path.join(store.companions._folder(fixtures.COMPANION), 'asks')

        def asked() -> list[Any]:
            files = os.listdir(folder) if os.path.isdir(folder) else []
            return [json.loads(Path(folder, f).read_text()) for f in files]

        for f in os.listdir(folder) if os.path.isdir(folder) else []:  # what earlier tests asked
            os.remove(os.path.join(folder, f))

        # a yes waits in the hub first: undone, it never reaches the companion
        self.assertTrue(decide(groups, {'id': 'item|t2|4', 'approve': True}, '').startswith('Post it'))
        undo, undo_groups = routes.resolve(routes.POST, f'/api/companions/{fixtures.COMPANION}/undo')
        self.assertEqual(undo(undo_groups, {'id': 'item|t2|4'}, ''), 'Undone: nothing was sent.')
        with self.assertRaisesRegex(ValueError, 'Too late'):
            undo(undo_groups, {'id': 'item|t2|4'}, '')
        self.assertEqual([a for a in asked() if a.get('type') == 'decide'], [])
        # not undone, it goes once the hold is over
        with mock.patch.object(store.companions, 'HOLD_S', 0.05):
            decide(groups, {'id': 'item|t2|4', 'approve': True}, '')
            for _ in range(100):
                if asked():
                    break
                time.sleep(0.02)
        self.assertEqual(
            [{'type': 'decide', 'decision': 'item|t2|4', 'approve': True}],
            [{k: a[k] for k in ('type', 'decision', 'approve')} for a in asked()],
        )
        for f in os.listdir(folder):
            os.remove(os.path.join(folder, f))
        # a no goes at once, and replaces a yes still held
        decide(groups, {'id': 'item|t2|4', 'approve': True}, '')
        decide(groups, {'id': 'item|t2|4', 'approve': False}, '')
        self.assertEqual([(a['type'], a['approve']) for a in asked()], [('decide', False)])
        with self.assertRaisesRegex(ValueError, 'Too late'):
            undo(undo_groups, {'id': 'item|t2|4'}, '')
        for f in os.listdir(folder):
            os.remove(os.path.join(folder, f))
        # "change it": a line back to the companion, only where the decision takes one
        change, change_groups = routes.resolve(routes.POST, f'/api/companions/{fixtures.COMPANION}/change')
        change(change_groups, {'id': 'item|t2|4', 'text': ' Say 09:40 UTC '}, '')
        self.assertEqual(
            [{k: a[k] for k in ('type', 'decision', 'text')} for a in asked()],
            [{'type': 'change', 'decision': 'item|t2|4', 'text': 'Say 09:40 UTC'}],
        )
        for f in os.listdir(folder):
            os.remove(os.path.join(folder, f))
        with self.assertRaisesRegex(ValueError, 'cannot take a change'):
            change(change_groups, {'id': 'ask|C0REQ:7.1', 'text': 'Ask Omar which database'}, '')
        with self.assertRaisesRegex(ValueError, 'what to change'):
            change(change_groups, {'id': 'item|t2|4', 'text': '  '}, '')
        with self.assertRaisesRegex(ValueError, 'not waiting any more'):
            decide(groups, {'id': 'item|t3|2', 'approve': True}, '')  # the hub answered that one already
        with self.assertRaisesRegex(ValueError, 'yes or no'):
            decide(groups, {'id': 'item|t2|4', 'approve': 'yes'}, '')
        # an admin sees sara's companion, but its approvals are sara's to decide: not listed, not answerable
        self.assertNotIn('decisions', screens.companion(fixtures.OTHER))
        with self.assertRaises(routes.ForbiddenError):
            routes.resolve(routes.POST, f'/api/companions/{fixtures.OTHER}/decide')

    def test_everyone_links_their_own_iphone_and_sees_only_their_own_pushes(self) -> None:
        notify.update('admin@example.com', device_key='adminkey')
        as_person('sara@example.com')
        page = screens.notifications()
        self.assertEqual((page['person'], page['settings']['deviceKey'], page['agents']), ('sara@example.com', '', 2))
        link, groups = routes.resolve(routes.POST, '/api/notify/key')
        with (
            mock.patch.object(notify, 'registered', return_value=False),
            self.assertRaisesRegex(ValueError, "doesn't know that key"),
        ):
            link(groups, {'deviceKey': 'made-up'}, '')
        with (
            mock.patch.object(notify, 'registered', return_value=True),
            mock.patch.object(notify.bark, 'BARK', 'http://bark:8080'),
            mock.patch.object(notify.bark, 'post', return_value=(True, '')) as post,
        ):
            said = link(groups, {'deviceKey': 'https://bark.example.com/SaraKey/'}, '')  # a pasted Bark URL works
        self.assertEqual(said, 'iPhone linked. A test push is on its way.')
        self.assertEqual(post.call_args.args[0]['device_key'], 'SaraKey')  # the test went to her phone
        self.assertEqual(notify.load('sara@example.com')['device_key'], 'SaraKey')
        self.assertEqual(notify.load('admin@example.com')['device_key'], 'adminkey')  # others' untouched
        self.assertEqual([r['title'] for r in screens.notifications()['recent']], ['Agents · Test · Sent from the hub'])
        unlink, groups = routes.resolve(routes.POST, '/api/notify/unlink')
        unlink(groups, {}, '')
        self.assertEqual(notify.load('sara@example.com')['device_key'], '')
        notify.update('admin@example.com', device_key='')

    def test_screens_leave_others_out(self) -> None:
        as_person('sara@example.com')
        nav = screens.nav()
        self.assertEqual([a['name'] for a in nav['agents']], ['sara', 'lab'])
        self.assertEqual([c['name'] for c in nav['agents'][0]['companions']], ['helper'])
        self.assertEqual([s['key'] for s in nav['system']], ['storage', 'notifications', 'activity'])  # her own phone
        self.assertEqual(nav['colors'], {'sara': 'green'})
        self.assertEqual([a['name'] for a in screens.agents('')['agents']], ['sara', 'lab'])
        seen = json.dumps([screens.overview(), screens.storage(), nav])
        for other in ('scout', 'Scout', 'agent-admin', 'agentlab-core', 'admin@example.com', '"admin"'):
            self.assertNotIn(other, seen)
        storage = screens.storage()
        self.assertEqual(
            [(p['email'], p['agents']) for p in storage['people']], [('sara@example.com', ['sara', 'lab'])]
        )
        self.assertFalse(storage['manage'])
        self.assertEqual(screens.overview()['tiles']['diskLabel'], 'Your disk')

    def test_routes_refuse_others(self) -> None:
        as_person('sara@example.com')
        for table, path in (
            (routes.GET, '/api/agents/admin'),
            (routes.GET, '/api/agents/admin/accounts'),
            (routes.GET, '/api/agents/admin/onboarding'),
            (routes.GET, '/api/agents/admin/devices'),
            (routes.GET, '/api/companions/scout'),
            (routes.GET, '/api/companions/scout/secrets'),
            (routes.GET, '/api/companions/scout/secrets/value'),
            (routes.GET, '/api/companions/scout/logs'),
            (routes.GET, '/api/companions/scout/tasks/t1'),
            (routes.GET, '/api/companions/scout/tasks'),
            (routes.GET, '/api/services'),
            (routes.GET, '/api/secrets'),
            (routes.GET, '/api/secrets/value'),
            (routes.GET, '/api/configs'),
            (routes.GET, '/api/display'),
            (routes.POST, '/api/agents/admin/accounts/act'),
            (routes.POST, '/api/agents/admin/pair'),
            (routes.POST, '/api/agents/admin/onboarding/finish'),
            (routes.POST, '/api/agents/admin/devices/revoke'),
            (routes.POST, '/api/companions/scout/restart'),
            (routes.POST, '/api/companions/scout/remove'),
            (routes.POST, '/api/companions/scout/secret'),
            (routes.POST, '/api/companions/scout/review'),
            (routes.POST, '/api/secrets/save'),
            (routes.POST, '/api/config/deploy'),
            (routes.POST, '/api/display/presenting'),
            (routes.POST, '/api/storage/cleanup'),
        ):
            with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                routes.resolve(table, path)

    def test_an_admin_checks_on_others_but_never_reaches_inside(self) -> None:
        as_person('admin@example.com')  # an admin; sara's agent and companion are hers
        for table, path in (
            (routes.GET, '/api/agents/sara'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}'),
            (routes.POST, f'/api/companions/{fixtures.OTHER}/restart'),
            (routes.GET, '/api/agents/admin/devices'),  # their own, as before
            (routes.POST, '/api/agents/admin/pair'),
            (routes.GET, f'/api/companions/{fixtures.COMPANION}/cases'),
            (routes.GET, f'/api/companions/{fixtures.COMPANION}/tasks/t1'),
            (routes.GET, f'/api/companions/{fixtures.COMPANION}/tasks'),
        ):
            with self.subTest(path):
                routes.resolve(table, path)
        for table, path in (
            (routes.GET, '/api/agents/sara/accounts'),
            (routes.GET, '/api/agents/sara/accounts/env-value'),
            (routes.GET, '/api/agents/sara/onboarding'),
            (routes.GET, '/api/agents/sara/devices'),
            (routes.GET, '/api/agents/sara/nudges'),
            (routes.POST, '/api/agents/sara/pair'),
            (routes.POST, '/api/agents/sara/devices/revoke'),
            (routes.POST, '/api/agents/sara/accounts/act'),
            (routes.POST, '/api/agents/sara/accounts/env/set'),
            (routes.POST, '/api/agents/sara/onboarding/finish'),
            (routes.POST, '/api/agents/sara/nudges/now'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/cases'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/tasks/t1'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/tasks'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/secrets'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/secrets/value'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/logs'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/routing'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/instructions'),
            (routes.GET, f'/api/companions/{fixtures.OTHER}/whatsapp'),
            (routes.POST, f'/api/companions/{fixtures.OTHER}/settings'),
            (routes.POST, f'/api/companions/{fixtures.OTHER}/connect'),
            (routes.POST, f'/api/companions/{fixtures.OTHER}/ask'),
            (routes.POST, f'/api/companions/{fixtures.OTHER}/secret'),
            (routes.POST, f'/api/companions/{fixtures.OTHER}/home'),
            (routes.POST, f'/api/companions/{fixtures.OTHER}/rule'),
        ):
            with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                routes.resolve(table, path)
        page = screens.companion(fixtures.OTHER)  # its health and counts, none of its work
        self.assertFalse(page['mine'])
        self.assertEqual((page['tasks'], page['events'], page['sentThisWeek']), ([], [], []))
        for inside in ('delivered', 'polls', 'pulls', 'settings', 'channels', 'decisions', 'faces'):
            self.assertNotIn(inside, page)
        self.assertTrue(screens.companion(fixtures.COMPANION)['mine'])

    def test_extra_secrets_are_their_own_group_for_admins_only(self) -> None:
        sec = store.secrets
        with tempfile.TemporaryDirectory() as d:
            Path(d, 'jellyfin-api-key.txt').write_text('k1')
            Path(d, 'map.json').write_text(json.dumps({'jellyfin-api-key.txt': {'label': 'Jellyfin API key'}}))
            with (
                mock.patch.object(sec, 'EXTRA', d),
                mock.patch.object(sec, 'EXTRA_MAP', f'{d}/map.json'),
                mock.patch.object(sec, 'EXTRA_LABEL', 'Homelab'),
            ):
                scope.use(scope.ADMIN)
                items = {s['name']: s for s in screens.secrets()['items']}
                extra = items['extra/jellyfin-api-key.txt']
                self.assertEqual((extra['group'], extra['label']), ('Homelab', 'Jellyfin API key'))
                self.assertEqual(items['extra/map.json']['group'], 'Homelab')
                self.assertTrue(sec.save('extra/jellyfin-api-key.txt', 'k2'))
                self.assertEqual(Path(d, 'jellyfin-api-key.txt').read_text(), 'k2')
                self.assertEqual(len(sec.secret_versions('extra/jellyfin-api-key.txt')), 1)
                with self.assertRaises(ValueError):
                    sec.save('extra/../jellyfin-api-key.txt', 'x')
                as_person('sara@example.com')
                for table, path in ((routes.GET, '/api/secrets'), (routes.POST, '/api/secrets/save')):
                    with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                        routes.resolve(table, path)
                with self.assertRaises((ValueError, routes.ForbiddenError)):
                    actions.companion('helper', 'secret', {'file': '../../extra/jellyfin-api-key.txt', 'value': 'x'})

    def test_own_things_work(self) -> None:
        as_person('sara@example.com')
        for path in (
            '/api/agents/sara',
            '/api/agents/lab',
            '/api/agents/sara/accounts',
            '/api/agents/lab/onboarding',
            '/api/storage',
            '/api/agents/sara/devices',
            '/api/companions/helper',
            '/api/companions/helper/secrets',
        ):
            with self.subTest(path):
                handler, groups = routes.resolve(routes.GET, path)
                json.dumps(handler(groups, {}, ''))
        items = {s['file']: s for s in screens.companion_secrets('helper')['items']}
        self.assertTrue(items['telegram-owner.txt']['set'])
        self.assertFalse(items['telegram-bot-token.txt']['set'])
        # helper runs only on Telegram: none of Slack's secrets, and Telegram's own wording
        for slack_file in ('owner.txt', 'bot-token.txt', 'app-token.txt', 'user-token.txt'):
            self.assertNotIn(slack_file, items)
        self.assertEqual(items['telegram-bot-token.txt']['label'], 'Helper · Bot token')
        self.assertIn('@BotFather', items['telegram-bot-token.txt']['how'])
        self.assertEqual(items['telegram-owner.txt']['label'], 'Helper · You (Telegram user ID)')
        # grouped by what they connect it to; the bridge key agentctl makes isn't the owner's to set, so not listed
        self.assertEqual(
            {s['file'] for s in items.values() if s['group'] == 'telegram'},
            {'telegram-owner.txt', 'telegram-bot-token.txt'},
        )
        self.assertEqual(items['github-app-key.pem']['group'], 'github')
        self.assertNotIn('agent-key.txt', items)
        with self.assertRaises(ValueError):
            actions.companion('helper', 'secret', {'file': 'app-token.txt', 'value': 'xapp-example'})

    def test_onboarding_and_pairing(self) -> None:
        as_person('sara@example.com')

        def post(path: str, body: dict[str, Any]) -> Any:
            handler, groups = routes.resolve(routes.POST, path)
            return handler(groups, body, '')

        handler, groups = routes.resolve(routes.GET, '/api/agents/sara/onboarding')
        self.assertFalse(handler(groups, {}, '')['done'])
        self.assertEqual(post('/api/agents/sara/onboarding/finish', {}), 'All set.')
        self.assertTrue(handler(groups, {}, '')['done'])
        link = post('/api/agents/sara/pair', {'kind': 'browser', 'label': 'x', 'evil': 1})
        self.assertTrue(link['url'].startswith('https://agents.example.com/pair#token='))
        self.assertFalse(post('/api/agents/sara/pair', {'kind': 'app', 'label': 'iPhone'})['available'])
        cluster.use_host('homebox:7190')
        try:
            post('/api/agents/sara/pair', {'kind': 'browser', 'label': 'x', 'host': 'evil.com'})
        finally:
            cluster.use_host('')
        self.assertEqual(fake_agent.PAIR_BODIES[-1], {'kind': 'browser', 'label': 'x', 'host': 'homebox'})

    def test_the_agent_proxy_says_the_same_for_no_answer_an_error_and_a_refusal(self) -> None:
        as_person('admin@example.com')
        unreachable = 'admin is not reachable right now.'
        cases: list[tuple[Any, str, tuple[str, str, Any]]] = [
            (routes.GET, '/api/agents/admin/onboarding', (unreachable, unreachable, {'ok': False, 'error': 'nope'})),
            (routes.GET, '/api/agents/admin/nudges', (unreachable, unreachable, {'nudges': []})),
            (routes.GET, '/api/agents/admin/accounts', (unreachable, unreachable, None)),
            (routes.GET, '/api/agents/admin/accounts/env-value', ('Not available.', 'Not available.', None)),
            (routes.POST, '/api/agents/admin/accounts/act', (unreachable, 'boom', 'nope')),
            (routes.POST, '/api/agents/admin/accounts/env/set', (unreachable, 'Not saved.', 'Not saved.')),
            (routes.POST, '/api/agents/admin/onboarding/finish', (unreachable, 'boom', 'nope')),
        ]
        answers = ((502, None), (500, {'ok': False, 'error': 'boom'}), (200, {'ok': False, 'error': 'nope'}))
        for table, path, expected in cases:
            handler, groups = routes.resolve(table, path)
            for answer, want in zip(answers, expected, strict=True):
                with self.subTest(path=path, answer=answer), mock.patch.object(cluster, 'call', return_value=answer):
                    if isinstance(want, str):
                        with self.assertRaises(ValueError) as e:
                            handler(groups, {}, '')
                        self.assertEqual(str(e.exception), want)
                    elif want is not None:
                        self.assertEqual(handler(groups, {}, ''), want)

    def test_companion_secret_and_logs(self) -> None:
        as_person('admin@example.com')
        self.assertIn('connected to Slack', screens.companion_logs('scout')['text'])
        actions.companion('scout', 'secret', {'file': 'app-token.txt', 'value': 'xapp-example'})
        self.assertEqual(store.secrets.value('companions/scout/app-token.txt'), 'xapp-example')
        with self.assertRaises(ValueError):
            actions.companion('scout', 'secret', {'file': '../../coolify.token', 'value': 'x'})
        with self.assertRaises(ValueError):
            actions.companion('scout', 'secret', {'file': 'random.txt', 'value': 'x'})


class Screens(unittest.TestCase):
    def setUp(self) -> None:
        os.environ['HUB_ALLOW_NONE'] = '1'

    def test_the_activity_page_filters_and_pages_the_whole_feed(self) -> None:
        whole = screens.activity('all', 0)
        self.assertEqual(whole['counts']['all'], whole['total'])
        self.assertIn('/activity', [s['path'] for s in screens.nav()['system']])  # the System tab and search
        deploys = screens.activity('deploys', 0)['events']
        self.assertEqual({e['title'] for e in deploys}, {'agentlab-core deployed', 'coolify.token changed'})
        self.assertEqual(screens.activity('storage', 0)['events'][0]['title'], 'Nightly cleanup')
        self.assertTrue(all(e['ok'] is False for e in screens.activity('failed', 0)['events']))
        self.assertEqual(screens.activity('all', 99)['page'], 0)  # past the end: the last page
        as_person('sara@example.com')  # not an admin: her companions' events only, none of the server's
        self.addCleanup(scope.use, scope.ADMIN)
        self.assertFalse([e for e in screens.activity('all', 0)['events'] if e['source'] == 'server'])

    def test_one_agent_state_up_and_answering_is_online_up_and_silent_is_not(self) -> None:
        def row(state: str, status: str) -> dict[str, Any]:
            return {
                'name': 'agent-x',
                'service': 'agent',
                'stack': 'agentlab-agent-x',
                'state': state,
                'status': status,
            }

        cases = [
            ([row('running', 'Up 2 hours (healthy)')], True, 'online'),
            ([row('running', 'Up 30 seconds (health: starting)')], False, 'starting'),  # just (re)deployed
            ([row('restarting', 'Restarting (1) 2 seconds ago')], False, 'starting'),
            (
                [row('running', 'Up 2 hours (healthy)')],
                False,
                'not answering',
            ),  # the container runs, the agent is silent
            ([row('exited', 'Exited (1) 5 minutes ago')], False, 'offline'),
            ([], False, 'offline'),
        ]
        for items, answers, state in cases:
            with self.subTest(state=state, items=items):
                self.assertEqual(domains.agent_state('x', items, answers), state)
        # every screen asks the same: the sidebar, the tile (which names it), the cards and Health
        silent = {p: (None if p == 'lab' else cluster.summary(p)) for p in fixtures.AGENTS}
        with mock.patch.object(cluster, 'summaries', lambda names: {n: silent[n] for n in names}):
            nav = {a['name']: a for a in screens.nav()['agents']}
            self.assertEqual((nav['lab']['up'], nav['lab']['state']), (True, 'not answering'))
            tiles = screens.overview()['tiles']['agents']
            self.assertEqual((tiles['online'], tiles['off']), (2, [{'name': 'lab', 'state': 'not answering'}]))
            health = {r['id']: r.get('state') for r in screens.overview()['stacks']['rows']}
            self.assertEqual(health['agentlab-agent-lab'], 'not answering')
            self.assertEqual(health['agentlab-agent-sara'], 'online')
            cards = {a['name']: a['state'] for a in screens.agents('')['agents']}
            self.assertEqual(cards['lab'], 'not answering')

    def test_live_updates_name_only_the_screens_that_changed(self) -> None:
        before = screens.changes()
        self.assertIn('companion:scout', before)
        self.assertEqual(screens.changes(), before)  # nothing moved: nothing to refetch
        self.addCleanup(store.inbox.snooze, 'local', 'x', 0)
        store.inbox.snooze('local', 'x', time.time() + 60)  # Home changes, nothing else
        self.assertEqual([k for k, v in screens.changes().items() if before[k] != v], ['overview'])
        # the stream: a retry hint, then a notice or a quiet line every few seconds, ending so the sign-in is re-checked
        server = ThreadingHTTPServer(('127.0.0.1', 0), hub.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        url = f'http://127.0.0.1:{server.server_port}/api/events'
        with (
            mock.patch.object(hub, 'EVENTS_FOR', 0.2),
            mock.patch.object(hub, 'EVENTS_EVERY', 0.05),
            urllib.request.urlopen(urllib.request.Request(url, headers=proved())) as r,
        ):
            kind, body = r.headers['Content-Type'], r.read().decode()
        self.assertEqual(kind, 'text/event-stream')
        first = f'data: {json.dumps({"changed": [], "build": hub.BUILD})}\n\n'
        self.assertTrue(body.startswith(f'retry: 3000\n\n{first}: quiet\n\n'))

    def test_the_build_comes_from_the_apps_index_and_goes_out_on_every_reply(self) -> None:
        static = tempfile.mkdtemp(prefix='hub-static-')
        with mock.patch.object(hub, 'STATIC', static):
            self.assertEqual(hub.build_id(), '')  # no app built
            Path(static, 'index.html').write_text('<head><meta name="hub-build" content="b1c2" /></head>')
            self.assertEqual(hub.build_id(), 'b1c2')
            Path(static, 'index.html').write_text('<head></head>')  # an older build without the tag: its hash
            self.assertRegex(hub.build_id(), r'^[0-9a-f]{12}$')
        server = ThreadingHTTPServer(('127.0.0.1', 0), hub.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f'http://127.0.0.1:{server.server_port}/api/nav'
        with (
            mock.patch.object(hub, 'BUILD', 'b1c2'),
            urllib.request.urlopen(urllib.request.Request(url, headers=proved())) as r,
        ):
            self.assertEqual(r.headers['X-Hub-Build'], 'b1c2')

    def test_a_snoozed_inbox_row_is_the_persons_own_and_comes_back(self) -> None:
        key = 'scout/item|t2|4'
        self.addCleanup(store.inbox.snooze, 'admin@example.com', key, 0)
        as_person('admin@example.com')
        self.addCleanup(scope.use, scope.ADMIN)
        handler, groups = routes.resolve(routes.POST, '/api/inbox/snooze')
        waiting = screens.nav()['attention']
        self.assertEqual(handler(groups, {'key': key, 'until': time.time() + 30 * 86400}, ''), 'Put off for later.')
        until = screens.overview()['snoozed'][key]
        self.assertLess(until, time.time() + 7 * 86400 + 5)  # a week at most
        self.assertEqual(screens.nav()['attention'], waiting)  # put off, still waiting on them
        as_person('sara@example.com')
        self.assertEqual(screens.overview()['snoozed'], {})  # hers are her own
        as_person('admin@example.com')
        self.assertEqual(handler(groups, {'key': key, 'until': 0}, ''), 'Back in your inbox.')
        self.assertEqual(screens.overview()['snoozed'], {})

    def test_every_screen_renders(self) -> None:
        for name, render in {
            'nav': screens.nav,
            'overview': screens.overview,
            'agents': lambda: screens.agents(''),
            'agent': lambda: screens.agent('', 'sara'),
            'companion': lambda: screens.companion('scout'),
            'services': screens.services,
            'configs': screens.configs,
            'config': lambda: screens.config('agentlab-core'),
            'storage': screens.storage,
            'manage': screens.manage,
            'secrets': screens.secrets,
            'notifications': screens.notifications,
            'display': screens.display_settings,
            'now': screens.now,
        }.items():
            with self.subTest(name):
                json.dumps(render(), default=str)

    def test_now_counts_chats_without_saying_what_they_are(self) -> None:
        admin = {a['name']: a for a in screens.now()['agents']}['admin']
        # one owner chat (its two subagents fold into it) and one background review
        self.assertEqual(
            {k: admin[k] for k in ('running', 'background', 'waiting', 'done', 'failed')},
            {'running': 1, 'background': 1, 'waiting': 1, 'done': 2, 'failed': 1},
        )
        self.assertNotIn('Migrate billing', json.dumps(screens.now()))

    def test_an_unused_disk_image_is_an_admins_to_look_into_and_remove(self) -> None:
        path = os.path.join(store.watch.WATCH, 'usage.json')
        kept = Path(path).read_text(encoding='utf-8')
        self.addCleanup(Path(path).write_text, kept, encoding='utf-8')
        self.addCleanup(scope.use, scope.ADMIN)
        usage = json.loads(kept) | {'at': time.time()}
        usage['images'] = [
            {'person': 'sara-example-com', 'real': 20 * fixtures.GB, 'size': 60 * fixtures.GB, 'changed': 1, 'used': True},
            {'person': 'albaraa-netzero-sa', 'real': 9 * fixtures.GB, 'size': 60 * fixtures.GB, 'changed': 1, 'used': False},
        ]  # fmt: skip
        Path(path).write_text(json.dumps(usage), encoding='utf-8')
        scope.use(scope.of('admin@example.com', admin=True))
        images = {i['person']: i for i in screens.storage()['images']}
        self.assertIsNone(images['albaraa-netzero-sa']['peek'])  # not looked into yet
        handler, groups = routes.resolve(routes.POST, '/api/storage/disk/sara-example-com/delete')
        with self.assertRaisesRegex(ValueError, 'in use by an agent'):
            handler(groups, {}, '')
        handler, groups = routes.resolve(routes.POST, '/api/storage/disk/albaraa-netzero-sa/delete')
        with mock.patch.object(store.jobs, 'submit') as submit:
            self.assertIn('Deleting the disk', handler(groups, {}, ''))
        submit.assert_called_once_with('disk.remove', {'disk': 'albaraa-netzero-sa'}, 'admin@example.com')
        as_person('sara@example.com')
        self.assertEqual(screens.storage()['images'], [])
        with self.assertRaises(routes.ForbiddenError):
            routes.resolve(routes.POST, '/api/storage/disk/albaraa-netzero-sa/delete')

    def test_disk_conversions_show_to_admins_all_and_to_a_person_their_own(self) -> None:
        path = os.path.join(store.watch.WATCH, 'usage.json')
        kept = Path(path).read_text(encoding='utf-8')
        self.addCleanup(Path(path).write_text, kept, encoding='utf-8')
        self.addCleanup(scope.use, scope.ADMIN)
        usage = json.loads(kept)
        usage['converts'] = {
            'admin-example-com': {
                'state': 'copying', 'at': 1, 'why': '', 'data': 27 * fixtures.GB, 'copied': 11 * fixtures.GB,
                'rate': 50 << 20, 'eta': 360, 'passes': 1, 'fresh': True, 'started': 1,
                'agents': ['admin'], 'owners': ['admin@example.com'], 'running': True,
            },
            'sara-example-com': {
                'state': 'paused', 'at': 1, 'why': 'the copy ran too long', 'data': 0, 'started': 1,
                'agents': ['sara', 'lab'], 'owners': ['sara@example.com'], 'running': False,
            },
        }  # fmt: skip
        Path(path).write_text(json.dumps(usage), encoding='utf-8')
        scope.use(scope.of('admin@example.com', admin=True))
        self.assertEqual([c['disk'] for c in screens.storage()['converts']], ['admin-example-com', 'sara-example-com'])
        self.assertEqual([c['disk'] for c in screens.overview()['converts']], ['admin-example-com', 'sara-example-com'])
        self.assertNotIn('owners', screens.storage()['converts'][0])  # who else is on a disk stays on the host
        as_person('sara@example.com')
        (mine,) = screens.storage()['converts']
        self.assertEqual(
            (mine['disk'], mine['state'], mine['why']), ('sara-example-com', 'paused', 'the copy ran too long')
        )
        self.assertEqual(screens.agent('', 'lab')['convert']['disk'], 'sara-example-com')  # the agent page's disk line
        with self.assertRaises(routes.ForbiddenError):  # Retry is an admin's
            routes.resolve(routes.POST, '/api/storage/convert/sara-example-com/retry')
        scope.use(scope.of('admin@example.com', admin=True))
        self.assertEqual(screens.agent('', 'admin')['convert']['copied'], 11 * fixtures.GB)
        routes.resolve(routes.POST, '/api/storage/convert/sara-example-com/retry')

    def test_now_shows_only_the_viewers_own_agents_even_to_an_admin(self) -> None:
        scope.use(scope.of('admin@example.com', admin=True))
        try:
            self.assertTrue(scope.current().sees_agent('sara'))
            self.assertEqual([a['name'] for a in screens.now()['agents']], ['admin'])
        finally:
            scope.use(scope.ADMIN)

    def test_a_review_paused_by_a_usage_limit_counts_as_in_review(self) -> None:
        paused = {'review': {'status': 'paused', 'resumes_at': 1794783000.0, 'counts': None}}
        self.assertEqual(screens.outcome(paused), 'reviewing')
        self.assertEqual(screens.outcome({'review': {'status': 'failed'}}), 'failed')

    def test_overview_sums_up_each_companions_reviews(self) -> None:
        [r] = screens.overview()['reviews']
        self.assertEqual(r['name'], 'scout')
        self.assertEqual(r['counts'], {'findings': 1, 'reviewing': 2, 'blocking': 1})
        self.assertEqual(
            r['batch'], {'of': 3, 'done': 1, 'now': {'number': 13, 'title': 'Fix the date picker on Safari'}}
        )

    def test_settings_rule_table_any_refused_entry_refuses_the_value(self) -> None:
        fields = {f['key']: f for f in SETTINGS_TABLE['fields']}
        for row in SETTINGS_TABLE['rows']:
            with self.subTest(row=row):
                if row['hub'] is None:
                    with self.assertRaises(ValueError):
                        store.companions._checked(fields[row['key']], row['value'])
                else:
                    self.assertEqual(store.companions._checked(fields[row['key']], row['value']), row['hub'])

    def test_settings_json_has_the_bytes_the_host_and_the_bot_write(self) -> None:
        folder = f'{ROOT}/companions/{fixtures.COMPANION}'
        for name in ('settings-schema.json', 'settings.json'):  # put back as they were
            path = Path(folder, name)
            if path.exists():
                self.addCleanup(path.write_bytes, path.read_bytes())
            else:
                self.addCleanup(path.unlink)
        Path(folder, 'settings-schema.json').write_text(json.dumps(SETTINGS_TABLE['fields']))
        Path(folder, 'settings.json').unlink(missing_ok=True)
        for key, value in SETTINGS_TABLE['file']['values'].items():
            store.companions.set_setting(fixtures.COMPANION, key, value)
        self.assertEqual(Path(folder, 'settings.json').read_text(encoding='utf-8'), SETTINGS_TABLE['file']['text'])

    def test_github_people_are_checked_pairs_one_per_login(self) -> None:
        from store import companions  # noqa: PLC0415

        field = {'key': 'github_people', 'type': 'links'}
        pairs = [{'github': 'Mi3lix9', 'slack': 'U1'}, {'github': 'mi3lix9', 'slack': 'U2'}]
        self.assertEqual(companions._checked(field, pairs), [{'github': 'mi3lix9', 'slack': 'U2'}])
        for bad in ([{'github': 'a b', 'slack': 'U1'}], [{'github': 'ok', 'slack': ''}], 'x'):
            with self.assertRaises(ValueError):
                companions._checked(field, bad)

    def test_agents_come_from_the_config(self) -> None:
        nav = screens.nav()
        self.assertEqual([a['name'] for a in nav['agents']], ['admin', 'sara', 'lab'])
        self.assertEqual(nav['agents'][0]['companions'][0]['name'], 'scout')

    def test_links_go_through_the_view_switch(self) -> None:
        card = screens.agents('')['agents'][0]
        self.assertEqual(card['links']['chat'], 'https://agents.example.com/_agentlab/view/admin?next=/')
        self.assertEqual(
            card['links']['files'], 'https://agents.example.com/_agentlab/view/admin?next=/_agentlab/files/'
        )
        self.assertIn('/_agentlab/view/admin?next=/_agentlab/accounts/browser', card['links']['browser'])
        self.assertIsNone(screens.agents('')['agents'][1]['links']['browser'])

    def test_chat_opens_the_t3_app_at_your_newest_chat_once_paired(self) -> None:
        env = f'{notify.t3.userdata("admin")}/environment-id'
        with open(env, 'w') as f:
            f.write('env-1')
        try:
            card = screens.agents('')['agents'][0]
            self.assertTrue(card['links']['chat'].startswith('t3code://threads/env-1/'))
            self.assertTrue(screens.now()['agents'][0]['chat'].startswith('t3code://threads/env-1/'))
        finally:
            os.remove(env)

    def test_published_tools_link_straight_to_their_ports(self) -> None:
        ports = {'t3': 7101, 'terminal': 7104, 'files': 7105, 'browser': 7103}
        with mock.patch.object(cluster, 'published', lambda agent_id: ports if agent_id == 'admin' else {}):
            cluster.use_host('HomeBox.tail.ts.net:7190')
            try:
                links = cluster.links('admin')
                other = cluster.links('sara')
            finally:
                cluster.use_host('')
        self.assertEqual(links['chat'], 'http://homebox.tail.ts.net:7101/')
        self.assertEqual(links['terminal'], 'http://homebox.tail.ts.net:7104/_agentlab/terminal/')
        self.assertEqual(links['files'], 'http://homebox.tail.ts.net:7105/_agentlab/files/')
        self.assertTrue(links['browser'].startswith('http://homebox.tail.ts.net:7103/vnc.html'))
        self.assertEqual(links['accounts'], '/agents/admin/accounts')
        self.assertTrue(other['chat'].startswith('https://agents.example.com/_agentlab/view/sara'))
        for odd in ('[::1]:7190', 'a b', 'x/y'):
            cluster.use_host(odd)
            self.assertEqual(cluster.request_host(), '')
        cluster.use_host('')

    def test_stacks_group_by_agent(self) -> None:
        self.assertEqual(domains.domain_of('agentlab-agent-sara'), ('sara', 'agent'))
        self.assertEqual(domains.domain_of('agentlab-companion-scout'), ('admin', 'scout'))
        self.assertEqual(domains.domain_of('agentlab-agent-nobody'), (None, None))
        services = screens.services()
        self.assertEqual([d['profile'] for d in services['domains']], ['admin', 'sara', 'lab'])
        self.assertEqual([s['id'] for s in services['other']], ['agentlab-core', 'media'])
        self.assertIn('media-jellyfin-1', domains.container_names())
        self.assertNotIn('stray-1', domains.container_names())
        self.assertNotIn('media', [s['id'] for s in store.stacks.stacks()])

    def test_storage_per_person_disk(self) -> None:
        people = {p['email']: p for p in screens.storage()['people']}
        self.assertEqual(people['sara@example.com']['used'], 50 * fixtures.GB)
        self.assertEqual(people['sara@example.com']['agents'], ['sara', 'lab'])
        titles = [n['title'] for n in screens.overview()['needs']]
        self.assertIn("sara@example.com's disk 83% full", titles)

    def test_storage_names_what_fills_a_folder_and_explains_the_pool(self) -> None:
        gb = fixtures.GB
        rows = [
            {'path': '', 'bytes': 30 * gb},
            {'path': 'home/.local', 'bytes': 14 * gb},
            {'path': 'home/.local/share', 'bytes': 13.5 * gb},
            {'path': 'home/.local/share/docker', 'bytes': 13 * gb},
            {'path': 'home/.local/share/docker/volumes', 'bytes': 5 * gb},
            {'path': 'home/bugfix-work', 'bytes': 9 * gb},
            {'path': 'workspace/app', 'bytes': 7 * gb},
        ]
        top = screens.biggest(rows)
        self.assertEqual((top[0]['path'], top[0]['bytes']), ('home/.local/share/docker', 13 * gb))
        self.assertIn('Docker inside the agent', top[0]['hint'])
        self.assertIn('scratch folder', top[1]['hint'])
        self.assertEqual(top[2]['hint'], 'A repository the agent works in')
        scan = {'units': {'/pool': 80 * gb}, 'items': [{'agent': 'a', 'path': '', 'bytes': 78 * gb}]}
        r = screens.reconcile({'used': 84 * gb}, scan)
        assert r is not None
        self.assertEqual((r['overhead'], r['since'], r['now']), (2 * gb, 4 * gb, 84 * gb))
        self.assertIsNone(screens.reconcile({'used': 84 * gb}, {'items': scan['items']}))  # a scan from before

    def test_secrets_map_spells_out_companions(self) -> None:
        items = {s['name']: s for s in screens.secrets()['items']}
        token = items['companions/scout/bot-token.txt']
        self.assertEqual(token['label'], 'Scout · Bot token (xoxb-)')
        self.assertEqual(token['effect'], 'On change: restarts companion-scout.')
        self.assertEqual(items['companions/helper/telegram-owner.txt']['label'], 'Helper · You (Telegram user ID)')
        self.assertEqual(items['unmapped-note.txt']['kinds'], ['unmapped'])

    def test_secret_names_stay_in_their_folders(self) -> None:
        self.assertEqual(store.secrets.value('companions/scout/owner.txt'), 'U0EXAMPLE\n')
        for name in (
            '../cluster.json',
            'companions/nobody/owner.txt',
            'companions/scout/../../x',
            '.versions/x',
            'a/b',
        ):
            with self.subTest(name), self.assertRaises(ValueError):
                store.secrets.value(name)

    def test_a_t3_update_stuck_for_hours_is_flagged(self) -> None:
        needs = {n['title']: n for n in screens.overview()['needs']}
        stuck = needs['lab: T3 0.1.10 is waiting to start']
        self.assertEqual(stuck['tone'], 'warn')
        self.assertIn('still runs 0.1.9 after 7 h', stuck['detail'])
        self.assertFalse([t for t in needs if t.startswith(('admin:', 'sara:')) and 'T3 ' in t])

    def test_health_names_the_app_that_is_down_not_its_home_app(self) -> None:
        def app(id_: str, name: str, state: str) -> Any:
            return {'id': id_, 'name': name, 'state': state}

        hb: Any = {'connected': False, 'workspace': 'https://acme.slack.com'}
        h = screens._companion_health(hb, [app('slack', 'Slack', 'live'), app('whatsapp', 'WhatsApp', 'down')])
        self.assertEqual((h['connected'], h['down']), (False, ['WhatsApp']))

    def test_one_needs_you_number_is_the_sum_of_the_counted_items(self) -> None:
        needs = screens.overview()['needs']
        asking = next(n for n in needs if n['title'] == 'admin: 1 chat asking you')
        self.assertEqual((asking['count'], asking['icon']), (1, 'chat'))
        self.assertEqual(screens.nav()['attention'], sum(n['count'] for n in needs))
        self.assertEqual(
            screens.companion('scout')['needsYou'],
            next(c['waiting'] for a in screens.nav()['agents'] for c in a['companions'] if c['name'] == 'scout'),
        )

    def test_the_inbox_has_each_decision_under_the_item_it_counts_in_for_its_owner_only(self) -> None:
        def scouts() -> list[Any]:
            return [n for n in screens.overview()['needs'] if (n['companion'] or {}).get('name') == 'scout']

        as_person('admin@example.com')  # scout works for the admin agent
        self.addCleanup(scope.use, scope.ADMIN)
        # Omar's request counts in the loose item; Sara's post is shown before its task is marked waiting, uncounted
        rows = {d['id']: (n['count'], n['to'], d['who']) for n in scouts() for d in n.get('decisions', [])}
        self.assertEqual(
            rows,
            {
                'item|t2|4': (0, '/agents/admin/scout#work', 'Sara'),
                'ask|C0REQ:7.1': (1, '/agents/admin/scout#work', 'Omar'),
            },
        )
        # each with the asker's picture from the companion's people (initials on the page when there is none)
        faces = {d['who']: d['avatar'] for n in scouts() for d in n.get('decisions', [])}
        self.assertEqual(faces, {'Sara': '', 'Omar': fixtures.OMAR})
        task = next(n for n in scouts() if n['title'].endswith('Draft the release notes'))
        self.assertEqual(
            (task['count'], task['to'], task['companion']['app']), (1, '/agents/admin/scout#work', 'slack')
        )
        as_person('sara@example.com')  # sara's own view: scout is not hers, so none of its decisions
        self.assertFalse([n for n in scouts() if 'decisions' in n])

    def test_a_secret_waiting_for_its_container_to_start_is_pending_not_a_problem(self) -> None:
        added = 'companions/zubda/agent-key.txt added'
        pending: list[dict[str, Any]] = [  # the watcher's words before and after it called this pending
            {'detail': '✓ installed for the agent (bridge-key) · ✗ no running agentlab-companion-zubda', 'ok': False},
            {'detail': '✓ installed for the agent (bridge-key) · ✓ applies when agentlab-companion-zubda starts'},
        ]
        failed = {
            'detail': '✓ installed for the agent (bridge-key) · ✗ restarting agentlab-companion-zubda failed: Error',
            'ok': False,
        }
        for e in pending:
            with mock.patch.object(store.watch, 'events', return_value=[{'at': time.time(), 'title': added, **e}]):
                self.assertEqual(list(needs._secrets()), [])

        def zubda(status: str) -> Any:
            row = {'name': 'companion-ubyy', 'stack': 'agentlab-companion-zubda', 'state': 'running', 'status': status}
            return mock.patch.object(store.watch, 'containers', return_value={'at': time.time(), 'items': [row]})

        event = {'at': time.time() - 60, 'title': added, **failed}
        with mock.patch.object(store.watch, 'events', return_value=[event]):
            with zubda('Up 2 hours (healthy)'):  # running since before the change: it has not read it
                [(_, item)] = list(needs._secrets())
            with zubda('Up 5 seconds'):  # started since: it read the new key at start
                self.assertEqual(list(needs._secrets()), [])
        token = {'at': time.time(), 'title': 'companions/zubda/bot-token.txt changed', 'ok': True}
        token['detail'] = '✓ restarted agentlab-companion-zubda'  # a later change's restart loaded it too
        with mock.patch.object(store.watch, 'events', return_value=[token, event]), zubda('Up 2 hours'):
            self.assertEqual(list(needs._secrets()), [])
        self.assertEqual(item['title'], 'Secret not applied: companions/zubda/agent-key.txt')
        self.assertTrue(item['detail'].startswith('restarting agentlab-companion-zubda failed: Error. Restart its'))

    def test_companion_not_set_up(self) -> None:
        c = screens.companion('helper')
        self.assertEqual(c['state'], 'unconfigured')
        needs = {n['title']: n for n in screens.overview()['needs']}
        self.assertEqual(needs['Helper is not set up yet']['tone'], 'info')
        self.assertIn('Its Telegram bot or secrets are missing', needs['Helper is not set up yet']['detail'])

    def test_the_chat_apps_come_from_the_config_and_each_ones_link_from_the_heartbeat(self) -> None:
        self.assertEqual((screens.companion('scout')['app'], screens.companion('helper')['app']), ('slack', 'telegram'))
        self.assertEqual(
            (store.companions.app_name('scout'), store.companions.app_name('helper')), ('Slack', 'Telegram')
        )
        self.assertEqual(screens.overview()['tiles']['companions']['apps'], ['Slack', 'Telegram'])
        self.assertEqual(screens.overview()['tiles']['companions']['appIds'], ['slack', 'telegram'])  # their icons
        self.assertEqual(
            screens.companion('helper')['apps'],
            [
                {
                    'id': 'telegram',
                    'name': 'Telegram',
                    'connected': True,
                    'state': 'needs_setup',  # its token is missing, so it is not configured
                    'detail': 'missing telegram-bot-token.txt',
                    'since': None,
                    'link': '',
                    'home': True,
                    'paused': False,
                    'features': [],  # its bot hasn't said what Telegram can do there yet
                }
            ],
        )
        for name in ('helper', 'scout'):
            os.makedirs(f'{ROOT}/companions/{name}/asks', exist_ok=True)  # the bot makes it
        self.assertIn('your Telegram chat with it', actions.companion('helper', 'ask', {'text': 'hi'}))
        self.assertIn('your Slack DM', actions.companion('scout', 'ask', {'text': 'hi'}))

    def test_one_companion_on_two_apps_shows_each_and_its_secrets(self) -> None:
        with self.both_on_admin(apps={'scout': ['slack', 'telegram']}):
            self.assertEqual(cluster.apps('scout'), ['slack', 'telegram'])
            slack, telegram = screens.companion('scout')['apps']
            self.assertEqual(
                (slack['id'], slack['state'], slack['link']), ('slack', 'live', 'https://example.slack.com/')
            )
            # just added: the bot hasn't said yet, and its secrets aren't there
            self.assertEqual((telegram['connected'], telegram['state']), (None, 'needs_setup'))
            groups = {s['file']: s['group'] for s in screens.companion_secrets('scout')['items']}
            self.assertEqual(
                groups,
                {
                    'owner.txt': 'slack',
                    'bot-token.txt': 'slack',
                    'app-token.txt': 'slack',
                    'user-token.txt': 'slack',
                    'telegram-owner.txt': 'telegram',
                    'telegram-bot-token.txt': 'telegram',
                    'github-app-id.txt': 'github',
                    'github-app-key.pem': 'github',
                    'work-tools.md': 'notes',
                },
            )
            # work from the hub for a Telegram group is followed in Telegram, whatever the home app
            os.makedirs(f'{ROOT}/companions/scout/asks', exist_ok=True)
            hb = Path(f'{ROOT}/companions/scout/heartbeat.json')
            saved = hb.read_text()
            beat = json.loads(saved)
            beat['channels'].append({'id': '-100777', 'name': 'Team', 'member': True, 'app': 'telegram'})
            beat['channels'].append({'id': 'C_OLD', 'name': 'old', 'member': True})  # a heartbeat from before 'app'
            hb.write_text(json.dumps(beat))
            try:
                said = actions.companion('scout', 'ask', {'text': 'hi', 'channel': '-100777'})
                self.assertIn('your Telegram chat with it', said)
                self.assertIn('your Slack DM', actions.companion('scout', 'ask', {'text': 'hi', 'channel': 'C1'}))
                self.assertIn('your Slack DM', actions.companion('scout', 'ask', {'text': 'hi', 'channel': 'C_OLD'}))
            finally:
                hb.write_text(saved)

    def test_a_channels_state_is_the_bots_row_else_what_heartbeat_runner_and_secrets_say(self) -> None:
        def states(
            beat: dict[str, Any], runner: dict[str, Any], rows: dict[str, Any], name: str = 'scout'
        ) -> list[tuple[str, str]]:
            out = store.companions.apps(name, cast(Any, beat), cast(Any, runner), rows)
            return [(a['state'], a['detail']) for a in out]

        fresh = {'at': time.time(), 'connected': True}
        running = {'state': 'running'}
        row = {'slack': {'app': 'slack', 'state': 'pairing', 'detail': '', 'since': 5.0, 'link': ''}}
        with mock.patch.object(store.secrets, 'missing_required', lambda name, app: []):
            self.assertEqual(states(fresh, running, row), [('pairing', '')])
            # a bot older than the channels table (M7): the heartbeat's connections, as before
            self.assertEqual(states({**fresh, 'connections': {'slack': True}}, running, {}), [('live', '')])
            self.assertEqual(states({**fresh, 'connections': {'slack': False}}, running, {}), [('down', '')])
            self.assertEqual(states(fresh, running, {}), [('connecting', '')])  # it hasn't said yet
            # a stopped companion's last row is stale: down, with the runner's reason
            stale = {'at': time.time() - 3600}
            self.assertEqual(states(stale, {'state': 'failed', 'error': 'boom'}, row), [('down', 'boom')])
        self.assertEqual(states(fresh, running, {}, 'helper'), [('needs_setup', 'missing telegram-bot-token.txt')])

    def test_the_home_is_the_first_app_until_the_owner_picks_another(self) -> None:
        path = Path(f'{ROOT}/companions/scout/config.db')
        self.addCleanup(path.unlink, missing_ok=True)

        def homes() -> list[str]:
            return [a['id'] for a in screens.companion('scout')['apps'] if a['home']]

        with self.both_on_admin(apps={'scout': ['slack', 'telegram']}):
            self.assertEqual((homes(), path.exists()), (['slack'], False))  # read without making config.db
            self.assertIn('Telegram is home', actions.companion('scout', 'home', {'app': 'telegram'}))
            self.assertEqual(homes(), ['telegram'])
            store.companion_config.open_config('scout')  # a second open seeds nothing (M2)
            for refused in ('whatsapp', ''):
                with self.subTest(refused), self.assertRaises(ValueError):
                    actions.companion('scout', 'home', {'app': refused})
            ro = create_engine(f'sqlite:///file:{path}?mode=ro&uri=true')
            with ro.connect() as con:
                rows = con.exec_driver_sql('select app, home, by from channel_settings order by app').all()
            ro.dispose()
            self.assertEqual([tuple(r) for r in rows], [('slack', 0, 'local'), ('telegram', 1, 'local')])  # who
        with self.both_on_admin():  # telegram taken off: the first app is home again, as the bot reads it
            self.assertEqual(store.companion_config.read('scout'), {'home': 'slack', 'paused': []})

    def test_pausing_a_channel_writes_config_and_restarts_and_never_takes_the_home_or_the_last(self) -> None:
        path = Path(f'{ROOT}/companions/scout/config.db')
        self.addCleanup(path.unlink, missing_ok=True)
        with (
            self.both_on_admin(apps={'scout': ['slack', 'telegram']}),
            mock.patch.object(store.watch, 'companion_container', return_value='companion-scout-1'),
            mock.patch.object(store.watch, 'request') as requested,
        ):
            with self.assertRaisesRegex(ValueError, 'home'):
                actions.companion('scout', 'pause', {'app': 'slack'})
            self.assertIn('Telegram is paused', actions.companion('scout', 'pause', {'app': 'telegram'}))
            requested.assert_called_once_with('restart~companion-scout-1')
            telegram = screens.companion('scout')['apps'][1]
            self.assertEqual((telegram['paused'], telegram['state']), (True, 'paused'))
            with self.assertRaisesRegex(ValueError, 'paused'):
                actions.companion('scout', 'home', {'app': 'telegram'})
            stale = {'home': 'whatsapp', 'paused': ['telegram']}  # a home no longer among its apps
            with (
                mock.patch.object(store.companion_config, 'read', return_value=stale),
                self.assertRaisesRegex(ValueError, 'last app'),
            ):
                actions.companion('scout', 'pause', {'app': 'slack'})
            ro = create_engine(f'sqlite:///file:{path}?mode=ro&uri=true')
            with ro.connect() as con:
                rows = con.exec_driver_sql('select app, home, paused from channel_settings order by app').all()
            ro.dispose()
            self.assertEqual([tuple(r) for r in rows], [('slack', 1, 0), ('telegram', 0, 1)])
            self.assertIn(
                'Telegram is on again', actions.companion('scout', 'pause', {'app': 'telegram', 'paused': False})
            )
            self.assertEqual(store.companion_config.read('scout')['paused'], [])

    def test_each_kind_of_notice_goes_where_the_owner_sends_it(self) -> None:
        path = Path(f'{ROOT}/companions/scout/config.db')
        self.addCleanup(path.unlink, missing_ok=True)
        with self.both_on_admin(apps={'scout': ['slack', 'telegram']}):
            routing = screens.companion_routing('scout')
            self.assertEqual(set(routing['notices'].values()), {'origin'})  # nothing set: where the work started
            self.assertEqual((routing['apps'], routing['home'], path.exists()), (['slack', 'telegram'], 'slack', False))
            said = actions.companion('scout', 'notice', {'kind': 'approval', 'dest': 'telegram'})
            self.assertIn('approval notices go to Telegram', said)
            actions.companion('scout', 'notice', {'kind': 'review', 'dest': 'home'})
            for bad in ({'kind': 'digest', 'dest': 'home'}, {'kind': 'question', 'dest': 'whatsapp'}, {}):
                with self.subTest(bad), self.assertRaises(ValueError):
                    actions.companion('scout', 'notice', bad)
            notices = screens.companion_routing('scout')['notices']
            self.assertEqual(
                (notices['approval'], notices['review'], notices['question']), ('telegram', 'home', 'origin')
            )
            ro = create_engine(f'sqlite:///file:{path}?mode=ro&uri=true')  # written by companion_config alone
            with ro.connect() as con:
                rows = con.exec_driver_sql('select kind, dest, by from notice_prefs order by kind').all()
            ro.dispose()
            self.assertEqual([tuple(r) for r in rows], [('approval', 'telegram', 'local'), ('review', 'home', 'local')])
        with self.both_on_admin():  # telegram taken off: its notices go where the work started again, as the bot reads
            self.assertEqual(store.companion_config.routing('scout')['notices']['approval'], 'origin')

    def test_rules_are_saved_checked_ordered_and_dry_run_as_the_bot_decides(self) -> None:
        path = Path(f'{ROOT}/companions/scout/config.db')
        self.addCleanup(path.unlink, missing_ok=True)
        reviews = {'match': {'work': ['review'], 'came_in_on': 'slack'}, 'action': {'do': 'notify', 'to': 'telegram'}}
        with self.both_on_admin(apps={'scout': ['slack', 'telegram']}):
            self.assertIn('Rule added', actions.companion('scout', 'rule', {**reviews, 'note': 'Reviews from Slack'}))
            actions.companion('scout', 'rule', {'match': {}, 'action': {'do': 'approval'}})
            for bad, why in (
                ({'match': {'came_in_on': 'whatsapp'}, 'action': {'do': 'approval'}}, 'does not run'),
                ({'match': {}, 'action': {'do': 'shout'}}, 'then must be'),
                ({'match': {}, 'action': {'do': 'post'}}, 'a post needs a channel'),
                ({'match': {}, 'action': {'do': 'instructions', 'text': 'x' * 4001}}, 'longer than 4000'),
            ):
                with self.subTest(why), self.assertRaisesRegex(ValueError, why):
                    actions.companion('scout', 'rule', bad)
            first, second = screens.companion_routing('scout')['rules']
            self.assertEqual(
                (first['note'], second['action'], second['position']), ('Reviews from Slack', {'do': 'approval'}, 1)
            )
            actions.companion('scout', 'rule-move', {'id': second['id'], 'up': True})
            self.assertEqual(
                [r['id'] for r in screens.companion_routing('scout')['rules']], [second['id'], first['id']]
            )
            actions.companion('scout', 'rule', {**first, 'enabled': False})  # saved again, by its id
            self.assertFalse(screens.companion_routing('scout')['rules'][1]['enabled'])
            actions.companion('scout', 'rule', {**first, 'enabled': True})
            live = [{'id': 'slack', 'state': 'live'}, {'id': 'telegram', 'state': 'live'}]
            with mock.patch.object(store.companions, 'companion', return_value={'apps': live}):
                tried = screens.companion_routing_try('scout', {'kind': 'review', 'origin': 'slack', 'work': 'review'})
                where = {'to': 'telegram', 'origin': False, 'why': 'rule "Reviews from Slack"'}
                self.assertEqual(
                    tried,
                    where
                    | {
                        'notices': dict.fromkeys(policy.KINDS, where),
                        'first': {'notify': first['id'], 'instructions': None, 'approval': second['id'], 'post': None},
                    },
                )
                tried = screens.companion_routing_try('scout', {'kind': 'review', 'origin': 'slack', 'work': 'task'})
                self.assertEqual(
                    {k: tried[k] for k in ('to', 'origin', 'why')},
                    {'to': 'slack', 'origin': True, 'why': 'kind review'},
                )
                self.assertEqual(tried['notices']['question']['why'], 'kind question')
                # an unsaved rule: tried in place of its saved self, or after the others with no id yet
                example = {'kind': 'review', 'origin': 'slack', 'work': 'review'}
                tried = screens.companion_routing_try('scout', example | {'rule': {**first, 'enabled': False}})
                self.assertEqual((tried['to'], tried['first']['notify']), ('slack', None))
                new = {'match': {'work': ['task']}, 'action': {'do': 'notify', 'to': 'telegram'}}
                tried = screens.companion_routing_try(
                    'scout', example | {'kind': 'failed', 'work': 'task', 'rule': new}
                )
                self.assertEqual((tried['to'], tried['first']['notify'], tried['why']), ('telegram', '', 'rule 3'))
                with self.assertRaisesRegex(ValueError, 'a post needs a channel'):
                    screens.companion_routing_try(
                        'scout', {'kind': 'failed', 'rule': {'match': {}, 'action': {'do': 'post'}}}
                    )
            with mock.patch.object(store.companions, 'companion', return_value={'apps': live[:1]}):  # Telegram down
                tried = screens.companion_routing_try('scout', {'kind': 'review', 'origin': 'slack', 'work': 'review'})
                self.assertEqual(tried['why'], 'fallback: telegram is not reachable')
            actions.companion('scout', 'rule-delete', {'id': second['id']})
            [left] = screens.companion_routing('scout')['rules']
            self.assertEqual((left['id'], left['position']), (first['id'], 0))
        with self.both_on_admin():  # telegram taken off: the bot leaves the rule out, and the hub says why
            routing = screens.companion_routing('scout')
            self.assertEqual(routing['rules'], [])
            self.assertIn('notices go home or to an app it runs', routing['broken'][0]['why'])

    def test_instructions_are_the_companions_and_each_apps(self) -> None:
        path = Path(f'{ROOT}/companions/scout/config.db')
        self.addCleanup(path.unlink, missing_ok=True)
        with self.both_on_admin(apps={'scout': ['slack', 'telegram']}):
            self.assertEqual(
                store.companion_config.instructions('scout'), {'companion': '', 'slack': '', 'telegram': ''}
            )
            actions.companion('scout', 'instructions', {'scope': 'companion', 'text': ' Be brief. '})
            actions.companion('scout', 'instructions', {'scope': 'telegram', 'text': 'Answer in German.'})
            for bad, why in (
                ({'scope': 'whatsapp', 'text': 'x'}, 'not on that app'),
                ({'scope': 'slack', 'text': 'x' * 4001}, '4000'),
            ):
                with self.subTest(why), self.assertRaisesRegex(ValueError, why):
                    actions.companion('scout', 'instructions', bad)
            self.assertEqual(
                store.companion_config.instructions('scout'),
                {'companion': 'Be brief.', 'slack': '', 'telegram': 'Answer in German.'},
            )

    def test_a_channels_features_are_the_ones_its_bot_names_and_the_owner_turns_them_on_or_off(self) -> None:
        path = Path(f'{ROOT}/companions/scout/config.db')
        self.addCleanup(path.unlink, missing_ok=True)
        errands = {'key': 'errands', 'label': 'Errands', 'help': '', 'type': 'bool', 'default': True}
        row = {'app': 'slack', 'state': 'live', 'detail': '', 'since': 1.0, 'link': '', 'features': [errands]}
        beat = {'at': time.time(), 'connected': True}
        with mock.patch.object(store.secrets, 'missing_required', lambda name, app: []):
            [slack] = store.companions.apps('scout', cast(Any, beat), {'state': 'running'}, cast(Any, {'slack': row}))
            self.assertEqual(slack['features'], [{**errands, 'value': True}])  # its default until the owner says
            with mock.patch.object(store.companions, 'companion', return_value={'apps': [slack]}):
                self.assertIn(
                    'Errands: off',
                    actions.companion('scout', 'feature', {'app': 'slack', 'key': 'errands', 'value': False}),
                )
                for bad, why in (
                    ({'app': 'slack', 'key': 'topics', 'value': True}, 'no such feature'),
                    ({'app': 'slack', 'key': 'errands', 'value': 'yes'}, 'on or off'),
                ):
                    with self.subTest(why), self.assertRaisesRegex(ValueError, why):
                        actions.companion('scout', 'feature', bad)
            [slack] = store.companions.apps('scout', cast(Any, beat), {'state': 'running'}, cast(Any, {'slack': row}))
            self.assertEqual(slack['features'][0]['value'], False)
        ro = create_engine(f'sqlite:///file:{path}?mode=ro&uri=true')
        with ro.connect() as con:
            rows = con.exec_driver_sql('select app, feature, value from channel_features').all()
        ro.dispose()
        self.assertEqual([tuple(r) for r in rows], [('slack', 'errands', 'false')])

    def test_a_channels_table_from_an_older_bot_reads_without_features(self) -> None:
        engine = create_engine('sqlite://')
        old = Table(
            'channels',
            MetaData(),
            *(Column(c, Text) for c in ('app', 'state', 'detail', 'link')),
            Column('since', Float),
        )
        old.create(engine)
        with engine.begin() as con:
            con.execute(insert(old).values(app='slack', state='live', detail='', link='', since=1.0))
        with Session(engine) as s:
            self.assertEqual(store.companions._channels(s)['slack']['features'], [])

    def test_a_new_config_is_seeded_with_the_first_app(self) -> None:
        path = Path(f'{ROOT}/companions/helper/config.db')
        self.addCleanup(path.unlink, missing_ok=True)
        store.companion_config.open_config('helper')
        self.assertEqual(store.companion_config.read('helper'), {'home': 'telegram', 'paused': []})

    @contextlib.contextmanager
    def both_on_admin(self, apps: dict[str, list[str]] | None = None) -> Iterator[None]:
        """cluster.json with the Slack companion scout and the Telegram companion helper on one agent, admin; `apps`
        gives some of them other apps."""
        path = f'{ROOT}/cluster.json'
        saved = Path(path).read_text()
        conf = json.loads(saved)
        conf['companions'] = [
            {
                'name': c['name'],
                'display_name': c['display_name'],
                'agent': 'admin',
                'apps': (apps or {}).get(c['name'], c['apps']),
            }
            for c in conf['companions']
        ]
        Path(path).write_text(json.dumps(conf))
        os.utime(path, (time.time() + 5, time.time() + 5))
        cluster.load()
        try:
            yield
        finally:
            Path(path).write_text(saved)
            os.utime(path, (time.time() + 6, time.time() + 6))
            cluster.load()

    def test_a_slack_and_a_telegram_companion_on_one_agent_side_by_side(self) -> None:
        schemas = {n: f'{ROOT}/companions/{n}/settings-schema.json' for n in ('scout', 'helper')}
        fields = [
            {
                'key': 'mode',
                'label': 'Mode',
                'type': 'choice',
                'options': [
                    {'value': 'tag', 'label': 'Restricted'},
                    {'value': 'auto', 'label': 'Send on its own'},
                    {'value': 'owner', 'label': 'Dry run'},
                ],
                'default': 'tag',
            }
        ]
        saved = {n: Path(p).read_text() if os.path.exists(p) else None for n, p in schemas.items()}
        for p in schemas.values():
            Path(p).write_text(json.dumps(fields))
        try:
            with self.both_on_admin():
                page = screens.agent('', 'admin')
                self.assertEqual(
                    sorted((c['name'], c['app']) for c in page['companions']),
                    [('helper', 'telegram'), ('scout', 'slack')],
                )
                card = next(a for a in screens.agents('')['agents'] if a['name'] == 'admin')
                self.assertEqual(
                    sorted((c['name'], c['app']) for c in card['companions']),
                    [('helper', 'telegram'), ('scout', 'slack')],
                )
                tile = screens.overview()['tiles']['companions']
                self.assertEqual((tile['total'], tile['apps']), (2, ['Slack', 'Telegram']))
                # each one's own wording and settings choices
                self.assertEqual(screens.companion('scout')['app'], 'slack')
                self.assertEqual(screens.companion('helper')['app'], 'telegram')
                self.assertEqual(
                    [o['value'] for o in store.companions.settings('scout')[0][0]['options']], ['tag', 'auto', 'owner']
                )
                self.assertEqual(
                    [o['value'] for o in store.companions.settings('helper')[0][0]['options']], ['tag', 'auto']
                )
                s_items = {s['file']: s for s in screens.companion_secrets('scout')['items']}
                t_items = {s['file']: s for s in screens.companion_secrets('helper')['items']}
                self.assertIn('app-token.txt', s_items)
                self.assertNotIn('app-token.txt', t_items)
                self.assertEqual(s_items['bot-token.txt']['label'], 'Scout · Bot token (xoxb-)')
                self.assertEqual(t_items['telegram-bot-token.txt']['label'], 'Helper · Bot token')
                for name, where in (('scout', 'your Slack DM'), ('helper', 'your Telegram chat with it')):
                    os.makedirs(f'{ROOT}/companions/{name}/asks', exist_ok=True)
                    self.assertIn(where, actions.companion(name, 'ask', {'text': 'hi'}))
                with self.assertRaises(ValueError):
                    actions.companion('helper', 'secret', {'file': 'app-token.txt', 'value': 'xapp-example'})
        finally:
            for n, p in schemas.items():
                text = saved[n]
                if text is None:
                    with contextlib.suppress(FileNotFoundError):
                        os.remove(p)
                else:
                    Path(p).write_text(text)

    def test_telegram_drops_slack_only_modes_and_takes_numeric_people(self) -> None:
        from store import companions  # noqa: PLC0415

        schema = f'{ROOT}/companions/helper/settings-schema.json'
        modes = [
            {'value': 'tag', 'label': 'Restricted'},
            {'value': 'team', 'label': 'Team'},
            {'value': 'owner', 'label': 'Dry run'},
        ]
        fields: list[dict[str, Any]] = [
            {'key': 'mode', 'label': 'Mode', 'type': 'choice', 'options': modes, 'default': 'tag'},
            {'key': 'access', 'label': 'People', 'type': 'people', 'default': []},
            {
                'key': 'review_requests',
                'label': 'Who can ask',
                'type': 'choice',
                'options': [
                    {'value': 'team', 'label': 'Everyone'},
                    {'value': 'access', 'label': 'Listed'},
                    {'value': 'off', 'label': 'Only you'},
                ],
                'default': 'team',
            },
            {'key': 'github_people', 'label': 'GitHub people', 'type': 'links', 'default': []},
        ]
        with open(schema, 'w') as f:
            json.dump(fields, f)
        try:
            self.assertEqual(
                [f['key'] for f, _ in companions.settings('helper')], ['access', 'review_requests', 'github_people']
            )
            asks = companions.settings('helper')[1][0]
            self.assertEqual(([o['value'] for o in asks['options']], asks['default']), (['access', 'off'], 'access'))
            with self.assertRaisesRegex(ValueError, 'Not one of the options'):
                companions.set_setting('helper', 'review_requests', 'team')
            with self.assertRaisesRegex(ValueError, 'Unknown setting'):
                companions.set_setting('helper', 'mode', 'team')
            companions.set_setting('helper', 'access', ['123456789'])
            pairs = [{'github': 'octo', 'slack': '123456789'}]
            self.assertEqual(companions.set_setting('helper', 'github_people', pairs)['key'], 'github_people')
            with self.assertRaisesRegex(ValueError, 'a Telegram person'):
                companions.set_setting('helper', 'github_people', [{'github': 'octo', 'slack': '12 34'}])
            fields[0]['options'].append({'value': 'auto', 'label': 'Send on its own'})
            with open(schema, 'w') as f:
                json.dump(fields, f)
            mode = companions.settings('helper')[0][0]
            self.assertEqual([o['value'] for o in mode['options']], ['tag', 'auto'])
        finally:
            with open(schema, 'w') as f:
                json.dump([], f)
            with contextlib.suppress(FileNotFoundError):
                os.remove(f'{ROOT}/companions/helper/settings.json')

    def test_template_update_state_comes_from_agentctl(self) -> None:
        t = screens.companion('scout')['templateUpdate']
        self.assertEqual((t['state'], t['from'], t['to']), ('conflict', 'a1b2c3d', 'e4f5a6b'))
        self.assertIn('bot/prompts.py', t['detail'])
        self.assertEqual(screens.companion('helper')['templateUpdate'], {})

    def test_each_case_carries_its_party_phase_and_ledger(self) -> None:
        tasks = {t['id']: t for t in screens.companion('scout')['tasks']}
        sara = tasks['t2']
        self.assertEqual((sara['party'], sara['phase']), ('colleague', 'waiting_owner'))
        self.assertTrue(sara['caseLink'].startswith('https://'))
        self.assertEqual([i['seq'] for i in sara['items']], list(range(1, 10)))
        first, *_, waiting = sara['items']
        self.assertEqual((first['kind'], first['state'], first['label']), ('in', 'received', 'Sara'))
        self.assertEqual((waiting['kind'], waiting['state']), ('approval', 'awaiting_owner'))
        self.assertEqual([h[0] for h in waiting['history']], ['received', 'awaiting_owner'])
        self.assertTrue(all('by' not in i for t in tasks.values() for i in t['items']))  # no Slack ids on the page
        self.assertEqual((tasks['t3']['party'], tasks['t4']['party'], tasks['t4']['items']), ('errand', 'owner', []))

    def test_each_task_says_where_its_chat_started_and_why(self) -> None:
        tasks = {t['id']: t for t in screens.companion('scout')['tasks']}
        self.assertEqual(
            tasks['t2']['route'], {'project': '/workspace/app/apps/api', 'by': 'named', 'why': 'the ask names "api"'}
        )
        self.assertIsNone(tasks['t3']['route'])  # a companion too old to say
        self.assertTrue(all(k not in t for t in tasks.values() for k in ('project', 'route_by', 'route_why')))

    def test_an_errand_keeps_where_each_message_went_and_the_page_has_the_chat_apps_pictures(self) -> None:
        c = screens.companion('scout')
        errand = screens.companion_task('scout', 't3')['items']
        # the thread with Omar, the errand's own thread in the owner's DM, and T3 stay apart (lib/companion.ts lineOf)
        self.assertEqual([(i['kind'], i.get('to', '')) for i in errand][2:], [
            ('final', 'thread'), ('in', ''), ('final', 'thread'), ('final', 't3')
        ])  # fmt: skip
        self.assertEqual(c['faces']['people'], {'Omar': fixtures.OMAR})  # the heartbeat's people with a picture
        self.assertEqual((c['faces']['companion'], c['faces']['owner']), ('', ''))  # no saved line has one
        lines = [
            {'who': 'Scout', 'kind': 'companion', 'avatar': 'https://a/new.png'},
            {'who': 'Sara', 'kind': 'person', 'avatar': 'https://a/sara.png'},
            {'who': 'You', 'kind': 'owner', 'avatar': 'https://a/me.png'},
        ]
        old = [{'who': 'Scout', 'kind': 'companion', 'avatar': 'https://a/old.png'}]
        faces = screens._faces([], [cast(Any, {'conversation': lines}), cast(Any, {'conversation': old})])
        self.assertEqual(
            faces,
            {'people': {'Sara': 'https://a/sara.png'}, 'companion': 'https://a/new.png', 'owner': 'https://a/me.png'},
        )

    def test_pulls_and_polls(self) -> None:
        c = screens.companion('scout')
        self.assertEqual(c['pulls']['items'][0]['id'], 'example/app#12')
        self.assertEqual(c['pulls']['me'], 'example-admin')
        self.assertEqual(c['polls'][0]['question'], 'Lunch on Thursday?')

    def test_people_setting_offers_the_workspace_and_takes_ids(self) -> None:
        field = next(f for f in screens.companion('scout')['settings'] if f['key'] == 'access')
        self.assertEqual(field['options'][0], {'value': 'U0ALI', 'label': 'Ali', 'avatar': ''})
        self.assertEqual(field['when'], {'mode': ['review']})
        store.companions.set_setting('scout', 'access', ['U0ALI', 'U0ALI'])
        saved = {f['key']: v for f, v in store.companions.settings('scout')}
        self.assertEqual(saved['access'], ['U0ALI'])  # the same person twice is kept once
        with self.assertRaises(ValueError):
            store.companions.set_setting('scout', 'access', 'U0ALI')
        store.companions.set_setting('scout', 'access', [])


CONVERSATION = ['app', 'at', 'avatar', 'files', 'kind', 'link', 'side', 'state', 'text', 'ts', 'where', 'who']
ITEM = ['action', 'at', 'details', 'history', 'kind', 'label', 'note', 'private', 'seq', 'state', 'text', 'to']
TASK = [
    'approvedBy', 'caseLink', 'clearing', 'conversation', 'copied', 'endedAt', 'id', 'items', 'kind', 'outcome', 'party',
    'phase', 'poll', 'requester', 'resumesAt', 'route', 'route.by', 'route.project', 'route.why', 'slack', 'source',
    'startedAt', 'startedBy', 'status', 'summary', 't3', 'thread', 'title', 'via', 'waiting', 'where',
]  # fmt: skip
POLL = ['channel', 'closed', 'closes', 'id', 'link', 'multiple', 'open', 'options', 'options.[].label']
POLL += ['options.[].voters', 'options.[].voters.[].avatar', 'options.[].voters.[].name', 'options.[].votes']
POLL += ['question', 'task']
FINDING = ['body', 'excerpt', 'lane', 'line', 'link', 'path', 'severity', 'start_line', 'title']
REVIEW = [
    'at', 'counts', 'counts.blocking', 'counts.findings', 'counts.open', 'counts.open_blocking', 'counts.qa', 'detail',
    'detail.findings', *(f'detail.findings.[].{k}' for k in FINDING), 'detail.qa', 'detail.qa.text', 'detail.qa.url',
    'detail.qa.verdict', 'detail.review_url', 'head', 'outcome', 'run', 'run.done', 'run.n', 'run.of', 'slack',
    'status', 't3', 'task',
]  # fmt: skip
PULL = [
    'additions', 'author', 'avatar', 'ci', 'created', 'deletions', 'draft', 'head', 'id', 'labels', 'labels.[].color',
    'labels.[].name', 'number', 'outcome', 'repo', 'review', *(f'review.{k}' for k in REVIEW), 'title', 'updated',
    'url',
]  # fmt: skip
GITHUB = ['github', *(f'github.{k}' for k in ('accounts', 'at', 'bot', 'error', 'ready', 'repos'))]
PAGE_SHAPE: dict[str, list[str]] = {  # the companion page's key paths (a list's items under '[]')
    'tasks': sorted(
        [*(f'[].{k}' for k in TASK), *(f'[].conversation.[].{k}' for k in CONVERSATION)]
        + [f'[].items.[].{k}' for k in ITEM]
    ),
    'polls': [f'[].{k}' for k in POLL],
    'pulls': sorted([*GITHUB, 'items', *(f'items.[].{k}' for k in PULL), 'me']),
    'decisions': [
        f'[].{k}'
        for k in ('at', 'body', 'change', 'id', 'kind', 'no', 'result', 'state', 'task', 'title', 'who', 'yes')
    ],
    'health': ['agentUp', 'channels', 'connected', 'down', 'people', 'workspace'],
}


class CompanionDb(unittest.TestCase):
    def test_cases_are_counted_in_the_database_and_paged(self) -> None:
        page = screens.companion_cases('scout', 'all', 2)
        self.assertEqual(page['counts'], {'you': 2, 'open': 2, 'all': 3})  # t1, t2 wait on you; t3 is a done errand
        self.assertEqual((page['total'], len(page['cases'])), (3, 2))
        self.assertTrue(all(c['party'] in ('colleague', 'errand') for c in page['cases']))
        self.assertEqual([c['id'] for c in screens.companion_cases('scout', 'you', 25)['cases']], ['t2', 't1'])
        self.assertEqual(screens.companion('scout')['caseCounts'], page['counts'])

    def test_a_task_carries_every_card_column(self) -> None:
        self.assertEqual(set(store.companions.Task.__annotations__) - {'items', 'conversation'}, set(CARD))

    def test_the_web_apps_unions_are_the_contracts_literals(self) -> None:
        source = (REPO / 'hub' / 'web' / 'src' / 'api' / 'types.ts').read_text(encoding='utf-8')

        def union(name: str, field: str = '') -> set[str]:  # `export type Name = ...;`, or a field of an interface
            pattern = (
                rf'interface {name} \{{[^}}]*?\n\s*{field}: ([^;]*);' if field else rf'export type {name} =([^;]*);'
            )
            found = re.search(pattern, source)
            assert found, f'{name} {field} is not in types.ts'
            return set(re.findall(r"'([^']*)'", found.group(1)))

        for (name, field), literal in {
            ('Phase', ''): tables.Phase,
            ('ItemState', ''): tables.ItemState,
            ('TaskStatus', ''): tables.TaskStatus,
            ('RouteBy', ''): tables.RouteBy,
            ('Ci', ''): tables.Ci,
            ('PullOutcome', ''): screens.Outcome,
            ('Decision', 'kind'): tables.DecisionKind,
            ('Decision', 'state'): tables.DecisionState,
            ('CaseItem', 'kind'): tables.ItemKind,
            ('Attachment', 'state'): tables.FileState,
            ('ChannelState', ''): tables.ChannelState,
            ('NoticeKind', ''): policy.NoticeKind,
            ('Work', ''): policy.Work,
            ('TaskKindFilter', ''): store.companions.TaskKind,
            ('TaskOutcome', ''): store.companions.TaskOutcome,
        }.items():
            with self.subTest(name=name, field=field):
                self.assertEqual(union(name, field), set(get_args(literal)))

    def test_companion_page_shape(self) -> None:
        def paths(value: object, at: str = '') -> set[str]:  # every key path, a list's items under '[]'
            if isinstance(value, dict):
                return {at + k for k in value} | {p for k, v in value.items() for p in paths(v, f'{at}{k}.')}
            if isinstance(value, list):
                return {p for v in value for p in paths(v, f'{at}[].')}
            return set()

        as_person('admin@example.com')  # scout's owner: its decisions are on the page
        self.addCleanup(scope.use, scope.ADMIN)
        page = screens.companion(fixtures.COMPANION)
        shown = {k: sorted(paths(page[k])) for k in ('tasks', 'polls', 'pulls', 'decisions', 'health')}
        self.assertEqual(shown, PAGE_SHAPE)

    def _busy(self, n: int) -> list[str]:
        """`n` done tasks newer than the fixture's in scout's database, each with a long ledger and thread (removed
        after the test); their ids, newest first."""
        now, said = fixtures.NOW, 'A long message about the release, the incident and what comes next. ' * 6
        ids = [f'C0BUSY:{i}.5' for i in range(n)]
        card = {'kind': 'task', 'status': 'done', 'party': 'owner', 'phase': 'answered', 'updated': now}
        rows: list[object] = []
        for i, tid in enumerate(ids):
            rows.append(tables.TaskCard(id=tid, title=tid, started=fixtures.iso(now + 1000 - i), **card))
            rows += [
                tables.Item(
                    id=f'{tid}#{s}', task=tid, seq=s, kind='in', state='received', at=now + s, data={'text': said}
                )
                for s in range(1, 11)
            ]
            rows += [tables.ThreadLine(id=f'{tid}|{s}', task=tid, at=now + s, data={'text': said}) for s in range(10)]
        engine = create_engine(f'sqlite:///{store.companions._folder(fixtures.COMPANION)}/companion.db')
        with Session(engine) as s:
            s.add_all(rows)
            s.commit()

        def remove() -> None:
            with Session(engine) as s:
                s.execute(delete(tables.Item).where(tables.Item.task.in_(ids)))
                s.execute(delete(tables.ThreadLine).where(tables.ThreadLine.task.in_(ids)))
                s.execute(delete(tables.TaskCard).where(tables.TaskCard.id.in_(ids)))
                s.commit()
            engine.dispose()

        self.addCleanup(remove)
        return ids

    def test_a_busy_page_carries_older_closed_tasks_brief(self) -> None:
        def size(page: dict[str, Any]) -> int:
            return len(json.dumps(page, default=str))

        self.assertLess(size(screens.companion(fixtures.COMPANION)), 150_000)  # polled every 5 s
        busy = self._busy(store.companions.TASKS_SHOWN - 4)  # the page's whole window, the fixture's 4 at its end
        page = screens.companion(fixtures.COMPANION)
        whole = [screens.companion_task(fixtures.COMPANION, t['id']) for t in page['tasks']]
        self.assertLess(size(page), size(dict(page, tasks=whole)) / 3)  # 0.65 MB of 3 MB
        tasks = {t['id']: t for t in page['tasks']}
        self.assertEqual(len(tasks), store.companions.TASKS_SHOWN)
        newest, old = tasks[busy[screens.LEDGER_SHOWN - 1]], tasks[busy[screens.LEDGER_SHOWN]]
        self.assertEqual((len(newest['items']), len(newest['conversation']), 'brief' in newest), (10, 10, False))
        self.assertEqual((old['conversation'], [i['seq'] for i in old['items']], old['brief']), ([], [10], True))
        # open ones stay whole however old: t1 waits on you, t2 is working; t3 and t4 are done
        self.assertEqual([tasks[t].get('brief', False) for t in ('t1', 't2', 't3', 't4')], [False, False, True, True])
        self.assertEqual(len(tasks['t2']['items']), 9)

    def test_the_task_route_has_a_brief_tasks_whole_ledger(self) -> None:
        busy = self._busy(store.companions.TASKS_SHOWN - 4)
        as_person('admin@example.com')
        self.addCleanup(scope.use, scope.ADMIN)
        page = {t['id']: t for t in screens.companion(fixtures.COMPANION)['tasks']}
        # its id URL-encoded, as the web app sends it ('C0BUSY:295.5')
        handler, groups = routes.resolve(
            routes.GET, f'/api/companions/{fixtures.COMPANION}/tasks/{busy[-1].replace(":", "%3A")}'
        )
        whole = handler(groups, {}, '')
        self.assertEqual((len(whole['items']), len(whole['conversation']), 'brief' in whole), (10, 10, False))
        self.assertEqual({**whole, 'conversation': [], 'items': whole['items'][-1:], 'brief': True}, page[busy[-1]])
        self.assertEqual(handler((fixtures.COMPANION, 't1'), {}, ''), page['t1'])  # its poll and all
        with self.assertRaises(routes.NotFoundError):
            handler((fixtures.COMPANION, 'no-such-task'), {}, '')

    def test_task_history_counts_every_task_and_pages_them(self) -> None:
        busy = self._busy(store.companions.TASKS_SHOWN + 20)  # more than the companion page carries
        everyone = len(busy) + 4  # and the fixture's own
        as_person('admin@example.com')
        self.addCleanup(scope.use, scope.ADMIN)
        handler, groups = routes.resolve(routes.GET, f'/api/companions/{fixtures.COMPANION}/tasks')
        page = handler(groups, {}, '')
        self.assertEqual(
            page['counts'],
            {
                'kind': {'all': everyone, 'task': everyone - 2, 'review': 1, 'errand': 1},
                'outcome': {'any': everyone, 'done': everyone - 2, 'failed': 0, 'working': 2},  # t1 waits, t2 works
                'who': [
                    {'name': '', 'count': everyone - 3},
                    {'name': 'Omar', 'count': 1},
                    {'name': 'Sara', 'count': 2},
                ],
            },
        )
        self.assertEqual((page['total'], page['page'], [t['id'] for t in page['tasks']]), (everyone, 0, busy[:12]))
        self.assertTrue(all(t['brief'] and t['items'] == [] for t in page['tasks']))
        # the last page ends with the fixture's own, the oldest; asked past it, it is the last page
        last = handler(groups, {'page': '1000', 'limit': '25'}, '')
        self.assertEqual(last['page'], (everyone - 1) // 25)
        self.assertEqual([t['id'] for t in last['tasks']][-4:], ['t2', 't1', 't4', 't3'])
        # the filters narrow the list and each other's counts; who asked is counted over every task
        sara = handler(groups, {'who': '@Sara', 'outcome': 'working'}, '')
        self.assertEqual(([t['id'] for t in sara['tasks']], sara['total']), (['t2', 't1'], 2))
        self.assertEqual(sara['counts']['kind'], {'all': 2, 'task': 2, 'review': 0, 'errand': 0})
        self.assertEqual(sara['counts']['outcome'], {'any': 2, 'done': 0, 'failed': 0, 'working': 2})
        self.assertEqual(sara['counts']['who'], page['counts']['who'])
        self.assertEqual([t['id'] for t in handler(groups, {'who': 'me', 'kind': 'review'}, '')['tasks']], ['t4'])
        # History's own count of its tasks: all of them, not the page's window
        self.assertEqual(screens.companion(fixtures.COMPANION)['taskCount'], everyone)
        # and the agent page's companion row counts them the same way
        row = next(c for c in screens.agent('', 'admin')['companions'] if c['name'] == fixtures.COMPANION)
        self.assertEqual(row['tasks'], everyone)

    def test_an_older_heartbeat_reads_what_it_has(self) -> None:
        page = screens.companion('helper')  # its heartbeat has no mode, channels, people, github or agent_up
        self.assertEqual(
            page['health'],
            {'connected': True, 'down': [], 'workspace': '', 'channels': 0, 'people': 0, 'agentUp': None},
        )
        self.assertNotIn('pulls', page)
        self.assertIsNone(store.companions.channels('helper'))

    def test_an_older_bot_db_reads_what_it_has(self) -> None:
        folder = f'{ROOT}/companions/old'
        os.makedirs(folder, exist_ok=True)
        engine = create_engine(f'sqlite:///{folder}/companion.db')
        tasks = Table(
            'tasks',
            MetaData(),
            Column('id', Text, primary_key=True),
            Column('title', Text),
            Column('status', Text),
            Column('started', Text),
            Column('updated', Float),
        )
        tasks.create(engine)
        with engine.begin() as con:
            con.execute(insert(tasks).values(id='t1', title='An old task', status='done', started='2026-01-01'))
        engine.dispose()
        try:
            board = store.companions._read_db('old', detail=True)
        finally:
            os.remove(f'{folder}/companion.db')
        (task,) = board.tasks
        self.assertEqual((task['title'], task['status'], task['party'], task['items']), ('An old task', 'done', '', []))
        self.assertNotIn('updated', task)
        self.assertEqual((board.events, board.polls, board.pulls), ([], [], []))


class Pings(unittest.TestCase):
    """The watcher on a T3 database of its own: agent lab's, which has none otherwise."""

    def setUp(self) -> None:
        self.path = f'{notify.t3.userdata("lab")}/statev2.sqlite'
        self.engine = create_engine(f'sqlite:///{self.path}')
        Message.metadata.create_all(self.engine)
        T3Base.metadata.create_all(self.engine)
        notify.update('sara@example.com', device_key='sarakey')  # lab's owner linked her iPhone

    def tearDown(self) -> None:
        self.engine.dispose()
        os.remove(self.path)
        notify.update('sara@example.com', device_key='')

    def test_pings_go_to_the_agents_owner_only_and_nowhere_without_a_linked_phone(self) -> None:
        ago = fixtures._iso
        rows = (
            Project(project_id='p', title='web'),
            Thread(thread_id='t', project_id='p', title='t', payload={'creationSource': 'user'}),
            Run(run_id='r', thread_id='t', status='completed', requested_at=ago(1200), completed_at=ago(600)),
        )
        watcher = notify.Watcher(lambda: ['lab'], lambda p: 'sara@example.com')
        with mock.patch.object(notify.bark, 'send') as send:
            watcher.check('lab')
            self.add(*rows)
            watcher.check('lab')
        self.assertEqual([c.args[0] for c in send.call_args_list], ['sara@example.com'])  # hers, nobody else's
        notify.update('sara@example.com', device_key='')
        with mock.patch.object(notify.bark, 'send') as send:
            watcher.check('lab')
            self.add(Run(run_id='r2', thread_id='t', status='completed', requested_at=ago(900), completed_at=ago(1)))
            watcher.check('lab')
        send.assert_not_called()  # no phone linked: nothing sent

    def add(self, *rows: object) -> None:
        with Session(self.engine) as s:
            s.add_all(rows)
            s.commit()

    def test_finished_chats_and_new_requests_ping_once(self) -> None:
        ago = fixtures._iso
        question = {'requestId': 'q1', 'questions': [{'question': 'Which region?', 'options': [{'label': 'eu'}]}]}
        watcher = notify.Watcher(lambda: ['lab'], lambda p: 'sara@example.com')
        with mock.patch.object(notify.bark, 'send') as send:
            watcher.check('lab')  # starts from now: no backlog
            self.add(
                Project(project_id='p', title='web'),
                *(
                    Thread(thread_id=tid, project_id='p', title=tid, payload={'creationSource': source})
                    for tid, source in (('asks', 'user'), ('done', 'user'), ('worker', 'mcp'))
                ),
                Run(run_id='r1', thread_id='asks', status='completed', requested_at=ago(120), completed_at=ago(5)),
                Run(run_id='r2', thread_id='done', status='completed', requested_at=ago(1200), completed_at=ago(600)),
                Run(run_id='r3', thread_id='worker', status='completed', requested_at=ago(1100), completed_at=ago(700)),
                Message(
                    message_id='m1',
                    thread_id='asks',
                    run_id='r1',
                    role='assistant',
                    created_at=ago(5),
                    payload={'text': 'Ship it?'},
                ),
                Message(
                    message_id='m2',
                    thread_id='done',
                    run_id='r2',
                    role='assistant',
                    created_at=ago(600),
                    payload={'text': 'Done.'},
                ),
                Request(
                    runtime_request_id='q1',
                    thread_id='asks',
                    kind='user_input',
                    status='pending',
                    created_at=ago(1),
                    payload={},
                ),
                TurnItem(turn_item_id='i1', thread_id='asks', ordinal=1, type='user_input_request', payload=question),
            )
            watcher.check('lab')
            watcher.check('lab')  # nothing new since
        pings = [(c.kwargs['kind'], c.args[2]) for c in send.call_args_list]
        self.assertEqual(pings, [('reply', 'Ship it?'), ('done', 'Done.'), ('question', 'Which region?\n1️⃣ eu')])

    def test_a_usage_limit_stop_is_a_pause_not_a_failure_and_sends_nothing(self) -> None:
        ago = fixtures._iso
        pool = 'API Error: ... all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.'
        limit = {'failure': {'class': 'usage_limit', 'message': 'Claude API rate limit reached.', 'resetAt': None}}
        watcher = notify.Watcher(lambda: ['lab'], lambda p: 'sara@example.com')
        with mock.patch.object(notify.bark, 'send') as send:
            watcher.check('lab')
            self.add(
                Project(project_id='p', title='web'),
                Thread(thread_id='paused', project_id='p', title='paused', payload={'creationSource': 'user'}),
                Thread(thread_id='broke', project_id='p', title='broke', payload={'creationSource': 'user'}),
                Run(run_id='r1', thread_id='paused', status='failed', requested_at=ago(20), completed_at=ago(10)),
                Run(run_id='r2', thread_id='broke', status='failed', requested_at=ago(20), completed_at=ago(10)),
                Message(
                    message_id='m1',
                    thread_id='paused',
                    run_id='r1',
                    role='assistant',
                    created_at=ago(10),
                    payload={'text': pool},
                ),
                TurnItem(
                    turn_item_id='e1', thread_id='paused', ordinal=1, type='error', payload={'runId': 'r1', **limit}
                ),
                TurnItem(
                    turn_item_id='e2',
                    thread_id='broke',
                    ordinal=1,
                    type='error',
                    payload={'runId': 'r2', 'failure': {'class': 'provider_error', 'message': 'boom'}},
                ),
            )
            watcher.check('lab')
        self.assertEqual([c.args[1] for c in send.call_args_list], ['❌ Failed · lab'])  # only the real failure
        self.assertEqual(watcher.jobs['lab'], {})


class T3Reads(unittest.TestCase):
    """What the hub makes of every way T3 leaves a run, on agent lab's own T3 database (golden: today's answers)."""

    # chat -> (status, ended seconds ago or None) of its one run; each has a worker twin 'w-<chat>' with the same run
    RUNS: ClassVar[dict[str, tuple[str | None, int | None]]] = {
        'running': ('running', None),
        'queued': ('queued', None),
        'waiting': ('waiting', None),
        'cancelled-open': ('cancelled', None),
        'interrupted-open': ('interrupted', None),
        'odd-open': ('some_new_status', None),
        'null-open': (None, None),
        'completed': ('completed', 600),
        'completed-old': ('completed', 8 * 3600),
        'failed': ('failed', 600),
        'running-ended': ('running', 600),
    }
    OPEN: ClassVar[set[str]] = {
        'running',
        'queued',
        'waiting',
        'cancelled-open',
        'interrupted-open',
        'odd-open',
        'null-open',
    }

    def setUp(self) -> None:
        self.path = f'{notify.t3.userdata("lab")}/statev2.sqlite'
        self.engine = create_engine(f'sqlite:///{self.path}')
        T3Base.metadata.create_all(self.engine)
        ago = fixtures._iso
        rows: list[object] = [Project(project_id='p', title='web')]
        for n, (chat, (status, ended)) in enumerate(self.RUNS.items()):
            for tid, source in ((chat, 'user'), (f'w-{chat}', 'mcp')):
                rows += [
                    Thread(thread_id=tid, project_id='p', title=tid, payload={'creationSource': source}),
                    Run(
                        run_id=f'r-{tid}',
                        thread_id=tid,
                        status=status,
                        requested_at=ago(9 * 3600 - n),
                        completed_at=None if ended is None else ago(ended),
                    ),
                ]
        subagent = {'creationSource': 'mcp', 'lineage': {'relationshipToParent': 'subagent', 'parentThreadId': 'x'}}
        rows += [
            Thread(thread_id='sub', project_id='p', title='sub', payload=subagent),
            Run(run_id='r-sub', thread_id='sub', status='running', requested_at=ago(100)),
            Thread(
                thread_id='gone', project_id='p', title='gone', deleted_at=ago(50), payload={'creationSource': 'user'}
            ),
            Run(run_id='r-gone', thread_id='gone', status='running', requested_at=ago(100)),
            Request(runtime_request_id='q1', thread_id='running', kind='user_input', status='pending', payload={}),
            Request(
                runtime_request_id='q2',
                thread_id='queued',
                kind='user_input',
                status='pending',
                payload={'responseCapability': {'type': 'message'}},  # T3 doesn't wait on it; counted all the same
            ),
            Request(runtime_request_id='q3', thread_id='waiting', kind='user_input', status='answered', payload={}),
            Request(runtime_request_id='q4', thread_id='gone', kind='user_input', status='pending', payload={}),
        ]
        with Session(self.engine) as s:
            s.add_all(rows)
            s.commit()

    def tearDown(self) -> None:
        self.engine.dispose()
        os.remove(self.path)

    def test_golden_t3_times_read_as_epoch_seconds(self) -> None:
        read = epoch
        self.assertEqual(read('2026-11-15T22:54:00Z'), 1794783240.0)
        self.assertEqual(read('2026-11-04T11:48:15.816Z'), 1793792895.816)
        self.assertEqual(read('2026-11-04T11:48:15.816+00:00'), 1793792895.816)
        self.assertEqual((read(''), read(None)), (0, 0))

    def test_golden_live_counts(self) -> None:
        counts = notify.live('lab', time.time())
        self.assertEqual(counts, {'running': 3, 'background': 3, 'waiting': 2, 'done': 2, 'failed': 2})

    def test_golden_running_chats_and_worker_runs(self) -> None:
        chats = {*self.RUNS, *(f'w-{c}' for c in self.RUNS), 'sub', 'gone'}
        asked = {fixtures._iso(9 * 3600 - n): chat for n, chat in enumerate(self.RUNS)}
        with Session(notify.t3.engine('lab')) as s:
            running = notify.t3.running_chats(s, chats)
            runs = notify.t3.worker_runs(s, {'p'}, fixtures._iso(10 * 3600))
        self.assertEqual(running, {*self.OPEN, *(f'w-{c}' for c in self.OPEN), 'sub', 'gone'})
        going = {asked[r.requested_at]: r.going for r in runs if r.requested_at in asked}
        self.assertEqual(going, {c: c in self.OPEN - {'cancelled-open', 'null-open'} for c in self.RUNS})
        self.assertEqual(len(runs), len(self.RUNS) + 1)  # the workers' runs and the subagent's, not the owner's


class Routes(unittest.TestCase):
    def test_unknown_agent_or_companion_is_404(self) -> None:
        for path in ('/api/agents/nobody', '/api/agents/nobody/accounts', '/api/companions/nobody'):
            with self.subTest(path), self.assertRaises(routes.NotFoundError):
                routes.resolve(routes.GET, path)

    def test_accounts_page_from_the_agent(self) -> None:
        handler, groups = routes.resolve(routes.GET, '/api/agents/admin/accounts')
        page = handler(groups, {}, '')
        self.assertEqual(page['agent'], 'admin')
        self.assertTrue(page['browserUrl'].startswith('https://agents.example.com/_agentlab/view/admin'))

    def test_an_agents_scheduled_nudges_and_nudge_now(self) -> None:
        handler, groups = routes.resolve(routes.GET, '/api/agents/admin/nudges')
        nudges = {n['run']: n for n in handler(groups, {}, '')['nudges']}
        self.assertEqual({r: n['state'] for r, n in nudges.items()}, {'r1': 'scheduled', 'r2': 'sent'})
        self.assertIn('link', nudges['r1'])
        post, groups = routes.resolve(routes.POST, '/api/agents/admin/nudges/now')
        self.assertEqual(post(groups, {'run': 'r1', 'other': 'x'}, ''), 'Said continue.')
        with self.assertRaises(ValueError):
            post(groups, {'run': 'r1'}, '')  # already sent

    def test_deploy_is_a_watcher_request(self) -> None:
        self.assertIn('Deploying', actions.config_deploy({'id': 'agentlab-agent-sara'}))
        self.assertTrue(os.path.exists(f'{ROOT}/watch/requests/deploy~agentlab-agent-sara'))
        with self.assertRaises(ValueError):
            actions.config_deploy({'id': '../etc'})

    def test_companion_remove_is_a_watcher_request(self) -> None:
        actions.companion('scout', 'remove', {})
        self.assertTrue(os.path.exists(f'{ROOT}/watch/requests/remove~companion~scout'))

    def test_a_channel_search_that_misses_asks_the_companion_to_reread_its_channels(self) -> None:
        self.assertIn('Refreshing', actions.companion('scout', 'channels', {}))
        folder = os.path.join(store.companions._folder('scout'), 'asks')
        kinds = []
        for f in os.listdir(folder):
            with open(os.path.join(folder, f)) as fh:
                kinds.append(json.load(fh)['type'])
        self.assertIn('channels', kinds)

    def test_send_me_a_test_asks_the_companion_on_one_of_its_apps(self) -> None:
        self.assertIn('test message on Slack', actions.companion('scout', 'test', {'app': 'slack'}))
        folder = os.path.join(store.companions._folder('scout'), 'asks')
        asked = [json.loads(Path(folder, f).read_text()) for f in os.listdir(folder)]
        self.assertIn(('test', 'slack'), [(a.get('type'), a.get('app')) for a in asked])
        with self.assertRaises(ValueError):
            actions.companion('scout', 'test', {'app': 'telegram'})  # not on it

    def test_linking_whatsapp_is_the_owners_alone_and_the_card_shows_only_whats_still_good(self) -> None:
        folder = store.companions._folder('scout')
        card = Path(folder, 'whatsapp-link.json')
        self.addCleanup(card.unlink, missing_ok=True)
        with self.assertRaisesRegex(ValueError, 'not on WhatsApp'):
            actions.companion('scout', 'whatsapp-link', {})
        with mock.patch.object(cluster, 'apps', lambda name: ['slack', 'whatsapp']):
            self.assertIn('QR code', actions.companion('scout', 'whatsapp-link', {}))
            self.assertIn('code', actions.companion('scout', 'whatsapp-link', {'phone': '+49 (170) 123-4567'}))
            with self.assertRaisesRegex(ValueError, 'country code'):
                actions.companion('scout', 'whatsapp-link', {'phone': '12'})
            asked = [json.loads(Path(folder, 'asks', f).read_text()) for f in os.listdir(Path(folder, 'asks'))]
            links = [a.get('phone') for a in asked if a.get('type') == 'whatsapp_link']
            self.assertEqual(sorted(links), ['', '491701234567'])
            handler, groups = routes.resolve(routes.GET, '/api/companions/scout/whatsapp')
            self.assertEqual(handler(groups, {}, ''), {'link': None})
            card.write_text(json.dumps({'state': 'qr', 'qr': 'data:image/png;base64,AA', 'expires': time.time() + 30}))
            self.assertEqual(handler(groups, {}, '')['link']['state'], 'qr')
            card.write_text(json.dumps({'state': 'qr', 'qr': 'data:image/png;base64,AA', 'expires': time.time() - 1}))
            self.assertEqual(handler(groups, {}, ''), {'link': None})  # expired: the card offers the buttons again
            card.write_text(json.dumps({'state': 'failed', 'error': 'no websocket', 'at': time.time()}))
            self.assertEqual(handler(groups, {}, '')['link']['error'], 'no websocket')
            scope.use(scope.Viewer('boss@example.com', True, frozenset()))  # an admin sees it, but isn't its owner
            try:
                with self.assertRaises(routes.ForbiddenError):
                    handler(groups, {}, '')
                with self.assertRaisesRegex(ValueError, 'Only the person'):
                    actions.companion('scout', 'whatsapp-link', {})
            finally:
                scope.use(scope.ADMIN)

    def test_companion_restart_finds_its_container(self) -> None:
        actions.companion('scout', 'restart', {})
        self.assertTrue(os.path.exists(f'{ROOT}/watch/requests/restart~companion-scout'))

    def test_manage_queues_checked_jobs_for_the_watcher(self) -> None:
        queue = f'{ROOT}/watch/jobs/queue'
        self.assertIn('Adding lina', actions.manage('add', {'id': 'lina', 'email': 'Lina@Example.com', 'memory': '8g'}))
        jobs = [json.loads(Path(queue, n).read_text()) for n in os.listdir(queue)]
        # ids sort by second, then at random: another test's job may share the second
        [job] = [j for j in jobs if j['args'].get('id') == 'lina']
        self.assertEqual(job['op'], 'agent.add')
        self.assertEqual(job['args'], {'id': 'lina', 'email': 'lina@example.com', 'memory': '8g'})
        self.assertEqual(store.jobs.recent()[0]['state'], 'queued')
        for what, body in (
            ('add', {'id': 'sara', 'email': 'x@example.com'}),  # taken
            ('add', {'id': 'Bad Name', 'email': 'x@example.com'}),
            ('add', {'id': 'gate', 'email': 'x@example.com'}),  # the cluster's own service
            ('add', {'id': 'ok', 'email': 'nope'}),
            ('resize', {'id': 'sara', 'memory': 'lots'}),
            ('resize', {'id': 'nobody', 'memory': '8g'}),
            ('remove', {'id': 'sara', 'deleteData': True, 'confirm': 'wrong'}),
            ('remove', {'id': 'admin'}),  # has a companion
        ):
            with self.subTest(what=what, body=body), self.assertRaises(ValueError):
                actions.manage(what, body)
        actions.manage('remove', {'id': 'lab', 'deleteData': True, 'confirm': 'lab'})
        self.assertIn('Resizing disks', actions.disk_sizes({'personSize': 'auto', 'hostReserve': '64g'}))
        with self.assertRaises(ValueError):
            actions.disk_sizes({'personSize': 'huge'})

    def test_a_published_setup_adds_agents_for_its_one_person(self) -> None:
        published = {
            **cluster.load(),
            'agents': [{**a, 'owner': 'admin@example.com', 'publish': {'t3': 7101}} for a in cluster.load()['agents']],
        }
        with mock.patch.object(cluster, 'load', return_value=published):
            self.assertEqual(screens.access_setup(published)['fixedOwner'], 'admin@example.com')
            with self.assertRaises(ValueError):
                actions.manage('add', {'id': 'other', 'email': 'someone@example.com'})
            actions.manage('add', {'id': 'research'})
        queue = f'{ROOT}/watch/jobs/queue'
        newest = max(sorted(os.listdir(queue)), key=lambda n: Path(queue, n).stat().st_mtime)
        self.assertEqual(json.loads(Path(queue, newest).read_text())['args']['email'], 'admin@example.com')
        self.assertEqual(screens.access_setup(cluster.load())['fixedOwner'], '')

    def test_manage_is_admin_only(self) -> None:
        scope.use(scope.Viewer('sara@example.com', False, frozenset({'sara', 'lab'})))
        try:
            with self.assertRaises(routes.ForbiddenError):
                routes.resolve(routes.GET, '/api/manage')
            with self.assertRaises(routes.ForbiddenError):
                routes.resolve(routes.POST, '/api/manage/add')
        finally:
            scope.use(scope.ADMIN)

    def test_stacks_are_read_only(self) -> None:
        self.assertEqual(store.stacks.stacks()[0]['id'], 'agentlab-agent-admin')
        with self.assertRaises(ValueError):
            store.stacks.read('../../cluster.json')


class Files(unittest.TestCase):
    """What the hub writes keeps its bytes, names and modes."""

    def test_a_new_companion_secret_is_private_and_an_existing_one_keeps_its_file(self) -> None:
        sec = store.secrets
        name = 'companions/scout/user-token.txt'
        path = sec._path(name)
        self.addCleanup(os.remove, path)
        sec.save(name, 'xoxp-1', create=True)
        st = os.stat(path)
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o600)
        if os.geteuid() == 0:
            self.assertEqual(st.st_uid, 1000)  # the companion's user reads it
        os.chmod(path, 0o640)
        sec.save(name, 'xoxp-2')
        again = os.stat(path)
        self.assertEqual((again.st_ino, stat.S_IMODE(again.st_mode)), (st.st_ino, 0o640))
        self.assertEqual(sec.value(name), 'xoxp-2')
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(sec.SECRETS, '.versions')).st_mode) & 0o077, 0)

    def test_settings_display_and_push_log_keep_their_bytes(self) -> None:
        person = 'bytes@example.com'
        saved = notify.update(person, muted=True)
        with open(notify.settings.path(person)) as f:
            self.assertEqual(f.read(), json.dumps(saved, indent=1))
        display.save({'presenting': True, 'items': {'page.secrets': 'hide'}})
        with open(display.FILE) as f:
            self.assertEqual(f.read(), json.dumps({'presenting': True, 'items': {'page.secrets': 'hide'}}, indent=1))
        self.addCleanup(display.save, {'presenting': False, 'items': {}})
        with (
            mock.patch.object(notify.bark, 'BARK', 'http://bark:8080'),
            mock.patch.object(notify.bark, 'post', return_value=(True, '')),
        ):
            notify.bark.send(person, 'Title', 'Body', s={**saved, 'device_key': 'k'})
        with open(notify.settings.path(person, 'log.json')) as f:
            self.assertEqual(f.read(), json.dumps(notify.bark.history(person)))
        self.assertEqual([n for n in os.listdir(notify.settings.FOLDER) if n.endswith('.tmp')], [])

    def test_a_queued_job_is_one_whole_file(self) -> None:
        job_id = store.jobs.submit('agent.set', {'id': 'sara', 'memory': '8g'}, 'admin@example.com')
        self.addCleanup(os.remove, store.jobs._dir('queue', f'{job_id}.json'))
        names = os.listdir(store.jobs._dir('queue'))
        self.assertIn(f'{job_id}.json', names)
        self.assertEqual([n for n in names if not n.endswith('.json')], [])
        with open(store.jobs._dir('queue', f'{job_id}.json')) as f:
            job = json.load(f)
        self.assertEqual(set(job), {'id', 'op', 'args', 'by', 'queued'})
        self.assertEqual((job['id'], job['op'], job['by']), (job_id, 'agent.set', 'admin@example.com'))


GOLDEN = Path(HERE, 'golden_screens.json')
ISO = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?')
# fields added after the golden was taken, by where they sit: each pull's outcome, each case's open and needsYou, the
# disk conversions (anywhere)
ADDED = {'outcome': '.pulls.items', 'open': '.cases', 'needsYou': '.cases', 'converts': '', 'convert': ''}


def _relative(value: Any, at: str = '') -> Any:
    """A screen's JSON with times as offsets from the fixtures' NOW (stable run to run) and the added fields out."""
    if isinstance(value, dict):
        return {k: _relative(v, f'{at}.{k}') for k, v in value.items() if not (k in ADDED and at.endswith(ADDED[k]))}
    if isinstance(value, list):
        return [_relative(v, at) for v in value]
    if isinstance(value, str) and ISO.fullmatch(value):
        value = datetime.fromisoformat(value).timestamp()
    if isinstance(value, (int, float)) and not isinstance(value, bool) and abs(value - fixtures.NOW) < 2e6:
        whole = value == int(value)  # read from a time with whole seconds
        return f'NOW{value - int(fixtures.NOW) if whole else round(value - fixtures.NOW):+.0f}'
    return value


def _screens() -> dict[str, Any]:
    """Every list screen and the companion pages, for each kind of viewer."""
    out: dict[str, Any] = {}
    for who in ('', 'admin@example.com', 'sara@example.com'):
        scope.use(scope.of(who) if who else scope.ADMIN)
        try:
            views: dict[str, Any] = {
                'nav': screens.nav,
                'overview': screens.overview,
                'agents': lambda: screens.agents(''),
                **{f'agent.{a}': (lambda a=a: screens.agent('', a)) for a in fixtures.AGENTS},
            }
            for c in (fixtures.COMPANION, fixtures.OTHER):
                if scope.current().sees_companion(c):
                    views[f'companion.{c}'] = lambda c=c: screens.companion(c)
                    for show in ('you', 'open', 'all'):
                        views[f'cases.{c}.{show}'] = lambda c=c, show=show: screens.companion_cases(c, show, 25)
            out[who or 'local'] = {k: _relative(json.loads(json.dumps(f(), default=str))) for k, f in views.items()}
        finally:
            scope.use(scope.ADMIN)
    return out


def _differences(now: Any, was: Any, at: str = '') -> Iterator[str]:
    """Where two JSON values differ: '<path>: <now> != <was>'."""
    if isinstance(now, dict) and isinstance(was, dict):
        for k in sorted(set(now) | set(was)):
            yield from _differences(now.get(k, '<missing>'), was.get(k, '<missing>'), f'{at}.{k}')
    elif isinstance(now, list) and isinstance(was, list) and len(now) == len(was):
        for i, (a, b) in enumerate(zip(now, was, strict=True)):
            yield from _differences(a, b, f'{at}[{i}]')
    elif now != was:
        yield f'{at}: {str(now)[:120]} != {str(was)[:120]}'


PRISTINE: dict[str, Any] = {}


def setUpModule() -> None:
    PRISTINE.update(_screens())  # before any test changes the example data


class HubReads(unittest.TestCase):
    """What the hub derives and how it reads companions: pinned so the read path can change under it."""

    def test_screens_are_unchanged(self) -> None:
        if os.environ.get('HUB_GOLDEN_WRITE'):
            Path(os.environ['HUB_GOLDEN_WRITE']).write_text(json.dumps(PRISTINE, indent=1, sort_keys=True) + '\n')
        golden = json.loads(GOLDEN.read_text(encoding='utf-8'))
        self.assertEqual(list(_differences(PRISTINE, golden)), [])

    def test_a_pulls_outcome(self) -> None:
        def pull(review: dict[str, Any] | None, draft: bool = False) -> dict[str, Any]:
            return {'draft': draft, 'review': review}

        def done(**counts: int) -> dict[str, Any]:
            return {'status': 'done', 'counts': counts or None}

        for p, want in (
            (pull(None), 'unreviewed'),
            (pull(None, draft=True), 'draft'),
            (pull({'status': 'queued'}), 'reviewing'),
            (pull({'status': 'working'}), 'reviewing'),
            (pull({'status': 'waiting'}), 'reviewing'),
            (pull({'status': 'paused'}), 'reviewing'),  # a usage limit: T3 resumes it
            (pull({'status': 'failed'}), 'failed'),
            (pull({'status': 'stopped'}), 'failed'),
            (pull(done()), 'clean'),
            (pull(done(findings=0, blocking=0, open=0, open_blocking=0)), 'clean'),
            (pull(done(findings=2)), 'findings'),
            (pull(done(open=1)), 'findings'),
            (pull(done(findings=2, blocking=1)), 'blocking'),
            (pull(done(open=1, open_blocking=1)), 'blocking'),
            (pull(done(), draft=True), 'clean'),  # reviewed: a draft's review still counts
        ):
            with self.subTest(p=p):
                self.assertEqual(screens.outcome(p), want)

    def _db(self, name: str, rows: list[object]) -> str:
        """A companion database of `rows` in its own folder (removed after the test)."""
        folder = f'{ROOT}/companions/{name}'
        os.makedirs(folder, exist_ok=True)
        engine = create_engine(f'sqlite:///{folder}/companion.db')
        tables.Base.metadata.create_all(engine)
        with Session(engine) as s:
            s.add_all(rows)
            s.commit()
        engine.dispose()
        self.addCleanup(lambda: Path(folder, 'companion.db').unlink())
        return folder

    def _card(self, id_: str, at: float, **over: str) -> tables.TaskCard:
        card = {'title': id_, 'kind': 'task', 'status': 'done', 'party': 'colleague', 'phase': 'answered'}
        return tables.TaskCard(id=id_, started=fixtures.iso(at), updated=at, **(card | over))

    def test_cases_needing_you_and_open(self) -> None:
        now = fixtures.NOW
        item = tables.Item(id='item#1', task='item', seq=1, kind='approval', state='awaiting_owner', at=now, data={})
        self._db(
            'casework',
            [
                self._card('ask', now - 10, phase='waiting_answer'),  # asked you a question
                self._card('item', now - 20),  # answered, but an item waits on you
                self._card('work', now - 30, phase='working'),
                self._card('fill', now - 40, party='errand', copied='2/5'),  # its DM copy still filling
                self._card('clear', now - 50, clearing='10/40'),  # an old copy being deleted
                self._card('copied', now - 60, copied='5/5'),
                self._card('done', now - 70),
                self._card('mine', now - 5, party='owner', phase='working'),  # not a case: your own task
                item,
            ],
        )
        page = store.companions.cases('casework', 'all', 25)
        self.assertEqual(page['counts'], {'you': 2, 'open': 5, 'all': 7})
        shown = {f: [t['id'] for t in store.companions.cases('casework', f, 25)['cases']] for f in ('you', 'open')}
        self.assertEqual(shown, {'you': ['ask', 'item'], 'open': ['ask', 'item', 'work', 'fill', 'clear']})
        self.assertEqual([t['id'] for t in page['cases']], ['ask', 'item', 'work', 'fill', 'clear', 'copied', 'done'])
        self.assertEqual(store.companions.cases('casework', 'all', 0)['cases'], [])
        # each case says which filters have it, as the page marks it
        rows = {c['id']: (c['open'], c['needsYou']) for c in screens.companion_cases('casework', 'all', 25)['cases']}
        self.assertEqual({i for i, (o, _) in rows.items() if o}, set(shown['open']))
        self.assertEqual({i for i, (_, y) in rows.items() if y}, set(shown['you']))

    def test_a_case_beyond_the_newest_cards_can_be_copied_again(self) -> None:
        now = fixtures.NOW
        line = tables.ThreadLine(id='old|1.1', task='old', at=now - 5000, data={'ts': '1.1', 'text': 'hi'})
        newer = [self._card(f'n{i}', now - i) for i in range(store.companions.TASKS_SHOWN)]
        folder = self._db('window', [self._card('old', now - 4000), line, *newer])
        store.companions.remirror('window', 'old')  # the Cases tab pages past the companion page's newest cards
        self.assertEqual(self._asks(folder), [{'type': 'remirror', 'task': 'old'}])

    def test_a_long_thread_shows_its_newest_lines_oldest_first(self) -> None:
        now, shown = fixtures.NOW, store.companions.LINES_SHOWN
        lines = [
            tables.ThreadLine(id=f'long|{i}', task='long', at=now - 1000 + i, data={'ts': str(i)})
            for i in range(shown + 5)
        ]
        self._db('threads', [self._card('long', now), *lines])
        (case,) = store.companions.cases('threads', 'all', 25)['cases']
        self.assertEqual([line['ts'] for line in case['conversation']], [str(i) for i in range(5, shown + 5)])

    def test_list_screens_read_each_companion_once(self) -> None:
        reading = store.companions._reading
        with mock.patch.object(store.companions, '_reading', side_effect=reading) as opened:
            for name, render in {
                'nav': screens.nav,
                'overview': screens.overview,
                'agents': lambda: screens.agents(''),
                'agent': lambda: screens.agent('', 'admin'),
            }.items():
                with self.subTest(name):
                    opened.reset_mock()
                    render()
                    read = [c.args[0] for c in opened.call_args_list]
                    self.assertEqual(sorted(read), sorted(set(read)))
                    self.assertIn(fixtures.COMPANION, read)
        as_person('sara@example.com')
        self.addCleanup(scope.use, scope.ADMIN)
        with mock.patch.object(store.companions, '_reading', side_effect=reading) as opened:
            screens.nav()
        self.assertEqual([c.args[0] for c in opened.call_args_list], [fixtures.OTHER])  # never someone else's

    def test_a_companion_named_like_a_part_of_the_page_breaks_nothing(self) -> None:
        named = {**cluster.companions(), 'ask': 'admin'}
        with mock.patch.object(cluster, 'companions', return_value=named):
            as_person('sara@example.com')
            self.addCleanup(scope.use, scope.ADMIN)
            handler, _ = routes.resolve(routes.POST, f'/api/companions/{fixtures.OTHER}/ask')  # her ask box works
            self.assertIs(handler, routes._companion)
            for table, path in ((routes.GET, '/api/companions/ask'), (routes.POST, '/api/companions/ask/restart')):
                with self.subTest(path), self.assertRaises(routes.ForbiddenError):
                    routes.resolve(table, path)  # and admin's companion "ask" stays admin's
            self.assertNotIn('ask', json.dumps(screens.nav()['agents']))

    def test_every_route_but_the_shell_needs_a_display_key(self) -> None:
        open_routes = {p for table in (routes.GET, routes.POST) for p, keys, _ in table if not keys}
        # search is the shell's too: it reads only what each companion's own scope shows
        self.assertEqual(open_routes, {r'/api/nav', r'/api/overview', r'/api/now', r'/api/search'})

    def test_only_scope_routes_and_display_decide_what_is_shown(self) -> None:
        allowed = {'scope.py', 'routes.py', 'display.py'}
        for path in sorted(Path(HERE).parent.rglob('*.py')):
            rel = path.relative_to(Path(HERE).parent)
            if rel.parts[0] in ('tests', 'web') or rel.name in allowed:
                continue
            with self.subTest(str(rel)):
                self.assertNotRegex(path.read_text(encoding='utf-8'), r'display\.visible\(|\.sees\(')

    def _asks(self, folder: str) -> list[dict[str, Any]]:
        asks = Path(folder, 'asks')
        out = [json.loads(f.read_text()) for f in sorted(asks.iterdir())] if asks.is_dir() else []
        for f in asks.iterdir() if asks.is_dir() else ():
            f.unlink()
        return [{k: v for k, v in a.items() if k != 'at'} for a in out]

    def test_review_poll_and_copy_again_check_what_they_ask_for(self) -> None:
        folder = store.companions._folder(fixtures.COMPANION)
        self._asks(folder)
        c = fixtures.COMPANION
        with self.assertRaisesRegex(ValueError, 'not in the list any more'):
            store.companions.review(c, 'example/app#99')
        self.assertEqual(store.companions.review(c, 'example/app#13')['number'], 13)
        with self.assertRaisesRegex(ValueError, 'not open'):
            store.companions.poll_change(c, 'p9', {'close': True})
        with self.assertRaisesRegex(ValueError, 'Nothing to change'):
            store.companions.poll_change(c, 'p1', {})
        with self.assertRaisesRegex(ValueError, 'in the future'):
            store.companions.poll_change(c, 'p1', {'closes': time.time() - 60})
        store.companions.poll_change(c, 'p1', {'multiple': 1, 'close': True})
        with self.assertRaisesRegex(ValueError, 'no copy to make again'):
            store.companions.remirror(c, 't2')  # a case without a saved thread
        with self.assertRaisesRegex(ValueError, 'no copy to make again'):
            store.companions.remirror(c, 'nope')
        store.companions.remirror(c, 't1')
        self.assertEqual(
            self._asks(folder),
            [
                {'type': 'review', 'repo': 'example/app', 'number': 13},
                {'type': 'poll', 'poll': 'p1', 'multiple': True, 'close': True},
                {'type': 'remirror', 'task': 't1'},
            ],
        )


if __name__ == '__main__':
    unittest.main()
