"""Host services: throttle, watcher, janitor and install-step helpers."""

import contextlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from typing import get_args, get_origin, get_type_hints, is_typeddict
from unittest import mock

HOST = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMP = tempfile.mkdtemp(prefix='agentlab-host-test-')
CLUSTER = os.path.join(TMP, 'rendered', 'cluster.json')
with open(os.path.join(os.path.dirname(HOST), 'companion', 'tests', 'settings_table.json'), encoding='utf-8') as _f:
    SETTINGS_TABLE = json.load(_f)  # settings_rule's one table: the bot and the hub run it too
os.environ['AGENTLAB_CLUSTER'] = CLUSTER
sys.path.insert(0, HOST)
os.makedirs(os.path.dirname(CLUSTER), exist_ok=True)


def tearDownModule():  # TMP must exist before the imports read AGENTLAB_CLUSTER
    shutil.rmtree(TMP, ignore_errors=True)


def write_cluster(**extra):
    cfg = {
        'data': TMP,
        'agents': [
            {'id': 'sara', 'owner': 'sara@example.com', 'path': f'{TMP}/agents/sara', 'storage_unit': ''},
            {'id': 'omar', 'owner': 'omar@example.com', 'path': f'{TMP}/agents/omar', 'storage_unit': ''},
        ],
        'companions': [
            {'name': 'helper', 'agent': 'sara'},
            {'name': 'boss-bot', 'agent': 'omar'},
        ],
        'limits': {'throttle': {'io_psi_max': 25}},
        **extra,
    }
    with open(CLUSTER, 'w') as f:
        json.dump(cfg, f)
    for a in cfg['agents']:
        os.makedirs(f'{a["path"]}/home', exist_ok=True)
    return cfg


write_cluster()

import cluster  # noqa: E402
import fsm  # noqa: E402
import janitor.__main__ as janitor  # noqa: E402
import safe  # noqa: E402
from janitor.dedupe import dedupe  # noqa: E402
from throttle import scheduler, spool  # noqa: E402
from throttle.peaks import Peaks  # noqa: E402
from throttle.settings import ADMIT_GAP_S, DEFAULT_MB, IO_PRESSURE_MAX, MEMORY_PRESSURE_MAX, PEAK_MARGIN  # noqa: E402
from throttle.spool import Job  # noqa: E402
from watch import agent_requests, inventory, jobs, page_requests, secrets, storage, store, stored  # noqa: E402

GB = 1024
POOL = (2 * GB, 15 * GB)
AGENTS = {'sara': (1 * GB, 12 * GB), 'omar': (1 * GB, 12 * GB)}
ME = os.getuid()


def job(agent, n, mb=2 * GB, *, admitted=False, known=True, signature=None, rss=0):
    return Job(
        agent,
        f'{agent}-{n}',
        signature or f'npm build {agent}-{n}',
        'npm',
        f'job {n}',
        created=n,
        seen=n,
        admitted=admitted,
        rss_mb=rss,
        estimate_mb=mb,
        known=known,
    )


def admit(jobs, pool=POOL, agents=AGENTS, memory=0, io=0, gap=ADMIT_GAP_S):
    return [j.id for j in scheduler.to_admit(jobs, pool, agents, memory, io, gap)]


class Throttle(unittest.TestCase):
    def test_oldest_job_starts_when_idle(self):
        self.assertEqual(admit([job('sara', 2), job('sara', 1)]), ['sara-1'])

    def test_one_start_at_a_time_and_spaced(self):
        running = job('omar', 0, admitted=True)
        self.assertEqual(admit([running, job('sara', 1)], gap=ADMIT_GAP_S - 1), [])
        self.assertEqual(admit([running, job('sara', 1)]), ['sara-1'])

    def test_disk_and_memory_pressure_hold_new_jobs(self):
        running = job('omar', 0, admitted=True)
        self.assertEqual(admit([running, job('sara', 1)], io=IO_PRESSURE_MAX + 1), [])
        self.assertEqual(admit([job('sara', 1)], io=IO_PRESSURE_MAX + 1), ['sara-1'])
        self.assertEqual(admit([running, job('sara', 1)], memory=MEMORY_PRESSURE_MAX + 1), [])
        self.assertEqual(admit([running, job('sara', 1)], memory=MEMORY_PRESSURE_MAX - 1), ['sara-1'])

    def test_pool_and_agent_room(self):
        running = job('omar', 0, 6 * GB, admitted=True)
        self.assertEqual(admit([running, job('sara', 1, 7 * GB)]), [])
        self.assertEqual(admit([running, job('sara', 1, 4 * GB)]), ['sara-1'])
        pool = (1 * GB, 30 * GB)
        self.assertEqual(admit([running, job('omar', 1, 6 * GB), job('sara', 2, 6 * GB)], pool=pool), ['sara-2'])

    def test_fair_and_learning_first(self):
        running = [job('sara', 0, 1 * GB, admitted=True), job('sara', 1, 1 * GB, admitted=True)]
        self.assertEqual(admit([*running, job('sara', 2, 1 * GB), job('omar', 3, 1 * GB)]), ['omar-3'])
        first = job('sara', 0, 1 * GB, admitted=True, known=False, signature='npm build x')
        self.assertEqual(admit([first, job('omar', 1, 1 * GB, known=False, signature='npm build x')]), [])

    def test_peaks(self):
        with (
            tempfile.TemporaryDirectory() as d,
            mock.patch('throttle.peaks.FILE', f'{d}/peaks.json'),
            mock.patch('throttle.peaks.STATE_DIR', d),
        ):
            peaks = Peaks()
            self.assertEqual(peaks.estimate_mb('x', 'npm'), DEFAULT_MB['npm'])
            peaks.record('x', 1000)
            peaks.record('x', 2000)
            self.assertEqual(Peaks().estimate_mb('x', 'npm'), round(2000 * PEAK_MARGIN))
            with open(f'{d}/peaks.json') as f:
                self.assertEqual(f.read(), '{\n "x": [\n  1000,\n  2000\n ]\n}')
            self.assertEqual(os.listdir(d), ['peaks.json'])

    def test_spool_round_trip_from_cluster_json(self):
        homes = spool.agents()
        self.assertEqual(set(homes), {'sara', 'omar'})
        home = homes['sara']
        with mock.patch.object(safe, 'AGENT_UID', ME), mock.patch('safe.os.fchown'):
            spool.prepare(home)
            folder = os.path.join(home, spool.SPOOL)
            with open(f'{folder}/j1.job', 'w') as f:
                json.dump({'signature': 's', 'tool': 'npm', 'label': 'npm i', 'created': 1}, f)
            (found,) = spool.jobs('sara', home)
            self.assertFalse(found.admitted)
            spool.admit(home, found)
            self.assertTrue(spool.jobs('sara', home)[0].admitted)
            with open(f'{folder}/j1.done', 'w') as f:
                json.dump({'signature': 's', 'peak_mb': 900}, f)
            self.assertEqual(spool.finished(home), [('s', 900)])

    def test_spool_never_follows_an_agents_symlink(self):
        home = f'{TMP}/agents/omar/home'
        target = f'{TMP}/outside'
        os.makedirs(target, exist_ok=True)
        os.makedirs(f'{home}/.local/state', exist_ok=True)
        link = f'{home}/{spool.SPOOL}'
        if not os.path.islink(link):
            os.symlink(target, link)
        with self.assertRaises(OSError):
            spool.prepare(home)
        self.assertEqual(os.listdir(target), [])


class SafeFolder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = self.tmp.name
        p = mock.patch('safe.os.fchown')
        p.start()
        self.addCleanup(p.stop)

    def test_write_replaces_a_planted_symlink_instead_of_following_it(self):
        secret = os.path.join(self.home, 'host-file')
        with open(secret, 'w') as f:
            f.write('keep')
        with safe.Folder(self.home, 'box', create=True) as f:
            os.symlink(secret, os.path.join(self.home, 'box', 'status.json'))
            f.write('status.json', 'new')
        with open(secret) as f:
            self.assertEqual(f.read(), 'keep')
        self.assertFalse(os.path.islink(os.path.join(self.home, 'box', 'status.json')))

    def test_read_refuses_symlinks_and_fifos(self):
        with safe.Folder(self.home, 'box', create=True) as f:
            os.symlink('/etc/hostname', os.path.join(self.home, 'box', 'link'))
            os.mkfifo(os.path.join(self.home, 'box', 'pipe'))
            self.assertIsNone(f.read('link'))
            self.assertIsNone(f.read('pipe'))

    def test_dot_dot_is_refused(self):
        with self.assertRaises(ValueError):
            safe.Folder(self.home, '../x', create=True)


