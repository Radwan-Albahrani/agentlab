"""scripts/archcheck.py: the real repo passes, and each kind of rule fails on a copy of it broken that way."""

import contextlib
import io
import re
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import archcheck

SKIP = shutil.ignore_patterns('.git', 'node_modules', 'web', 'tests*', '__pycache__', '.*_cache', 'docs', 'skills')


class ArchCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = tempfile.mkdtemp(prefix='archcheck-')
        shutil.copytree(archcheck.REPO, f'{cls.base}/repo', ignore=SKIP)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.base)

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='archcheck-')
        self.addCleanup(shutil.rmtree, self.tmp)
        self.repo = Path(self.tmp) / 'repo'
        shutil.copytree(f'{self.base}/repo', self.repo)

    def append(self, path, text):
        with (self.repo / path).open('a') as f:
            f.write(text)

    def fails(self, pattern):
        problems = archcheck.check(self.repo)
        self.assertTrue(any(re.search(pattern, p) for p in problems), problems)

    def test_the_real_repo_passes(self):
        self.assertEqual(archcheck.check(archcheck.REPO), [])

    def test_the_copy_passes_until_broken(self):
        self.assertEqual(archcheck.check(self.repo), [])

    def test_a_new_cycle_fails(self):
        self.append('cli/agentlab/util.py', '\n\ndef late():\n    from . import main  # noqa\n')
        self.fails(r"cli: new import cycle .*'agentlab.util'")

    def test_a_listed_cycle_that_is_gone_fails(self):
        gone = archcheck.Cycle('gate', frozenset({'gate.app', 'gate.config'}), 'test')
        with mock.patch.object(archcheck, 'RULES', (*archcheck.RULES, gone)):
            self.fails(r"gate: listed cycle \['gate.app', 'gate.config'\] no longer exists")

    def test_a_forbidden_edge_fails(self):
        self.append('companion/tables.py', '\nfrom bot import state  # noqa\n')
        self.fails(r'companion: tables imports bot.state')

    def test_an_import_inside_a_function_fails_unless_listed(self):
        self.append('hub/display.py', '\n\ndef late():\n    import cluster  # noqa\n')
        self.fails(r'hub: display imports cluster inside a function')
        gone = archcheck.Late('hub', 'display', 'scope', 'test')
        with mock.patch.object(archcheck, 'RULES', (*archcheck.RULES, gone)):
            self.fails(r'hub: late import display -> scope no longer exists')

    def test_another_modules_private_name_fails(self):
        self.append('companion/bot/text.py', '\nfrom .config import _x  # noqa\n')
        self.append('cli/agentlab/backup.py', '\n\ndef peek():\n    return config._load()\n')
        self.fails(r"companion: bot.text uses bot.config._x, another module's private name")
        self.fails(r"cli: agentlab.backup uses agentlab.config._load, another module's private name")

    def test_a_module_imported_from_outside_its_users_fails(self):
        self.append('companion/bot/polls.py', '\nfrom . import publish  # noqa\n')
        self.fails(r'companion: bot.polls imports bot.publish')

    def test_an_installed_package_in_a_stdlib_only_part_fails(self):
        self.append('host/safe.py', '\nimport requests  # noqa\n')
        self.fails(r'host: safe imports requests')

    def test_a_rule_broken_in_a_python_script_without_py_fails(self):
        self.assertIn(self.repo / 'image/agent-config', archcheck.scripts(self.repo))
        self.append('image/agent-config', "\nNEGATIVE = '-1'.lstrip('-').isdigit()\n")
        self.fails(r'image/agent-config: .*isdigit')

    def test_a_copy_without_its_own_target_fails(self):
        config = self.repo / 'hub/ruff.toml'
        config.write_text(re.sub(r'"notify/limits.py".*\n', '', config.read_text()))
        self.fails(r'hub/notify/limits.py: name it in per-file-target-version')

    def test_a_drifted_copy_fails_and_fix_restores_it(self):
        self.append('cli/agentlab/fsm.py', '\n# drift\n')
        self.fails(r'cli/agentlab/fsm.py differs from host/fsm.py')
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(archcheck.check_copies(self.repo, fix=True), [])
        self.assertEqual((self.repo / 'cli/agentlab/fsm.py').read_bytes(), (self.repo / 'host/fsm.py').read_bytes())

    def test_a_hand_rolled_atomic_write_fails(self):
        self.append('hub/display.py', "\n\ndef late(f):\n    json.dump({}, f)\n    os.replace('a', 'b')\n")
        self.fails(r'hub/display.py: json\\\.dump\\\( belongs only in')
        self.fails(r'hub/display.py: os\\\.replace\\\( belongs only in')

    def test_reading_t3s_rows_or_times_outside_t3schema_fails(self):
        self.append('hub/notify/t3.py', "\n\ndef late():\n    return Run.completed_at.is_(None), 'creationSource'\n")
        self.append('companion/bot/t3.py', '\n\ndef late(iso):\n    return datetime.fromisoformat(iso)\n')
        self.fails(r'hub/notify/t3.py: completed_at\\\.is_\\\(None\\\) belongs only in')
        self.fails(r'hub/notify/t3.py: creationSource\|relationshipToParent belongs only in')
        self.fails(r'companion/bot/t3.py: fromisoformat belongs only in')

    def test_failure_handling_outside_its_owner_fails(self):
        self.append(
            'companion/bot/polls.py',
            '\n\ndef late(ts, uid):\n    if not ts:\n        raise RuntimeError(chat.last_error())\n'
            "    if 'ratelimited' in str(ts):\n        threading.Thread(target=print(ts)).start()\n"
            '    try:\n        pass\n    except Exception:\n        _seen[uid] = False\n',
        )
        self.append('hub/routes.py', "\n\ndef late():\n    return cluster.call('a', '/api/b')\n")
        self.append('host/janitor/__main__.py', "\n\ndef late():\n    open('events.jsonl', 'a')\n")
        for rule in ('raise', 'ratelimited', 'threading', 'except', 'print'):
            with self.subTest(rule):
                self.fails(rf'companion/bot/polls.py: .*{rule}.* belongs only in')
        self.fails(r'hub/routes.py: .*cluster.* belongs only in')
        self.fails(r'host/janitor/__main__.py: .*events.* belongs only in')


if __name__ == '__main__':
    unittest.main()
