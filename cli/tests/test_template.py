import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from agentlab import apply, template, util

GIT = shutil.which('git')
ME = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']


def sh(cwd, *args):
    return subprocess.run(['git', '-C', cwd, *ME, *args], check=True, capture_output=True, text=True).stdout.strip()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', newline='\n') as f:
        f.write(text)


def tree_bytes(folder):
    out = {}
    for root, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if d != '.git']
        for n in files:
            p = os.path.join(root, n)
            with open(p, 'rb') as f:
                out[os.path.relpath(p, folder)] = f.read()
    return out


@unittest.skipUnless(GIT, 'needs git')
class Template(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        t = self.tmp.name
        self.src = f'{t}/companion'
        write(f'{self.src}/requirements.txt', 'slack-bolt==1.29.0\nPyJWT==2.10.1\ncryptography==44.0.0\n')
        write(f'{self.src}/bot/main.py', 'print("hello")\n')
        self.cfg = {
            'data': f'{t}/data',
            'agents': [{'id': 'sara', 'path': f'{t}/agents/sara'}],
            'companions': [{'name': 'helper', 'agent': 'sara'}],
        }
        self.comp = self.cfg['companions'][0]
        self.co = f'{t}/agents/sara/workspace/companions/helper'
        os.makedirs(f'{self.cfg["data"]}/companions/helper')
        self.seed()
        for patch in (
            mock.patch.object(template, 'SOURCE', self.src),
            mock.patch.object(template, 'version', lambda: 'test'),
            mock.patch.object(template, 'START_TIMEOUT_S', 2),
            mock.patch.object(template, 'SETTLE_S', 0),
            mock.patch.object(template, 'POLL_S', 0.01),
            mock.patch.object(template, 'restart', self.fake_restart),
            mock.patch.object(template, 'ask_agent', self.fake_ask),
        ):
            self.enterContext(patch)
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.restarts, self.comes_up_as = [], 'running'
        self.asked, self.agent_running = [], True

    def fake_ask(self, _cfg, comp, files):
        if self.agent_running:
            self.asked.append((comp['name'], files))
        return self.agent_running

    def seed(self, branch=True):
        shutil.copytree(self.src, self.co)
        sh(self.co, 'init', '-q', '-b', 'main')
        sh(self.co, 'add', '-A')
        sh(self.co, 'commit', '-q', '-m', 'from agentlab seed')
        if branch:
            sh(self.co, 'branch', 'template')

    def fake_restart(self, _cfg, comp):
        self.restarts.append(sh(self.co, 'rev-parse', 'HEAD'))
        state = self.comes_up_as if len(self.restarts) == 1 else 'running'
        write(
            f'{self.tmp.name}/agents/sara/workspace/.companion/{comp["name"]}/status.json',
            json.dumps({'state': state, 'updated': time.time() + 1, 'error': 'boom' if state == 'failed' else ''}),
        )
        return True

    def agent_commits(self, path, text, message):
        write(f'{self.co}/{path}', text)
        sh(self.co, 'commit', '-q', '-am', message)

    def run_update(self):
        return template.update_all(self.cfg, util.Plan(False))['helper']

    def test_up_to_date_is_a_no_op(self):
        before = sh(self.co, 'rev-parse', 'HEAD')
        r = self.run_update()
        self.assertEqual(r['result'], 'up-to-date')
        self.assertEqual(sh(self.co, 'rev-parse', 'HEAD'), before)
        self.assertEqual(self.restarts, [])

    def test_clean_merge_keeps_the_agents_work_and_restarts(self):
        self.agent_commits('bot/main.py', 'print("hello from sara")\n', 'feat: greet')
        write(f'{self.src}/requirements.txt', 'slack-bolt==1.30.0\nPyJWT==2.15.1\ncryptography==50.0.2\n')
        r = self.run_update()
        self.assertEqual(r['result'], 'merged', r)
        self.assertIn('restarted and running', r['detail'])
        with open(f'{self.co}/bot/main.py') as f:
            self.assertEqual(f.read(), 'print("hello from sara")\n')
        with open(f'{self.co}/requirements.txt') as f:
            self.assertIn('slack-bolt==1.30.0', f.read())
        log = sh(self.co, 'log', '-1', '--format=%s%n%an%n%P')
        subject, author, parents = log.splitlines()
        self.assertTrue(subject.startswith('chore: merge agentlab template '))
        self.assertEqual(author, 'agentlab')
        self.assertEqual(len(parents.split()), 2)
        self.assertEqual(len(self.restarts), 1)
        self.assertEqual(self.run_update()['result'], 'up-to-date')

    def test_an_agent_change_identical_to_the_template_merges_cleanly(self):
        self.agent_commits('requirements.txt', 'slack-bolt==1.29.0\nPyJWT==2.15.1\ncryptography==44.0.0\n', 'fix: jwt')
        write(f'{self.src}/requirements.txt', 'slack-bolt==1.30.0\nPyJWT==2.15.1\ncryptography==50.0.2\n')
        r = self.run_update()
        self.assertEqual(r['result'], 'merged', r)
        with open(f'{self.co}/requirements.txt') as f:
            self.assertEqual(f.read(), 'slack-bolt==1.30.0\nPyJWT==2.15.1\ncryptography==50.0.2\n')

    def test_a_file_with_one_shared_and_one_own_change_still_needs_a_person(self):
        self.agent_commits('requirements.txt', 'slack-bolt==1.29.0\nPyJWT==2.15.1\ncryptography==99\n', 'fix: mine')
        write(f'{self.src}/requirements.txt', 'slack-bolt==1.30.0\nPyJWT==2.15.1\ncryptography==50.0.2\n')
        head = sh(self.co, 'rev-parse', 'HEAD')
        r = self.run_update()
        self.assertEqual(r['result'], 'conflict')
        self.assertEqual(sh(self.co, 'rev-parse', 'HEAD'), head)
        self.assertEqual(sh(self.co, 'status', '--porcelain'), '')

    def test_a_conflict_is_aborted_and_leaves_the_checkout_byte_identical(self):
        self.agent_commits('bot/main.py', 'print("mine")\n', 'feat: mine')
        write(f'{self.src}/bot/main.py', 'print("theirs")\n')
        head, files = sh(self.co, 'rev-parse', 'HEAD'), tree_bytes(self.co)
        r = self.run_update()
        self.assertEqual(r['result'], 'conflict')
        self.assertIn('bot/main.py', r['detail'])
        self.assertEqual(sh(self.co, 'rev-parse', 'HEAD'), head)
        self.assertEqual(tree_bytes(self.co), files)
        self.assertEqual(sh(self.co, 'status', '--porcelain'), '')
        self.assertEqual(self.restarts, [])
        self.assertIn('agentlab template test', sh(self.co, 'log', '-1', '--format=%s', 'template'))

    def test_a_conflict_is_handed_to_the_agent_once_per_template_version(self):
        self.agent_commits('bot/main.py', 'print("mine")\n', 'feat: mine')
        write(f'{self.src}/bot/main.py', 'print("theirs")\n')
        r = self.run_update()
        self.assertEqual(self.asked, [('helper', 'bot/main.py')])
        self.assertIn('its agent was asked to merge it (sara)', r['detail'])
        self.assertNotIn('files', r)
        self.run_update()
        self.assertEqual(len(self.asked), 1)
        write(f'{self.src}/bot/main.py', 'print("theirs, again")\n')
        self.run_update()
        self.assertEqual(len(self.asked), 2)

    def test_an_agent_that_is_down_is_asked_on_a_later_update(self):
        self.agent_commits('bot/main.py', 'print("mine")\n', 'feat: mine')
        write(f'{self.src}/bot/main.py', 'print("theirs")\n')
        self.agent_running = False
        r = self.run_update()
        self.assertNotIn('asked', r['detail'])
        self.agent_running = True
        self.run_update()
        self.assertEqual(len(self.asked), 1)

    def test_uncommitted_work_is_left_alone(self):
        write(f'{self.co}/bot/main.py', 'print("half done")\n')
        write(f'{self.src}/requirements.txt', 'slack-bolt==1.30.0\nPyJWT==2.15.1\ncryptography==50.0.2\n')
        r = self.run_update()
        self.assertEqual(r['result'], 'skipped')
        self.assertIn('uncommitted', r['detail'])
        with open(f'{self.co}/bot/main.py') as f:
            self.assertEqual(f.read(), 'print("half done")\n')
        sh(self.co, 'commit', '-q', '-am', 'feat: done')
        self.assertEqual(self.run_update()['result'], 'merged')

    def test_a_companion_that_fails_to_start_gets_exactly_that_merge_undone(self):
        self.agent_commits('bot/main.py', 'print("mine")\n', 'feat: mine')
        mine = sh(self.co, 'rev-parse', 'HEAD')
        write(f'{self.src}/requirements.txt', 'broken==0\n')
        self.comes_up_as = 'failed'
        r = self.run_update()
        self.assertEqual(r['result'], 'reverted')
        self.assertIn('boom', r['detail'])
        self.assertEqual(sh(self.co, 'rev-parse', 'HEAD'), mine)
        self.assertEqual(len(self.restarts), 2)

    def test_a_checkout_from_before_the_template_branch_gets_one_at_the_seed(self):
        shutil.rmtree(self.co)
        self.seed(branch=False)
        seed = sh(self.co, 'rev-list', '--max-parents=0', 'HEAD')
        self.agent_commits('bot/main.py', 'print("mine")\n', 'feat: mine')
        write(f'{self.src}/requirements.txt', 'slack-bolt==1.30.0\nPyJWT==2.15.1\ncryptography==44.0.0\n')
        r = self.run_update()
        self.assertEqual(r['result'], 'merged', r)
        self.assertEqual(sh(self.co, 'rev-parse', 'template^'), seed)

    def test_dry_run_reports_without_writing(self):
        write(f'{self.src}/requirements.txt', 'slack-bolt==1.30.0\n')
        refs = sh(self.co, 'for-each-ref')
        objects = sh(self.co, 'count-objects', '-v')
        plan = util.Plan(True)
        r = template.update_all(self.cfg, plan)['helper']
        self.assertEqual(r['result'], 'would-update')
        self.assertEqual(sh(self.co, 'for-each-ref'), refs)
        self.assertEqual(sh(self.co, 'count-objects', '-v'), objects)
        self.assertFalse(os.path.exists(template.state_path(self.cfg)))

    def test_results_are_recorded_for_status_and_the_hub(self):
        write(f'{self.src}/bot/main.py', 'print("theirs")\n')
        self.agent_commits('bot/main.py', 'print("mine")\n', 'feat: mine')
        self.run_update()
        with open(template.state_path(self.cfg)) as f:
            self.assertEqual(json.load(f)['helper']['result'], 'conflict')
        with open(f'{self.cfg["data"]}/companions/helper/template.json') as f:
            self.assertEqual(json.load(f)['result'], 'conflict')
        for path in (template.state_path(self.cfg), f'{self.cfg["data"]}/companions/helper/template.json'):
            with open(path) as f:
                raw = f.read()
            self.assertEqual(raw, json.dumps(json.loads(raw), indent=2))
        if os.geteuid() == 0:
            self.assertEqual(os.stat(f'{self.cfg["data"]}/companions/helper/template.json').st_uid, util.AGENT_UID)
        self.assertTrue(any(line.startswith('helper: template conflict') for line in template.summary(self.cfg)))

    def test_template_json_is_never_written_through_a_symlink(self):
        """The companion's data folder is the agent's to change: root never follows a link planted there."""
        elsewhere = f'{self.tmp.name}/elsewhere'
        shutil.move(f'{self.cfg["data"]}/companions/helper', elsewhere)
        os.symlink(elsewhere, f'{self.cfg["data"]}/companions/helper')
        self.run_update()
        self.assertFalse(os.path.exists(f'{elsewhere}/template.json'))

    def test_a_symlinked_checkout_is_refused(self):
        real = f'{self.tmp.name}/elsewhere'
        shutil.move(self.co, real)
        os.symlink(real, self.co)
        r = self.run_update()
        self.assertEqual(r['result'], 'skipped')
        self.assertIn('not a plain folder', r['detail'])


class Reachable(unittest.TestCase):
    """#43: people's folders sit under a root-only (700) data folder, so the checkout's owner can't walk to it."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.calls: list[list[str]] = []
        self.enterContext(mock.patch.object(template, 'VIEWS', f'{self.tmp.name}/views'))
        self.enterContext(mock.patch.object(template, 'is_root', return_value=True))

    def fake(self, reaches: bool):
        def run(cmd, check=True, **kw):
            self.calls.append(cmd)
            if cmd[0] == 'setpriv':
                return (0 if reaches else 1), ''
            return 0, ''

        return mock.patch.object(template, 'run', side_effect=run)

    def test_an_owner_who_can_reach_the_checkout_uses_it_as_it_is(self):
        with self.fake(reaches=True), template.reachable('/srv/x/checkout', 1000) as where:
            self.assertEqual(where, '/srv/x/checkout')
        self.assertEqual([c[0] for c in self.calls], ['setpriv'])
        with template.reachable('/srv/x/checkout', 0) as where:  # root's own checkout: nothing to do
            self.assertEqual(where, '/srv/x/checkout')

    def test_an_owner_who_cannot_gets_a_bind_mount_for_the_update_and_it_goes_after(self):
        checkout = '/srv/agentlab/people/p/a/workspace/companions/digest'
        with self.fake(reaches=False), self.assertRaises(RuntimeError), template.reachable(checkout, 1000) as where:
            self.assertTrue(where.startswith(f'{self.tmp.name}/views/checkout-'))
            self.assertEqual(oct(os.stat(where).st_mode & 0o777), '0o755')
            raise RuntimeError('the update failed')  # the view still goes
        mount, umount = self.calls[1], self.calls[2]
        self.assertEqual(mount, ['mount', '--bind', '/srv/agentlab/people/p/a/workspace/companions/digest', where])
        self.assertEqual(umount, ['umount', '--lazy', where])
        self.assertFalse(os.path.exists(where))

    def test_the_update_runs_git_in_the_view(self):
        seen = []

        @contextlib.contextmanager
        def view(path, uid):
            seen.append((path, uid))
            yield path

        cfg = {'data': self.tmp.name}
        comp = {'name': 'digest', 'display_name': 'Digest', 'agent': 'a', 'apps': ['slack']}
        co = f'{self.tmp.name}/co'
        os.makedirs(f'{co}/.git')
        with (
            mock.patch.object(template.render, 'companion_checkout', return_value=co),
            mock.patch.object(template, 'reachable', side_effect=view),
            mock.patch.object(template, '_update', return_value={'result': 'up-to-date'}) as update,
        ):
            self.assertEqual(template.update_one(cfg, comp), {'result': 'up-to-date'})
        self.assertEqual(seen, [(co, os.lstat(co).st_uid)])
        self.assertEqual(update.call_args.args[2].path, co)


if __name__ == '__main__':
    unittest.main()


class AskAgentTest(unittest.TestCase):
    def test_the_merge_chat_starts_in_the_checkout_made_a_project(self):
        calls = []
        comp = {'name': 'leafy'}
        settings = json.dumps({'defaultModelSelection': {'instanceId': 'claudeAgent', 'model': 'claude-opus-5-5'}})
        with (
            mock.patch.object(template.render, 'agent_of', return_value={'id': 'netzero'}),
            mock.patch.object(template.deploy, 'containers', return_value=['c1']),
            mock.patch.object(
                template,
                'run',
                side_effect=lambda cmd, **kw: calls.append(cmd) or (0, settings if 'cat' in cmd[-1] else '{}'),
            ),
        ):
            self.assertTrue(template.ask_agent({}, comp, 'bot/prompts.py'))
        add, _read, start = calls
        self.assertEqual(add[-5:], ['project', 'add', '--title', 'leafy companion', '/workspace/companions/leafy'])
        self.assertEqual(start[-2:], ['/workspace/companions/leafy', '-'])
        self.assertIn('thread', start)
        # the new project has no default model: the agent's own default is named, or T3 refuses the chat
        self.assertEqual(
            start[start.index('--provider') : start.index('--provider') + 4],
            ['--provider', 'claudeAgent', '--model', 'claude-opus-5-5'],
        )

    def test_without_a_t3_default_the_chat_is_tried_as_before_and_the_warning_says_what_to_set(self):
        comp = {'name': 'zaatar'}
        warned = []
        with (
            mock.patch.object(template.render, 'agent_of', return_value={'id': 'salah'}),
            mock.patch.object(template.deploy, 'containers', return_value=['c1']),
            mock.patch.object(template, 'warn', side_effect=warned.append),
            mock.patch.object(
                template,
                'run',
                side_effect=lambda cmd, **kw: (1, 'no such file') if 'cat' in cmd[-1] else (1, 'Pass modelSelection'),
            ),
        ):
            self.assertFalse(template.ask_agent({}, comp, 'bot/prompts.py'))
        self.assertIn('no default model', warned[0])


class SeedTest(unittest.TestCase):
    def test_a_seeded_checkout_gets_what_the_template_update_gets(self):
        with tempfile.TemporaryDirectory() as tmp:
            co = f'{tmp}/co'
            with (
                mock.patch.object(apply.render, 'companion_checkout', return_value=co),
                mock.patch.object(apply, 'run', return_value=(0, '')),
                mock.patch.object(apply.subprocess, 'run'),
            ):
                apply.seed_companion({}, {'name': 'helper'})
            self.assertTrue(os.path.isfile(f'{co}/requirements.txt'))
            self.assertTrue(os.path.isfile(f'{template.SOURCE}/ruff.toml'))
            self.assertFalse(os.path.exists(f'{co}/ruff.toml'))
