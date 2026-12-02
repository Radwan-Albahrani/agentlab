import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from agentlab import config, health, hostagent, render, util
from test_cli import BASE, problems, resolve

ONE = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"').replace(
    'mode = "cloudflare-access"', 'mode = "tailscale"'
)


def on(text=ONE, **sections):
    return resolve(text, host_agent__enabled=True, host_agent__port=7181, **sections)


class Config(unittest.TestCase):
    def test_off_by_default_and_never_in_cluster_json(self):
        cfg = resolve(ONE)
        self.assertFalse(cfg['host_agent']['enabled'])
        self.assertNotIn('host_agent', json.loads(config.to_json(cfg)))

    def test_on_lives_in_its_own_folder_and_is_the_first_admins_in_the_hub(self):
        cfg = on(cluster__publish_address='100.64.0.5')
        ha = cfg['host_agent']
        self.assertEqual(
            (ha['home'], ha['workspace']), ('/srv/agentlab/hostagent/home', '/srv/agentlab/hostagent/workspace')
        )
        self.assertEqual(ha['address'], '100.64.0.5')  # the published ports' address unless it has its own
        hub_view = json.loads(config.to_json(cfg))['host_agent']
        self.assertEqual(
            hub_view,
            {
                'id': 'host',
                'owner': 'boss@example.com',
                'upstream': 'http://10.207.0.1',
                'publish': {'t3': 7181},
                'host': True,
            },
        )
        self.assertEqual(config.HOST_AGENT_ADDRESS, config.gateway(render.EDGE_SUBNET))

    def test_problems(self):
        self.assertIn(
            'needs auth.mode "tailscale" or "none"', problems(BASE, host_agent__enabled=True, host_agent__port=7181)
        )
        self.assertIn('[host_agent] port', problems(ONE, host_agent__enabled=True))
        taken = ONE + '\n[hub]\npublish = 7181\n'
        self.assertIn('already a published port', problems(taken, host_agent__enabled=True, host_agent__port=7181))
        self.assertIn(
            'must be an IP address',
            problems(ONE, host_agent__enabled=True, host_agent__port=7181, host_agent__address='pc'),
        )
        self.assertIn('enabled must be true or false', problems(ONE, host_agent__enabled='yes'))
        self.assertIn(
            "named 'host'",
            problems(ONE.replace('id = "omar"', 'id = "host"'), host_agent__enabled=True, host_agent__port=7181),
        )
        self.assertIn("unknown key 'pool'", problems(ONE, host_agent__pool='sara'))


class Rendering(unittest.TestCase):
    def test_firewall_keeps_containers_off_its_ports(self):
        self.assertNotIn('host agent', render.firewall(resolve(ONE)))
        rules = render.firewall(on())
        self.assertIn('ip daddr 10.207.0.1 tcp dport 8790 iifname != "al-edge" counter drop', rules)
        for bridges in ('docker0', 'br-*', 'al-*'):
            self.assertIn(f'iifname "{bridges}" tcp dport 7181 counter drop', rules)
        anywhere = render.firewall(on(cluster__publish_address='0.0.0.0'))
        self.assertIn('fib daddr type local tcp dport 7181 counter drop', anywhere)  # routed out and back in
        self.assertIn('ip daddr 100.64.0.5 tcp dport 7181', render.firewall(on(cluster__publish_address='100.64.0.5')))

    def test_it_runs_the_image_processes_from_its_own_folders_only(self):
        cfg = on(cluster__publish_address='100.64.0.5')
        conf = hostagent.supervisord(cfg)
        self.assertIn('command=/srv/agentlab/hostagent/home/.local/bin/t3 serve --host 100.64.0.5 --port 7181', conf)
        self.assertIn(f'command=/usr/bin/python3 {hostagent.ACCOUNTS_APP}', conf)
        self.assertIn('command=/srv/agentlab/hostagent/bin/agent-teamclaude server --headless', conf)
        self.assertIn('ACCOUNTS_BIND="10.207.0.1"', conf)
        self.assertIn('AGENT_WORKSPACE="/srv/agentlab/hostagent/workspace"', conf)
        self.assertIn('AGENTLAB_PUBLISHED="t3=7181"', conf)
        # nothing from a path a container can write: agents' folders are under <data>/agents
        for text in (conf, hostagent.unit(cfg), hostagent.path(cfg)):
            self.assertNotIn('/srv/agentlab/agents', text)
        self.assertIn(
            'ExecStart=/usr/bin/supervisord -n -c /srv/agentlab/hostagent/supervisord.conf', hostagent.unit(cfg)
        )