class Watch(unittest.TestCase):
    def test_alerts_fire_once_per_level_and_rearm(self):
        self.assertIsNone(storage.alert_change(79, 0))
        self.assertEqual(storage.alert_change(81, 0), ('up', 80))
        self.assertIsNone(storage.alert_change(85, 80))
        self.assertEqual(storage.alert_change(96, 80), ('up', 95))
        self.assertEqual(storage.alert_change(74, 80), ('down', 0))

    def test_a_disk_past_90_percent_starts_the_janitor_now(self):
        started = []
        use = {'size': 100, 'used': 85, 'avail': 15}
        os.makedirs(store.path(), exist_ok=True)
        with (
            mock.patch.object(storage.host, 'unit_active', return_value=False),
            mock.patch.object(storage.host, 'start_unit', side_effect=lambda u: started.append(u) or (0, '')),
        ):
            state = {}
            storage._alert(state, '/p/sara', 'sara disk', use)
            self.assertEqual(started, [])  # 80 % only alerts
            storage._alert(state, '/p/sara', 'sara disk', {**use, 'used': 92, 'avail': 8})
            self.assertEqual(started, ['agentlab-janitor.service'])
            storage._alert(state, '/p/sara', 'sara disk', {**use, 'used': 93, 'avail': 7})
            self.assertEqual(len(started), 1)  # once per level

    def test_a_finished_cleanup_makes_the_breakdown_stale(self):
        scanned = time.time() - 60
        os.makedirs(store.path(), exist_ok=True)
        with open(store.path('events.jsonl'), 'a') as f:
            f.write(json.dumps({'at': time.time(), 'kind': 'cleanup', 'title': 'Cleanup started from the hub'}) + '\n')
        self.assertFalse(storage.cleaned_since(scanned))  # started is not finished
        with open(store.path('events.jsonl'), 'a') as f:
            f.write(json.dumps({'at': time.time(), 'kind': 'cleanup', 'title': 'Cleanup freed 3.1 GB'}) + '\n')
        self.assertTrue(storage.cleaned_since(scanned))
        self.assertFalse(storage.cleaned_since(time.time() + 1))

    def test_breakdown(self):
        du = '300000000\t/p/sara/workspace\n5000\t/p/sara/tmp\n900000000\t/p/sara'
        rows = storage.breakdown(du, 'sara', '/p/sara')
        self.assertEqual([(r['path'], r['bytes']) for r in rows], [('workspace', 300000000), ('', 900000000)])
        self.assertEqual(rows[0]['agent'], 'sara')

    def test_the_breakdown_counts_bytes_as_stored_and_shared_ones_once(self):
        base = tempfile.mkdtemp(dir=TMP)
        for path in ('repo/a', 'repo/b', 'worktrees/one/a', 'worktrees/one/deep/er/still/c', 'note'):
            os.makedirs(os.path.dirname(f'{base}/{path}'), exist_ok=True)
            open(f'{base}/{path}', 'w').close()

        def ino(path):
            return os.stat(f'{base}/{path}').st_ino

        def regular(at, size):
            return stored.DISK.pack(at, size) + bytes(16)

        extents = {  # inode -> [(offset, disk address, bytes on disk)]; address 0 = inline, bytes = its data
            ino('repo/a'): [(0, 4096, 100)],
            ino('repo/b'): [(i * 4096, 8192 + i, 10) for i in range(60)],  # more than one answer holds
            ino('worktrees/one/a'): [(0, 4096, 100), (4096, 12288, 7)],  # a reflink of repo/a, then its own change
            ino('worktrees/one/deep/er/still/c'): [(0, 16384, 5)],
            ino('note'): [(0, 0, 30)],
        }

        def ioctl(fd, request, buf, mutate):
            key = list(stored.KEY.unpack_from(buf, 0))
            pos, n = stored.KEY.size, 0
            for offset, at, size in extents.get(key[1], []):
                if offset < key[3]:
                    continue
                kind = stored.INLINE if not at else 1
                item = stored.EXTENT.pack(0, size, 0, 0, 0, kind) + (b'x' * size if not at else regular(at, size))
                if pos + stored.HEADER.size + len(item) > len(buf):
                    break
                stored.HEADER.pack_into(buf, pos, 0, key[1], offset, stored.EXTENT_DATA, len(item))
                buf[pos + stored.HEADER.size : pos + stored.HEADER.size + len(item)] = item
                pos, n = pos + stored.HEADER.size + len(item), n + 1
            key[9] = n
            stored.KEY.pack_into(buf, 0, *key)
            return 0

        with mock.patch.object(stored.fcntl, 'ioctl', side_effect=ioctl):
            self.assertTrue(stored.is_btrfs(base))
            sizes = stored.walk(base, 2, set())
        self.assertEqual(sizes['repo'], 100 + 600)
        self.assertEqual(sizes['worktrees/one'], 7 + 5)  # the shared extent went to repo; the deep file rolls up
        self.assertNotIn('worktrees/one/deep', sizes)
        self.assertEqual(sizes[''], 700 + 12 + 30)
        with mock.patch.object(stored.fcntl, 'ioctl', side_effect=OSError(25, 'not btrfs')):
            self.assertFalse(stored.is_btrfs(base))

    def test_storage_check_reports_every_agent(self):
        state = {}
        storage.check(state)
        usage = store.load('usage.json', {})
        self.assertEqual(set(usage['disks']), {'sara', 'omar'})
        self.assertIn('pool', usage)

    def test_disk_conversions_reach_the_hub_with_whose_disk_it_is(self):
        folder = f'{storage.DATA}/state'
        os.makedirs(folder, exist_ok=True)
        self.addCleanup(shutil.rmtree, folder, True)
        progress = {'state': 'copying', 'at': 1, 'why': '', 'data': 9, 'started': 1, 'copied': 3, 'fresh': True}
        for disk, p in (('sara-example-com', progress), ('omar-example-com', {**progress, 'state': 'done'})):
            _write(f'{folder}/convert-{disk}.json', json.dumps(p))
        _write(f'{folder}/convert-broken.json', '{')
        agents = [
            {'id': 'sara', 'owner': 'Sara@example.com', 'path': '/p/sara-example-com/sara', 'storage_unit': '/p/sara-example-com'},
            {'id': 'omar', 'owner': 'omar@example.com', 'path': '/p/omar-example-com/omar', 'storage_unit': '/p/omar-example-com'},
        ]  # fmt: skip
        with mock.patch.object(storage.host, 'unit_active', return_value=True) as active:
            got = storage.converts(agents)
        self.assertEqual(list(got), ['sara-example-com'])  # a done one is left out, as is a file it can't read
        self.assertEqual(
            {k: got['sara-example-com'][k] for k in ('state', 'copied', 'agents', 'owners', 'running')},
            {'state': 'copying', 'copied': 3, 'agents': ['sara'], 'owners': ['sara@example.com'], 'running': True},
        )
        active.assert_called_once_with('agentlab-convert-sara-example-com')
        _write(f'{folder}/convert-pool.json', json.dumps(progress))
        with mock.patch.object(storage.host, 'unit_active', return_value=False):
            self.assertEqual(storage.converts(agents)['pool']['agents'], ['sara', 'omar'])  # the pool holds everyone

    def test_each_disk_says_its_filesystem_and_when_it_became_btrfs(self):
        folder = f'{storage.DATA}/state'
        os.makedirs(folder, exist_ok=True)
        self.addCleanup(shutil.rmtree, folder, True)
        mounts = f'{folder}/mounts'
        _write(
            mounts,
            '/dev/loop0 /p/sara-example-com ext4 rw 0 0\n/dev/loop1 /p/omar-example-com ext4 rw 0 0\n'
            '/dev/loop2 /p/omar-example-com btrfs rw,compress=zstd:1 0 0\n/dev/loop3 /p/lina-example-com btrfs rw 0 0\n',
        )
        _write(f'{folder}/convert-omar-example-com.json', json.dumps({'state': 'done', 'at': 1764600000.0}))
        _write(f'{folder}/convert-sara-example-com.json', json.dumps({'state': 'copying', 'at': 5}))
        with mock.patch.object(storage, 'MOUNTS', mounts):
            self.assertEqual(storage.kind('/p/sara-example-com', 'sara-example-com'), {'fs': 'ext4'})  # converting
            self.assertEqual(  # the btrfs mount over the old one is what is in use
                storage.kind('/p/omar-example-com', 'omar-example-com'), {'fs': 'btrfs', 'converted': 1764600000.0}
            )
            self.assertEqual(storage.kind('/p/lina-example-com', 'lina-example-com'), {'fs': 'btrfs'})  # made btrfs
            self.assertEqual(storage.kind('/p/gone', 'gone'), {})

    def test_disk_images_say_their_real_size_and_whether_an_agent_uses_them(self):
        folder = f'{storage.DATA}/disks'
        os.makedirs(folder, exist_ok=True)
        self.addCleanup(shutil.rmtree, folder, True)
        for name in ('sara-example-com', 'albaraa-netzero-sa'):
            with open(f'{folder}/{name}.img', 'wb') as f:
                f.truncate(10 << 30)  # sparse
        agents = [
            {'id': 'sara', 'owner': 'sara@example.com', 'path': '/p/s/sara', 'storage_unit': '/p/sara-example-com'}
        ]
        got = {i['person']: i for i in storage.images(agents, True, '')}
        self.assertEqual((got['sara-example-com']['used'], got['albaraa-netzero-sa']['used']), (True, False))
        self.assertEqual(got['albaraa-netzero-sa']['size'], 10 << 30)
        self.assertLess(got['albaraa-netzero-sa']['real'], 1 << 20)  # what it takes on the host, not what ls shows
        pooled = storage.images(agents, False, f'{folder}/sara-example-com.img')
        self.assertEqual([i['used'] for i in pooled], [False, True])  # shared storage: only the pool image is in use

    def test_secret_fingerprints_cover_subfolders(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(f'{d}/companions/helper')
            os.makedirs(f'{d}/.versions')
            for p in ('a.txt', 'companions/helper/bot-token.txt', '.versions/old'):
                with open(f'{d}/{p}', 'w') as f:
                    f.write(p)
            self.assertEqual(sorted(secrets.fingerprints(d)), ['a.txt', 'companions/helper/bot-token.txt'])

    def test_secret_rules_match_templates(self):
        rules = {'companions/{companion}/bot-token.txt': {'apply': [{'restart': 'companion-{companion}'}]}}
        _, names = secrets.match(rules, 'companions/helper/bot-token.txt')
        self.assertEqual(names, {'companion': 'helper'})
        self.assertEqual(secrets.match(rules, 'companions/helper/other.txt'), (None, {}))
        self.assertEqual(secrets.changes({}, {'a': '1'}), ([], []))

    def test_each_apps_companion_secrets_in_order(self):
        slack = ['owner.txt', 'bot-token.txt', 'app-token.txt', 'user-token.txt']
        telegram = ['telegram-owner.txt', 'telegram-bot-token.txt']
        shared = ['github-app-id.txt', 'github-app-key.pem', 'work-tools.md']
        self.assertEqual(secrets.companion_keys(['slack']), slack + shared)
        self.assertEqual(secrets.companion_keys(['telegram']), telegram + shared)
        self.assertEqual(secrets.companion_keys(['telegram', 'slack']), telegram + slack + shared)

    def test_a_companion_secret_can_be_installed_in_its_agents_home(self):
        cfg = {'companions': [{'name': 'helper', 'agent': 'sara'}], 'agents': [{'id': 'sara', 'path': '/p/sara'}]}
        names = secrets.with_agent({'companion': 'helper'}, cfg)
        self.assertEqual(names['agent_home'], '/p/sara/home')
        self.assertEqual(secrets.with_agent({'companion': 'gone'}, cfg), {'companion': 'gone'})
        good, why = secrets.apply('x', {'copy': '{agent_home}/.config/agent/bridge-key'}, {'companion': 'gone'})
        self.assertFalse(good)
        self.assertIn('no place', why)

    def test_a_secret_for_a_companion_not_created_yet_is_pending_and_a_failed_restart_is_not(self):
        rule = {'restart': 'companion-{companion}'}
        uuid = 'ubyyrvuyar5mwgwhnwfyl4ls'
        # Coolify names the container <service>-<uuid>; the inventory tags it with its stack by its Compose project
        rows = {'items': [{'name': f'companion-{uuid}', 'stack': 'agentlab-companion-helper'}]}
        calls = []

        def run(cmd, **_kw):
            calls.append(cmd)
            return (restart_rc, 'Error: cannot restart')

        with mock.patch.object(store, 'load', return_value=rows), mock.patch.object(secrets.host, 'run', run):
            restart_rc = 0
            self.assertEqual(
                secrets.apply('x', rule, {'companion': 'helper'}), (True, 'restarted agentlab-companion-helper')
            )
            self.assertIn(['docker', 'restart', f'companion-{uuid}'], calls)
            # a new companion (waiting for its setup) has no container: it reads the key when it starts
            self.assertEqual(
                secrets.apply('x', rule, {'companion': 'zubda'}), (True, 'applies when agentlab-companion-zubda starts')
            )
            restart_rc = 1
            self.assertEqual(
                secrets.apply('x', rule, {'companion': 'helper'}),
                (False, 'restarting agentlab-companion-helper failed: Error: cannot restart'),
            )

    def test_extra_secrets_apply_only_their_narrow_rules(self):
        home = f'{TMP}/agents/sara/home/.config'
        os.makedirs(home, exist_ok=True)
        with tempfile.TemporaryDirectory() as d:
            for f in ('media.txt', 'pass.txt', 'evil.txt'):
                with open(f'{d}/{f}', 'w') as fh:
                    fh.write('v1')
            rules = {
                'media.txt': {'apply': [{'restart': 'jellyfin'}, {'restart': 'coolify-'}]},
                'pass.txt': {'apply': [{'copy': f'{home}/pass-token'}]},
                'evil.txt': {'apply': [{'copy': '/etc/evil'}, {'redeploy': 'core'}]},
            }
            with open(f'{d}/map.json', 'w') as fh:
                json.dump(rules, fh)
            extra = {'folder': d, 'map': f'{d}/map.json'}
            events, restarted = [], []
            containers = {
                'items': [
                    {'name': 'jellyfin-abc', 'stack': 'media'},
                    {'name': 'coolify-proxy', 'stack': 'coolify'},
                ]
            }
            with (
                mock.patch.object(store, 'event', side_effect=lambda *a, **k: events.append(a)),
                mock.patch.object(store, 'load', return_value=containers),
                mock.patch.object(secrets.host, 'run', side_effect=lambda cmd: (restarted.append(cmd), (0, ''))[1]),
                mock.patch.object(secrets.os, 'chown'),
            ):
                state = {}
                secrets.check_extra(state, extra)
                self.assertEqual(events, [])
                for f in ('media.txt', 'pass.txt', 'evil.txt'):
                    with open(f'{d}/{f}', 'w') as fh:
                        fh.write('v2')
                secrets.check_extra(state, extra)
            by = {e[1].split()[0]: e for e in events}
            self.assertEqual(restarted, [['docker', 'restart', 'jellyfin-abc']])
            self.assertIn('✗ no container coolify-*', by['extra/media.txt'][2])
            with open(f'{home}/pass-token') as fh:
                self.assertEqual(fh.read(), 'v2')
            self.assertIn("not inside an agent's home", by['extra/evil.txt'][2])
            self.assertIn('not allowed for extra secrets', by['extra/evil.txt'][2])
            self.assertFalse(os.path.exists('/etc/evil'))

    def test_hub_requests(self):
        self.assertEqual(page_requests.parse('deploy~agentlab-agent-sara'), ('deploy', 'agentlab-agent-sara'))
        self.assertIsNone(page_requests.parse('format~disk'))
        known = {'hub-1': {'stack': 'agentlab-core'}, 'coolify-db': {'stack': 'coolify'}}
        self.assertTrue(page_requests.allowed('restart', 'hub-1', known))
        self.assertFalse(page_requests.allowed('restart', 'coolify-db', known))
        self.assertFalse(page_requests.allowed('deploy', '../../etc', known))
        self.assertTrue(page_requests.allowed('deploy', 'agentlab-core', known))
        # adding or taking off a chat app: only a known companion, only an app agentlab runs
        self.assertEqual(
            page_requests.parse('connect~companion~leafy~telegram'), ('connect', 'companion~leafy~telegram')
        )
        self.assertFalse(page_requests.allowed('connect', 'companion~nobody~telegram', known))
        self.assertFalse(page_requests.allowed('connect', 'companion~leafy~irc', known))
        self.assertFalse(page_requests.allowed('disconnect', 'companion~leafy;rm~slack', known))

    def test_extra_stacks_are_shown_and_only_known_stacks_are_touched(self):
        lines = [
            json.dumps(
                {
                    'Names': 'jellyfin',
                    'Labels': 'com.docker.compose.project=media-jellyfin,com.docker.compose.service=jellyfin',
                    'State': 'running',
                }
            ),
            json.dumps({'Names': 'stray', 'Labels': '', 'State': 'running'}),
        ]
        rows = {r['name']: r for r in inventory.tag(lines, [], ['media-jellyfin'])}
        self.assertEqual(rows['jellyfin']['stack'], 'media-jellyfin')
        self.assertTrue(page_requests.allowed('restart', 'jellyfin', rows))
        self.assertFalse(page_requests.allowed('restart', 'stray', rows))
        self.assertFalse(page_requests.allowed('deploy', 'media-jellyfin', rows))

    def test_an_extra_stack_can_be_a_coolify_project(self):
        coolify = 'com.docker.compose.project={uuid},com.docker.compose.service={svc},coolify.projectName={project}'
        lines = [
            json.dumps({'Names': f'{svc}-x', 'Labels': coolify.format(uuid=u, svc=svc, project=p), 'State': 'running'})
            for u, svc, p in (('u1', 'jellyfin', 'media'), ('u2', 'sonarr', 'media'), ('u3', 'secret', 'other'))
        ]
        rows = {r['name']: r for r in inventory.tag(lines, [], ['media'])}
        self.assertEqual([rows[n]['stack'] for n in ('jellyfin-x', 'sonarr-x', 'secret-x')], ['media', 'media', ''])
        self.assertEqual(rows['jellyfin-x']['service'], 'jellyfin')
        self.assertTrue(page_requests.allowed('restart', 'sonarr-x', rows))
        self.assertFalse(page_requests.allowed('restart', 'secret-x', rows))

    def test_check_containers_are_left_out(self):
        lines = [
            json.dumps({'Names': 'busy_snyder', 'Labels': 'agentlab.check=1', 'State': 'dead'}),
            json.dumps({'Names': 'stray', 'Labels': '', 'State': 'running'}),
        ]
        self.assertEqual([r['name'] for r in inventory.tag(lines, [])], ['stray'])

    def test_agents_are_kept_off_networks_coolify_adds(self):
        joined = {'agentlab-sara': {}, 'u1': {}, 'agentlab-omar': {}}
        self.assertEqual(inventory.extra_networks(joined, 'sara'), ['agentlab-omar', 'u1'])
        self.assertEqual(inventory.extra_networks({'agentlab-sara': {}}, 'sara'), [])
        calls = []

        def fake_run(cmd):
            calls.append(cmd)
            if cmd[1] == 'inspect':
                return 0, json.dumps({'agentlab-sara': {}, 'u1': {}})
            return 0, ''

        rows = [
            {'name': 'agent-u1', 'stack': 'agentlab-agent-sara', 'service': 'agent', 'state': 'running'},
            {'name': 'files-u1', 'stack': 'agentlab-agent-sara', 'service': 'files', 'state': 'running'},
        ]
        with mock.patch.object(inventory.host, 'run', fake_run), mock.patch.object(inventory.store, 'event') as event:
            inventory.keep_isolated(rows)
        self.assertEqual(
            [c for c in calls if c[1] == 'network'], [['docker', 'network', 'disconnect', 'u1', 'agent-u1']]
        )
        self.assertEqual(event.call_args.args[1], 'sara agent isolated again after a deploy')

    def test_inventory_tags_by_compose_project(self):
        stacks = [{'id': 'agentlab-core', 'uuid': ''}, {'id': 'agentlab-agent-sara', 'uuid': 'u1'}]
        lines = [
            json.dumps(
                {
                    'Names': 'edge-1',
                    'Labels': 'com.docker.compose.project=agentlab-core,com.docker.compose.service=edge',
                    'State': 'running',
                }
            ),
            json.dumps(
                {
                    'Names': 'agent-u1',
                    'Labels': 'com.docker.compose.project=u1,com.docker.compose.service=agent',
                    'State': 'running',
                }
            ),
            json.dumps({'Names': 'coolify-db', 'Labels': '', 'State': 'running'}),
            'not json',
        ]
        rows = inventory.tag(lines, stacks)
        self.assertEqual(
            [(r['service'], r['stack']) for r in rows],
            [('edge', 'agentlab-core'), ('agent', 'agentlab-agent-sara'), ('coolify-db', 'coolify')],
        )


class AgentRequests(unittest.TestCase):
    def setUp(self):
        self.cfg = write_cluster()
        self.calls = []
        for p in (
            mock.patch('safe.os.fchown'),
            mock.patch.object(agent_requests, 'DATA', TMP),
            mock.patch.object(agent_requests.host, 'run', side_effect=self.fake_run),
            mock.patch.object(agent_requests, 'companion_containers', return_value=['companion-x']),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.events = []
        p = mock.patch.object(store, 'event', side_effect=lambda *a, **k: self.events.append(a))
        p.start()
        self.addCleanup(p.stop)

    def fake_run(self, cmd, timeout=120):
        self.calls.append(cmd)
        if 'agentctl' in ' '.join(cmd):
            return 0, json.dumps({'ok': True, 'error': '', 'messages': ['done']})
        return 0, ''

    def request(self, agent, filename, payload=None):
        folder = f'{TMP}/agents/{agent}/home/.agentlab/requests'
        os.makedirs(folder, exist_ok=True)
        with open(f'{folder}/{filename}', 'w') as f:
            f.write(json.dumps(payload) if payload is not None else '')
        agent_requests.handle_all()
        self.assertFalse(os.path.exists(f'{folder}/{filename}'), 'request files are deleted')
        with open(f'{TMP}/agents/{agent}/home/.agentlab/results/{filename}.json') as f:
            return json.load(f)

    def test_restart_own_companion(self):
        result = self.request('sara', 'restart~companion~helper')
        self.assertTrue(result['ok'], result)
        self.assertIn(['docker', 'restart', 'companion-x'], self.calls)

    def test_another_agents_companion_is_refused(self):
        result = self.request('sara', 'restart~companion~boss-bot')
        self.assertFalse(result['ok'])
        self.assertEqual(self.calls, [])

    def test_create_goes_through_agentctl_as_this_agent(self):
        result = self.request(
            'sara', 'create~companion~new-bot', {'display_name': 'New', 'apps': ['telegram', 'slack']}
        )
        self.assertTrue(result['ok'], result)
        cmd = self.calls[-1]
        self.assertEqual(cmd[cmd.index('create') : cmd.index('create') + 3], ['create', 'sara', 'new-bot'])
        self.assertEqual(cmd[cmd.index('--app') :], ['--app', 'telegram', '--app', 'slack'])
        self.assertTrue(self.request('sara', 'create~companion~def-bot', {'display_name': 'D'})['ok'])
        self.assertEqual(self.calls[-1][self.calls[-1].index('--app') :], ['--app', 'slack'])
        for bad in ({'apps': ['irc']}, {'apps': 'slack'}, {'apps': ['slack', 'slack']}, {'apps': []}):
            self.assertFalse(self.request('sara', 'create~companion~bad-bot', bad)['ok'], bad)

    def test_connect_and_disconnect_go_through_agentctl_for_own_companions_only(self):
        self.assertTrue(self.request('sara', 'connect~companion~helper', {'app': 'telegram'})['ok'])
        cmd = self.calls[-1]
        self.assertEqual(cmd[cmd.index('connect') :], ['connect', 'sara', 'helper', 'telegram'])
        self.assertTrue(self.request('sara', 'disconnect~companion~helper', {'app': 'slack'})['ok'])
        self.assertEqual(self.calls[-1][-4:], ['disconnect', 'sara', 'helper', 'slack'])
        calls = len(self.calls)
        self.assertFalse(self.request('sara', 'connect~companion~helper', {'app': 'irc'})['ok'])
        self.assertFalse(self.request('sara', 'connect~companion~boss-bot', {'app': 'slack'})['ok'])
        self.assertEqual(len(self.calls), calls)

    def test_create_needs_a_json_object(self):
        folder = f'{TMP}/agents/sara/home/.agentlab/requests'
        os.makedirs(folder, exist_ok=True)
        with open(f'{folder}/create~companion~new-bot', 'w') as f:
            f.write('not json')
        agent_requests.handle_all()
        with open(f'{TMP}/agents/sara/home/.agentlab/results/create~companion~new-bot.json') as f:
            self.assertFalse(json.load(f)['ok'])

    def test_secret_is_written_and_never_echoed(self):
        value = 'xoxb-very-secret-value'
        result = self.request('sara', 'secret~companion~helper', {'key': 'bot-token.txt', 'value': value})
        self.assertTrue(result['ok'], result)
        path = f'{TMP}/secrets/companions/helper/bot-token.txt'
        with open(path) as f:
            self.assertEqual(f.read().strip(), value)
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        self.assertNotIn(value, json.dumps(result))
        self.assertNotIn(value, json.dumps(self.events))

    def test_unknown_secret_key_and_oversized_payload(self):
        self.assertFalse(self.request('sara', 'secret~companion~helper', {'key': '../x', 'value': 'v'})['ok'])
        big = {'key': 'owner.txt', 'value': 'x' * (agent_requests.MAX_PAYLOAD + 10)}
        self.assertIn('larger than', self.request('sara', 'secret~companion~helper', big)['message'])

    def test_secret_names_follow_the_companions_apps(self):
        def secret(key):
            return self.request('sara', 'secret~companion~helper', {'key': key, 'value': 'v'})

        # no apps in the cluster means slack
        self.assertTrue(secret('app-token.txt')['ok'])
        self.assertFalse(secret('telegram-bot-token.txt')['ok'])
        self.assertFalse(secret('agent-key.txt')['ok'])
        write_cluster(companions=[{'name': 'helper', 'agent': 'sara', 'apps': ['telegram']}])
        self.addCleanup(write_cluster)
        self.assertFalse(secret('agent-key.txt')['ok'])  # made by apply, never by the agent
        self.assertTrue(secret('telegram-owner.txt')['ok'])
        self.assertTrue(secret('work-tools.md')['ok'])
        for key in ('app-token.txt', 'user-token.txt', 'owner.txt'):
            result = secret(key)
            self.assertFalse(result['ok'])
            self.assertIn('telegram', result['message'])

    def test_a_companion_on_both_apps_takes_both_apps_secrets_into_its_own_folder(self):
        write_cluster(
            companions=[
                {'name': 'helper', 'agent': 'sara', 'apps': ['slack', 'telegram']},
                {'name': 'gram', 'agent': 'sara', 'apps': ['telegram']},
            ]
        )
        self.addCleanup(write_cluster)

        def secret(name, key):
            return self.request('sara', f'secret~companion~{name}', {'key': key, 'value': 'v'})

        for key in ('app-token.txt', 'user-token.txt', 'bot-token.txt', 'telegram-bot-token.txt', 'telegram-owner.txt'):
            self.assertTrue(secret('helper', key)['ok'], key)
        self.assertTrue(secret('gram', 'telegram-bot-token.txt')['ok'])
        refused = secret('gram', 'app-token.txt')
        self.assertFalse(refused['ok'])
        self.assertIn('telegram', refused['message'])
        # each wrote only to its own secrets folder
        self.assertTrue(os.path.exists(f'{TMP}/secrets/companions/helper/telegram-bot-token.txt'))
        self.assertTrue(os.path.exists(f'{TMP}/secrets/companions/gram/telegram-bot-token.txt'))
        self.assertFalse(os.path.exists(f'{TMP}/secrets/companions/gram/app-token.txt'))

    def test_settings_merge(self):
        os.makedirs(f'{TMP}/companions/helper', exist_ok=True)
        with open(f'{TMP}/companions/helper/settings.json', 'w') as f:
            json.dump({'tone': 'calm', 'keep': 1}, f)
        self.assertTrue(self.request('sara', 'settings~companion~helper', {'tone': 'brief'})['ok'])
        with open(f'{TMP}/companions/helper/settings.json') as f:
            self.assertEqual(json.load(f), {'tone': 'brief', 'keep': 1})

    def test_settings_are_checked_by_the_companions_schema_and_refusals_named(self):
        folder = f'{TMP}/companions/helper'
        os.makedirs(folder, exist_ok=True)
        with open(f'{folder}/settings-schema.json', 'w') as f:
            json.dump(SETTINGS_TABLE['fields'], f)
        self.addCleanup(os.remove, f'{folder}/settings-schema.json')
        for row in SETTINGS_TABLE['rows']:
            with self.subTest(row=row):
                with contextlib.suppress(FileNotFoundError):
                    os.remove(f'{folder}/settings.json')
                result = self.request('sara', 'settings~companion~helper', {row['key']: row['value']})
                with open(f'{folder}/settings.json') as f:
                    stored = json.load(f)
                self.assertEqual(result['ok'], row['host'] is not None, result)
                if row['host'] is None:
                    self.assertNotIn(row['key'], stored)
                    self.assertIn(f'refused: {row["key"]} (', result['message'])
                else:
                    self.assertEqual(stored[row['key']], row['host'])
        result = self.request('sara', 'settings~companion~helper', {'tone': 'brief', 'org': 'Acme'})
        self.assertEqual(
            (result['ok'], result['message']),
            (False, 'settings of helper updated: org; refused: tone (not one of its settings)'),
        )
        write_cluster(companions=[{'name': 'helper', 'agent': 'sara', 'apps': ['telegram']}])
        result = self.request('sara', 'settings~companion~helper', {'access': ['bad id']})
        self.assertIn('Not a Telegram person', result['message'])  # the reason names the companion's home app
        os.remove(f'{folder}/settings.json')
        self.request('sara', 'settings~companion~helper', SETTINGS_TABLE['file']['values'])
        with open(f'{folder}/settings.json', encoding='utf-8') as f:
            self.assertEqual(f.read(), SETTINGS_TABLE['file']['text'])  # the hub's bytes for the same values

    def test_a_bad_companion_name_is_answered_not_dropped(self):
        for bad in ('Helper', 'a' * 31, 'x', '-helper'):
            result = self.request('sara', f'create~companion~{bad}', {'display_name': 'X'})
            self.assertFalse(result['ok'], bad)
            self.assertIn('is no companion name', result['message'])
        self.assertEqual(self.calls, [])

    def test_bad_names_and_symlinks_are_ignored(self):
        folder = f'{TMP}/agents/omar/home/.agentlab/requests'
        os.makedirs(folder, exist_ok=True)
        os.symlink('/etc/hostname', f'{folder}/restart~companion~boss-bot')
        open(f'{folder}/rm~-rf~slash', 'w').close()
        agent_requests.handle_all()
        self.assertEqual(os.listdir(folder), [])
        self.assertEqual(self.calls, [])


class Dedupe(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ws = self.tmp.name

    def put(self, rel, data, age=7200):
        p = os.path.join(self.ws, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as f:
            f.write(data)
        t = time.time() - age
        os.utime(p, (t, t))
        return p

    def test_identical_package_files_across_worktrees_become_one(self):
        big = b'x' * 8192
        a = self.put('worktrees/app/t3-1/node_modules/react/index.js', big)
        b = self.put('worktrees/app/t3-2/node_modules/react/index.js', big)
        c = self.put('app/packages/ui/node_modules/react/index.js', big)
        other = self.put('worktrees/app/t3-2/node_modules/vue/index.js', b'y' * 8192)
        linked, freed = dedupe([self.ws])
        self.assertEqual((linked, freed), (2, 2 * 8192))
        self.assertEqual(len({os.stat(p).st_ino for p in (a, b, c)}), 1)
        self.assertNotEqual(os.stat(other).st_ino, os.stat(a).st_ino)
        self.assertEqual(dedupe([self.ws]), (0, 0))

    def test_source_files_fresh_installs_and_dry_runs_are_left_alone(self):
        big = b'z' * 8192
        src = [self.put('worktrees/app/t3-1/src/data.json', big), self.put('worktrees/app/t3-2/src/data.json', big)]
        new = [
            self.put('worktrees/app/t3-1/node_modules/x/a.js', big, age=10),
            self.put('worktrees/app/t3-2/node_modules/x/a.js', big, age=10),
        ]
        old = [self.put('a/node_modules/y/b.js', big + b'1'), self.put('b/node_modules/y/b.js', big + b'1')]
        self.assertEqual(dedupe([self.ws], dry=True), (1, 8193))
        for pair in (src, new):
            self.assertNotEqual(os.stat(pair[0]).st_ino, os.stat(pair[1]).st_ino)
        self.assertNotEqual(os.stat(old[0]).st_ino, os.stat(old[1]).st_ino)

    def test_copies_in_home_and_bun_s_own_cache_share_with_the_workspace(self):
        big = b'w' * 8192
        ws = self.put('workspace/app/node_modules/next/dist/server.js', big)
        copy = self.put('home/r3/w1/node_modules/next/dist/server.js', big)  # a chat's full copy of the repo
        cache = self.put('home/.bun/install/cache/next@15.0.0/dist/server.js', big)
        skipped = self.put('home/.claude/projects/x/node_modules/a.js', big)  # transcripts are never walked
        linked, _ = dedupe([f'{self.ws}/workspace', f'{self.ws}/home'])
        self.assertEqual(linked, 2)
        self.assertEqual(len({os.stat(p).st_ino for p in (ws, copy, cache)}), 1)
        self.assertNotEqual(os.stat(skipped).st_ino, os.stat(ws).st_ino)


class BuildCachesAndTranscripts(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(dir=TMP)
        self.now = time.time()

    def put(self, rel, days):
        p = f'{self.root}/{rel}'
        os.makedirs(os.path.dirname(p), exist_ok=True)
        _write(p, 'x' * 4096)
        t = self.now - days * 86400
        os.utime(p, (t, t))
        return p

    def test_old_turborepo_cache_entries_go_wherever_the_repo_is(self):
        old = self.put('workspace/platform/.turbo/cache/abc.tar.zst', 5)
        fresh = self.put('workspace/platform/.turbo/cache/def.tar.zst', 1)
        copy = self.put('home/r3/w1/.turbo/cache/ghi.tar.zst', 4)
        self.put('workspace/platform/node_modules/pkg/.turbo/cache/zzz.tar.zst', 9)  # a package's own: not ours
        self.put('workspace/platform/.turbo/daemon/log.txt', 9)  # only the cache
        self.assertEqual(sorted(janitor.turbo_entries(self.root, self.now)), sorted([old, copy]))
        self.assertIn(fresh, janitor.turbo_entries(self.root, self.now, days=0))  # storage filling: every entry
        with mock.patch.object(janitor, 'DRY', False):
            gone, freed = janitor._clear(janitor.turbo_entries(self.root, self.now))
        self.assertEqual(len(gone), 2)
        self.assertGreater(freed, 0)
        self.assertFalse(os.path.exists(old))
        self.assertTrue(os.path.exists(fresh))

    def test_old_claude_and_codex_sessions_go_and_nothing_else_there(self):
        claude = self.put('home/.claude/projects/-workspace/old.jsonl', 40)
        codex = self.put('home/.codex/sessions/2026/10/01/rollout.jsonl', 40)
        recent = self.put('home/.claude/projects/-workspace/new.jsonl', 3)
        self.put('home/.claude/settings.json', 90)  # not a session
        self.assertEqual(sorted(janitor.old_transcripts(self.root, self.now)), sorted([claude, codex]))
        self.assertNotIn(recent, janitor.old_transcripts(self.root, self.now, days=janitor.TRANSCRIPT_FULL_DAYS))


class Janitor(unittest.TestCase):
    def idle(self, rc=0, out='', timeout=False):
        """idle_worktrees on a fake agent whose agent-t3 answers `out` (its chats' finish times per worktree)."""
        root = self.enterContext(tempfile.TemporaryDirectory())
        now = time.time()
        for wt in ('done', 'recent', 'live', 'orphan', 'orphan-new', 'delegated', 'delegated-now'):
            os.makedirs(f'{root}/workspace/worktrees/app/{wt}')
            open(f'{root}/workspace/worktrees/app/{wt}/.git', 'w').close()
        os.makedirs(f'{root}/workspace/worktrees/review-6148')  # made by a chat's own `git worktree add`
        open(f'{root}/workspace/worktrees/review-6148/.git', 'w').close()
        for old in ('app/orphan', 'review-6148'):
            os.utime(f'{root}/workspace/worktrees/{old}', (now - 5 * 86400, now - 5 * 86400))
        if callable(out):
            out = out(now)
        calls = []

        def docker(cmd, **_):
            calls.append(cmd)
            if timeout:
                raise subprocess.TimeoutExpired(cmd, 120)
            return subprocess.CompletedProcess(cmd, rc, stdout=out, stderr='')

        with mock.patch.object(janitor.subprocess, 'run', docker):
            got = janitor.idle_worktrees('c1', root, now)
        self.assertEqual(calls[0], ['docker', 'exec', '-u', 'agent', 'c1', 'agent-t3', 'worktrees'])
        return got

    def test_idle_worktrees(self):
        def answer(now):
            old, fresh = now - 20 * 3600, now - 3600
            done = {'done': old, 'recent': fresh, 'live': None, 'delegated': old, 'delegated-now': fresh}
            return json.dumps({f'/workspace/worktrees/app/{wt}': t for wt, t in done.items()})

        self.assertEqual(
            self.idle(out=answer),
            [
                '/workspace/worktrees/app/delegated',
                '/workspace/worktrees/app/done',
                '/workspace/worktrees/app/orphan',
                '/workspace/worktrees/review-6148',
            ],
        )

    def test_an_agent_that_cannot_say_keeps_every_worktree(self):
        self.assertEqual(self.idle(out='null'), [])  # no T3 database yet
        self.assertEqual(self.idle(rc=1, out='{}'), [])
        self.assertEqual(self.idle(out='Traceback ...'), [])
        self.assertEqual(self.idle(out='{"/workspace/worktrees/app/done": "yesterday"}'), [])
        self.assertEqual(self.idle(out='[]'), [])
        self.assertEqual(self.idle(timeout=True), [])


@unittest.skipUnless(shutil.which('git'), 'needs git')
def _read_json(path):
    with open(path) as f:
        return json.load(f)


def _write(path, text):
    with open(path, 'w') as f:
        f.write(text)


class Jobs(unittest.TestCase):
    def test_commands_are_checked_and_never_options(self):
        self.assertEqual(
            jobs.command('agent.add', {'id': 'lina', 'email': 'Lina@example.com', 'memory': '8g', 'cpus': '2'})[0],
            ['agent', 'add', 'lina', 'lina@example.com', '--memory', '8g', '--cpus', '2'],
        )
        self.assertEqual(
            jobs.command('agent.remove', {'id': 'lina', 'delete_data': True})[0], ['agent', 'remove', 'lina', '--yes']
        )
        self.assertEqual(
            jobs.command('agent.remove', {'id': 'lina', 'delete_data': 'yes'})[0],
            ['agent', 'remove', 'lina', '--keep-data'],
        )
        self.assertEqual(
            jobs.command('storage.set', {'person_size': 'auto', 'host_reserve': '15%'})[0],
            ['storage', 'set', '--person-size', 'auto', '--host-reserve', '15%'],
        )
        self.assertEqual(
            jobs.command('storage.convert', {'disk': 'sara-example-com'})[0],
            ['storage', 'convert', 'sara-example-com', '--start'],
        )
        self.assertEqual(jobs.command('disk.remove', {'disk': 'a-b'})[0], ['disk', 'remove', 'a-b', '--yes'])
        self.assertEqual(
            jobs.command('disk.archive', {'disk': 'a-b'})[0], ['disk', 'remove', 'a-b', '--yes', '--archive']
        )
        self.assertEqual(jobs.command('disk.peek', {'disk': 'a-b'})[0], ['disk', 'peek', 'a-b'])
        for op, args in (
            ('disk.remove', {'disk': '../etc'}),
            ('storage.convert', {'disk': '--config=/x'}),
            ('agent.add', {'id': '--yes', 'email': 'a@b.co'}),
            ('agent.add', {'id': 'ok', 'email': '-x@b.co --config=/etc/passwd'}),
            ('agent.set', {'id': 'ok', 'memory': '--force'}),
            ('agent.set', {'id': 'ok'}),
            ('storage.set', {'person_size': '1g; rm -rf /'}),
            ('shell', {}),
        ):
            with self.subTest(op=op, args=args), self.assertRaises(ValueError):
                jobs.command(op, args)

    def test_a_job_runs_in_its_own_unit_and_reports_its_exit(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        ran = []

        def run(cmd, timeout=120):
            ran.append(cmd)
            return 0, ''

        with (
            mock.patch.object(jobs.store, 'path', side_effect=lambda *p: os.path.join(tmp, *p)),
            mock.patch.object(jobs.store, 'load', side_effect=lambda n, d: _read_json(os.path.join(tmp, n))),
            mock.patch.object(
                jobs.store, 'dump', side_effect=lambda n, d: json.dump(d, open(os.path.join(tmp, n), 'w'))
            ),
            mock.patch.object(jobs.store, 'event'),
            mock.patch.object(jobs.host, 'run', side_effect=run),
            mock.patch.object(jobs.host, 'unit_active', return_value=True),
        ):
            os.makedirs(f'{tmp}/jobs/queue')
            for n, args in enumerate(({'id': 'lina', 'email': 'lina@example.com'}, {'id': 'omar'})):
                job = {'id': f'170000000{n}-0000000{n}', 'op': 'agent.add' if n == 0 else 'agent.set', 'args': args}
                _write(f'{tmp}/jobs/queue/{job["id"]}.json', json.dumps(job))
            jobs.tick()
            self.assertEqual(ran[0][:3], ['systemd-run', '--unit', 'agentlab-job-1700000000-00000000'])
            self.assertEqual(ran[0][-4:], ['agent', 'add', 'lina', 'lina@example.com'])
            jobs.tick()  # one at a time: the second waits
            self.assertEqual(len(ran), 1)
            with open(f'{tmp}/jobs/1700000000-00000000.log', 'a') as f:
                f.write('  deploy agentlab-agent-lina\n! Cloudflare was not updated\n')
            _write(f'{tmp}/jobs/1700000000-00000000.rc', '0\n')
            jobs.tick()
            first = _read_json(f'{tmp}/jobs/1700000000-00000000.json')
            self.assertEqual((first['state'], first['message']), ('done', 'Cloudflare was not updated'))
            second = _read_json(f'{tmp}/jobs/1700000001-00000001.json')
            self.assertEqual((second['state'], second['message']), ('failed', 'nothing to change'))

    def test_a_queue_file_still_being_written_is_left_alone(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        with (
            mock.patch.object(jobs.store, 'path', side_effect=lambda *p: os.path.join(tmp, *p)),
            mock.patch.object(jobs, 'start') as start,
        ):
            os.makedirs(f'{tmp}/jobs/queue')
            half = f'{tmp}/jobs/queue/1700000000-00000000.json.tmp'  # the hub's write, not yet renamed
            _write(half, '{"id": "1700000000-00000000", "op": "agent.se')
            jobs.tick()
            start.assert_not_called()
            self.assertTrue(os.path.exists(half))


class JobMachine(unittest.TestCase):
    def test_a_job_goes_queued_running_then_done_or_failed(self):
        state = jobs.JOBS.first('queued')
        state = jobs.JOBS.to(state, 'running')
        self.assertEqual(jobs.JOBS.to(state, 'done'), 'done')
        self.assertEqual(jobs.JOBS.to(state, 'failed'), 'failed')
        self.assertEqual(jobs.JOBS.to('queued', 'failed'), 'failed')  # refused, or systemd-run failed

    def test_finished_jobs_never_move_and_running_needs_a_start(self):
        for old, new in (('done', 'running'), ('failed', 'running'), ('done', 'failed'), ('queued', 'done')):
            with self.subTest(old=old, new=new), self.assertRaises(fsm.IllegalStateError):
                jobs.JOBS.to(old, new)
        for bad in (None, 'lost', ''):
            with self.subTest(state=bad), self.assertRaises(fsm.IllegalStateError):
                jobs.JOBS.of(bad)
        self.assertEqual({s for s, to in jobs.JOBS.moves.items() if not to}, set(jobs.ENDED))

    def test_starting_a_job_twice_is_refused(self):
        job = {'id': '1700000000-00000000', 'op': 'shell', 'args': {}, 'by': '', 'queued': 0.0, 'title': ''}
        with mock.patch.object(jobs, '_save') as save, self.assertRaises(fsm.IllegalStateError):
            jobs.start({**job, 'state': 'done'})
        save.assert_not_called()

    def test_a_machine_names_every_state_it_moves_to(self):
        with self.assertRaises(fsm.IllegalStateError):
            fsm.Machine('x', {'a': ('b',)})


# The Machine behaviour table, the same in host, cli and companion tests and hub/web lib/machine.test.ts:
# (state, new, what to() returns, or the IllegalStateError it raises; '' for any message)
TABLE_MOVES = {'idle': ('running',), 'running': ('done', 'idle'), 'done': ()}
TABLE = (
    ('idle', 'running', 'running', None),
    ('running', 'idle', 'idle', None),
    ('idle', 'done', None, 'job: idle -> done'),
    ('done', 'running', None, 'job: done -> running'),
    ('lost', 'idle', None, ''),
)


class MachineTable(unittest.TestCase):
    def test_the_machine_behaviour_table(self):
        machine = fsm.Machine('job', TABLE_MOVES)
        for state, new, returns, error in TABLE:
            with self.subTest(state=state, new=new):
                if error is None:
                    self.assertEqual(machine.to(state, new), returns)
                else:
                    with self.assertRaises(fsm.IllegalStateError) as raised:
                        machine.to(state, new)
                    if error:
                        self.assertEqual(str(raised.exception), error)


class Trim(unittest.TestCase):
    def test_each_mounted_disk_is_trimmed_once(self):
        cfg = {
            'agents': [
                {'id': 'a', 'storage_unit': '/p/sara'},
                {'id': 'b', 'storage_unit': '/p/sara'},
                {'id': 'c', 'storage_unit': '/p/omar'},
                {'id': 'd', 'storage_unit': ''},
            ]
        }
        with (
            mock.patch.object(janitor.os.path, 'ismount', side_effect=lambda p: p == '/p/sara'),
            mock.patch.object(janitor, '_run', return_value='/p/sara: 3 GiB trimmed') as ran,
            mock.patch.object(janitor, 'DRY', False),
        ):
            self.assertEqual(janitor.trim(cfg), ['/p/sara: 3 GiB trimmed'])
        ran.assert_called_once_with(['fstrim', '-v', '/p/sara'])


class CleanupEvent(unittest.TestCase):
    def test_the_janitor_reports_on_the_hubs_event_feed_in_the_same_shape(self):
        feed = f'{TMP}/hub/watch/events.jsonl'  # the watcher's folder in the cluster's data
        self.assertEqual(store.path('events.jsonl'), feed)
        try:
            with open(feed) as f:
                kept: str | None = f.read()
        except FileNotFoundError:
            kept = None
        try:
            with (
                mock.patch.object(janitor, 'tidy', return_value=(['sara: removed 2 worktrees'], 2 * 10**9)),
                mock.patch.object(janitor, 'trim', return_value=['/p/sara: 1 GiB trimmed']),
                mock.patch.object(janitor, 'DRY', False),
                mock.patch('builtins.print'),
            ):
                janitor.main()
            with open(feed) as f:
                line = json.loads(f.readlines()[-1])
        finally:  # the other tests read the same feed
            if kept is None:
                os.remove(feed)
            else:
                with open(feed, 'w') as f:
                    f.write(kept)
        self.assertEqual(set(line), {'at', 'kind', 'title', 'detail', 'ok'})
        self.assertEqual(
            {k: v for k, v in line.items() if k != 'at'},
            {
                'kind': 'cleanup',
                'ok': True,
                'title': 'Cleanup freed 4.0 GB',
                'detail': 'sara: removed 2 worktrees · sara: removed 2 worktrees · /p/sara: 1 GiB trimmed',
            },
        )
        self.assertAlmostEqual(line['at'], time.time(), delta=60)


class ScratchBuilds(unittest.TestCase):
    def test_only_projects_left_alone_lose_their_rebuildable_folders(self):
        root = tempfile.mkdtemp(dir=TMP)
        now = time.time()
        for project, when in (('old-work', now - 10 * 86400), ('weekly', now - 3 * 86400), ('new-work', now)):
            for sub in ('app/node_modules/x', 'venv/lib', '.venv-kokoro/lib', 'src', 'notes/venv'):
                os.makedirs(f'{root}/home/{project}/{sub}')
            _write(f'{root}/home/{project}/app/node_modules/x/big.js', 'x' * 5000)
            for env in ('venv', '.venv-kokoro'):  # a Python environment by any name: pyvenv.cfg says so
                _write(f'{root}/home/{project}/{env}/pyvenv.cfg', 'home = /usr/bin')
            _write(f'{root}/home/{project}/notes/venv/how-we-set-it-up.md', 'x')  # just a folder named venv
            _write(f'{root}/home/{project}/src/main.py', 'print(1)')
            for d, dirs, files in os.walk(f'{root}/home/{project}'):
                for n in dirs + files:
                    os.utime(f'{d}/{n}', (when, when))
            os.utime(f'{root}/home/{project}', (when, when))
        os.makedirs(f'{root}/home/.cache/node_modules')  # tool folders are not scratch projects
        built = ['app/node_modules', 'venv', '.venv-kokoro']
        with mock.patch.object(janitor, 'DRY', True):
            dry, size = janitor.clear_builds(root)
            full, _ = janitor.clear_builds(root, janitor.SCRATCH_FULL_DAYS)
        self.assertEqual(sorted(os.path.relpath(p, root) for p in dry), sorted(f'home/old-work/{b}' for b in built))
        self.assertEqual(  # storage filling up: the weekly project's go too
            sorted(os.path.relpath(p, root) for p in full),
            sorted(f'home/{p}/{b}' for p in ('old-work', 'weekly') for b in built),
        )
        self.assertGreater(size, 0)
        self.assertTrue(os.path.exists(f'{root}/home/old-work/venv'))
        with mock.patch.object(janitor, 'DRY', False):
            janitor.clear_builds(root)
        self.assertFalse(os.path.exists(f'{root}/home/old-work/.venv-kokoro'))
        self.assertTrue(os.path.exists(f'{root}/home/old-work/notes/venv/how-we-set-it-up.md'))
        self.assertTrue(os.path.exists(f'{root}/home/old-work/src/main.py'))
        self.assertTrue(os.path.exists(f'{root}/home/weekly/.venv-kokoro'))
        self.assertTrue(os.path.exists(f'{root}/home/new-work/venv'))

    def test_old_unused_docker_volumes_go_but_new_and_unreadable_ones_stay(self):
        tmp = tempfile.mkdtemp(dir=TMP)
        removed = f'{tmp}/removed'
        old = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 5 * 86400))
        new = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        _write(
            f'{tmp}/docker',
            '#!/bin/sh\n'
            'case "$1 $2" in\n'
            '  "volume ls") printf "old_db\\nnew_db\\nodd_db\\n" ;;\n'
            f'  "volume inspect") case "$5" in old_db) echo {old} ;; new_db) echo {new} ;; *) exit 1 ;; esac ;;\n'
            f'  "volume rm") echo "$3" >> {removed} ;;\n'
            'esac\n',
        )
        os.chmod(f'{tmp}/docker', 0o755)
        out = subprocess.run(
            ['sh', '-c', janitor.DOCKER_PRUNE],
            env={**os.environ, 'PATH': f'{tmp}:{os.environ["PATH"]}'},
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        with open(removed) as f:
            self.assertEqual(f.read().split(), ['old_db'])
        self.assertIn('removed 1 unused volumes older than a day', out)


REMOVE_WORKTREES = os.path.join(os.path.dirname(__file__), '..', '..', 'image', 'agent-worktree-remove')


class WorktreeNotice(unittest.TestCase):
    def git(self, *args, cwd=None):
        env = {
            **os.environ,
            'GIT_AUTHOR_NAME': 'a',
            'GIT_AUTHOR_EMAIL': 'a@x',
            'GIT_COMMITTER_NAME': 'a',
            'GIT_COMMITTER_EMAIL': 'a@x',
            'GIT_AUTHOR_DATE': self.old_date,
            'GIT_COMMITTER_DATE': self.old_date,
        }
        return subprocess.run(['git', *args], cwd=cwd or self.repo, env=env, check=True, capture_output=True, text=True)

    def test_unsaved_work_is_kept_until_the_notice_ends_then_saved_and_removed(self):
        tmp = tempfile.mkdtemp(dir=TMP)
        old = time.time() - 10 * 86400
        self.old_date = f'{int(old)} +0000'
        self.repo = f'{tmp}/repo'
        subprocess.run(['git', 'init', '-q', '--bare', f'{tmp}/origin.git'], check=True)
        subprocess.run(['git', 'clone', '-q', f'{tmp}/origin.git', self.repo], check=True, capture_output=True)
        self.git('commit', '-q', '--allow-empty', '-m', 'base')
        self.git('push', '-q', 'origin', 'HEAD')
        trees = {}
        for name in ('clean', 'stale', 'fresh', 'unborn'):
            trees[name] = f'{tmp}/wt/{name}'
            self.git('worktree', 'add', '-q', '-b', name, trees[name])
        self.git('symbolic-ref', 'HEAD', 'refs/heads/never-made', cwd=trees['unborn'])  # no commit checked out
        for name, when in (('stale', old), ('fresh', time.time())):
            path = f'{trees[name]}/notes.txt'
            with open(path, 'w') as f:
                f.write(name)
            os.utime(path, (when, when))
        out = subprocess.run(
            ['bash', REMOVE_WORKTREES],
            input=''.join(f'{t}\n' for t in trees.values()),
            env={
                **os.environ,
                'NOTICE_DAYS': '7',
                'DRY': '',
                'GIT_AUTHOR_NAME': 'a',
                'GIT_AUTHOR_EMAIL': 'a@x',
                'GIT_COMMITTER_NAME': 'a',
                'GIT_COMMITTER_EMAIL': 'a@x',
            },
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertFalse(os.path.exists(trees['clean']))
        self.assertFalse(os.path.exists(trees['stale']))
        self.assertFalse(os.path.exists(trees['unborn']))
        self.assertIn('unborn (no commit)', out)
        self.assertTrue(os.path.exists(trees['fresh']))
        self.assertIn('fresh (1 uncommitted; removed ', out)
        ref = 'refs/agentlab/removed/' + trees['stale'].replace('/', '-')
        self.assertIn(f'saved as {ref}', out)
        self.assertEqual(self.git('show', f'{ref}:notes.txt').stdout, 'stale')

    def test_a_worktree_its_repository_forgot_has_its_files_saved_then_goes_only_under_the_worktrees_folder(self):
        tmp = tempfile.mkdtemp(dir=TMP)
        self.old_date = f'{int(time.time())} +0000'
        self.repo = f'{tmp}/repo'
        subprocess.run(['git', 'init', '-q', self.repo], check=True)
        _write(f'{self.repo}/.gitignore', 'build/\nnode_modules/\n')  # as real repositories do
        self.git('add', '.gitignore')
        self.git('commit', '-q', '-m', 'base')
        wt = f'{tmp}/wt/lost'
        self.git('worktree', 'add', '-q', '--detach', wt)
        shutil.rmtree(f'{self.repo}/.git/worktrees/lost')  # the repository forgets it (a prune from another path)
        _write(f'{wt}/notes.txt', 'unsaved work')
        os.makedirs(f'{wt}/build')
        _write(f'{wt}/build/out.bin', 'rebuildable')
        os.makedirs(f'{wt}/node_modules/x')
        _write(f'{wt}/node_modules/x/i.js', 'dependency')

        def run(**env):
            return subprocess.run(
                ['bash', REMOVE_WORKTREES],
                input=f'{wt}\n',
                env={**os.environ, 'DRY': '', **env},
                capture_output=True,
                text=True,
                check=True,
            ).stdout

        self.assertIn('broken, outside', run())  # never deletes outside the worktrees folder
        self.assertTrue(os.path.exists(wt))
        out = run(WORKTREES=f'{tmp}/wt')
        self.assertIn('lost (broken: its files saved as refs/agentlab/removed/lost)', out)
        self.assertFalse(os.path.exists(wt))
        saved = self.git('ls-tree', '-r', '--name-only', 'refs/agentlab/removed/lost').stdout.split()
        self.assertEqual(sorted(saved), ['.gitignore', 'notes.txt'])  # not what .gitignore or node_modules hold
        self.assertEqual(self.git('show', 'refs/agentlab/removed/lost:notes.txt').stdout, 'unsaved work')

    def test_discard_drops_a_worktree_at_once_and_keeps_nothing(self):
        tmp = tempfile.mkdtemp(dir=TMP)
        self.old_date = f'{int(time.time())} +0000'
        self.repo = f'{tmp}/repo'
        subprocess.run(['git', 'init', '-q', self.repo], check=True)
        self.git('commit', '-q', '--allow-empty', '-m', 'base')
        wt = f'{tmp}/wt/review'
        self.git('worktree', 'add', '-q', '--detach', wt)
        self.git('commit', '-q', '--allow-empty', '-m', 'on no remote', cwd=wt)
        with open(f'{wt}/scratch.txt', 'w') as f:
            f.write('x')
        out = subprocess.run(
            ['bash', REMOVE_WORKTREES],
            input=f'{wt}\n',
            env={**os.environ, 'DISCARD': '1', 'DRY': ''},
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertFalse(os.path.exists(wt))
        self.assertIn('removed 1 worktrees:', out)
        self.assertEqual(self.git('for-each-ref', 'refs/agentlab').stdout, '')


class PickPackage(unittest.TestCase):
    """pick_package under pipefail with an apt-cache that keeps writing after the Candidate line (#17)."""

    def pick(self, policy):
        tmp = tempfile.mkdtemp(dir=TMP)
        fake = os.path.join(tmp, 'apt-cache')
        with open(fake, 'w') as f:
            f.write('#!/bin/bash\ncase "$2" in\n')
            for pkg, candidate in policy.items():
                f.write(f'  {pkg}) echo "{pkg}:"; echo "  Candidate: {candidate}"; seq 1 200000;;\n')
            f.write('esac\n')
        os.chmod(fake, 0o755)
        lib = os.path.join(HOST, 'install', 'lib.sh')
        # ls() stubbed so no apt-get update runs
        cmd = f'source "{lib}"; ls() {{ :; }}; pick_package openjdk-21-jre-headless openjdk-25-jre-headless openjdk-17-jre-headless'
        return subprocess.run(
            ['bash', '-c', cmd],
            capture_output=True,
            text=True,
            env={**os.environ, 'PATH': f'{tmp}:{os.environ["PATH"]}'},
            check=False,
        )

    def test_finds_the_first_available_despite_a_long_policy(self):
        for _ in range(5):  # the old bug was timing-dependent
            out = self.pick({'openjdk-21-jre-headless': '21.0.13+9-1~deb13u2', 'openjdk-25-jre-headless': '25.0.5'})
            self.assertEqual((out.returncode, out.stdout.strip()), (0, 'openjdk-21-jre-headless'))

    def test_skips_packages_without_a_candidate(self):
        out = self.pick({'openjdk-21-jre-headless': '(none)', 'openjdk-25-jre-headless': '25.0.5+8-1~deb13u1'})
        self.assertEqual(out.stdout.strip(), 'openjdk-25-jre-headless')

    def test_none_available(self):
        self.assertEqual(self.pick({'openjdk-21-jre-headless': '(none)'}).returncode, 1)


class HostTunnel(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(dir=TMP)
        self.calls = os.path.join(self.dir, 'calls')
        bin_dir = os.path.join(self.dir, 'bin')
        os.makedirs(bin_dir)
        with open(os.path.join(bin_dir, 'systemctl'), 'w') as f:
            f.write(f'#!/bin/sh\necho "systemctl $*" >> {self.calls}\nexit 0\n')
        os.chmod(os.path.join(bin_dir, 'systemctl'), 0o755)
        self.path = f'{bin_dir}:{os.environ["PATH"]}'
        self.unit = os.path.join(self.dir, 'cloudflared.service')

    def retire(self, unit_text):
        with open(self.unit, 'w') as f:
            f.write(unit_text)
        script = os.path.join(HOST, 'install', '40-cloudflared.sh')
        out = subprocess.run(
            ['bash', '-c', f'source "{script}" && retire_host_tunnel "{self.unit}"'],
            capture_output=True,
            text=True,
            env={**os.environ, 'PATH': self.path},
            check=True,
        )
        if not os.path.exists(self.calls):
            return out.stdout, []
        with open(self.calls) as f:
            return out.stdout, f.read().splitlines()

    def test_ours_stops(self):
        out, calls = self.retire(
            'ExecStart=/bin/sh -c \'TUNNEL_TOKEN="$(cat /srv/agentlab/secrets/cloudflare-tunnel.token)" exec x\''
        )
        self.assertIn('systemctl disable -q --now cloudflared', calls)
        self.assertIn('host cloudflared stopped', out)

    def test_someone_elses_stays(self):
        out, calls = self.retire('ExecStart=/usr/bin/cloudflared tunnel run --token-file /etc/other/token')
        self.assertEqual([c for c in calls if 'disable' in c], [])
        self.assertEqual(out, '')


class SysboxInstall(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(dir=TMP)
        self.calls = os.path.join(self.dir, 'calls')
        bin_dir = os.path.join(self.dir, 'bin')
        os.makedirs(bin_dir)
        with open(os.path.join(bin_dir, 'systemctl'), 'w') as f:
            f.write(f'#!/bin/sh\necho "systemctl $*" >> {self.calls}\n')
        os.chmod(os.path.join(bin_dir, 'systemctl'), 0o755)
        self.path = f'{bin_dir}:{os.environ["PATH"]}'
        self.dropin = os.path.join(self.dir, 'sysbox-mgr.service.d', 'agentlab.conf')
        os.makedirs(os.path.dirname(self.dropin))

    def remove(self):
        script = os.path.join(HOST, 'install', '20-sysbox.sh')
        out = subprocess.run(
            ['bash', '-c', f'source "{script}" && remove_old_dropin "{self.dropin}"'],
            capture_output=True,
            text=True,
            env={**os.environ, 'PATH': self.path},
            check=True,
        )
        if not os.path.exists(self.calls):
            return out.stdout, []
        with open(self.calls) as f:
            return out.stdout, f.read().splitlines()

    def test_the_old_drop_in_goes_and_sysbox_restarts(self):
        with open(self.dropin, 'w') as f:
            f.write('[Service]\nExecStart=\nExecStart=/usr/bin/sysbox-mgr --subid-range-size 262144\n')
        out, calls = self.remove()
        self.assertFalse(os.path.exists(self.dropin))
        self.assertFalse(os.path.exists(os.path.dirname(self.dropin)))
        self.assertEqual(calls, ['systemctl daemon-reload', 'systemctl restart sysbox'])
        self.assertIn('removed', out)

    def test_someone_elses_drop_in_stays(self):
        with open(self.dropin, 'w') as f:
            f.write('[Service]\nEnvironment=FOO=1\n')
        out, calls = self.remove()
        self.assertTrue(os.path.exists(self.dropin))
        self.assertEqual((out, calls), ('', []))

    def test_nothing_to_do_without_one(self):
        self.assertEqual(self.remove(), ('', []))

    def test_no_sysbox_mgr_options_are_written(self):
        with open(os.path.join(HOST, 'install', '20-sysbox.sh')) as f:
            text = f.read()
        self.assertNotIn('ExecStart=', text)


class ExampleCluster(unittest.TestCase):
    def test_the_host_reads_agentctls_cluster_json(self):
        """Every key the host reads (cluster.Cluster) is in agentctl's rendering of cluster.example.toml
        (cluster.example.json; a cli test keeps it current)."""

        def missing(value, kind, where):
            out = []
            for key, sub in get_type_hints(kind).items():
                if key not in value:
                    out.append(f'{where}.{key}')
                elif is_typeddict(sub):
                    out += missing(value[key], sub, f'{where}.{key}')
                elif get_origin(sub) is list and is_typeddict(get_args(sub)[0]):
                    out += [m for i, v in enumerate(value[key]) for m in missing(v, get_args(sub)[0], f'{key}[{i}]')]
            return out

        cfg = cluster.load(os.path.join(os.path.dirname(HOST), 'cluster.example.json'))
        self.assertEqual(missing(cfg, cluster.Cluster, 'cluster'), [])
        self.assertEqual(cluster.data_dir(cfg), '/srv/agentlab')
        self.assertEqual(cfg['agents'][0]['path'], '/srv/agentlab/agents/admin')


if __name__ == '__main__':
    unittest.main()