class Apply(unittest.TestCase):
    def plan(self, cfg, unit_path, active=False):
        util.OUT.changes.clear()
        with (
            mock.patch.object(hostagent, 'UNIT_PATH', unit_path),
            mock.patch.object(hostagent, '_active', return_value=active),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            hostagent.ensure(cfg, util.Plan(True))
        return [c['change'] for c in util.OUT.changes]

    def test_on_installs_writes_and_starts(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = on(cluster__data=d)
            changes = self.plan(cfg, f'{d}/unit')
            self.assertIn(f'create {d}/hostagent/home', changes)
            self.assertTrue(any(c.startswith("install the host agent's claude") for c in changes))
            self.assertIn("set the host agent's Claude Code to auto mode", changes)
            self.assertIn(f'write {hostagent.UNIT}', changes)
            self.assertTrue(changes[-1].startswith('start the host agent'))

    def test_settled_does_nothing_and_off_removes_only_the_unit(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = on(cluster__data=d)
            ha = cfg['host_agent']
            for rel in [*hostagent.TOOLS.values(), '.claude/settings.json']:
                os.makedirs(os.path.dirname(f'{ha["home"]}/{rel}'), exist_ok=True)
                open(f'{ha["home"]}/{rel}', 'w').close()
            os.makedirs(ha['workspace'])
            os.makedirs(f'{d}/hostagent/run')
            os.makedirs(f'{d}/hostagent/bin')
            os.symlink(os.path.join(util.REPO, 'image', 'agent-teamclaude'), f'{d}/hostagent/bin/agent-teamclaude')
            util.write_if_changed(hostagent.supervisor_conf(cfg), hostagent.supervisord(cfg))
            util.write_if_changed(f'{d}/unit', hostagent.unit(cfg))
            self.assertEqual(self.plan(cfg, f'{d}/unit', active=True), [])
            off = resolve(ONE, cluster__data=d)
            self.assertEqual(
                self.plan(off, f'{d}/unit'), [f'turn the host agent off (its files stay in {d}/hostagent)']
            )
            self.assertEqual(self.plan(off, f'{d}/none'), [])


class Status(unittest.TestCase):
    def test_a_pool_account_counts_as_a_sign_in(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertEqual(hostagent.signed_in(home), {'claude': False, 'codex': False, 'gh': False})
            os.makedirs(f'{home}/.config')
            with open(f'{home}/.config/teamclaude.json', 'w') as f:
                json.dump({'accounts': [{'name': 'a'}, {'name': 'b', 'provider': 'codex', 'disabled': True}]}, f)
            self.assertEqual(hostagent.signed_in(home), {'claude': True, 'codex': False, 'gh': False})

    def test_doctor_only_speaks_when_it_is_on_or_left_behind(self):
        c = health.Checks()
        with mock.patch.object(hostagent, 'UNIT_PATH', '/nonexistent'):
            hostagent.checks(resolve(ONE), c)
        self.assertEqual(c.items, [])
        with (
            mock.patch.object(hostagent, '_active', return_value=True),
            mock.patch.object(hostagent, 'is_root', return_value=False),
        ):
            hostagent.checks(on(), c)
        self.assertEqual([x['id'] for x in c.items], ['host-agent', 'host-agent-home'])
        self.assertTrue(c.items[0]['ok'])
