import base64
import contextlib
import copy
import io
import itertools
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
import unittest
from unittest import mock

from sqlalchemy import Column, Integer, MetaData, Table, create_engine, insert, select

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from agentlab import agents as agents_cmd
from agentlab import (
    apply,
    cloudflare,
    config,
    convert,
    coolify,
    deploy,
    diskimages,
    disks,
    doctor,
    fsm,
    health,
    hostsfile,
    init,
    install,
    main,
    privileges,
    render,
    tomledit,
    util,
    wslhost,
    yaml,
)
from agentlab import status as status_cmd

# A database for the backup tests (SQLAlchemy is a test-only dependency; agentctl itself is stdlib-only).
ROWS = Table('t', MetaData(), Column('x', Integer))


def sqlite_db(path, *xs):
    engine = create_engine(f'sqlite:///{path}')
    try:
        ROWS.metadata.create_all(engine)
        with engine.begin() as c:
            c.execute(insert(ROWS), [{'x': x} for x in xs])
    finally:
        engine.dispose()


def sqlite_rows(path):
    engine = create_engine(f'sqlite:///{path}')
    try:
        with engine.connect() as c:
            return list(c.scalars(select(ROWS.c.x)))
    finally:
        engine.dispose()


def setUpModule():
    # tests that run apply on a WSL machine must not reach the real Windows task scheduler
    p = mock.patch.object(wslhost, 'is_wsl', return_value=False)
    p.start()
    unittest.addModuleCleanup(p.stop)


REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EXAMPLE = os.path.join(REPO, 'cluster.example.toml')

BASE = """
[cluster]
name = "test"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
data = "/srv/agentlab"
deploy = "compose"

[auth]
mode = "cloudflare-access"
admins = ["boss@example.com"]

[auth.cloudflare]
team = "example"

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"
owner = "omar@example.com"
"""


# public hostnames behind the sign-in page (pair hosts need it); BASE is the default, private network
PUBLIC = BASE.replace('team = "example"', 'team = "example"\nnetwork = "public"')


def raw(text=BASE, **sections):
    data = tomllib.loads(text)
    for path, value in sections.items():
        section, key = path.split('__')
        data.setdefault(section, {})[key] = value
    return data


def resolve(text=BASE, previous=None, **sections):
    return config.resolve(raw(text, **sections), previous)


def problems(text=BASE, **sections):
    try:
        resolve(text, **sections)
    except util.Failed as e:
        return str(e)
    return ''


class Config(unittest.TestCase):
    def test_example_resolves(self):
        with open(EXAMPLE, 'rb') as f:
            cfg = config.resolve(tomllib.load(f))
        self.assertEqual([a['id'] for a in cfg['agents']], ['admin', 'sara', 'sara-mobile'])
        self.assertEqual(cfg['auth']['ingress'], 'cloudflared')

    def test_the_example_renders_to_the_cluster_json_the_other_parts_test_with(self):
        # cluster.example.json is what the gate, the hub and the host load in their tests: a key renamed or reshaped
        # here fails until the golden (and so their tests) follow
        with open(EXAMPLE, 'rb') as f:
            cfg = config.resolve(tomllib.load(f))
        with open(os.path.join(REPO, 'cluster.example.json'), encoding='utf-8') as f:
            self.assertEqual(config.to_json(cfg), f.read())

    def test_auto_memory_is_the_ram_left_after_the_reserve_and_agents_may_use_all_of_it(self):
        sara = BASE.replace('owner = "sara@example.com"', 'owner = "sara@example.com"\nmemory = "8g"')
        with mock.patch.object(config, 'ram_bytes', return_value=32 * 2**30):
            cfg = resolve(sara, limits__total_memory='auto', limits__host_reserve='4g', defaults__memory='auto')
            self.assertEqual(cfg['limits']['total_memory'], '28672m')
            self.assertEqual({a['id']: a['memory'] for a in cfg['agents']}, {'sara': '8g', 'omar': '28672m'})
            self.assertEqual(resolve(limits__total_memory='auto')['limits']['total_memory'], '27852m')  # 15 %
            self.assertIn('under 1 GiB', problems(limits__total_memory='auto', limits__host_reserve='40g'))
        self.assertIn('0% to 99%', problems(limits__host_reserve='120%'))

    def test_machine_names_and_ips_only_where_people_reach_it_inside_their_network(self):
        tailnet = BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"').replace(
            'domain = "agents.example.com"', 'domain = "my-server"'
        )
        tailnet = tailnet.replace('hub_domain = "agents-hub.example.com"\n', '')
        self.assertEqual(problems(tailnet), '')
        self.assertEqual(problems(tailnet.replace('"my-server"', '"100.64.0.7"')), '')
        self.assertIn(
            'is not a hostname', problems(BASE.replace('domain = "agents.example.com"', 'domain = "my-server"'))
        )
        self.assertIn('is not a hostname', problems(tailnet.replace('"my-server"', '"my_server"')))

    def test_access_guide_examples_resolve(self):
        with open(os.path.join(os.path.dirname(EXAMPLE), 'skills', 'agentlab', 'references', 'access.md')) as f:
            guide = f.read()
        just_you = guide[guide.index('### Just you') :]
        text = (
            just_you.split('```toml\n', 1)[1].split('```', 1)[0].replace('[cluster]\n', '[cluster]\nname = "home"\n', 1)
        )
        cfg = config.resolve(tomllib.loads(text))
        self.assertEqual([a['publish'].get('t3') for a in cfg['agents']], [7101, 7111])

    def test_public_json_has_the_contract_shape_and_no_private_keys(self):
        out = json.loads(config.to_json(resolve()))
        for key in (
            'name',
            'domain',
            'hub_domain',
            'coolify_domain',
            'pair_domain',
            'agents',
            'auth',
            'storage',
            'limits',
            'android',
            'backups',
            'companions',
            'data',
            'deploy',
            'isolation',
            'timezone',
        ):
            self.assertIn(key, out)
        for key in config.PRIVATE:
            self.assertNotIn(key, out)
        self.assertEqual(
            set(out['auth']), {'mode', 'ingress', 'admins', 'allow_domains', 'cloudflare', 'tinyauth', 'hub_port'}
        )
        agent = out['agents'][0]
        self.assertEqual(agent['upstream'], 'http://agent-sara')
        self.assertEqual(agent['path'], '/srv/agentlab/agents/sara')
        self.assertEqual(agent['subnet'], '10.207.1.0/24')

    def test_every_problem_is_listed_at_once(self):
        text = BASE.replace('mode = "cloudflare-access"', 'mode = "magic"').replace('id = "omar"', 'id = "Omar"')
        found = problems(text, cluster__colour='blue')
        self.assertIn('mode must be one of', found)
        self.assertIn("id 'Omar'", found)
        self.assertIn("unknown key 'colour'", found)

    def test_required_and_reserved(self):
        self.assertIn('domain is required', problems(BASE.replace('domain = "agents.example.com"\n', '')))
        self.assertIn("id 'hub'", problems(BASE.replace('id = "omar"', 'id = "hub"')))
        self.assertEqual('', problems(BASE.replace('team = "example"', 'team = ""')))
        self.assertIn('team must be', problems(BASE.replace('team = "example"', 'team = "Not A Team"')))

    def test_ingress_must_suit_the_mode(self):
        self.assertIn('does not work with mode', problems(auth__ingress='public'))
        cfg = resolve(
            BASE.replace('mode = "cloudflare-access"', 'mode = "tinyauth"')
            + """
[auth.tinyauth]
domain = "login.example.com"
google_client_id_file = "/s/id"
google_client_secret_file = "/s/secret"
""",
            auth__ingress='cloudflared',
        )
        self.assertEqual(cfg['auth']['ingress'], 'cloudflared')

    def test_allow_domains(self):
        cfg = resolve(BASE, auth__allow_domains=['Example.com'])
        self.assertEqual(cfg['auth']['allow_domains'], ['example.com'])
        self.assertIn('allow_domains must be a list', problems(auth__allow_domains=['not a domain']))
        self.assertIn(
            'allow_domains works with',
            problems(BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"'), auth__allow_domains=['x.io']),
        )

    def test_owners_may_own_several_agents(self):
        cfg = resolve(BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"'))
        self.assertEqual({a['owner'] for a in cfg['agents']}, {'sara@example.com'})

    def test_subnets_stay_put(self):
        cfg = resolve(previous={'omar': 7})
        self.assertEqual(
            {a['id']: a['subnet'] for a in cfg['agents']}, {'sara': '10.207.1.0/24', 'omar': '10.207.7.0/24'}
        )
        again = resolve(previous=config.previous_subnets(config.public(cfg)))
        self.assertEqual([a['subnet'] for a in again['agents']], [a['subnet'] for a in cfg['agents']])

    def test_pair_domain_needs_the_id(self):
        self.assertIn('pair_domain', problems(PUBLIC, cluster__pair_domain='t3.example.com'))
        cfg = resolve(PUBLIC, cluster__pair_domain='{id}-t3.example.com')
        self.assertEqual(cfg['agents'][0]['pair_host'], 'sara-t3.example.com')

    def test_per_person_storage(self):
        text = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"')
        cfg = resolve(text, storage__mode='per-person', storage__person_sizes={'sara@example.com': '120G'})
        self.assertEqual(cfg['agents'][1]['path'], '/srv/agentlab/people/sara-example-com/omar')
        units = disks.units(cfg)
        self.assertEqual(
            [(u['image'], u['mount'], u['size']) for u in units],
            [('/srv/agentlab/disks/sara-example-com.img', '/srv/agentlab/people/sara-example-com', '120g')],
        )

    def test_shared_pool_image_override(self):
        cfg = resolve(storage__pool_size='100G', storage__pool_image='/opt/lab/agents-pool.img')
        self.assertEqual(disks.units(cfg)[0]['image'], '/opt/lab/agents-pool.img')
        self.assertEqual(disks.units(cfg)[0]['mount'], '/srv/agentlab/agents')
        self.assertEqual(disks.units(resolve()), [])

    def test_published_ports_only_for_one_person_without_a_gate(self):
        one = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"')
        text = one + '\n[agents.publish]\nt3 = 7101\n'
        self.assertIn('bypass the gate', problems(text))
        local = text.replace('mode = "cloudflare-access"', 'mode = "none"')
        cfg = resolve(local)
        self.assertEqual(cfg['agents'][1]['publish'], {'t3': 7101})
        two = (BASE + '\n[agents.publish]\nt3 = 7101\n').replace('mode = "cloudflare-access"', 'mode = "none"')
        self.assertIn('bypass the gate', problems(two))
        self.assertIn('unknown tool', problems(local.replace('t3 = 7101', 'ssh = 22')))

    def test_hostname_and_image_overrides(self):
        text = BASE.replace('id = "omar"', 'id = "omar"\nhostname = "box"\nimage = "mine/agent:1"')
        cfg = resolve(text)
        body = render.agent(cfg, cfg['agents'][1])['services']['agent']
        self.assertEqual((body['hostname'], body['image']), ('box', 'mine/agent:1'))
        self.assertNotIn('pull_policy', body)

    def test_color_is_optional_and_checked(self):
        cfg = resolve(BASE.replace('id = "omar"', 'id = "omar"\ncolor = "green"'))
        self.assertEqual([a['color'] for a in cfg['agents']], ['', 'green'])
        self.assertEqual(json.loads(config.to_json(cfg))['agents'][1]['color'], 'green')
        wrong = BASE.replace('id = "omar"', 'id = "omar"\ncolor = "mauve"')
        self.assertIn('must be one of green, pink', problems(wrong))


class DoctorHost(unittest.TestCase):
    def host(self, os_name, kernel, isolation='sysbox'):
        cfg = resolve(cluster__isolation=isolation)
        checks = health.Checks()
        with (
            mock.patch.object(doctor, '_os_name', return_value=os_name),
            mock.patch.object(doctor, '_kernel', return_value=kernel),
            mock.patch.object(wslhost, 'is_wsl', return_value=False),
            mock.patch.object(doctor, '_mem_total', return_value=256 * 2**30),
            mock.patch.object(doctor, 'storage'),
        ):
            doctor.host(cfg, checks)
        return {c['id']: c for c in checks.items}

    def test_debian_13_with_its_6_12_kernel_is_fine(self):
        got = self.host(('Debian GNU/Linux 13 (trixie)', 'debian', '13'), (6, 12))
        self.assertEqual((got['os']['ok'], got['kernel']['ok']), (True, True))

    def test_kernel_thresholds_for_sysbox(self):
        self.assertEqual(self.host(('Ubuntu', 'ubuntu', '24.04'), (5, 15))['kernel']['severity'], 'warning')
        self.assertEqual(self.host(('Ubuntu', 'ubuntu', '24.04'), (5, 10))['kernel']['severity'], 'error')
        self.assertTrue(self.host(('Ubuntu', 'ubuntu', '24.04'), (5, 10), 'unconfined')['kernel']['ok'])

    def test_a_base_package_added_after_the_install_is_named_with_its_fix(self):
        checks = health.Checks()
        with (
            mock.patch.object(doctor.preflight, 'problems', return_value=[]),
            mock.patch.object(doctor.preflight, 'missing_base', return_value=['btrfs-progs']),
        ):
            doctor.prerequisites(resolve(), checks)
        got = {c['id']: c for c in checks.items}['host-base']
        self.assertEqual((got['ok'], got['message']), (False, 'host packages not installed: btrfs-progs'))
        self.assertIn('sudo agentctl update', got['fix'])
        self.assertIn('apt-get install -y btrfs-progs', got['fix'])

    def test_an_old_sysbox_drop_in_is_flagged(self):
        with tempfile.TemporaryDirectory() as d:
            dropin = os.path.join(d, 'agentlab.conf')
            with open(dropin, 'w') as f:
                f.write('ExecStart=/usr/bin/sysbox-mgr --subid-range-size 262144\n')
            checks = health.Checks()
            with (
                mock.patch.object(doctor, 'OLD_SYSBOX_DROPIN', dropin),
                mock.patch.object(doctor, 'run', return_value=(0, '{"sysbox-runc":{}}')),
                mock.patch.object(doctor, '_active', return_value=True),
            ):
                doctor.sysbox(checks)
            got = {c['id']: c for c in checks.items}
            self.assertTrue(got['sysbox']['ok'])
            self.assertFalse(got['sysbox-dropin']['ok'])
            self.assertIn('agentctl install --only sysbox', got['sysbox-dropin']['fix'])

    def test_tasks_hung_dying_or_dumping_core_are_flagged_with_their_container(self):
        cid = 'a' * 64
        tasks = {  # pid: [(tid, state, flags, wchan)]
            '100': [('100', 'D', 0, 'wait_task_inactive'), ('101', 'D', 0x4, 'do_exit')],  # the qemu of #31
            '200': [('200', 'D', 0x4, 'do_exit')],  # dying while it flushes, gone on the second look
            '300': [('300', 'D', 0, 'io_schedule')],  # an ordinary disk wait
            '400': [('400', 'S', 0x4, 'do_wait')],
        }
        with tempfile.TemporaryDirectory() as proc:
            for pid, threads in tasks.items():
                for tid, state, flags, wchan in threads:
                    os.makedirs(f'{proc}/{pid}/task/{tid}')
                    with open(f'{proc}/{pid}/task/{tid}/stat', 'w') as f:
                        f.write(f'{tid} (qemu-system-x86) {state} 1 1 1 0 -1 {flags} 0 0\n')
                    with open(f'{proc}/{pid}/task/{tid}/wchan', 'w') as f:
                        f.write(wchan)
                with open(f'{proc}/{pid}/cgroup', 'w') as f:
                    f.write(f'0::/system.slice/docker-{cid}.scope\n')

            def recover(_):
                with open(f'{proc}/200/task/200/stat', 'w') as f:
                    f.write('200 (qemu-system-x86) R 1 1 1 0 -1 4 0 0\n')

            checks = health.Checks()
            with mock.patch.object(doctor, 'run', return_value=(0, f'{cid} agent-netzero\n')):
                doctor.stuck(checks, proc, sleep=recover)
        (got,) = checks.items
        self.assertEqual((got['id'], got['severity']), ('stuck-tasks', 'warning'))
        self.assertEqual(
            got['message'], 'stuck in the kernel, unkillable: pid 100 qemu-system-x86 (dumping core, agent-netzero)'
        )
        self.assertIn('forced reset', got['fix'])

    def test_no_stuck_tasks_no_check(self):
        with tempfile.TemporaryDirectory() as proc:
            checks = health.Checks()
            doctor.stuck(checks, proc, sleep=self.fail)
        self.assertEqual(checks.items, [])


class Migration(unittest.TestCase):
    ONE = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"').replace(
        'mode = "cloudflare-access"', 'mode = "tailscale"'
    )

    def test_the_python_services_stop_on_sigterm(self):
        services = render.core(resolve(self.ONE))['services']
        self.assertTrue(services['hub']['init'] and services['gate']['init'])

    def test_published_hub_names_its_one_owner(self):
        cfg = resolve(self.ONE, hub__publish=7190, cluster__publish_address='0.0.0.0')
        hub = render.core(cfg)['services']['hub']
        self.assertEqual(hub['ports'], ['0.0.0.0:7190:8080'])
        self.assertEqual(hub['environment']['HUB_PUBLISHED_OWNER'], 'sara@example.com')
        self.assertEqual(json.loads(config.to_json(cfg))['hub']['publish'], 7190)
        self.assertIn('bypass the gate', problems(hub__publish=7190))

    def test_published_ports_leave_tailscale_alone(self):
        cfg = resolve(self.ONE, hub__publish=7190)
        self.assertFalse(config.ports_only(cfg))
        for i, a in enumerate(cfg['agents']):
            a['publish'] = {'t3': 7101 + 10 * i}
        self.assertTrue(config.ports_only(cfg))
        self.assertEqual(install.step_env(cfg, '/etc/agentlab/cluster.toml')['AGENTLAB_SERVE'], '')
        env = render.agent(cfg, cfg['agents'][0])['services']['agent']['environment']
        self.assertEqual(env['AGENTLAB_PUBLISHED'], 't3=7101')
        self.assertEqual(env['AGENTLAB_PUBLISHED_HUB'], '7190')
        checks = health.Checks()
        with mock.patch.object(doctor, 'tailscale_cli', return_value=None):
            doctor._tailscale(cfg, checks)
        ids = {c['id'] for c in checks.items}
        self.assertIn('tailscale-ports', ids)
        self.assertFalse(ids & {'tailscale-serve', 'tailscale-https'})

    def test_extra_secrets_mount_into_the_hub(self):
        hub = render.core(resolve(self.ONE))['services']['hub']
        self.assertNotIn('HUB_EXTRA_SECRETS', hub['environment'])
        cfg = resolve(
            self.ONE,
            hub__extra_secrets='/srv/other/secrets/',
            hub__extra_secrets_map='/srv/other/map.json',
            hub__extra_secrets_label='Homelab',
        )
        hub = render.core(cfg)['services']['hub']
        self.assertIn('/srv/other/secrets:/extra-secrets', hub['volumes'])
        self.assertIn('/srv/other/map.json:/extra-secrets-map.json:ro', hub['volumes'])
        self.assertEqual(hub['environment']['HUB_EXTRA_SECRETS_LABEL'], 'Homelab')
        self.assertEqual(
            json.loads(config.to_json(cfg))['hub']['extra_secrets'],
            {'folder': '/srv/other/secrets', 'map': '/srv/other/map.json', 'label': 'Homelab'},
        )
        self.assertIn('must be an absolute path', problems(hub__extra_secrets='secrets'))
        self.assertIn('needs extra_secrets', problems(hub__extra_secrets_map='/srv/map.json'))

    def test_nightly_backups_can_be_off(self):
        self.assertTrue(resolve()['backups']['enabled'])
        cfg = resolve(backups__enabled=False)
        self.assertFalse(json.loads(config.to_json(cfg))['backups']['enabled'])
        self.assertEqual(install.step_env(cfg, '/etc/agentlab/cluster.toml')['AGENTLAB_BACKUPS'], '')
        self.assertIn('[backups] enabled must be true or false', problems(backups__enabled='no'))

    def test_phone_pushes_and_hub_state_on_the_host(self):
        hub = render.core(resolve(self.ONE))['services']['hub']
        self.assertNotIn('BARK_URL', hub['environment'])
        self.assertIn('/srv/agentlab/hub/data:/data', hub['volumes'])
        self.assertNotIn('volumes', render.core(resolve(self.ONE)))
        cfg = resolve(self.ONE, hub__bark_url='http://host.docker.internal:7192/', hub__bark_public='http://phone:7192')
        hub = render.core(cfg)['services']['hub']
        self.assertEqual(hub['environment']['BARK_URL'], 'http://host.docker.internal:7192')
        self.assertEqual(hub['environment']['BARK_PUBLIC'], 'http://phone:7192')
        self.assertIn('host.docker.internal:host-gateway', hub['extra_hosts'])
        self.assertNotIn('bark', json.loads(config.to_json(cfg)))
        self.assertIn('bark_url', problems(self.ONE, hub__bark_url='host:7192'))
        self.assertNotIn('agentlab-bark', render.stacks(cfg))  # a Bark server elsewhere: none of agentlab's own

    def test_agentlab_can_run_the_bark_server_itself_in_a_stack_of_its_own(self):
        cfg = resolve(self.ONE, hub__bark_port=7192, hub__bark_public='http://phone:7192')
        self.assertEqual(list(render.stacks(cfg))[:2], ['agentlab-core', 'agentlab-bark'])
        self.assertEqual(coolify.environment_of('bark', None, cfg), 'core')
        bark = render.bark(cfg)['services']['bark']
        self.assertEqual(bark['ports'], ['7192:8080'])  # every interface: the phone registers with it directly
        self.assertIn('/srv/agentlab/bark:/data', bark['volumes'])
        self.assertNotIn('entrypoint', bark)  # no password: the Bark app's own test pushes work too
        hub = render.core(cfg)['services']['hub']
        self.assertEqual(hub['environment']['BARK_URL'], 'http://host.docker.internal:7192')  # the hub finds it
        self.assertIn('compose/agentlab-bark/docker-compose.yml', render.all_files(cfg))
        self.assertIn('[hub] bark_port: 70000 is not a port number', problems(self.ONE, hub__bark_port=70000))

    def test_on_a_private_network_bark_is_a_private_name_with_no_gate_and_no_open_port(self):
        https = BASE.replace('team = "example"', 'team = "example"\nhttps = true')
        cfg = resolve(https, hub__bark_port=7192, cloudflare__zone='example.com')
        self.assertEqual(cfg['bark']['hostname'], 'bark.example.com')
        self.assertEqual(cfg['bark']['public'], 'https://bark.example.com')  # what the hub hands the phone
        self.assertEqual(cfg['bark']['url'], 'http://bark:8080')  # the hub reaches it on the edge network
        self.assertIn('bark.example.com', render.private_names(cfg))  # a hostname route, an edge alias, extra_hosts
        self.assertNotIn('bark.example.com', cloudflare.private_hosts(cfg))  # never in the Access application
        self.assertNotIn('bark.example.com', render.public_hosts(cfg))  # never a public hostname
        self.assertIn(f'bark.example.com:{render.EDGE_IP}', render.core(cfg)['services']['cloudflared']['extra_hosts'])
        bark = render.bark(cfg)
        self.assertEqual(bark['services']['bark']['ports'], ['127.0.0.1:7192:8080'])
        self.assertEqual(bark['services']['bark']['networks'], {'agentlab-edge': {'aliases': ['bark']}})
        self.assertEqual(bark['networks'], {'agentlab-edge': {'external': True, 'name': 'agentlab-edge'}})
        dynamic = render.edge(cfg)['http']
        router = dynamic['routers']['bark']
        self.assertEqual(router['rule'], 'Host(`bark.example.com`)')
        self.assertEqual(router['entryPoints'], ['websecure'])
        self.assertEqual(router['tls'], {'certResolver': 'le', 'domains': [{'main': '*.example.com'}]})  # same cert
        self.assertEqual(router['middlewares'], ['strip'])  # no gate, no Access login
        self.assertEqual(dynamic['services']['bark']['loadBalancer']['servers'], [{'url': 'http://bark:8080'}])
        plain = resolve(hub__bark_port=7192, hub__bark_hostname='push.example.com')
        self.assertEqual(plain['bark']['public'], 'http://push.example.com')
        self.assertEqual(render.edge(plain)['http']['routers']['bark']['entryPoints'], ['ingress'])
        self.assertEqual(resolve(hub__bark_port=7192)['bark']['hostname'], 'bark.example.com')  # zone unset yet
        self.assertIn('collides', problems(hub__bark_port=7192, hub__bark_hostname='agents-hub.example.com'))
        self.assertIn('needs bark_port', problems(hub__bark_hostname='bark.example.com'))
        self.assertIn('needs bark_port', problems(PUBLIC, hub__bark_port=7192, hub__bark_hostname='bark.example.com'))
        self.assertEqual(resolve(PUBLIC, hub__bark_port=7192)['bark']['hostname'], '')  # public: no private name

    def test_doctor_warns_when_phones_are_handed_a_bark_address_the_tunnel_does_not_route(self):
        def check(**over):
            c = health.Checks()
            doctor._bark(resolve(hub__bark_port=7192, **over), c)
            return c.items[0]

        self.assertTrue(check()['ok'])
        bad = check(hub__bark_public='http://203.0.113.7:7192')
        self.assertFalse(bad['ok'])
        self.assertEqual(bad['severity'], 'warning')
        self.assertIn('remove [hub] bark_public', bad['fix'])

    def test_the_hub_mounts_the_storage_root_not_each_agent(self):
        hub = render.core(resolve(self.ONE))['services']['hub']
        self.assertIn('/srv/agentlab/agents:/srv/agentlab/agents', hub['volumes'])  # no propagation: WSL refuses it
        more = resolve(self.ONE.replace('id = "sara"', 'id = "sara2"'))
        self.assertEqual(render.core(more)['services']['hub']['volumes'], hub['volumes'])
        hub = render.core(resolve(self.ONE, storage__mode='per-person'))['services']['hub']
        self.assertIn('/srv/agentlab/people:/srv/agentlab/people', hub['volumes'])
        self.assertIn('/srv/agentlab/people/sara-example-com:/srv/agentlab/people/sara-example-com', hub['volumes'])
        same_person = resolve(self.ONE.replace('id = "sara"', 'id = "sara2"'), storage__mode='per-person')
        self.assertEqual(render.core(same_person)['services']['hub']['volumes'], hub['volumes'])

    def test_a_new_agent_is_published_like_the_others(self):
        from agentlab import agents  # noqa: PLC0415

        text = self.ONE.replace('mode = "cloudflare-access"', 'mode = "none"')
        text += '\n[agents.publish]\nt3 = 7111\naccounts = 7112\nfiles = 7115\n\n[hub]\npublish = 7190\n'
        cfg = config.loads(text)
        self.assertEqual(agents.next_ports(cfg), {'t3': 7121, 'accounts': 7122, 'files': 7125})
        added = tomledit.add_agent(text, 'lina', 'sara@example.com', None, agents.next_ports(cfg))
        self.assertEqual(config.loads(added)['agents'][-1]['publish'], {'t3': 7121, 'accounts': 7122, 'files': 7125})
        self.assertEqual(agents.next_ports(resolve(self.ONE)), {})

    def test_tailscale_hub_address_carries_its_port(self):
        one = self.ONE.replace('hub_domain = "agents-hub.example.com"\n', '')
        env = render.agent(resolve(one), resolve(one)['agents'][0])['services']['agent']['environment']
        self.assertEqual(env['AGENTLAB_HUB_DOMAIN'], 'agents.example.com:8443')
        env = render.agent(self.cfg_cf(), self.cfg_cf()['agents'][0])['services']['agent']['environment']
        self.assertEqual(env['AGENTLAB_HUB_DOMAIN'], 'agents-hub.example.com')

    @staticmethod
    def cfg_cf():
        return resolve()

    def test_apply_takes_agents_off_extra_networks(self):
        from agentlab import deploy  # noqa: PLC0415

        cfg = resolve(self.ONE)
        plan = util.Plan(dry=True)

        def fake_run(cmd, check=True):
            if cmd[:2] == ['docker', 'ps']:
                return 0, 'c1' if 'label=com.docker.compose.project=agentlab-agent-sara' in cmd else ''
            return 0, json.dumps({'agentlab-sara': {}, 'coolifyuuid': {}})

        with mock.patch('agentlab.deploy.run', fake_run), contextlib.redirect_stdout(io.StringIO()):
            start = len(util.OUT.changes)
            deploy.isolate(cfg, plan)
        cmds = [c['command'] for c in util.OUT.changes[start:]]
        self.assertEqual(cmds, [['docker', 'network', 'disconnect', 'coolifyuuid', 'c1']])

    def test_coolify_plain_text_answers(self):
        from agentlab import coolify  # noqa: PLC0415

        class Reply(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        with tempfile.NamedTemporaryFile('w', suffix='.token') as tok:
            tok.write('t')
            tok.flush()
            cfg = resolve(coolify__token_file=tok.name)
            api = coolify.Api(cfg, opener=lambda req, timeout: Reply(b'4.5.3'))
            self.assertEqual(api.call('GET', '/version'), '4.5.3')
            api = coolify.Api(cfg, opener=lambda req, timeout: Reply(b'[{"uuid": "u"}]'))
            self.assertEqual(api.call('GET', '/servers'), [{'uuid': 'u'}])

    def test_backups_keep_the_hub_state(self):
        import datetime  # noqa: PLC0415

        from agentlab import backup  # noqa: PLC0415

        with tempfile.TemporaryDirectory() as d:
            cfg = resolve(self.ONE, cluster__data=d)
            os.makedirs(f'{d}/hub/data')
            with open(f'{d}/hub/data/notify.json', 'w') as f:
                f.write('{"device": "x"}')
            t3 = f'{cfg["agents"][0]["path"]}/home/.t3/userdata'
            os.makedirs(t3)
            sqlite_db(f'{t3}/statev2.sqlite', 1)
            toml = f'{d}/cluster.toml'
            with open(toml, 'w') as f:
                f.write(self.ONE)
            with mock.patch('agentlab.backup.need_root'), mock.patch('agentlab.backup.say'):
                out = backup.run(cfg, toml, today=datetime.date(2026, 1, 2))
            self.assertEqual(out['databases'], 1)
            with open(f'{d}/backups/2026-01-02/hub/notify.json') as f:
                self.assertEqual(json.load(f), {'device': 'x'})

    def test_backups_skip_empty_files(self):
        from agentlab import backup  # noqa: PLC0415

        with tempfile.TemporaryDirectory() as d:
            open(f'{d}/server-owner.sqlite', 'w').close()  # T3's single-instance lock: 0 bytes
            with open(f'{d}/state.sqlite', 'wb') as f:
                f.write(b'SQLite format 3\0')
            self.assertEqual(backup.databases(d), ['state.sqlite'])

    def test_a_change_stuck_behind_the_lock_gives_up_naming_the_holder(self):
        import fcntl  # noqa: PLC0415

        with tempfile.TemporaryDirectory() as d:
            path = f'{d}/lock'
            with open(path, 'w') as held:
                held.write('4242 backup run\n')
                held.flush()
                fcntl.flock(held, fcntl.LOCK_EX)
                args = mock.Mock(cmd='apply', dry_run=False, action='')
                with (
                    mock.patch.object(main, 'LOCK', path),
                    mock.patch.object(main, 'say'),
                    self.assertRaises(util.Failed) as e,
                ):
                    main.one_at_a_time(args, wait_s=0)
                self.assertIn('pid 4242 (agentctl backup run)', str(e.exception))
            with mock.patch.object(main, 'LOCK', path):
                f = main.one_at_a_time(args, wait_s=0)
            with open(path) as got:
                self.assertTrue(got.read().startswith(f'{os.getpid()} '))
            f.close()

    def test_a_locked_database_fails_its_copy_instead_of_hanging_the_backup(self):
        import sqlite3  # noqa: PLC0415

        from agentlab import backup  # noqa: PLC0415
        from sqlalchemy.pool import NullPool  # noqa: PLC0415

        with tempfile.TemporaryDirectory() as d:
            sqlite_db(f'{d}/a.db', 1)
            # the driver itself opens a write with BEGIN EXCLUSIVE, held as by a process that never lets go
            locker = create_engine(
                'sqlite://',
                creator=lambda: sqlite3.connect(f'{d}/a.db', isolation_level='EXCLUSIVE'),
                poolclass=NullPool,
            )
            with locker.connect() as held:
                held.execute(insert(ROWS).values(x=2))
                started = time.monotonic()
                with (
                    mock.patch.object(backup, 'BUSY_S', 0.2),
                    self.assertRaisesRegex(sqlite3.OperationalError, 'gave up after 0.2 s'),
                ):
                    backup.copy_db(f'{d}/a.db', f'{d}/out/a.db')
                self.assertLess(time.monotonic() - started, 5)
                self.assertEqual(os.listdir(f'{d}/out'), [])  # no half copy left behind
                held.rollback()
            backup.copy_db(f'{d}/a.db', f'{d}/out/a.db')
            self.assertEqual(sqlite_rows(f'{d}/out/a.db'), [1])

    def test_extra_stacks(self):
        cfg = resolve(hub__extra_stacks=['media-arr', 'media_jellyfin'])
        self.assertEqual(json.loads(config.to_json(cfg))['hub']['extra_stacks'], ['media-arr', 'media_jellyfin'])
        self.assertIn('extra_stacks', problems(hub__extra_stacks=['../etc']))

    def test_adopt_only_signed_in_agents(self):
        with tempfile.TemporaryDirectory() as d:
            signed, fresh = {'id': 'a', 'path': f'{d}/a'}, {'id': 'b', 'path': f'{d}/b'}
            os.makedirs(f'{d}/a/home/.codex')
            os.makedirs(f'{d}/b/home')
            with open(f'{d}/a/home/.codex/auth.json', 'w') as f:
                f.write('{}')
            with open(f'{d}/b/home/.claude.json', 'w') as f:
                f.write('{"numStartups": 1}')
            with (
                mock.patch('os.fchown'),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                self.assertTrue(apply.adopt(signed, util.Plan(False)))
                self.assertFalse(apply.adopt(signed, util.Plan(False)))
                self.assertFalse(apply.adopt(fresh, util.Plan(False)))
            self.assertTrue(os.path.isfile(f'{d}/a/home/.config/agent/onboarded'))
            self.assertFalse(os.path.exists(f'{d}/b/home/.config'))
            with open(f'{d}/b/home/.claude.json', 'w') as f:
                f.write('{"oauthAccount": {"emailAddress": "sara@example.com"}}')
            self.assertTrue(apply.signed_in(f'{d}/b/home'))


class Rendering(unittest.TestCase):
    def setUp(self):
        self.cfg = resolve(
            PUBLIC, cluster__pair_domain='{id}-t3.example.com', cluster__coolify_domain='agents-coolify.example.com'
        )
        self.edge = render.edge(self.cfg)
        self.routers = self.edge['http']['routers']
        self.middlewares = self.edge['http']['middlewares']

    def test_pass_one_strips_then_checks_then_hands_to_pass_two(self):
        ingress = {n: r for n, r in self.routers.items() if r['entryPoints'] != ['routed']}
        self.assertTrue(ingress)
        for name, r in ingress.items():
            first = self.middlewares[r['middlewares'][0]]['headers']['customRequestHeaders']
            for header in render.CLIENT_HEADERS:
                if header != 'X-Agentlab-Site':
                    self.assertEqual(first[header], '', f'{name} keeps a client {header}')
            if name.startswith('pair-'):
                self.assertTrue(r['service'].endswith('-t3'))
                self.assertEqual(len(r['middlewares']), 1)
                continue
            self.assertEqual(r['service'], 'pass2')
            self.assertEqual(r['middlewares'][-1], 'gate', name)
            self.assertIn(first['X-Agentlab-Site'], ('agent', 'hub', 'coolify'))

    def test_gate_answer_is_passed_on(self):
        self.assertEqual(self.middlewares['gate']['forwardAuth']['authResponseHeaders'], render.IDENTITY)
        self.assertEqual(self.middlewares['gate']['forwardAuth']['address'], 'http://gate:8080/verify')

    def test_pass_two_is_only_reachable_inside_the_edge(self):
        command = render.edge_service(self.cfg)['command']
        self.assertIn('--entrypoints.routed.address=127.0.0.1:8089', command)
        for name, r in self.routers.items():
            if r['service'] != 'pass2' and not name.startswith('pair-'):
                self.assertEqual(r['entryPoints'], ['routed'], name)
        for r in self.routers.values():
            if r['entryPoints'] == ['routed']:
                self.assertIn('Header(`X-Agentlab-Site`', r['rule'])

    def test_agent_routes_follow_the_gate(self):
        r = self.routers['sara-t3']
        self.assertIn('Header(`X-Agentlab-Agent`, `sara`)', r['rule'])
        self.assertGreater(self.routers['sara-accounts']['priority'], self.routers['menu']['priority'])
        self.assertGreater(self.routers['menu']['priority'], r['priority'])
        self.assertEqual(self.routers['sara-accounts']['middlewares'], ['strip-accounts'])
        self.assertNotIn('middlewares', self.routers['sara-terminal'])

    def test_edge_listens_on_loopback_only(self):
        self.assertEqual(render.edge_service(self.cfg)['ports'], ['127.0.0.1:8088:8088'])

    def test_agents_publish_nothing_and_have_a_fixed_address(self):
        body = render.agent(self.cfg, self.cfg['agents'][0])
        svc = body['services']['agent']
        self.assertNotIn('ports', svc)
        self.assertEqual(svc['networks']['agentlab-sara']['ipv4_address'], '10.207.1.2')
        self.assertEqual(svc['networks']['agentlab-sara']['interface_name'], 'veth-agentlab')  # not advertised by T3
        self.assertEqual(svc['runtime'], 'sysbox-runc')
        self.assertNotIn('security_opt', svc)
        self.assertNotIn('user', svc)
        self.assertEqual(svc['environment']['AGENTLAB_ISOLATION'], 'sysbox')
        self.assertIn('/dev/net/tun', svc['devices'])
        self.assertEqual(body['networks'], {'agentlab-sara': {'external': True, 'name': 'agentlab-sara'}})
        for key in (
            'AGENT_ID',
            'AGENT_OWNER',
            'AGENTLAB_DOMAIN',
            'AGENTLAB_HUB_DOMAIN',
            'AGENTLAB_PAIR_HOST',
            'AGENTLAB_AUTH_MODE',
            'ANDROID_ENABLED',
            'ANDROID_SYSTEM_IMAGE',
        ):
            self.assertIn(key, svc['environment'])

    def test_file_manager_sidecar(self):
        stack = render.agent(self.cfg, self.cfg['agents'][0])['services']
        files = stack['files']
        self.assertEqual(files['image'], render.FILEBROWSER)
        self.assertEqual(files['user'], '1000:1000')
        self.assertEqual(list(files['networks']), ['agentlab-sara'])
        self.assertIn('/srv/agentlab/agents/sara/home:/home-agent:ro', files['volumes'])
        self.assertIn('/srv/agentlab/agents/sara/workspace:/workspace', files['volumes'])
        self.assertNotIn('ports', files)
        r = self.routers['sara-files']
        self.assertIn('PathPrefix(`/_agentlab/files`)', r['rule'])
        self.assertNotIn('middlewares', r)
        self.assertEqual(
            self.edge['http']['services']['sara-files']['loadBalancer']['servers'], [{'url': 'http://files-sara:80'}]
        )
        conf = render.files_config(self.cfg)
        for line in ('baseURL: /_agentlab/files', 'noauth: true', 'showHidden: true', 'folderName: node_modules'):
            self.assertIn(line, conf)

    def test_unconfined_and_android(self):
        cfg = resolve(cluster__isolation='unconfined', android__enabled=True)
        with mock.patch.object(render, 'kvm_gid', return_value=993):
            svc = render.agent(cfg, cfg['agents'][0])['services']['agent']
        self.assertNotIn('runtime', svc)
        self.assertIn('seccomp=unconfined', svc['security_opt'])
        self.assertEqual(svc['environment']['AGENTLAB_ISOLATION'], 'unconfined')
        self.assertIn('/dev/kvm', svc['devices'])
        self.assertEqual(svc['group_add'], ['993'])
        self.assertTrue(any(v.endswith(':/opt/android-sdk:ro') for v in svc['volumes']))

    def test_tinyauth_runs_before_the_gate(self):
        cfg = resolve(
            BASE.replace('mode = "cloudflare-access"', 'mode = "tinyauth"')
            + """
[auth.tinyauth]
domain = "login.example.com"
google_client_id_file = "/s/id"
google_client_secret_file = "/s/secret"
"""
        )
        edge = render.edge(cfg)
        self.assertEqual(edge['http']['routers']['in-agent']['middlewares'], ['site-agent', 'tinyauth', 'gate'])
        self.assertIn('Remote-Email', edge['http']['middlewares']['site-agent']['headers']['customRequestHeaders'])
        self.assertEqual(edge['http']['routers']['in-agent']['tls'], {'certResolver': 'le'})
        core = render.core(cfg)['services']
        self.assertIn('v5.1.3', core['tinyauth']['image'])
        self.assertIn('boss@example.com', core['tinyauth']['environment']['OAUTH_WHITELIST'])
        self.assertIn('80:80', core['edge']['ports'])
        cfg['auth']['allow_domains'] = ['example.com']
        whitelist = render.core(cfg)['services']['tinyauth']['environment']['OAUTH_WHITELIST'].split(',')
        self.assertIn('boss@example.com', whitelist)
        self.assertIn(r'/^[^@]+@example\.com$/', whitelist)

    def test_tailscale_uses_entrypoints_not_hosts(self):
        cfg = resolve(
            BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"').replace(
                'hub_domain = "agents-hub.example.com"\n', ''
            )
        )
        self.assertEqual(cfg['hub_domain'], cfg['domain'])
        routers = render.edge(cfg)['http']['routers']
        self.assertEqual(routers['in-hub']['entryPoints'], ['hubingress'])
        self.assertEqual(routers['in-agent']['entryPoints'], ['ingress'])
        self.assertIn('127.0.0.1:8090:8090', render.edge_service(cfg)['ports'])

    def test_published_ports_render(self):
        text = (
            BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"').replace(
                'mode = "cloudflare-access"', 'mode = "none"'
            )
            + '\n[agents.publish]\nt3 = 7101\nterminal = 7104\nfiles = 7105\n'
        )
        cfg = resolve(text, cluster__publish_address='0.0.0.0', hub__publish=7190)
        services = render.agent(cfg, cfg['agents'][1])['services']
        self.assertEqual(services['agent']['ports'], ['0.0.0.0:7101:3773', '0.0.0.0:7104:7681'])
        self.assertEqual(services['files']['ports'], ['0.0.0.0:7105:80'])
        self.assertEqual(render.core(cfg)['services']['hub']['ports'], ['0.0.0.0:7190:8080'])

    def test_firewall_names_every_agent(self):
        rules = render.firewall(self.cfg)
        self.assertIn('elements = { 10.207.1.2, 10.207.2.2 }', rules)
        self.assertIn('ip daddr 10.207.0.0/16 ct state new counter drop', rules)
        self.assertIn('ip saddr @agents ct state established,related accept', rules)
        self.assertTrue(rules.index('delete table inet agentlab') < rules.index('table inet agentlab {'))

    def test_companion_runs_the_agents_checkout_read_only(self):
        cfg = resolve(BASE + '\n[[companions]]\nname = "helper"\nagent = "sara"\n')
        svc = render.companion(cfg, cfg['companions'][0])['services']['companion']
        self.assertIn('/srv/agentlab/agents/sara/workspace/companions/helper:/app:ro', svc['volumes'])
        self.assertEqual(svc['restart'], 'on-failure')
        self.assertEqual(svc['user'], '1000:1000')
        self.assertEqual(svc['environment']['COMPANION_APPS'], 'slack')
        self.assertEqual(
            apply.companion_list(cfg, cfg['agents'][0]),
            [{'name': 'helper', 'display_name': 'helper', 'apps': ['slack']}],
        )

    def test_the_containers_environment_names(self):
        with open(EXAMPLE, 'rb') as f:
            example = tomllib.load(f)
        example['companions'] = [{'name': 'helper', 'agent': 'admin', 'apps': ['slack', 'telegram']}]
        with mock.patch.object(config, 'load_state', return_value={'companions': [], 'seeded': []}):
            cfg = config.resolve(example)
        core = render.core(cfg)['services']
        self.assertEqual(sorted(core['gate']['environment']), ['AGENTLAB_CLUSTER', 'GATE_SECRETS', 'TZ'])
        self.assertEqual(sorted(core['hub']['environment']), ['HUB_CONFIG', 'PYTHONUNBUFFERED', 'TZ'])
        self.assertEqual(
            sorted(render.agent(cfg, cfg['agents'][0])['services']['agent']['environment']),
            [
                'AGENTLAB_AUTH_MODE',
                'AGENTLAB_DOMAIN',
                'AGENTLAB_HUB_DOMAIN',
                'AGENTLAB_ISOLATION',
                'AGENTLAB_ON_BUSY',
                'AGENTLAB_PAIR_HOST',
                'AGENTLAB_PUBLISHED',
                'AGENTLAB_PUBLISHED_HUB',
                'AGENTLAB_UPDATE_HOURS',
                'AGENTLAB_UPDATE_WAIT_HOURS',
                'AGENTLAB_WAIT_NETWORK',
                'AGENT_ID',
                'AGENT_OWNER',
                'ANDROID_ENABLED',
                'ANDROID_SDK_ROOT',
                'ANDROID_SYSTEM_IMAGE',
                'TZ',
            ],
        )
        self.assertEqual(
            sorted(render.companion(cfg, cfg['companions'][0])['services']['companion']['environment']),
            ['COMPANION_AGENT', 'COMPANION_APPS', 'COMPANION_ID', 'COMPANION_NAME', 'TZ'],
        )

    def test_a_companion_on_several_apps_tells_its_container_home_first_and_bad_lists_are_refused(self):
        cfg = resolve(BASE + '\n[[companions]]\nname = "both"\nagent = "sara"\napps = ["telegram", "slack"]\n')
        svc = render.companion(cfg, cfg['companions'][0])['services']['companion']
        self.assertEqual(svc['environment']['COMPANION_APPS'], 'telegram,slack')
        self.assertNotIn('COMPANION_APP', svc['environment'])
        self.assertEqual(apply.companion_list(cfg, cfg['agents'][0])[0]['apps'], ['telegram', 'slack'])
        for bad, why in (
            ('apps = ["irc"]', 'not one of'),
            ('apps = []', 'non-empty list'),
            ('apps = "slack"', 'non-empty list'),
            ('apps = ["slack", "slack"]', 'twice'),
            ('app = "telegram"', "unknown key 'app'"),
            ('kind = "telegram"', "unknown key 'kind'"),
        ):
            self.assertIn(why, problems(BASE + f'\n[[companions]]\nname = "x"\nagent = "sara"\n{bad}\n'), bad)

    def test_a_cluster_toml_from_before_apps_is_rewritten_so_an_unattended_update_goes_on(self):
        old = '[[companions]]\nname = "leafy"\nagent = "sara"\nkind = "slack"    # its app\n\n[agents]\nkind = "x"\n'
        self.assertEqual(
            config.migrate(old),
            '[[companions]]\nname = "leafy"\nagent = "sara"\napps = ["slack"]    # its app\n\n[agents]\nkind = "x"\n',
        )
        self.assertEqual(config.migrate('[[companions]]\napp = "telegram"\n'), '[[companions]]\napps = ["telegram"]\n')
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'cluster.toml')
            with open(path, 'w') as f:
                f.write(BASE + '\n[[companions]]\nname = "leafy"\nagent = "sara"\nkind = "slack"\n')
            with mock.patch.object(config, 'load_state', return_value={'companions': [], 'seeded': []}):
                cfg = config.load(path)
            self.assertEqual(cfg['companions'][0]['apps'], ['slack'])
            with open(path) as f:
                self.assertIn('apps = ["slack"]', f.read())
            self.assertTrue(os.path.exists(path + '.before-migrate'))

    def test_the_state_file_from_before_apps_is_migrated(self):
        entries = [
            {'name': 'old', 'agent': 'sara', 'display_name': 'Old', 'kind': 'telegram'},
            {'name': 'older', 'agent': 'sara', 'display_name': 'Older'},
            {'name': 'leafy', 'agent': 'sara', 'app': 'slack', 'kind': 'slack'},
            {'name': 'new', 'agent': 'sara', 'apps': ['slack', 'telegram']},
            {'name': 'broken', 'agent': 'sara', 'apps': ['irc']},
        ]
        got = config.from_state(entries, ['sara'])
        self.assertEqual(
            [(c['name'], c['apps']) for c in got],
            [('old', ['telegram']), ('older', ['slack']), ('leafy', ['slack']), ('new', ['slack', 'telegram'])],
        )

    def test_one_agent_runs_a_slack_and_a_telegram_companion_side_by_side(self):
        cfg = resolve(
            BASE
            + '\n[[companions]]\nname = "slacker"\nagent = "sara"\napps = ["slack"]\n'
            + '\n[[companions]]\nname = "gram"\nagent = "sara"\napps = ["telegram"]\n'
        )
        slack, tg = cfg['companions']
        svcs = {c['name']: render.companion(cfg, c) for c in (slack, tg)}
        self.assertNotEqual(svcs['slacker'], svcs['gram'])
        envs = {n: s['services']['companion']['environment'] for n, s in svcs.items()}
        self.assertEqual((envs['slacker']['COMPANION_APPS'], envs['gram']['COMPANION_APPS']), ('slack', 'telegram'))
        self.assertEqual((envs['slacker']['COMPANION_ID'], envs['gram']['COMPANION_ID']), ('slacker', 'gram'))
        self.assertEqual({e['COMPANION_AGENT'] for e in envs.values()}, {'sara'})
        vols = {n: s['services']['companion']['volumes'] for n, s in svcs.items()}
        for n in ('slacker', 'gram'):
            self.assertIn(f'/srv/agentlab/agents/sara/workspace/companions/{n}:/app:ro', vols[n])
            self.assertIn(f'/srv/agentlab/companions/{n}:/data', vols[n])
            self.assertTrue(any(v.startswith(f'/srv/agentlab/secrets/companions/{n}:') for v in vols[n]), vols[n])
        self.assertEqual(
            apply.companion_list(cfg, cfg['agents'][0]),
            [
                {'name': 'slacker', 'display_name': 'slacker', 'apps': ['slack']},
                {'name': 'gram', 'display_name': 'gram', 'apps': ['telegram']},
            ],
        )
        stacks = render.stacks(cfg)
        self.assertEqual({'agentlab-companion-slacker', 'agentlab-companion-gram'} - set(stacks), set())
        self.assertEqual([set(s['services']) for s in svcs.values()], [{'companion'}, {'companion'}])  # no bridge

    def test_a_whatsapp_companion_runs_its_bridge_on_a_network_only_the_two_share(self):
        cfg = resolve(BASE + '\n[[companions]]\nname = "leafy"\nagent = "sara"\napps = ["slack", "whatsapp"]\n')
        doc = render.companion(cfg, cfg['companions'][0])
        comp, bridge = doc['services']['companion'], doc['services']['whatsapp']
        self.assertEqual(comp['networks'], {'agentlab-sara': {'aliases': ['companion-leafy']}, 'whatsapp': {}})
        self.assertEqual(bridge['networks'], ['whatsapp'])  # not the agent's: the agent can never send as the owner
        self.assertEqual(doc['networks']['whatsapp'], {})  # the stack's own, not external
        self.assertNotIn('ports', bridge)
        self.assertNotIn('labels', bridge)  # no Traefik route (stamped() adds only the render digest)
        self.assertEqual(bridge['image'], render.GOWA)
        self.assertRegex(render.GOWA, r':v9\.11\.0@sha256:[0-9a-f]{64}$')
        self.assertEqual(
            (bridge['user'], bridge['entrypoint'], bridge['command']), ('1000:1000', ['/app/whatsapp'], ['rest'])
        )
        self.assertEqual(
            bridge['volumes'],
            [
                '/srv/agentlab/whatsapp/leafy:/app/storages',  # the session: outside the folder the hub mounts
                '/srv/agentlab/secrets/companions/leafy/whatsapp-gowa.env:/app/.env:ro',
            ],
        )
        env = bridge['environment']
        self.assertEqual(env['WHATSAPP_WEBHOOK'], 'http://companion:8791/whatsapp')
        self.assertEqual(
            {
                k: env[k]
                for k in ('APP_UI_ENABLED', 'MCP_ENABLED', 'WHATSAPP_AUTO_MARK_READ', 'WHATSAPP_PRESENCE_PULSE_ENABLED')
            },
            dict.fromkeys(
                ('APP_UI_ENABLED', 'MCP_ENABLED', 'WHATSAPP_AUTO_MARK_READ', 'WHATSAPP_PRESENCE_PULSE_ENABLED'), 'false'
            ),
        )
        self.assertNotIn('APP_BASIC_AUTH', env)  # secrets only in the .env file, never in the compose file
        self.assertNotIn('WHATSAPP_WEBHOOK_SECRET', env)
        self.assertEqual(env['APP_OS'], 'leafy')
        self.assertIn('whatsapp', yaml.dump(render.stamped(doc)))

    def test_a_whatsapp_companions_bridge_keys_and_session_folder_are_made_once(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = resolve(
                BASE.replace('data = "/srv/agentlab"', f'data = "{d}"')
                + '\n[[companions]]\nname = "leafy"\nagent = "sara"\napps = ["whatsapp"]\n'
            )
            comp = cfg['companions'][0]
            keys = f'{d}/secrets/companions/leafy/whatsapp-gowa.env'
            with mock.patch('os.chown'), contextlib.redirect_stdout(io.StringIO()):
                apply.whatsapp_files(cfg, comp, util.Plan(False))
                with open(keys) as f:
                    first = f.read()
                apply.whatsapp_files(cfg, comp, util.Plan(False))
            self.assertRegex(first, r'^APP_BASIC_AUTH=companion:[0-9a-f]{32}\nWHATSAPP_WEBHOOK_SECRET=[0-9a-f]{64}\n$')
            with open(keys) as f:
                self.assertEqual(f.read(), first)  # never overwritten
            self.assertEqual(stat.S_IMODE(os.stat(keys).st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(os.stat(f'{d}/whatsapp/leafy').st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(os.stat(f'{d}/whatsapp').st_mode), 0o700)

    def test_go_literal(self):
        self.assertEqual(render.go_literal('a.b+c@x.io'), 'a\\.b\\+c@x\\.io')
        self.assertTrue(re.fullmatch(render.go_literal('a.b'), 'a.b'))
        self.assertFalse(re.fullmatch(render.go_literal('a.b'), 'axb'))

    def test_every_file_renders(self):
        files = render.all_files(self.cfg)
        self.assertIn('compose/agentlab-core/docker-compose.yml', files)
        self.assertIn('compose/agentlab-agent-omar/docker-compose.yml', files)
        self.assertTrue(files['edge/dynamic.yml'].startswith('# GENERATED'))


class Yaml(unittest.TestCase):
    def test_ambiguous_strings_are_quoted(self):
        out = yaml.dump({'a': 'yes', 'b': '8080:80', 'c': 'plain', 'd': True, 'e': [], 'f': [{'x': 1, 'z': 'n'}]})
        self.assertIn('a: "yes"', out)
        self.assertIn('b: "8080:80"', out)
        self.assertIn('c: plain', out)
        self.assertIn('d: true', out)
        self.assertIn('e: []', out)
        self.assertIn('  - x: 1\n    z: "n"', out)
        self.assertIn('"y": 1', yaml.dump({'y': 1}))


class TomlEdits(unittest.TestCase):
    TEXT = """# keep me
[auth]
mode = "cloudflare-access"   # how people sign in

[auth.cloudflare]
team = "example"
audience = ""                # filled in by setup

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"   # the second
owner = "omar@example.com"

# about android
[android]
enabled = true
"""

    def test_add_after_the_last_agent(self):
        out = tomledit.add_agent(self.TEXT, 'lina', 'lina@example.com')
        self.assertEqual([a['id'] for a in tomllib.loads(out)['agents']], ['sara', 'omar', 'lina'])
        self.assertLess(out.index('id = "lina"'), out.index('# about android'))

    def test_remove_keeps_comments_of_the_next_section(self):
        out = tomledit.remove_agent(self.TEXT, 'omar')
        self.assertEqual([a['id'] for a in tomllib.loads(out)['agents']], ['sara'])
        self.assertIn('# about android', out)
        self.assertIn('# keep me', out)
        with self.assertRaises(ValueError):
            tomledit.remove_agent(self.TEXT, 'nobody')

    def test_remove_takes_the_agents_own_subtables(self):
        text = self.TEXT.replace(
            'owner = "sara@example.com"\n', 'owner = "sara@example.com"\n\n[agents.publish]\nt3 = 7101\n'
        )
        out = tomledit.remove_agent(text, 'sara')
        self.assertNotIn('7101', out)
        self.assertEqual([a['id'] for a in tomllib.loads(out)['agents']], ['omar'])
        kept = tomledit.remove_agent(text, 'omar')
        self.assertEqual(tomllib.loads(kept)['agents'][0]['publish'], {'t3': 7101})

    def test_agent_limits_are_set_and_dropped(self):
        out = tomledit.add_agent(self.TEXT, 'lina', 'lina@example.com', {'memory': '8g', 'cpus': 2})
        self.assertEqual(
            tomllib.loads(out)['agents'][2], {'id': 'lina', 'owner': 'lina@example.com', 'memory': '8g', 'cpus': 2}
        )
        out = tomledit.set_agent_key(self.TEXT, 'omar', 'memory', '16g')
        self.assertEqual(tomllib.loads(out)['agents'][1]['memory'], '16g')
        again = tomledit.set_agent_key(out, 'omar', 'memory', '20g')
        self.assertEqual(again.count('memory ='), 1)
        self.assertNotIn('memory', tomllib.loads(tomledit.set_agent_key(again, 'omar', 'memory', None))['agents'][1])
        self.assertIn('# the second', again)
        with self.assertRaises(ValueError):
            tomledit.set_agent_key(self.TEXT, 'nobody', 'cpus', 2)

    def test_set_key_keeps_the_comment(self):
        out = tomledit.set_key(self.TEXT, 'auth.cloudflare', 'audience', 'abc123')
        self.assertIn('audience = "abc123"                # filled in by setup', out)
        self.assertEqual(tomllib.loads(out)['auth']['cloudflare']['audience'], 'abc123')
        added = tomledit.set_key(self.TEXT, 'backups', 'keep_days', 7)
        self.assertEqual(tomllib.loads(added)['backups']['keep_days'], 7)


class FakeCloudflare:
    def __init__(self):
        self.tunnels, self.configs, self.dns, self.policies, self.apps = [], {}, [], [], []
        self.routes, self.posture = [], []
        self.settings = {'gateway_proxy_enabled': True, 'gateway_udp_proxy_enabled': True}
        self.idps = [
            {'id': 'g1', 'type': 'google-apps', 'name': 'Google Workspace'},
            {'id': 'o1', 'type': 'onetimepin', 'name': 'One-time PIN'},
        ]
        self.writes = []
        # the account's device enrollment app (kept apart from self.apps)
        self.enroll = {
            'id': 'enroll',
            'type': 'warp',
            'name': 'Warp Login App',
            'policies': [{'id': 'db', 'precedence': 1}],
        }
        self.token = 'user'  # 'user' or 'account' token (they verify at different paths), or 'bad'
        self.denied = set()  # path fragments this token can't reach (the API answers 403)
        self.denied_writes = set()  # path fragments it may read but not change
        self.org = {'auth_domain': 'example.cloudflareaccess.com', 'warp_auth_session_duration': '24h'}
        self.refuse_app_flag = False  # the per-app client sign-in flag is refused with 12130
        self.own_groups = None  # the token's permission group names, when it may read itself
        self.calls = []
        self.ip_routes = []  # private IP routes on tunnels (teamnet)
        # device profiles: the default one in Exclude mode, as a new account has it
        self.profile = {'default': True, 'exclude': [{'address': '10.0.0.0/8'}]}
        self.profiles = []
        self.gateway = []  # Gateway rules (traffic policies)
        self.lists = {}  # Gateway list id -> items
        self.groups = {}  # Access group id -> group

    def call(self, method, path, body=None):
        self.calls.append((method, path))
        if method != 'GET':
            self.writes.append((method, path))
        if any(d in path for d in self.denied) or (method != 'GET' and any(d in path for d in self.denied_writes)):
            raise cloudflare.ApiError(f'Cloudflare {method} {path}: HTTP 403 [{{"code": 10000}}]', 403)
        if path.endswith('/tokens/verify'):
            if self.token == 'bad' or (self.token == 'user') != path.startswith('/user/'):
                raise util.Failed(f'Cloudflare GET {path}: HTTP 401')
            return {'status': 'active', 'id': 'tok1'}
        if path.endswith('/tokens/tok1'):
            if self.own_groups is None:
                raise cloudflare.ApiError(f'Cloudflare GET {path}: HTTP 403', 403)
            return {'policies': [{'permission_groups': [{'name': n} for n in self.own_groups]}]}
        warp_app = (
            '/access/apps' in path and method in ('POST', 'PUT') and (body or {}).get('allow_authenticate_via_warp')
        )
        if warp_app and (not self.org.get('warp_auth_session_duration') or self.refuse_app_flag):
            raise cloudflare.ApiError(
                f'Cloudflare {method} {path}: HTTP 400 [{{"code": 12130, "message": "allow_authenticate_via_warp '
                'cannot be set until a Cloudflare One Client Authentication session duration is set"}}]',
                400,
            )
        if '/access/apps' in path and method in ('POST', 'PUT') and (body or {}).get('domain'):
            public = [d.get('uri') for d in body.get('destinations', []) if d.get('type') == 'public']
            if body['domain'] not in public:
                raise cloudflare.ApiError(
                    f'Cloudflare {method} {path}: HTTP 400 [{{"code": 12130, "message": "access.api.error.'
                    'invalid_request: domain not included in destinations"}}]',
                    400,
                )
        path, _, query = path.partition('?')
        params = dict(p.split('=', 1) for p in query.split('&') if '=' in p)
        if path.endswith('/cfd_tunnel') and method == 'GET':
            return [t for t in self.tunnels if 'name' not in params or t['name'] == params['name']]
        if path.endswith('/cfd_tunnel') and method == 'POST':
            self.tunnels.append({'id': f't{len(self.tunnels) + 1}', 'name': body['name']})
            return self.tunnels[-1]
        if path.endswith('/configurations'):
            tid = path.split('/')[-2]
            if method == 'PUT':
                self.configs[tid] = body
            return self.configs.get(tid)
        if path.endswith('/token'):
            return 'tunnel-token'
        if path == '/zones':
            return [{'id': 'z1'}]
        if path.endswith('/dns_records') and method == 'GET':
            return [r for r in self.dns if 'name' not in params or r['name'] == params['name']]
        if path.endswith('/dns_records') and method == 'POST':
            self.dns.append({**body, 'id': f'd{len(self.dns)}'})
            return self.dns[-1]
        if '/dns_records/' in path and method == 'DELETE':
            self.dns = [r for r in self.dns if r['id'] != path.rsplit('/', 1)[1]]
            return {}
        if path.endswith('/zerotrust/routes/hostname'):
            if method == 'POST':
                self.routes.append({**body, 'id': f'r{len(self.routes) + 1}'})
                return self.routes[-1]
            return copy.deepcopy(self.routes)
        if '/zerotrust/routes/hostname/' in path and method == 'DELETE':
            self.routes = [r for r in self.routes if r['id'] != path.rsplit('/', 1)[1]]
            return {}
        if path.endswith('/devices/posture'):
            if method == 'POST':
                self.posture.append({**body, 'id': f'pc{len(self.posture) + 1}'})
                return self.posture[-1]
            return copy.deepcopy(self.posture)
        if path.endswith('/devices/policy'):
            return copy.deepcopy(self.profile)
        if path.endswith('/devices/policies'):
            return copy.deepcopy([{**self.profile, 'policy_id': 'def', 'name': 'Default'}, *self.profiles])
        if path.endswith('/devices/policy/include') and method == 'PUT':
            self.profile = {**self.profile, 'include': body}
            return body
        if '/devices/policy/' in path and path.endswith('/include') and method == 'PUT':
            pid = path.split('/')[-2]
            self.profiles = [{**p, 'include': body} if p['policy_id'] == pid else p for p in self.profiles]
            return body
        if path.endswith('/teamnet/routes'):
            return copy.deepcopy(self.ip_routes)
        if path.endswith('/devices/settings'):
            if method == 'PATCH':
                self.settings.update(body)
            return self.settings
        if '/access/apps/' in path and method == 'DELETE':
            self.apps = [a for a in self.apps if a['id'] != path.rsplit('/', 1)[1]]
            return {}
        if '/access/policies/' in path and method == 'DELETE':
            self.policies = [p for p in self.policies if p['id'] != path.rsplit('/', 1)[1]]
            return {}
        if path.endswith('/identity_providers'):
            return self.idps
        if path.endswith('/access/policies'):
            if method == 'POST':
                self.policies.append({**body, 'id': f'p{len(self.policies) + 1}'})
                return self.policies[-1]
            return copy.deepcopy(self.policies)
        if '/access/policies/' in path and method == 'PUT':
            pid = path.rsplit('/', 1)[1]
            self.policies = [{**body, 'id': pid} if p['id'] == pid else p for p in self.policies]
            return {}
        if path.endswith('/access/apps'):
            if method == 'POST':
                n = len(self.apps) + 1
                made = {**copy.deepcopy(body), 'id': f'a{n}', 'aud': f'aud{n}'}
                if body.get('type') == 'saas':
                    made['saas_app'] = {**body['saas_app'], 'client_id': f'cid{n}', 'client_secret': f'secret{n}'}
                self.apps.append(made)
                return copy.deepcopy(made)
            listed = copy.deepcopy([*self.apps, self.enroll])
            for a in listed:
                (a.get('saas_app') or {}).pop('client_secret', None)
            return listed
        if path.endswith('/access/apps/enroll') and method == 'PUT':
            self.enroll = {**body, 'id': 'enroll'}
            return self.enroll
        if '/access/apps/' in path and method == 'PUT':
            app = next(a for a in self.apps if a['id'] == path.rsplit('/', 1)[1])
            kept = {k: app[k] for k in ('id', 'aud') if k in app}
            app.clear()
            app.update({**body, **kept})
            return app
        if path.endswith('/access/organizations'):
            if method == 'PUT':
                self.org = dict(body)
            return dict(self.org)
        if path.endswith('/gateway/rules'):
            if method == 'POST':
                if any(r['precedence'] == body['precedence'] for r in self.gateway):
                    raise cloudflare.ApiError(f'Cloudflare POST {path}: HTTP 400 precedence in use', 400)
                self.gateway.append({**copy.deepcopy(body), 'id': f'g{len(self.writes)}'})
                return self.gateway[-1]
            return copy.deepcopy(self.gateway)
        if '/gateway/rules/' in path:
            rid = path.rsplit('/', 1)[1]
            if method == 'DELETE':
                self.gateway = [r for r in self.gateway if r['id'] != rid]
            elif method == 'PUT':
                self.gateway = [{**copy.deepcopy(body), 'id': rid} if r['id'] == rid else r for r in self.gateway]
            return {}
        if '/gateway/lists/' in path and path.endswith('/items'):
            return [{'value': v} for v in self.lists[path.split('/')[-2]]]
        if '/access/groups/' in path:
            return copy.deepcopy(self.groups[path.rsplit('/', 1)[1]])
        raise AssertionError(f'unexpected {method} {path}')


class Cloudflare(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.tmp.name
        os.makedirs(f'{d}/secrets')
        with open(f'{d}/secrets/cf.token', 'w') as f:
            f.write('api-token')
        self.config_path = f'{d}/cluster.toml'
        text = PUBLIC.replace('data = "/srv/agentlab"', f'data = "{d}"').replace(
            'hub_domain = "agents-hub.example.com"',
            'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
        ) + (f'\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "{d}/secrets/cf.token"\n')
        with open(self.config_path, 'w') as f:
            f.write(text)
        self.fake = FakeCloudflare()

    def run_setup(self, dry=False):
        cfg = config.load(self.config_path)
        with (
            mock.patch.object(cloudflare, 'api_for', return_value=self.fake),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            cloudflare.setup(cfg, util.Plan(dry), self.config_path)
        return cfg

    def test_setup_builds_everything_and_records_the_audience(self):
        self.run_setup()
        cfg = config.load(self.config_path)
        self.assertEqual(cfg['auth']['cloudflare']['audience'], 'aud1')
        ingress = self.fake.configs['t1']['config']['ingress']
        self.assertEqual(ingress[-1], {'service': 'http_status:404'})
        self.assertEqual(
            {r['hostname'] for r in ingress[:-1]},
            {'agents.example.com', 'agents-hub.example.com', 'sara-t3.example.com', 'omar-t3.example.com'},
        )
        self.assertEqual({r['name'] for r in self.fake.dns}, {r['hostname'] for r in ingress[:-1]})
        self.assertTrue(all(r['proxied'] and r['content'] == 't1.cfargotunnel.com' for r in self.fake.dns))
        people, apps_policy = self.fake.policies
        self.assertEqual(
            sorted(i['email']['email'] for i in people['include']),
            ['boss@example.com', 'omar@example.com', 'sara@example.com'],
        )
        self.assertEqual(apps_policy['decision'], 'bypass')
        people_app, apps_app = self.fake.apps
        self.assertEqual(
            sorted(d['uri'] for d in people_app['destinations']), ['agents-hub.example.com', 'agents.example.com']
        )
        self.assertEqual(
            sorted(d['uri'] for d in apps_app['destinations']), ['omar-t3.example.com', 'sara-t3.example.com']
        )
        with open(f'{self.tmp.name}/secrets/cloudflare-tunnel.token') as f:
            self.assertEqual(f.read(), 'tunnel-token')

    def test_second_run_changes_nothing(self):
        self.run_setup()
        before = len(self.fake.writes)
        self.run_setup()
        self.assertEqual(self.fake.writes[before:], [])

    def test_dry_run_writes_nothing(self):
        util.OUT.changes.clear()
        self.run_setup(dry=True)
        self.assertEqual(self.fake.writes, [])
        self.assertTrue(any('create tunnel' in c['change'] for c in util.OUT.changes))

    def test_login_method_pins_the_people_app_to_it(self):
        with open(self.config_path) as f:
            text = f.read()
        with open(self.config_path, 'w') as f:
            f.write(text.replace('team = "example"', 'team = "example"\nlogin_method = "google workspace"'))
        self.run_setup()
        people_app = self.fake.apps[0]
        self.assertEqual((people_app['allowed_idps'], people_app['auto_redirect_to_identity']), (['g1'], True))
        self.assertEqual(people_app['name'], 'agentlab-test')
        self.assertEqual(self.fake.policies[0]['name'], 'agentlab-test')

    def test_without_login_method_every_method_is_offered(self):
        with open(self.config_path) as f:
            text = f.read()
        with open(self.config_path, 'w') as f:
            f.write(text.replace('team = "example"', 'team = "example"\nlogin_method = "google workspace"'))
        self.run_setup()
        with open(self.config_path, 'w') as f:
            f.write(text)
        self.run_setup()
        people_app = next(a for a in self.fake.apps if a['name'] == 'agentlab-test')
        self.assertEqual((people_app['allowed_idps'], people_app['auto_redirect_to_identity']), ([], False))

    def test_unknown_login_method_names_the_real_ones(self):
        with open(self.config_path) as f:
            text = f.read()
        with open(self.config_path, 'w') as f:
            f.write(text.replace('team = "example"', 'team = "example"\nlogin_method = "Okta"'))
        with self.assertRaisesRegex(util.Failed, "'Google Workspace', 'One-time PIN'"):
            self.run_setup()

    def test_other_access_apps_and_policies_are_left_alone(self):
        self.fake.apps.append({'id': 'x1', 'name': 'payroll', 'destinations': [{'uri': 'pay.example.com'}]})
        self.fake.policies.append({'id': 'xp', 'name': 'staff', 'decision': 'allow', 'include': []})
        before = copy.deepcopy((self.fake.apps[0], self.fake.policies[0]))
        self.run_setup()
        self.run_setup()
        self.assertEqual((self.fake.apps[0], self.fake.policies[0]), before)
        self.assertFalse([w for w in self.fake.writes if w[1].endswith(('/x1', '/xp'))])

    def test_allow_domains_join_the_people_policy_and_stay(self):
        with open(self.config_path) as f:
            text = f.read()
        with open(self.config_path, 'w') as f:
            f.write(text.replace('[auth]\n', '[auth]\nallow_domains = ["example.com"]\n', 1))
        self.run_setup()
        include = self.fake.policies[0]['include']
        self.assertIn({'email_domain': {'domain': 'example.com'}}, include)
        self.assertIn({'email': {'email': 'sara@example.com'}}, include)
        writes = len(self.fake.writes)
        self.run_setup()
        self.assertEqual(len(self.fake.writes), writes)

    def probe(self):
        cfg = config.load(self.config_path)
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            return cloudflare.probe_token(cfg)

    def test_token_probes_report_what_it_lacks(self):
        self.assertEqual(dict(self.probe()), {'tunnels': True, 'dns': True, 'access': True, 'idps': True})
        self.fake.token = 'account'
        self.assertTrue(all(ok for _, ok in self.probe()))
        for fragment, name in (
            ('/cfd_tunnel', 'tunnels'),
            ('/access/apps', 'access'),
            ('/identity_providers', 'idps'),
            ('/dns_records', 'dns'),
        ):
            self.fake.denied = {fragment}
            self.assertEqual([n for n, ok in self.probe() if not ok], [name])
        self.fake.denied = {'/zones'}
        self.assertEqual([n for n, ok in self.probe() if not ok], ['dns'])
        self.assertEqual(self.fake.writes, [])

    def test_the_organization_is_probed_only_when_the_team_is_unknown(self):
        cfg = config.load(self.config_path)
        cfg['auth']['cloudflare']['team'] = ''
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            self.assertIn(('org', True), cloudflare.probe_token(cfg))
            self.fake.denied = {'/access/organizations'}
            self.assertIn(('org', False), cloudflare.probe_token(cfg))
        self.assertNotIn('org', dict(self.probe()))
        self.assertIn('Access: Organizations', cloudflare.PERMISSIONS['org'])

    def test_refused_token_is_one_clear_problem(self):
        self.fake.token = 'bad'
        self.assertIsNone(self.probe())
        checks = health.Checks()
        cfg = config.load(self.config_path)
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            doctor._cloudflare_token(cfg, checks)
        self.assertEqual([(c['id'], c['ok']) for c in checks.items], [('cloudflare-token', False)])
        self.fake.token, self.fake.denied = 'user', {'/identity_providers'}
        checks = health.Checks()
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            doctor._cloudflare_token(cfg, checks)
        failed = [c for c in checks.items if not c['ok']]
        self.assertEqual(len(failed), 1)
        self.assertIn('Access: Identity Providers → Read', failed[0]['message'])
        self.assertIn('Access: Identity Providers → Read', failed[0]['fix'])

    def test_people_policy_follows_the_agents(self):
        self.run_setup()
        with open(self.config_path) as f:
            cfg = config.loads(tomledit.remove_agent(f.read(), 'omar'))
        with (
            mock.patch.object(cloudflare, 'api_for', return_value=self.fake),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            cloudflare.sync_people(cfg, util.Plan(False))
        self.assertEqual(
            sorted(i['email']['email'] for i in self.fake.policies[0]['include']),
            ['boss@example.com', 'sara@example.com'],
        )


class AgentCompanions(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = f'{self.tmp.name}/cluster.toml'
        with open(self.path, 'w') as f:
            f.write(
                BASE.replace('data = "/srv/agentlab"', f'data = "{self.tmp.name}"')
                + '\n[companion_policy]\nmax_per_agent = 2\n'
                + '\n[[companions]]\nname = "seeded-bot"\nagent = "omar"\n'
            )
        self.applied = []
        self.enterContext(mock.patch('agentlab.companions.need_root'))
        self.enterContext(
            mock.patch('agentlab.companions.apply.apply', side_effect=lambda *a, **k: self.applied.append(k))
        )
        self.enterContext(mock.patch('agentlab.companions.deploy.remove'))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        from agentlab import companions  # noqa: PLC0415

        self.companions = companions

    def names(self):
        return sorted(c['name'] for c in config.load(self.path)['companions'])

    def test_create_records_it_and_deploys_only_that_stack(self):
        self.companions.create(self.path, 'sara', 'helper', 'Helper')
        cfg = config.load(self.path)
        helper = next(c for c in cfg['companions'] if c['name'] == 'helper')
        self.assertEqual((helper['agent'], helper['display_name']), ('sara', 'Helper'))
        self.assertEqual(self.applied[-1]['only'], {'agentlab-companion-helper'})
        self.assertNotIn('created_by', json.loads(config.to_json(cfg))['companions'][0])

    def test_create_on_several_apps_then_connect_and_disconnect(self):
        self.companions.create(self.path, 'sara', 'tg', 'Tg', ['telegram'])
        self.assertEqual(self.apps('tg'), ['telegram'])
        with self.assertRaisesRegex(util.Failed, 'not one of slack, telegram'):
            self.companions.create(self.path, 'sara', 'irc', 'Irc', ['irc'])
        with self.assertRaisesRegex(util.Failed, 'twice'):
            self.companions.create(self.path, 'sara', 'irc', 'Irc', ['slack', 'slack'])
        self.companions.connect(self.path, 'sara', 'tg', 'slack')
        self.assertEqual(self.apps('tg'), ['telegram', 'slack'])
        self.assertEqual(self.applied[-1]['only'], {'agentlab-companion-tg'})
        with self.assertRaisesRegex(util.Failed, 'already on slack'):
            self.companions.connect(self.path, 'sara', 'tg', 'slack')
        with self.assertRaisesRegex(util.Failed, 'has no companion'):
            self.companions.connect(self.path, 'omar', 'tg', 'slack')
        self.companions.disconnect(self.path, 'sara', 'tg', 'telegram')
        self.assertEqual(self.apps('tg'), ['slack'])
        with self.assertRaisesRegex(util.Failed, 'only app'):
            self.companions.disconnect(self.path, 'sara', 'tg', 'slack')
        with self.assertRaisesRegex(util.Failed, 'not on telegram'):
            self.companions.disconnect(self.path, 'sara', 'tg', 'telegram')

    def test_taking_whatsapp_off_logs_its_device_out_and_archives_the_session(self):
        self.companions.create(self.path, 'sara', 'wa', 'Wa', ['slack', 'whatsapp'])
        session = f'{self.tmp.name}/whatsapp/wa'
        os.makedirs(session)
        ran = []
        with (
            mock.patch('agentlab.companions.deploy.containers', return_value=['c1']),
            mock.patch('agentlab.companions.run', side_effect=lambda cmd, check=True: ran.append(cmd) or (0, '')),
        ):
            self.companions.disconnect(self.path, 'sara', 'wa', 'whatsapp')
        self.assertEqual(self.apps('wa'), ['slack'])
        [cmd] = ran
        self.assertEqual((cmd[:4], cmd[-1]), (['docker', 'exec', 'c1', 'sh'], 'wa'))
        self.assertIn('http://127.0.0.1:3000/app/logout', cmd[5])
        self.assertFalse(os.path.exists(session))
        self.assertEqual(len(os.listdir(f'{self.tmp.name}/whatsapp/.removed')), 1)

    def test_connecting_a_companion_from_before_apps_rewrites_its_entry(self):
        os.makedirs(os.path.dirname(config.state_file(self.tmp.name)), exist_ok=True)
        with open(config.state_file(self.tmp.name), 'w') as f:
            json.dump({'companions': [{'name': 'leafy', 'agent': 'sara', 'app': 'slack', 'kind': 'slack'}]}, f)
        self.companions.connect(self.path, 'sara', 'leafy', 'telegram')
        with open(config.state_file(self.tmp.name)) as f:
            entry = next(e for e in json.load(f)['companions'] if e['name'] == 'leafy')
        self.assertEqual((entry['apps'], 'app' in entry, 'kind' in entry), (['slack', 'telegram'], False, False))

    def apps(self, name):
        return next(c['apps'] for c in config.load(self.path)['companions'] if c['name'] == name)

    def test_names_cap_and_policy(self):
        with self.assertRaisesRegex(util.Failed, 'taken'):
            self.companions.create(self.path, 'sara', 'seeded-bot')
        with self.assertRaisesRegex(util.Failed, '2-30'):
            self.companions.create(self.path, 'sara', 'X')
        self.companions.create(self.path, 'sara', 'one')
        self.companions.create(self.path, 'sara', 'two')
        with self.assertRaisesRegex(util.Failed, 'limit is 2'):
            self.companions.create(self.path, 'sara', 'three')
        self.companions.create(self.path, 'omar', 'three-b')
        with self.assertRaisesRegex(util.Failed, 'limit is 2'):
            self.companions.create(self.path, 'omar', 'three-c')
        with open(self.path) as f:
            text = f.read().replace('max_per_agent = 2', 'max_per_agent = 0')
        with open(self.path, 'w') as f:
            f.write(text)
        self.companions.create(self.path, 'sara', 'three')
        with open(self.path, 'w') as f:
            f.write(text.replace('max_per_agent = 0', 'max_per_agent = 0\nself_service = false'))
        with self.assertRaises(util.Needs):
            self.companions.create(self.path, 'omar', 'four')

    def test_only_the_companions_own_agent_removes_it_and_it_stays_removed(self):
        with self.assertRaisesRegex(util.Failed, 'has no companion'):
            self.companions.remove(self.path, 'sara', 'seeded-bot')
        os.makedirs(f'{self.tmp.name}/companions/seeded-bot')
        self.companions.remove(self.path, 'omar', 'seeded-bot')
        self.assertEqual(self.names(), [])
        archived = os.listdir(f'{self.tmp.name}/companions/.removed')
        self.assertTrue(archived[0].startswith('seeded-bot-'))

    def test_seeding_happens_once(self):
        cfg = config.load(self.path)
        self.assertEqual(cfg['seed'], ['seeded-bot'])
        config.persist_seeds(cfg)
        again = config.load(self.path)
        self.assertEqual(again['seed'], [])
        self.assertEqual([c['name'] for c in again['companions']], ['seeded-bot'])
        self.assertNotIn('seed', json.loads(config.to_json(again)))


class AgentNative(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = f'{self.tmp.name}/cluster.toml'
        with open(self.path, 'w') as f:
            f.write(BASE.replace('data = "/srv/agentlab"', f'data = "{self.tmp.name}"'))
        util.OUT.json = False
        util.OUT.messages.clear()
        util.OUT.changes.clear()
        util.OUT.warnings.clear()
        self.enterContext(mock.patch('agentlab.privileges.elevate'))

    def run_cli(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = main.main(['--config', self.path, *argv])
        return code, out.getvalue()

    def test_json_output(self):
        code, out = self.run_cli('--json', 'agent', 'list')
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertTrue(data['ok'])
        self.assertEqual([a['id'] for a in data['result']['agents']], ['sara', 'omar'])

    def test_global_options_may_come_last(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = main.main(['agent', 'list', '--json', '--config', self.path])
        self.assertEqual(code, 0)
        self.assertEqual([a['id'] for a in json.loads(out.getvalue())['result']['agents']], ['sara', 'omar'])

    def test_destructive_needs_yes_and_says_so(self):
        code, out = self.run_cli('--json', 'agent', 'remove', 'omar')
        self.assertEqual(code, util.NEEDS)
        data = json.loads(out)
        self.assertIn('--yes', data['error'])
        with open(self.path) as f:
            self.assertIn('id = "omar"', f.read())

    def test_bad_config_fails_with_exit_1(self):
        with open(self.path, 'a') as f:
            f.write('\n[mystery]\n')
        code, out = self.run_cli('--json', 'config')
        self.assertEqual(code, util.FAILED)
        self.assertIn('unknown section [mystery]', json.loads(out)['error'])

    def test_dry_run_apply_lists_changes_and_touches_nothing(self):
        with (
            mock.patch('agentlab.deploy.run', return_value=(1, '')),
            mock.patch('agentlab.images.present', return_value=True),
            mock.patch('agentlab.disks.run', return_value=(1, '')),
        ):
            code, out = self.run_cli('--json', 'apply', '--dry-run')
        data = json.loads(out)
        self.assertEqual(code, 0, data['error'])
        changes = [c['change'] for c in data['changes']]
        self.assertTrue(any(c.startswith('create network agentlab-sara (10.207.1.0/24)') for c in changes), changes)
        self.assertTrue(any('deploy agentlab-core' in c for c in changes))
        self.assertFalse(all(c['done'] for c in data['changes']))
        self.assertEqual(os.listdir(self.tmp.name), ['cluster.toml'])

    def test_dry_run_apply_lists_an_ext4_disks_conversion_once_after_mounting_it(self):
        img = f'{self.tmp.name}/sara.img'
        open(img, 'w').close()
        u = {'name': 'sara', 'image': img, 'mount': f'{self.tmp.name}/mnt', 'size': '1g', 'stacks': []}
        with (
            mock.patch('agentlab.deploy.run', return_value=(1, '')),
            mock.patch('agentlab.images.present', return_value=True),
            mock.patch('agentlab.disks.run', return_value=(1, '')),
            mock.patch('agentlab.disks.units', return_value=[u]),
            mock.patch('agentlab.disks.fs_type', return_value='ext4'),
            mock.patch('agentlab.convert.run', return_value=(3, 'inactive')),
        ):
            code, out = self.run_cli('--json', 'apply', '--dry-run')
        data = json.loads(out)
        self.assertEqual(code, 0, data['error'])
        changes = [c['change'] for c in data['changes']]
        converts = [i for i, c in enumerate(changes) if c.startswith('convert the sara disk to btrfs')]
        self.assertEqual(len(converts), 1, changes)
        self.assertLess(changes.index(f'mount the sara disk at {self.tmp.name}/mnt'), converts[0])


class Revive(unittest.TestCase):
    def test_without_docker_a_stack_has_no_containers(self):
        # a dry run on a machine without Docker (or with its daemon down) plans the deploy instead of waiting on
        # "containers" made of the error's words
        with mock.patch.object(deploy, 'run', return_value=(127, 'docker: not installed')):
            self.assertEqual(deploy.containers(resolve(), 'agentlab-core', 'edge'), [])

    def test_stopped_services_start_again_and_one_off_containers_stay_down(self):
        cfg = resolve()
        states = {'hub1': ('hub-x', 'unless-stopped'), 'job1': ('setup-x', 'no')}

        def containers(cfg, stack, service=None, all_states=False):
            if stack != 'agentlab-core':
                return []
            return ['edge1', 'hub1', 'job1'] if all_states else ['edge1']

        def run(cmd, check=True, **_):
            name, policy = states[cmd[-1]]
            return 0, f'/{name} {policy}'

        plan = util.Plan(True)
        with (
            mock.patch.object(deploy, 'containers', side_effect=containers),
            mock.patch.object(deploy, 'run', side_effect=run),
            mock.patch.object(plan, 'do') as do,
        ):
            deploy.revive(cfg, plan)
        self.assertEqual(
            [c.args for c in do.call_args_list], [('start hub-x (it was stopped)', ['docker', 'start', 'hub1'])]
        )

    def test_a_container_replaced_mid_look_is_read_again_and_its_replacement_connected(self):
        cfg = resolve()
        listed = iter([['old-hub'], ['new-hub']])  # Coolify was still recreating the hub on the first listing

        def containers(cfg, stack, service=None, all_states=False):
            return next(listed) if service == 'hub' else []

        def run(cmd, check=True, **_):
            if cmd[-1] == 'old-hub':
                return 1, 'Error: no such object: old-hub'
            return 0, '{}'

        plan = util.Plan(True)
        with (
            mock.patch.object(deploy, 'containers', side_effect=containers),
            mock.patch.object(deploy, 'run', side_effect=run),
            mock.patch.object(deploy, 'SETTLE_S', 0),
            mock.patch.object(plan, 'do') as do,
        ):
            deploy.connect(cfg, plan)
        hub = [c.args[1] for c in do.call_args_list if c.args[0].startswith('connect hub')]
        self.assertTrue(hub and all(cmd[-1] == 'new-hub' for cmd in hub))  # never the one that went

    def test_a_stack_deployed_in_this_run_is_left_to_its_deploy(self):
        plan = util.Plan(True)
        with (
            mock.patch.object(deploy, 'DEPLOYED', {'agentlab-core'}),
            mock.patch.object(deploy, 'containers', side_effect=AssertionError('looked at a stack being deployed')),
            mock.patch.object(plan, 'do') as do,
        ):
            deploy.revive(resolve(), plan, only=['agentlab-core'])
        do.assert_not_called()


class DiskSizes(unittest.TestCase):
    GIB = 2**30

    def per_person(self, **storage):
        return resolve(storage__mode='per-person', **{f'storage__{k}': v for k, v in storage.items()})

    def sizes(self, cfg, host_gib):
        with mock.patch.object(disks, 'host_bytes', return_value=host_gib * self.GIB):
            return {u['name']: u['size'] for u in disks.units(cfg)}

    def test_auto_splits_the_host_after_its_reserve(self):
        cfg = self.per_person(person_size='auto', host_reserve='100G')
        self.assertEqual(self.sizes(cfg, 500), {'sara-example-com': '200g', 'omar-example-com': '200g'})
        cfg = self.per_person(person_size='auto')  # 15 % by default
        self.assertEqual(self.sizes(cfg, 1000)['sara-example-com'], '425g')

    def test_auto_leaves_fixed_sizes_alone(self):
        cfg = self.per_person(person_size='auto', host_reserve='100G', person_sizes={'omar@example.com': '100G'})
        self.assertEqual(self.sizes(cfg, 500), {'sara-example-com': '300g', 'omar-example-com': '100g'})

    def test_auto_with_nothing_left_fails(self):
        cfg = self.per_person(person_size='auto', host_reserve='600G')
        with self.assertRaises(util.Failed):
            self.sizes(cfg, 500)

    def test_bad_reserve_is_a_config_problem(self):
        self.assertIn('host_reserve', problems(storage__host_reserve='120%'))
        self.assertIn('host_reserve', problems(storage__host_reserve='lots'))

    def plan_shrink(self, used_gib, have_gib, want_gib, busy=False, free_gib=500, mounted=True, fs='ext4'):
        cfg = self.per_person()
        u = disks.units(cfg)[0]
        plan = mock.Mock()
        with (
            mock.patch.object(disks.os.path, 'ismount', return_value=mounted),
            mock.patch.object(disks, 'usage', return_value={'used': used_gib * self.GIB, 'avail': free_gib * self.GIB}),
            mock.patch.object(disks.deploy, 'agent_busy', return_value=busy),
            mock.patch.object(disks, 'fs_type', return_value=fs),
            mock.patch.object(disks, 'warn') as warned,
        ):
            disks.shrink(cfg, u, have_gib * self.GIB, want_gib * self.GIB, plan)
        return [c.args[0] for c in plan.do.call_args_list], warned.call_args_list

    def test_shrink_goes_to_the_asked_size_when_the_data_fits(self):
        done, _ = self.plan_shrink(50, 110, 88)
        self.assertEqual(len(done), 1)
        self.assertIn('110 -> 88 GiB (stops agentlab-agent-sara', done[0])

    def test_shrink_stops_short_of_the_data(self):
        done, warned = self.plan_shrink(90, 110, 88)
        self.assertIn('110 -> 99 GiB', done[0])
        self.assertTrue(warned)

    def test_shrink_waits_when_it_is_not_safe_yet(self):
        self.assertEqual(self.plan_shrink(100, 110, 88)[0], [])  # the data needs the room
        self.assertEqual(self.plan_shrink(10, 110, 109.5)[0], [])  # too small a step to stop anyone for
        self.assertEqual(self.plan_shrink(10, 110, 88, busy=True)[0], [])  # mid-turn
        self.assertEqual(self.plan_shrink(30, 110, 88, free_gib=40)[0], [])  # no host room for the moved blocks
        self.assertEqual(self.plan_shrink(10, 110, 88, mounted=False)[0], [])  # data unmeasured

    def run_shrink(self, rcs=None, fail=None, holder=False, start_fails=False):
        def started(calls, fails):
            calls.append('start')
            if fails:
                raise util.Failed('coolify said no')

        """`rcs`: {command or 'e2fsck -n': exit code}; `fail`: the command that raises; `holder`: another running
        container (the hub) mounts the disk."""
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        img = f'{tmp}/sara.img'
        with open(img, 'wb') as f:
            f.truncate(8 << 20)
        u = {'name': 'sara', 'image': img, 'mount': f'{tmp}/mnt', 'stacks': ['agentlab-agent-sara']}
        mounted, calls, states = [True], [], iter(['running', 'running', 'exited'])
        rcs = rcs or {}

        def run(cmd, check=True, **_):
            docker = cmd[0] == 'docker'
            name = 'e2fsck -n' if cmd[:3] == ['e2fsck', '-f', '-n'] else ' '.join(cmd[:2]) if docker else cmd[0]
            calls.append(name)
            if name == 'docker ps':
                return 0, 'c0ffee\nbeef00' if holder else ''
            if name == 'docker inspect':
                return 0, f'c0ffee {tmp}/data|{tmp}/mnt|\nbeef00 {tmp}/mnt-other|'
            if name == 'resize2fs':
                open(disks.undo_file(img), 'w').close()
            if name == 'losetup':
                return 0, '/dev/loop9'
            if name == fail:
                raise util.Failed(f'{name} failed')
            if name in ('umount', 'mount') and not rcs.get(name):
                mounted[0] = name == 'mount'
            return rcs.get(name, 0), ''

        with (
            mock.patch.object(disks, 'run', side_effect=run),
            mock.patch.object(disks.os.path, 'ismount', side_effect=lambda p: mounted[0]),
            mock.patch.object(disks, 'fs_bytes', return_value=4 << 20),
            mock.patch.object(disks, 'fs_type', return_value='ext4'),
            mock.patch.object(disks, 'device', return_value='7:0'),
            mock.patch.object(disks, 'mounted_elsewhere', return_value=[]),
            mock.patch.object(disks, 'loop_device', return_value=None),
            mock.patch.object(
                disks.deploy, 'stack_containers', side_effect=lambda *a: [{'state': next(states, 'exited')}]
            ),
            mock.patch.object(disks.deploy, 'stop', side_effect=lambda *a: calls.append('stop')),
            mock.patch.object(disks.deploy, 'start', side_effect=lambda *a: started(calls, start_fails)),
            mock.patch.object(disks, 'warn') as warned,
        ):
            disks._shrink(self.per_person(), u, 4 << 20, sleep=lambda s: None)
        left = os.path.exists(disks.undo_file(img))
        return calls, os.path.getsize(img), mounted[0], left, [w.args[0] for w in warned.call_args_list]

    def test_shrink_runs_offline_checks_and_cuts_the_image_last(self):
        calls, size, mounted, left, warned = self.run_shrink()
        self.assertEqual(
            calls,
            ['stop', 'docker ps', 'umount', 'e2fsck', 'losetup', 'resize2fs', 'losetup', 'e2fsck -n', 'mount', 'start'],
        )
        self.assertEqual((size, mounted, left, warned), (4 << 20, True, False, []))

    def test_other_containers_holding_the_disk_stop_for_the_shrink_and_come_back(self):
        calls, size, _, _, warned = self.run_shrink(holder=True)
        self.assertEqual(calls[1:5], ['docker ps', 'docker inspect', 'docker stop', 'umount'])
        self.assertEqual((calls[-2:], size, warned), (['docker start', 'start'], 4 << 20, []))  # the hub first

    def test_a_failed_remount_still_brings_back_the_hub_but_not_the_agent(self):
        calls, _, mounted, _, warned = self.run_shrink(holder=True, rcs={'mount': 32}, fail='resize2fs')
        self.assertIn('docker start', calls)
        self.assertNotIn('start', calls)  # never on the bare folder under the mount point
        self.assertFalse(mounted)
        self.assertTrue(any('stay stopped' in w for w in warned))

    def test_a_stack_that_fails_to_start_does_not_keep_the_hub_down(self):
        calls, _, _, _, warned = self.run_shrink(holder=True, start_fails=True)
        self.assertIn('docker start', calls)
        self.assertTrue(any('could not be started again' in w for w in warned))

    def test_a_holder_that_is_this_agentctl_says_so(self):
        self.assertEqual(disks._process(os.getpid()), f'{os.getpid()} (this agentctl)')

    def test_a_busy_disk_says_what_holds_it(self):
        _, size, mounted, _, warned = self.run_shrink(rcs={'umount': 32})
        self.assertIn('mounts inside it:', warned[0])
        self.assertIn('processes using it:', warned[0])
        self.assertEqual((size, mounted), (8 << 20, True))

    def test_a_refused_shrink_keeps_the_image_and_brings_everything_back(self):
        calls, size, mounted, left, warned = self.run_shrink(fail='resize2fs')
        self.assertEqual(calls[-5:], ['resize2fs', 'losetup', 'e2fsck -n', 'mount', 'start'])
        self.assertEqual((size, mounted, left), (8 << 20, True, False))
        self.assertIn('not shrunk', warned[0])

    def test_a_damaged_shrink_is_undone(self):
        calls, size, mounted, left, _ = self.run_shrink(rcs={'e2fsck -n': 4})
        self.assertIn('e2undo', calls)
        self.assertEqual((size, mounted, left, calls[-1]), (8 << 20, True, False, 'start'))

    def test_a_failed_undo_leaves_the_disk_alone(self):
        calls, size, mounted, left, warned = self.run_shrink(rcs={'e2fsck -n': 4}, fail='e2undo')
        self.assertEqual((size, mounted, left), (8 << 20, False, True))
        self.assertNotIn('start', calls)
        self.assertIn('e2undo', warned[-1])

    def test_an_interrupted_shrink_is_checked_before_mounting(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        img = f'{tmp}/sara.img'
        for path in (img, disks.undo_file(img)):
            open(path, 'w').close()
        u = {'name': 'sara', 'image': img, 'mount': f'{tmp}/mnt', 'size': '1g', 'stacks': []}
        plan = mock.Mock()
        with (
            mock.patch.object(disks.os.path, 'ismount', return_value=False),
            mock.patch.object(disks, 'fs_type', return_value=''),
        ):
            disks.ensure_unit(self.per_person(), u, plan)
        self.assertEqual(
            [c.args[0] for c in plan.do.call_args_list],
            ['roll back the interrupted shrink of the sara disk', 'mount the sara disk at ' + f'{tmp}/mnt'],
        )

    def test_a_btrfs_disk_shrinks_live_with_nobody_stopped(self):
        done, _ = self.plan_shrink(50, 110, 88, fs='btrfs', busy=True, free_gib=1)  # mid-turn, little host room: fine
        self.assertEqual(done, ['shrink the sara-example-com disk 110 -> 88 GiB (live)'])
        self.assertEqual(
            self.plan_shrink(90, 110, 88, fs='btrfs')[0], ['shrink the sara-example-com disk 110 -> 99 GiB (live)']
        )

    def live(self, resize_rc=0):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        img = f'{tmp}/sara.img'
        with open(img, 'wb') as f:
            f.truncate(8 << 20)
        calls = []

        def run(cmd, check=True, **_):
            calls.append(' '.join(cmd[:3]))
            return (resize_rc if cmd[0] == 'btrfs' else 0), 'no space left' if resize_rc else ''

        u = {'name': 'sara', 'image': img, 'mount': f'{tmp}/mnt', 'size': '4m', 'stacks': ['agentlab-agent-sara']}
        with (
            mock.patch.object(disks, 'run', side_effect=run),
            mock.patch.object(disks, 'loop_device', return_value='/dev/loop9'),
            mock.patch.object(disks.os.path, 'ismount', return_value=True),
        ):
            disks._shrink_live(u, 4 << 20)
        return calls, os.path.getsize(img)

    def test_a_live_shrink_cuts_the_image_only_after_btrfs_moved_the_data(self):
        self.assertEqual(self.live(), (['btrfs filesystem resize', 'losetup -c /dev/loop9'], 4 << 20))
        with self.assertRaisesRegex(util.Failed, 'not shrunk .*no space left'):
            self.live(resize_rc=1)

    def ensure(self, fs, filesystem='btrfs', converting=False):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        img = f'{tmp}/sara.img'
        with open(img, 'wb') as f:
            f.truncate(1 << 30)
        u = {'name': 'sara', 'image': img, 'mount': f'{tmp}/mnt', 'size': '1g', 'stacks': ['agentlab-agent-sara']}
        plan = mock.Mock()
        cfg = {**self.per_person(filesystem=filesystem), 'data': tmp}
        with (
            mock.patch.object(disks.os.path, 'ismount', return_value=False),
            mock.patch.object(disks, 'fs_type', return_value=fs),
            mock.patch.object(convert, 'run', return_value=(0, 'active' if converting else 'inactive')),
        ):
            if disks.ensure_unit(cfg, u, plan):  # as apply does
                convert.start(cfg, u, plan)
        return [c.args[0] for c in plan.do.call_args_list]

    def test_an_ext4_disk_starts_its_background_conversion_once_and_only_when_asked(self):
        mount, background = self.ensure('ext4')
        self.assertTrue(mount.startswith('mount the sara disk at '))  # the agents run on ext4 meanwhile
        self.assertEqual(
            background, 'convert the sara disk to btrfs in the background (no stop until its agents are idle)'
        )
        self.assertEqual(len(self.ensure('ext4', converting=True)), 1)  # its job runs already: only the mount
        (mount,) = self.ensure('btrfs')  # already btrfs: only mounted
        self.assertTrue(mount.startswith('mount the sara disk at '))
        self.assertNotIn('convert', ' '.join(self.ensure('ext4', filesystem='ext4')))  # ext4 asked for: left as it is

    def test_the_job_starts_at_idle_priority_and_a_job_a_reboot_killed_resumes(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        cfg, calls = {**self.per_person(), 'data': tmp}, []
        convert._save(cfg, 'sara', {'state': 'waiting', 'at': 0, 'why': '', 'data': 0, 'started': 0})
        with (
            mock.patch.object(convert, 'run', side_effect=lambda cmd, **_: calls.append(cmd) or (3, 'inactive')),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            convert.start(cfg, {'name': 'sara'}, util.Plan(False), '/etc/agentlab/cluster.toml', lambda s: None)
            self.assertEqual(convert.progress(cfg, 'sara')['state'], 'paused')  # the job takes it from there
        launch = next(c for c in calls if c[0] == 'systemd-run')
        self.assertEqual(launch[:3], ['systemd-run', '--unit', 'agentlab-convert-sara'])
        self.assertIn('IOSchedulingClass=idle', launch)
        self.assertIn('MemoryHigh=2G', launch)  # its cache capped: no writeback bursts that stall the agents
        self.assertEqual(launch[-5:], ['--config', '/etc/agentlab/cluster.toml', 'storage', 'convert', 'sara'])

    def launch(self, job=None, active=('active',), systemd_run=(0, ''), journal=''):
        """apply's launch against a real state file: `job(cfg)` is what the job does by the first look (None: nothing
        yet), `active` each answer of systemctl is-active (then the last again)."""
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        cfg, seen, answers = {**self.per_person(), 'data': tmp}, {}, list(active)

        def run(cmd, check=True, **_):
            if cmd[0] == 'systemd-run':
                seen['at launch'] = convert.progress(cfg, 'sara')['state']  # the hub shows it from before the job
                return systemd_run
            if cmd[:2] == ['systemctl', 'is-active']:
                return 0, answers.pop(0) if len(answers) > 1 else answers[0]
            return (0, journal) if cmd[0] == 'journalctl' else (0, '')

        def sleep(s):
            if job and 'ran' not in seen:
                seen['ran'] = job(cfg)

        out = io.StringIO()
        with (
            mock.patch.object(convert, 'run', side_effect=run),
            mock.patch.object(util.OUT, 'json', False),
            contextlib.redirect_stdout(out),
        ):
            got = convert.launch(cfg, 'sara', '/etc/agentlab/cluster.toml', sleep)
        with contextlib.suppress(OSError), open(f'{tmp}/hub/watch/events.jsonl') as f:
            seen['feed'] = [(e['title'], e['detail'], e['ok']) for e in map(json.loads, f)]
        return got, convert.progress(cfg, 'sara'), seen, out.getvalue()

    def test_apply_says_whether_each_conversion_came_up(self):
        def copying(cfg):
            p = convert.progress(cfg, 'sara')
            convert.move(cfg, 'sara', p, 'copying')

        got, p, seen, said = self.launch(copying)
        self.assertEqual((got['started'], p['state'], seen['at launch']), (True, 'copying', 'starting'))
        self.assertIn("sara disk: conversion started: watch it on the hub's Storage page or `agentctl status`", said)
        got, p, _, _ = self.launch()  # still getting ready after the wait, and its unit runs: started
        self.assertEqual((got['started'], p['state']), (True, 'starting'))

    def test_a_job_that_never_comes_up_is_an_error_with_its_reason_in_red_on_the_hub(self):
        why = 'Traceback (most recent call last):\nModuleNotFoundError: No module named agentlab'
        got, p, seen, _ = self.launch(active=('active', 'failed'), journal=why)
        self.assertFalse(got['started'])
        self.assertIn('ModuleNotFoundError: No module named agentlab', got['why'])
        self.assertEqual((p['state'], p['why']), ('paused', f'the job did not start: {got["why"]}'))
        ((title, detail, ok),) = seen['feed']
        self.assertEqual((title, ok), ('sara disk: btrfs conversion paused', False))
        self.assertIn('ModuleNotFoundError', detail)
        got, p, _, _ = self.launch(systemd_run=(1, 'Failed to start transient service unit: Unit exists'))
        self.assertIn('Failed to start transient service unit', got['why'])  # systemd-run's own refusal
        self.assertEqual(p['state'], 'paused')

    @unittest.skipUnless(os.geteuid() == 0, 'the job runs as root, as its unit does')
    def test_the_units_command_comes_up_as_systemd_runs_it(self):
        # the exact command apply hands systemd-run, run the way a unit runs it: no terminal, from /, a bare PATH
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        path = f'{tmp}/cluster.toml'
        with open(path, 'w') as f:
            f.write(BASE.replace('/srv/agentlab', tmp) + '\n[storage]\nmode = "per-person"\nperson_size = "1g"\n')
        cfg = config.load(path)
        convert._save(cfg, 'sara-example-com', {'state': 'starting', 'at': 0, 'why': '', 'data': 0, 'started': 0})
        launched = []
        with mock.patch.object(convert, 'run', side_effect=lambda cmd, **_: launched.append(cmd) or (0, 'inactive')):
            convert.launch(cfg, 'sara-example-com', path, lambda s: None)
        unit = next(c for c in launched if c[0] == 'systemd-run')
        command = unit[unit.index(sys.executable) :]  # what follows the unit's properties
        self.assertEqual(command[0], sys.executable)
        convert._save(cfg, 'sara-example-com', {'state': 'starting', 'at': 0, 'why': '', 'data': 0, 'started': 0})
        done = subprocess.run(
            command, cwd='/', env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'PYTHONUNBUFFERED': '1'},
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60, check=False,
        )  # fmt: skip
        self.assertEqual(done.returncode, 0, done.stderr)
        # no images or mounts here: it waits for btrfs-progs, or pauses for want of the disk, but never sits silent
        self.assertIn(convert.progress(cfg, 'sara-example-com')['state'], ('blocked', 'paused'))

    def test_a_job_that_pauses_itself_at_once_says_why(self):
        def no_room(cfg):
            p = convert.progress(cfg, 'sara')
            convert.move(cfg, 'sara', p, 'paused', 'the host needs room for a copy of 10 GiB and still its reserve')

        got, p, _, _ = self.launch(no_room, active=('inactive',))
        self.assertEqual((got['started'], got['why']), (False, p['why']))
        self.assertIn('needs room for a copy', got['why'])

    def test_a_copy_keeps_how_far_it_got_for_the_hub_and_status(self):
        gib = 1 << 30
        got = self.job(
            progress=[
                '  1,073,741,824  10%   50.00MB/s    0:03:00',
                '  3,221,225,472  30%   51.00MB/s    0:02:00 (xfr#4, ir-chk=1000/5000)',
                '  5,368,709,120  50%   51.20MB/s    0:01:40 (xfr#9, to-chk=1/20)',
            ]
        )
        live = [s for s in got['saves'] if s['state'] == 'copying' and s.get('copied')]
        self.assertEqual(len(live), 1)  # every PROGRESS_S (10 s), never at every watch
        self.assertEqual(
            {k: live[0][k] for k in ('copied', 'rate', 'eta', 'passes', 'fresh')},
            {'copied': 5 * gib, 'rate': gib // 2, 'eta': 10, 'passes': 1, 'fresh': True},
        )
        self.assertEqual(convert.line(live[0], True), 'ext4 → btrfs · Copying 50% · 5 of 10 GB · ~1 min left')
        self.assertEqual(got['state'], 'done')

    def test_a_catch_up_pass_counts_and_the_wait_names_who_it_waits_for(self):
        got = self.job(busy=(True, True, True))
        waits = [s for s in got['saves'] if s['state'] == 'waiting' and s.get('busy')]
        self.assertEqual(waits[0]['busy'], ['sara'])
        self.assertEqual(
            convert.line(waits[0], True),
            'ext4 → btrfs · Copied · switches when its agents are idle (sara mid-turn)',
        )
        catch_up = [s for s in got['saves'] if s['state'] == 'copying' and s.get('passes') == 2]
        self.assertTrue(catch_up)
        self.assertFalse(catch_up[0]['fresh'])  # only what changed: no percentage to tell
        self.assertEqual(convert.line(catch_up[0], True), 'ext4 → btrfs · Catching up (pass 2) · 0.0 GB so far')

    def test_each_state_has_its_line_and_a_done_one_none(self):
        p = {'at': 0, 'why': '', 'data': 0, 'started': 0}
        lines = {
            state: convert.line({**p, 'state': state, 'why': why}, True)
            for state, why in (
                ('starting', ''), ('switching', ''), ('paused', 'the copy ran too long'), ('blocked', 'btrfs-progs'),
                ('done', ''),
            )
        }  # fmt: skip
        self.assertEqual(
            lines,
            {
                'starting': 'ext4 → btrfs · Starting',
                'switching': 'ext4 → btrfs · Switching (back in seconds)',
                'paused': 'ext4 → btrfs · Paused: the copy ran too long · sudo agentctl apply retries',
                'blocked': 'ext4 → btrfs · Waiting for btrfs-progs · sudo agentctl update installs it',
                'done': '',
            },
        )
        self.assertEqual(
            convert.line({**p, 'state': 'copying'}, False),
            'ext4 → btrfs · Stopped (interrupted): the next agentctl apply resumes it',
        )

    def test_status_says_each_disks_filesystem_as_mounted_and_when_it_became_btrfs(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        with open(f'{tmp}/mounts', 'w') as f:
            f.write(
                '/dev/loop1 /p/omar ext4 rw 0 0\n/dev/loop2 /p/omar btrfs rw,compress=zstd:1 0 0\n/dev/loop3 /p/sara ext4 rw 0 0\n'
            )
        self.assertEqual(
            [disks.mount_fs(p, f'{tmp}/mounts') for p in ('/p/omar', '/p/sara', '/p/x')], ['btrfs', 'ext4', '']
        )
        cfg = {**self.per_person(), 'data': tmp}
        at = time.mktime((2026, 12, 1, 12, 0, 0, 0, 0, -1))
        convert._save(cfg, 'omar-example-com', {'state': 'done', 'at': at, 'why': '', 'data': 0, 'started': 0})
        omar = {'owner': 'omar@example.com', 'storage_unit': '/p/omar'}
        with mock.patch.object(disks, 'mount_fs', return_value='btrfs'):
            self.assertEqual(status_cmd._fs(cfg, omar), 'btrfs (converted 2026-12-01)')
            self.assertEqual(status_cmd._fs(cfg, {**omar, 'owner': 'sara@example.com'}), 'btrfs')  # made btrfs
        with mock.patch.object(disks, 'mount_fs', return_value='ext4'):
            self.assertEqual(status_cmd._fs(cfg, omar), 'ext4')

    def test_status_and_doctor_print_each_disks_conversion(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        cfg = {**self.per_person(), 'data': tmp}
        p = {'state': 'copying', 'at': 0, 'why': '', 'data': 27 << 30, 'started': 0, 'copied': 11 << 30, 'eta': 360}
        convert._save(cfg, 'sara-example-com', {**p, 'fresh': True, 'passes': 1})
        convert._save(cfg, 'omar-example-com', {**p, 'state': 'paused', 'why': 'the copy ran too long'})
        with (
            mock.patch.object(disks, 'host_bytes', return_value=1000 << 30),
            mock.patch.object(convert, 'run', return_value=(0, 'active')),
        ):
            self.assertEqual(
                convert.lines(cfg),
                {
                    'sara-example-com': (True, 'ext4 → btrfs · Copying 40% · 11 of 27 GB · ~6 min left'),
                    'omar-example-com': (
                        False,
                        'ext4 → btrfs · Paused: the copy ran too long · sudo agentctl apply retries',
                    ),
                },
            )
            checks = health.Checks()
            with mock.patch.object(disks.os.path, 'ismount', return_value=True):
                doctor.storage(cfg, checks)
            out = io.StringIO()
            with (
                contextlib.redirect_stdout(out),
                mock.patch.object(util.OUT, 'json', False),
                mock.patch.object(status_cmd, 'is_root', return_value=True),
                mock.patch.object(status_cmd, 'collect', return_value={'core': {}, 'agents': [], 'companions': []}),
                mock.patch.object(status_cmd.update, 'last', return_value=None),
                mock.patch.object(status_cmd.template, 'summary', return_value=[]),
            ):
                shown = status_cmd.show({**cfg, 'name': 'lab', 'domain': 'x', 'hub_domain': 'y'})
        convert_checks = {c['id']: (c['severity'], c['message']) for c in checks.items if c['id'].startswith('convert')}
        self.assertEqual(convert_checks['convert-sara-example-com'][0], 'ok')
        self.assertEqual(convert_checks['convert-omar-example-com'][0], 'warning')
        self.assertIn('  sara-example-com disk: ext4 → btrfs · Copying 40% · 11 of 27 GB · ~6 min left', out.getvalue())
        self.assertIn('Paused: the copy ran too long', shown['conversions']['omar-example-com'])

    def test_status_and_doctor_show_what_each_agent_stores_as_the_hub_does(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        cfg = {**self.per_person(), 'data': tmp}
        os.makedirs(f'{tmp}/hub/watch')
        items = [{'agent': 'sara', 'path': '', 'bytes': 3 << 30}, {'agent': 'sara', 'path': 'home', 'bytes': 2 << 30}]
        with open(f'{tmp}/hub/watch/usage.json', 'w') as f:
            json.dump({'scan': {'at': 5, 'items': items}}, f)
        self.assertEqual(disks.stored(cfg), ({}, 0))  # an older scan measured file sizes
        with open(f'{tmp}/hub/watch/usage.json', 'w') as f:
            json.dump({'scan': {'at': 5, 'items': items, 'stored': True}}, f)
        self.assertEqual(disks.stored(cfg), ({'sara': 3 << 30}, 5))
        checks = health.Checks()
        with (
            mock.patch.object(disks, 'host_bytes', return_value=1000 << 30),
            mock.patch.object(disks.os.path, 'ismount', return_value=True),
            mock.patch.object(disks, 'usage', return_value={'size': 60 << 30, 'used': 9 << 30, 'avail': 51 << 30}),
        ):
            doctor.storage(cfg, checks)
        lines = {c['id']: c['message'] for c in checks.items}
        sara = next(v for k, v in lines.items() if k == 'storage-sara-example-com')
        self.assertIn('9.0 of 60 GiB used, its agents store 3.0 GiB (last scan)', sara)

    def test_the_conversion_moves_only_along_its_machine(self):
        p = {'state': 'done', 'at': 0, 'why': '', 'data': 0, 'started': 0}
        with self.assertRaises(fsm.IllegalStateError):
            convert.move({'data': self.enterContext(tempfile.TemporaryDirectory())}, 'sara', p, 'copying')

    class Copy:
        """A stand-in for a running rsync: done after `rounds` polls with `rc`, its --info=progress2 output `out`."""

        def __init__(self, rc, rounds=0, out=''):
            self.rc, self.rounds, self.killed, self.stderr = rc, rounds, False, None
            self.stdout = io.StringIO(out, newline=None) if out else None  # \r ends a line, as with Popen's text mode

        def poll(self):
            if self.killed or self.rounds <= 0:
                return self.returncode
            self.rounds -= 1
            return None

        @property
        def returncode(self):
            return -9 if self.killed else self.rc

        def kill(self):
            self.killed = True

        def wait(self):
            return self.returncode

    def job(
        self,
        rsync_rcs=(),
        avail=100 << 30,
        host_frees=None,
        busy=(),
        locked=0,
        state=None,
        staged=False,
        lacks=(),
        tmp=None,
        progress=(),
    ):
        """The background job against real image files (their content names their filesystem) and a real state file;
        mounts, rsync, Docker and the agents' turns are not. `host_frees`: the host's free bytes at each check while
        the first copy runs; `busy`: each is-an-agent-busy answer (then idle); `locked`: how many switches find another
        agentctl change running; `state`/`staged`: a job that comes back to its progress and its copy so far (staged
        True: a btrfs copy, or a string: that image's content); `lacks`: commands not installed; `tmp`: an earlier
        job's folder, to run it again; `progress`: the first copy's rsync progress lines, one per watch (then
        'saves' holds every state file write)."""
        again = tmp is not None
        tmp = tmp or self.enterContext(tempfile.TemporaryDirectory())
        img, mnt = f'{tmp}/sara.img', f'{tmp}/mnt'
        if not again:
            with open(img, 'w') as f:
                f.write('ext4')
        if staged is not False:
            with open(f'{img}.btrfs', 'w') as f:
                f.write('btrfs' if staged is True else staged)
        u = {'name': 'sara', 'image': img, 'mount': mnt, 'size': '1g', 'stacks': ['agentlab-agent-sara']}
        cfg = {**self.per_person(), 'data': tmp}
        if state:
            convert._save(cfg, 'sara', {'state': state, 'at': 0, 'why': '', 'data': 0, 'started': 0})
        mounted, calls, rcs = {mnt}, [], iter(rsync_rcs)
        states = iter(['running', 'running', 'exited'])
        frees = list(host_frees or [])
        answers, locks = iter(busy), iter([False] * locked)

        def run(cmd, check=True, **_):
            name = ' '.join(cmd[:2]) if cmd[0] == 'docker' else cmd[0]
            calls.append(name)
            if name == 'mount':
                mounted.add(cmd[-1])
            if name == 'umount':
                mounted.discard(cmd[-1])
            return 0, ''

        lines = list(progress)

        def start(cmd):
            calls.append('rsync --delete' if '--delete' in cmd else 'rsync')
            out = '\r'.join(lines)
            lines.clear()  # the first copy's
            return self.Copy(next(rcs, 0), rounds=max(len(frees), len(progress)), out=out)

        saves, save = [], convert._save

        def keep(cfg, disk, p):
            saves.append(dict(p))
            save(cfg, disk, p)

        checks = [0]

        def usage(path):  # the host (tmp): 200 GiB, so a 30 GiB reserve; the agent disk holds 10 GiB
            checks[0] += path == tmp
            free = frees.pop(0) if path == tmp and checks[0] > 1 and frees else avail  # the first: before copying
            return {'size': 200 << 30, 'used': 10 << 30, 'avail': free}

        def create(path, size, name, filesystem):
            calls.append('mkfs')
            with open(path, 'w') as f:
                f.write(filesystem)

        def fs_of(path):
            with open(path) as f:
                return f.read()

        with (
            mock.patch.object(disks, 'run', side_effect=run),
            mock.patch.object(convert, 'run', side_effect=run),
            mock.patch.object(disks, 'units', return_value=[u]),
            mock.patch.object(disks, 'usage', side_effect=usage),
            mock.patch.object(convert, '_start', side_effect=start),
            mock.patch.object(disks, 'create', side_effect=create),
            mock.patch.object(disks, 'fs_type', side_effect=fs_of),
            mock.patch.object(disks.os.path, 'ismount', side_effect=lambda p: p in mounted),
            mock.patch.object(deploy, 'stack_containers', side_effect=lambda *a: [{'state': next(states, 'exited')}]),
            mock.patch.object(deploy, 'stop', side_effect=lambda *a: calls.append('stop')),
            mock.patch.object(deploy, 'start', side_effect=lambda *a: calls.append('start')),
            mock.patch.object(disks, 'fstab_btrfs', side_effect=lambda i: calls.append('fstab')),
            mock.patch.object(disks, 'device', return_value='7:0'),
            mock.patch.object(disks, 'mounted_elsewhere', return_value=[]),
            mock.patch.object(disks, 'loop_device', return_value=None),
            mock.patch.object(convert, '_busy', side_effect=lambda *a: ['sara'] if next(answers, False) else []),
            mock.patch.object(convert, '_save', side_effect=keep),
            mock.patch.object(convert, '_lock', side_effect=lambda: contextlib.nullcontext(next(locks, True))),
            mock.patch.object(convert, 'CATCH_UP_S', 120),
            mock.patch.object(convert.shutil, 'which', side_effect=lambda t: None if t in lacks else f'/usr/bin/{t}'),
            mock.patch.object(convert, 'warn') as warned,
        ):
            convert.job(cfg, 'sara', sleep=lambda s: time.sleep(0.01) if progress else None)  # the reader thread runs
        with open(f'{tmp}/hub/watch/events.jsonl') as f:
            feed = [(e['title'].removeprefix('sara disk'), e['detail'], e['ok']) for e in map(json.loads, f)]
        return {
            'calls': calls,
            'fs': fs_of(img),
            'staged': os.path.exists(f'{img}.btrfs'),
            'warned': [w.args[0] for w in warned.call_args_list],
            'state': convert.progress(cfg, 'sara')['state'],
            'feed': feed,
            'tmp': tmp,
            'saves': saves,
        }

    SWITCH = ('stop', 'docker ps', 'systemctl', 'rsync --delete', 'umount', 'umount', 'fstab', 'mount', 'start')

    def test_the_job_copies_while_the_agents_work_and_stops_them_only_for_the_last_changes(self):
        got = self.job()
        self.assertEqual(
            got['calls'], ['mkfs', 'modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', *self.SWITCH]
        )
        self.assertEqual((got['fs'], got['staged'], got['warned'], got['state']), ('btrfs', False, [], 'done'))
        self.assertEqual(
            [title.split(' (')[0].split(';')[0] for title, _, _ in got['feed']],
            [': copying to btrfs', ': copied', ': switching to btrfs', ' is btrfs now'],  # each a line on the hub
        )
        self.assertEqual(got['feed'][-1][1], '10 GiB on ext4, 10 GiB on btrfs (compressed)')

    def test_busy_agents_are_waited_for_with_catch_up_passes_and_never_stopped_mid_turn(self):
        got = self.job(busy=(True, True, True))  # busy for two polls: a catch-up pass, then idle
        self.assertEqual(
            got['calls'], ['mkfs', 'modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', 'rsync', *self.SWITCH]
        )
        self.assertEqual(got['state'], 'done')

    def test_a_turn_or_another_change_starting_before_the_switch_sends_it_back_to_waiting(self):
        got = self.job(busy=(False, True), locked=1)  # a turn began after the last pass; then an apply held the lock
        self.assertEqual(got['calls'].count('stop'), 1)  # nobody stopped until the third try
        self.assertEqual(
            got['calls'][:9], ['mkfs', 'modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', 'rsync', 'rsync']
        )
        self.assertEqual(got['state'], 'done')

    def test_a_failed_last_copy_brings_the_agents_back_on_ext4_and_keeps_the_copy_for_next_time(self):
        got = self.job(rsync_rcs=(0, 0, 23))
        self.assertEqual(got['calls'][-2:], ['rsync --delete', 'start'])  # the ext4 disk was never unmounted
        self.assertEqual((got['fs'], got['staged'], got['state']), ('ext4', True, 'paused'))
        self.assertIn('conversion paused: copying', got['warned'][0])

    def test_a_failed_first_copy_stops_nobody(self):
        got = self.job(rsync_rcs=(23,))
        self.assertNotIn('stop', got['calls'])
        self.assertEqual((got['fs'], got['state']), ('ext4', 'paused'))
        self.assertEqual(self.job(rsync_rcs=(24,))['fs'], 'btrfs')  # a file gone mid live copy is fine

    def test_no_room_on_the_host_for_the_copy_changes_nothing(self):
        got = self.job(avail=35 << 30)  # 11 GiB to copy would leave 24: under the 30 GiB reserve
        self.assertEqual((got['calls'], got['fs'], got['state']), ([], 'ext4', 'paused'))
        self.assertIn('needs room for a copy of 10 GiB and still its reserve (30 GiB)', got['warned'][0])

    def test_a_host_filling_up_mid_copy_stops_it_at_the_reserve_and_gives_the_space_back(self):
        got = self.job(host_frees=[80 << 30, 40 << 30, 30 << 30])  # other agents write too
        self.assertEqual((got['fs'], got['staged'], got['state']), ('ext4', False, 'paused'))  # dropped at once
        self.assertNotIn('stop', got['calls'])
        self.assertIn('the host came down to its reserve (30 GiB free)', got['warned'][0])

    def test_a_job_that_comes_back_to_its_copy_only_catches_up(self):
        got = self.job(state='paused', staged=True)  # paused (a reboot): its copy so far is kept
        self.assertEqual(
            got['calls'], ['modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', *self.SWITCH]
        )  # no new image
        self.assertEqual(got['state'], 'done')

    def test_without_btrfs_progs_nothing_starts_until_it_is_installed(self):
        # netzero: an earlier attempt's mkfs.btrfs failed, leaving a half-made image and a paused state
        got = self.job(state='paused', staged='', lacks=('mkfs.btrfs', 'btrfs'))
        self.assertEqual((got['calls'], got['fs'], got['staged'], got['state']), ([], 'ext4', False, 'blocked'))
        ((title, detail, ok),) = got['feed']
        self.assertEqual(title, ': btrfs conversion waits for btrfs-progs (not installed yet; nothing was copied)')
        self.assertIn('the next agentctl update or apply installs it', detail)
        self.assertTrue(ok)  # waiting for a fix, not a failure
        again = self.job(lacks=('mkfs.btrfs',), tmp=got['tmp'])  # the next apply, still without it
        self.assertEqual((again['calls'], again['state'], len(again['feed'])), ([], 'blocked', 1))  # told once
        done = self.job(tmp=got['tmp'])  # installed: it starts by itself
        self.assertEqual((done['fs'], done['state']), ('btrfs', 'done'))
        self.assertEqual(done['calls'][:3], ['mkfs', 'modprobe', 'mount'])

    def test_only_a_half_made_image_is_cleaned_up(self):
        kept = self.job(state='paused', staged=True, lacks=('btrfs',))  # a btrfs copy so far stays for later
        self.assertEqual((kept['fs'], kept['staged'], kept['state']), ('ext4', True, 'blocked'))
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        s = convert.Staged({'name': 'sara', 'image': f'{tmp}/sara.img', 'mount': f'{tmp}/mnt'})
        with open(s.old, 'w') as f:
            f.write('')  # even a live disk blkid can't read is never touched
        with open(s.image, 'w') as f:
            f.write('')
        with (
            mock.patch.object(disks, 'fs_type', return_value=''),
            mock.patch.object(disks.os.path, 'ismount', return_value=True),
        ):
            s.discard_unmade()  # mounted: in use, left alone
        self.assertTrue(os.path.exists(s.image))
        with mock.patch.object(disks, 'fs_type', return_value=''):
            s.discard_unmade()
        self.assertEqual((os.path.exists(s.image), os.path.exists(s.old)), (False, True))

    def test_copies_of_the_mount_in_other_namespaces_are_found_one_process_each(self):
        proc = self.enterContext(tempfile.TemporaryDirectory())
        mounts = {
            '1': ('mnt:[1]', ['36 1 8:1 / / rw', '40 36 7:0 / /opt/agents rw']),  # the host's
            '2': ('mnt:[1]', ['40 36 7:0 / /opt/agents rw']),  # the same namespace again
            '30': ('mnt:[9]', ['1 0 7:0 / /opt/agents rw', '2 1 7:0 /people/x /opt/agents/people/x rw']),  # resolved's
            '41': ('mnt:[5]', ['1 0 8:1 / / rw']),  # another disk only
        }
        for pid, (ns, lines) in mounts.items():
            os.makedirs(f'{proc}/{pid}/ns')
            os.symlink(ns, f'{proc}/{pid}/ns/mnt')
            with open(f'{proc}/{pid}/mountinfo', 'w') as f:
                f.write('\n'.join(lines) + '\n')
        self.assertEqual(
            disks.mounted_elsewhere('7:0', proc),
            [('1', '/opt/agents'), ('30', '/opt/agents/people/x'), ('30', '/opt/agents')],
        )

    def unmount(self, attached):
        calls = []
        with (
            mock.patch.object(disks, 'device', return_value='7:0'),
            mock.patch.object(disks, 'mounted_elsewhere', return_value=[('30', '/opt/agents')]),
            mock.patch.object(disks, 'loop_device', side_effect=lambda img: '/dev/loop0' if attached else None),
            mock.patch.object(disks, 'run', side_effect=lambda cmd, **_: calls.append(' '.join(cmd)) or (0, '')),
        ):
            disks.unmount('/opt/agents', '/opt/pool.img', sleep=lambda s: None)
        return calls

    def test_the_disk_is_unmounted_in_every_namespace_before_anything_works_on_it(self):
        self.assertEqual(self.unmount(False), ['umount /opt/agents', 'nsenter -t 30 -m umount /opt/agents'])
        with self.assertRaisesRegex(util.Failed, 'still in use after unmounting it: /opt/agents \\(pid 30\\)'):
            self.unmount(True)  # a copy that would not go: nothing works on the disk

    def test_busy_database_folders_lose_copy_on_write_on_btrfs_only(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        calls = []

        def run(cmd, check=True, **_):
            calls.append(' '.join(cmd))
            if cmd[0] == 'stat':
                return 0, 'btrfs' if fs[0] == 'btrfs' else 'ext2/ext3'
            return 0, '---------------------- x' if cmd[0] == 'lsattr' else ''

        fs = ['btrfs']
        folder = f'{tmp}/agent/home/.t3/userdata'
        with mock.patch.object(disks, 'run', side_effect=run), mock.patch.object(disks.os, 'chown'):
            self.assertTrue(disks.wants_nocow(folder))  # missing: made with the flag
            disks.nocow(folder)
            self.assertTrue(os.path.isdir(folder))
            self.assertIn(f'chattr +C {folder}', calls)
            fs[0] = 'ext4'
            self.assertFalse(disks.wants_nocow(folder))  # ext4 has no copy-on-write to turn off

    def test_a_converted_image_mounted_from_fstab_boots_as_btrfs(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        with open(f'{tmp}/fstab', 'w') as f:
            f.write('# /opt/homelab/agents-pool.img x ext4\nUUID=1 / ext4 defaults 0 1\n')
            f.write('/opt/homelab/agents-pool.img  /opt/homelab/agents  ext4  loop,noatime,nofail  0  2\n')
        disks.fstab_btrfs('/opt/homelab/agents-pool.img', f'{tmp}/fstab')
        with open(f'{tmp}/fstab') as f:
            lines = f.read().splitlines()
        self.assertEqual(
            lines[:2], ['# /opt/homelab/agents-pool.img x ext4', 'UUID=1 / ext4 defaults 0 1']
        )  # untouched
        self.assertEqual(
            lines[2],
            '/opt/homelab/agents-pool.img  /opt/homelab/agents  btrfs  loop,noatime,nofail,compress=zstd:1  0  0',
        )

    def test_new_disks_are_btrfs_and_the_filesystem_is_checked(self):
        calls = []
        with mock.patch.object(disks, 'run', side_effect=lambda cmd, **_: calls.append(cmd[0]) or (1, '')):
            tmp = self.enterContext(tempfile.TemporaryDirectory())
            disks.create(f'{tmp}/new.img', 1 << 20, 'sara', 'btrfs')
        self.assertEqual(calls, ['mkfs.btrfs'])  # a new image: nothing to check before formatting
        self.assertEqual(resolve()['storage']['filesystem'], 'btrfs')
        self.assertIn('[storage] filesystem', problems(storage__filesystem='zfs'))


class Privileges(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = f'{self.tmp.name}/cluster.toml'
        with open(self.path, 'w') as f:
            f.write(BASE.replace('data = "/srv/agentlab"', f'data = "{self.tmp.name}"'))
        self.enterContext(mock.patch('agentlab.privileges.is_root', return_value=False))
        self.enterContext(mock.patch('agentlab.privileges.docker_ok', return_value=True))
        self.enterContext(mock.patch('agentlab.privileges.shutil.which', return_value='/usr/bin/sudo'))

    def args(self, *argv):
        return main.parser().parse_args(main.global_first(['--config', self.path, *argv]))

    def test_companion_create_takes_its_apps_and_connect_takes_one(self):
        self.assertIsNone(self.args('companion', 'create', 'sara', 'h').app)
        got = self.args('companion', 'create', 'sara', 'h', '--app', 'telegram', '--app', 'slack').app
        self.assertEqual(got, ['telegram', 'slack'])
        self.assertEqual(self.args('companion', 'connect', 'sara', 'h', 'telegram').app, 'telegram')
        self.assertEqual(self.args('companion', 'disconnect', 'sara', 'h', 'slack').action, 'disconnect')
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.args('companion', 'create', 'sara', 'h', '--kind', 'telegram')
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.args('companion', 'connect', 'sara', 'h', 'irc')
        with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit):
            main.parser().parse_args(['companion', 'create', '--help'])
        self.assertIn('--app', out.getvalue())
        self.assertNotIn('--kind', out.getvalue())

    def test_which_commands_elevate(self):
        root = [
            ['init'],
            ['install'],
            ['apply'],
            ['cloudflare', 'setup'],
            ['backup', 'run'],
            ['backup', 'restore', '2026-01-01', 'sara'],
            ['agent', 'add', 'kim', 'kim@example.com'],
            ['agent', 'remove', 'omar', '--yes'],
            ['agent', 'adopt', 'sara'],
            ['companion', 'create', 'sara', 'helper'],
            ['companion', 'remove', 'sara', 'helper'],
            ['companion', 'connect', 'sara', 'helper', 'telegram'],
            ['companion', 'disconnect', 'sara', 'helper', 'slack'],
        ]
        plain = [
            ['doctor'],
            ['status'],
            ['config'],
            ['config', 'edit'],
            ['agent', 'list'],
            ['backup', 'list'],
            ['apply', '--dry-run'],
            ['agent', 'add', 'kim', 'kim@example.com', '--dry-run'],
            ['agent', 'remove', 'omar'],
            ['images', 'build'],
        ]
        for argv in root:
            self.assertTrue(privileges.needs_root(self.args(*argv)), argv)
        for argv in plain:
            self.assertFalse(privileges.needs_root(self.args(*argv)), argv)

    def test_dry_run_and_images_elevate_when_they_cannot_read(self):
        with mock.patch('agentlab.privileges.docker_ok', return_value=False):
            self.assertTrue(privileges.needs_root(self.args('apply', '--dry-run')))
            self.assertTrue(privileges.needs_root(self.args('images', 'build')))
        with mock.patch('agentlab.privileges.readable', return_value=False):
            self.assertTrue(privileges.needs_root(self.args('apply', '--dry-run')))
            self.assertTrue(privileges.needs_root(self.args('agent', 'remove', 'omar')))

    def test_root_and_read_only_never_call_sudo(self):
        execv = mock.Mock()
        privileges.elevate(self.args('doctor'), ['doctor'], execv=execv)
        with mock.patch('agentlab.privileges.is_root', return_value=True):
            privileges.elevate(self.args('apply'), ['apply'], execv=execv)
        execv.assert_not_called()

    def test_agents_get_exit_2_instead_of_a_password_prompt(self):
        refused = mock.Mock(return_value=mock.Mock(returncode=1))
        execv = mock.Mock()
        with self.assertRaises(util.Needs) as cm:
            privileges.elevate(self.args('--json', 'apply'), ['--json', 'apply'], execv=execv, probe=refused)
        execv.assert_not_called()
        self.assertEqual(cm.exception.result['needs'], 'sudo')
        self.assertEqual(cm.exception.result['command'], 'sudo agentctl --json apply')
        refused.assert_called_once_with(['sudo', '-n', 'true'], capture_output=True, check=False)

    def test_needs_sudo_is_exit_2_json_from_main(self):
        refused = mock.Mock(return_value=mock.Mock(returncode=1))
        out = io.StringIO()
        with (
            mock.patch('agentlab.privileges.subprocess.run', refused),
            # pin root and no sudo so only the refusal is under test
            mock.patch('agentlab.privileges.is_root', return_value=False),
            mock.patch('agentlab.privileges.shutil.which', return_value='/usr/bin/sudo'),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            code = main.main(['--config', self.path, '--json', 'install'])
        data = json.loads(out.getvalue())
        self.assertEqual(code, util.NEEDS)
        self.assertEqual(data['result']['needs'], 'sudo')
        self.assertIn('sudo agentctl', data['error'])

    def test_allowed_sudo_reruns_the_same_command_non_interactively(self):
        allowed = mock.Mock(return_value=mock.Mock(returncode=0))
        execv = mock.Mock()
        privileges.elevate(self.args('--json', 'apply'), ['--json', 'apply'], execv=execv, probe=allowed)
        sudo, cmd = execv.call_args.args
        self.assertEqual(sudo, '/usr/bin/sudo')
        self.assertEqual(cmd[:2], ['sudo', '-n'])
        self.assertEqual(cmd[2:4], [sys.executable, privileges.SCRIPT])
        self.assertEqual(cmd[-4:], ['--config', os.path.abspath(self.path), '--json', 'apply'])

    def test_a_person_at_a_terminal_gets_the_password_prompt(self):
        execv = mock.Mock()
        with mock.patch('agentlab.privileges.sys.stdin.isatty', return_value=True):
            privileges.elevate(self.args('apply'), ['apply'], execv=execv)
        self.assertNotIn('-n', execv.call_args.args[1])


class Group:
    def __init__(self, gid, members):
        self.gr_gid, self.gr_mem = gid, members


class Init(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.etc = f'{self.tmp.name}/etc/agentlab/cluster.toml'
        self.bin = f'{self.tmp.name}/bin'
        self.groups = {}
        self.ran = []
        self.enterContext(mock.patch('agentlab.util.run', side_effect=self.fake_run))
        self.enterContext(mock.patch('agentlab.init.os.chown'))
        util.OUT.changes.clear()

    def fake_run(self, cmd, **_):
        self.ran.append(cmd)
        if cmd[0] == 'groupadd':
            self.groups[cmd[-1]] = Group(1234, [])
        if cmd[0] == 'usermod':
            self.groups[cmd[2]].gr_mem.append(cmd[3])
        return 0, ''

    def init(self):
        with contextlib.redirect_stdout(io.StringIO()):
            return init.init(self.etc, bin_dir=self.bin, user='sam', get=self.groups.get)

    def test_first_run_links_groups_and_starts_the_config(self):
        result = self.init()
        self.assertEqual(os.readlink(f'{self.bin}/agentctl'), os.path.join(init.REPO, 'cli', 'agentctl'))
        self.assertIn(['groupadd', '--system', 'agentlab'], self.ran)
        self.assertIn(['usermod', '-aG', 'agentlab', 'sam'], self.ran)
        with open(self.etc) as f, open(EXAMPLE) as ex:
            self.assertEqual(f.read(), ex.read())
        self.assertEqual(os.stat(self.etc).st_mode & 0o777, 0o640)
        self.assertIn('newgrp', result['next'][0])

    def test_rerun_changes_nothing_and_never_overwrites_the_config(self):
        self.init()
        with open(self.etc, 'w') as f:
            f.write('# mine\n')
        self.groups['agentlab'].gr_gid = os.stat(self.etc).st_gid
        self.ran.clear()
        util.OUT.changes.clear()
        result = self.init()
        self.assertEqual(self.ran, [])
        self.assertEqual(util.OUT.changes, [])
        with open(self.etc) as f:
            self.assertEqual(f.read(), '# mine\n')
        self.assertNotIn('newgrp', result['next'][0])

    def test_a_config_placed_before_init_gets_the_group_but_keeps_its_content(self):
        os.makedirs(os.path.dirname(self.etc))
        with open(self.etc, 'w') as f:
            f.write('# placed by hand\n')
        os.chmod(self.etc, 0o600)
        self.init()
        self.assertEqual(os.stat(self.etc).st_mode & 0o777, 0o640)
        init.os.chown.assert_any_call(self.etc, 0, 1234)
        with open(self.etc) as f:
            self.assertEqual(f.read(), '# placed by hand\n')

    def test_refuses_to_replace_a_real_file_on_path(self):
        os.makedirs(self.bin)
        with open(f'{self.bin}/agentctl', 'w') as f:
            f.write('something else')
        with self.assertRaises(util.Failed):
            self.init()


class ConfigEdit(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = f'{self.tmp.name}/cluster.toml'
        self.good = BASE.replace('data = "/srv/agentlab"', f'data = "{self.tmp.name}"')
        with open(self.path, 'w') as f:
            f.write(self.good)

    def edit(self, new_text):
        def editor(cmd, **_):
            with open(cmd[-1], 'w') as f:
                f.write(new_text)
            return 0, ''

        with contextlib.redirect_stdout(io.StringIO()):
            return init.edit(self.path, editor='nano', runner=editor, isatty=True)

    def test_valid_edit_is_checked(self):
        self.assertEqual(self.edit(self.good)['agents'], 2)

    def test_invalid_edit_fails_with_the_error(self):
        with self.assertRaises(util.Failed) as cm:
            self.edit(self.good + '\n[mystery]\n')
        self.assertIn('unknown section [mystery]', str(cm.exception))

    def test_needs_a_terminal(self):
        with self.assertRaises(util.Needs):
            init.edit(self.path, isatty=False)


class UnusedDisks(unittest.TestCase):
    """`agentctl disk list | remove`: a person's disk outlives their last agent until someone removes it."""

    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.cfg = resolve(storage__mode='per-person', storage__person_size='60g') | {'data': self.tmp}
        os.makedirs(f'{self.tmp}/disks')
        for name in ('sara-example-com', 'albaraa-netzero-sa'):
            with open(f'{self.tmp}/disks/{name}.img', 'wb') as f:
                f.truncate(60 << 30)  # sparse: 60 GiB to `ls`
                f.write(b'x' * (1 << 20))  # 1 MiB really written
        self.enterContext(mock.patch.object(diskimages, 'need_root'))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def remove(self, name='albaraa-netzero-sa', mounted=False, attached=None, busy='', **kw):
        calls = []

        def run(cmd, check=True, **_):
            calls.append(' '.join(cmd))
            return (0, busy) if cmd[0] == 'fuser' and busy else (1, '')

        with (
            mock.patch.object(diskimages, 'run', side_effect=run),
            mock.patch.object(diskimages.os.path, 'ismount', return_value=mounted),
            mock.patch.object(disks, 'loop_device', return_value=attached),
            mock.patch.object(disks, 'unmount', side_effect=lambda mnt, img: calls.append(f'unmount {mnt}')),
        ):
            diskimages.remove(self.cfg, name, **kw)
        return calls

    def feed(self):
        with open(f'{self.tmp}/hub/watch/events.jsonl') as f:
            return [(e['title'], e['ok']) for e in map(json.loads, f)]

    def test_each_image_says_its_real_size_and_who_uses_it(self):
        rows = {i['person']: i for i in diskimages.listing(self.cfg)}
        self.assertEqual(rows['sara-example-com']['agents'], ['sara'])
        self.assertEqual(rows['albaraa-netzero-sa']['agents'], [])  # nobody's: their last agent was removed
        self.assertEqual(rows['albaraa-netzero-sa']['size'], 60 << 30)
        self.assertLess(rows['albaraa-netzero-sa']['real'], 2 << 20)  # what it takes, not what `ls` says
        self.assertEqual([i['person'] for i in diskimages.orphans(self.cfg)], ['albaraa-netzero-sa'])
        checks = health.Checks()
        with mock.patch.object(disks.os.path, 'ismount', return_value=True):
            doctor.storage(self.cfg, checks)
        (unused,) = [c for c in checks.items if c['id'].startswith('storage-unused')]
        self.assertEqual(unused['severity'], 'warning')
        self.assertIn('not used by any agent', unused['message'])
        self.assertIn('sudo agentctl disk remove albaraa-netzero-sa', unused['fix'])
        self.assertIn('agentlab never deletes a disk itself', unused['fix'])

    def test_an_unused_disk_is_deleted_only_when_asked_and_free(self):
        img = f'{self.tmp}/disks/albaraa-netzero-sa.img'
        self.remove(dry=True)
        with self.assertRaises(util.Needs):
            self.remove()  # no --yes
        self.assertTrue(os.path.exists(img))
        with self.assertRaisesRegex(util.Failed, 'in use .pids 4242.'):
            self.remove(mounted=True, busy='4242', yes=True)
        with self.assertRaisesRegex(util.Failed, 'still attached to a loop device'):
            self.remove(attached='/dev/loop7', yes=True)
        self.assertTrue(os.path.exists(img))  # refused: nothing touched
        self.assertEqual(self.feed()[-1], ('albaraa-netzero-sa disk not removed', False))
        calls = self.remove(mounted=True, yes=True)  # left mounted by its last agent, nothing open on it
        self.assertIn(f'unmount {self.tmp}/people/albaraa-netzero-sa', calls)
        self.assertFalse(os.path.exists(img))
        self.assertEqual(self.feed()[-1], ('albaraa-netzero-sa disk deleted', True))

    def test_a_disk_in_use_is_never_removed(self):
        with self.assertRaisesRegex(util.Failed, 'used by sara: remove those agents first'):
            self.remove('sara-example-com', yes=True)
        with self.assertRaisesRegex(util.Failed, 'no disk image'):
            self.remove('nobody', yes=True)
        self.assertTrue(os.path.exists(f'{self.tmp}/disks/sara-example-com.img'))

    def test_archive_moves_it_instead(self):
        self.remove(yes=True, archive=f'{self.tmp}/archive')
        (kept,) = os.listdir(f'{self.tmp}/archive')
        self.assertRegex(kept, r'^albaraa-netzero-sa-\d{8}-\d{6}\.img$')
        self.assertFalse(os.path.exists(f'{self.tmp}/disks/albaraa-netzero-sa.img'))

    def test_removing_a_persons_last_agent_says_their_disk_stays_and_how_to_remove_it(self):
        sara = config.agent(self.cfg, 'sara')
        (line,) = agents_cmd._person_disk(self.cfg, sara)
        self.assertIn('keep the sara-example-com disk', line)
        self.assertIn(
            'sara@example.com has no other agent; remove it with `sudo agentctl disk remove sara-example-com`', line
        )
        two = self.cfg | {'agents': [*self.cfg['agents'], {**sara, 'id': 'sara2'}]}
        (line,) = agents_cmd._person_disk(two, sara)
        self.assertIn('used by their other agents (sara2)', line)


class StatusOfCompanions(unittest.TestCase):
    """`agentctl status`: each companion's container and what its own status.json says."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        t = self.tmp.name
        self.cfg = {
            'data': t,
            'agents': [
                {'id': 'sara', 'owner': 'sara@example.com', 'path': f'{t}/sara', 'storage_unit': '', 'memory': '4g'}
            ],
            'companions': [
                {'name': 'helper', 'agent': 'sara'},
                {'name': 'quiet', 'agent': 'sara'},
                {'name': 'linked', 'agent': 'sara'},
            ],
        }
        own = f'{t}/sara/workspace/.companion'
        for name in ('helper', 'linked'):
            os.makedirs(f'{own}/{name}')
        with open(f'{own}/helper/status.json', 'w') as f:
            json.dump({'state': 'failed', 'error': 'bad token', 'updated': 1}, f)
        with open(f'{t}/elsewhere.json', 'w') as f:
            json.dump({'state': 'running'}, f)
        os.symlink(f'{t}/elsewhere.json', f'{own}/linked/status.json')  # an agent's link: never followed

    def test_each_companion_shows_its_own_state_and_error_when_readable(self):
        with (
            mock.patch.object(deploy, 'containers', return_value=[]),
            mock.patch.object(disks, 'usage', return_value=None),
            mock.patch.object(status_cmd, 'run', return_value=(0, '')),
        ):
            got = status_cmd.collect(self.cfg)
        absent = {'state': 'absent', 'health': '', 'container': ''}
        self.assertEqual(
            got['companions'],
            [
                {'name': 'helper', 'agent': 'sara', **absent, 'status': 'failed', 'error': 'bad token'},
                {'name': 'quiet', 'agent': 'sara', **absent},
                {'name': 'linked', 'agent': 'sara', **absent},
            ],
        )


if __name__ == '__main__':
    unittest.main()


class PrivateNetwork(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.tmp.name
        os.makedirs(f'{d}/secrets')
        with open(f'{d}/secrets/cf.token', 'w') as f:
            f.write('api-token')
        self.config_path = f'{d}/cluster.toml'
        self.text = BASE.replace('data = "/srv/agentlab"', f'data = "{d}"') + (
            f'\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "{d}/secrets/cf.token"\n'
        )
        self.write(self.text)
        self.fake = FakeCloudflare()

    def write(self, text):
        with open(self.config_path, 'w') as f:
            f.write(text)

    def run_setup(self):
        cfg = config.load(self.config_path)
        with (
            mock.patch.object(cloudflare, 'api_for', return_value=self.fake),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            cloudflare.setup(cfg, util.Plan(False), self.config_path)
        return cfg

    def netzero_like(self):
        """An account with its own setup: enrollment for a reusable email list, and a rule only that list passes."""
        self.fake.lists['dbteam'] = ['boss@example.com', 'dev@other.com']
        self.fake.policies.append(
            {'id': 'db', 'name': 'DB team', 'decision': 'allow', 'include': [{'email_list': {'id': 'dbteam'}}]}
        )
        theirs = {
            'id': 'theirs',
            'name': 'Only the DB team over the tunnel',
            'action': 'block',
            'filters': ['l4'],
            'traffic': 'net.dst.ip in {10.0.0.0/8}',
            'identity': 'not(identity.email in $dbteam)',
            'precedence': 1000,
            'enabled': True,
        }
        self.fake.gateway.append(dict(theirs))
        return theirs

    def ours(self):
        return {r['name']: r for r in self.fake.gateway if r['name'].startswith('agentlab-test')}

    def test_the_gateway_rule_goes_ahead_of_the_accounts_own_and_blocks_nothing(self):
        theirs = self.netzero_like()
        self.fake.gateway.append(
            {
                'id': 'old',
                'name': 'agentlab-test only agentlab',
                'action': 'block',
                'filters': ['l4'],
                'precedence': 999,
            }
        )  # left by an earlier version
        self.run_setup()
        ours = self.ours()
        self.assertEqual(
            [(n, r['action'], r['filters'], r['precedence']) for n, r in ours.items()],
            [('agentlab-test allow', 'allow', ['l4'], 999)],
        )
        allow = ours['agentlab-test allow']
        self.assertEqual(allow['traffic'], 'net.dst.ip == 10.207.0.2 and net.dst.port in {80 443}')
        for email in ('boss@example.com', 'sara@example.com', 'omar@example.com'):
            self.assertIn(email, allow['identity'])
        self.assertEqual(next(r for r in self.fake.gateway if r['id'] == 'theirs'), theirs)  # untouched
        before = len(self.fake.writes)
        self.run_setup()
        self.assertEqual(self.fake.writes[before:], [])

    def test_gateway_rules_follow_the_people_and_the_accounts_order(self):
        self.netzero_like()
        self.run_setup()
        self.write(self.text.replace('owner = "omar@example.com"', 'owner = "dev@other.com"'))
        self.run_setup()
        allow = self.ours()['agentlab-test allow']
        self.assertIn('dev@other.com', allow['identity'])
        self.assertNotIn('omar@example.com', allow['identity'])
        self.fake.gateway[0]['precedence'] = 500  # the admin moved their rule up
        self.run_setup()
        self.assertEqual([r['precedence'] for r in self.ours().values()], [499])

    def test_http_rules_have_their_own_order(self):
        self.netzero_like()
        dni = {
            'id': 'h',
            'name': 'Do not inspect',
            'precedence': 0,
            'action': 'off',
            'filters': ['http'],
            'traffic': 'x',
        }
        self.fake.gateway.append(dict(dni))
        self.run_setup()
        ours = sorted(r['precedence'] for r in self.ours().values())
        self.assertEqual(ours, [999])  # just ahead of the account's network rule at 1000
        self.assertEqual(next(r for r in self.fake.gateway if r['id'] == 'h'), dni)

    def test_the_accounts_first_rules_move_down_just_enough(self):
        theirs = self.netzero_like()
        theirs_first = {
            'id': 'x',
            'name': 'first',
            'precedence': 0,
            'action': 'allow',
            'filters': ['l4'],
            'traffic': 'a',
        }
        theirs_next = {**theirs_first, 'id': 'y', 'name': 'next', 'precedence': 1, 'version': 3}
        theirs_far = {**theirs_first, 'id': 'z', 'name': 'far', 'precedence': 5}
        self.fake.gateway += [dict(theirs_first), dict(theirs_next), dict(theirs_far)]
        self.run_setup()
        by_name = {r['name']: r for r in self.fake.gateway}
        self.assertEqual(
            [(n, by_name[n]['precedence']) for n in ('agentlab-test allow', 'first', 'next', 'far')],
            [('agentlab-test allow', 2), ('first', 3), ('next', 4), ('far', 5)],
        )
        self.assertEqual(
            {k: v for k, v in by_name['first'].items() if k != 'precedence'},
            {k: v for k, v in theirs_first.items() if k != 'precedence'},
        )
        self.assertNotIn('version', by_name['next'])  # bookkeeping is never sent back
        self.assertEqual(by_name['Only the DB team over the tunnel']['precedence'], theirs['precedence'])
        before = len(self.fake.writes)
        self.run_setup()
        self.assertEqual(self.fake.writes[before:], [])

    def test_private_is_the_default_and_has_no_public_hostnames(self):
        self.assertTrue(config.private_network(config.load(self.config_path)))
        self.run_setup()
        self.assertEqual(self.fake.dns, [])
        conf = self.fake.configs['t1']['config']
        self.assertEqual(conf['ingress'], [{'service': 'http_status:404'}])
        self.assertTrue(conf['warp-routing']['enabled'])
        self.assertEqual(
            sorted((r['hostname'], r['tunnel_id'], r['comment']) for r in self.fake.routes),
            [('agents-hub.example.com', 't1', 'agentlab-test'), ('agents.example.com', 't1', 'agentlab-test')],
        )
        (app,) = self.fake.apps
        self.assertEqual({d['type'] for d in app['destinations']}, {'private'})
        self.assertEqual({d['port_range'] for d in app['destinations']}, {'80'})
        self.assertTrue(app['allow_authenticate_via_warp'])

    def test_second_run_changes_nothing(self):
        self.run_setup()
        before = len(self.fake.writes)
        self.run_setup()
        self.assertEqual(self.fake.writes[before:], [])

    def test_bark_turned_on_later_gets_its_route_on_apply_and_never_an_access_login(self):
        self.run_setup()
        self.write(self.text + '\n[hub]\nbark_port = 7192\n')
        with (
            mock.patch.object(cloudflare, 'api_for', return_value=self.fake),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            cloudflare.sync_people(config.load(self.config_path), util.Plan(False))
        self.assertIn(('bark.example.com', 't1'), [(r['hostname'], r['tunnel_id']) for r in self.fake.routes])
        self.run_setup()
        (app,) = self.fake.apps
        self.assertNotIn('bark.example.com', {d['hostname'] for d in app['destinations']})
        self.assertEqual(self.fake.dns, [])

    def test_switching_from_public_removes_only_agentlabs_public_objects(self):
        self.write(
            self.text.replace('team = "example"', 'team = "example"\nnetwork = "public"').replace(
                'hub_domain = "agents-hub.example.com"',
                'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
            )
        )
        self.run_setup()
        self.fake.dns.append({'id': 'mine', 'name': 'shop.example.com', 'type': 'A', 'content': '1.2.3.4'})
        self.fake.apps.append({'id': 'x1', 'name': 'payroll', 'destinations': [{'uri': 'pay.example.com'}]})
        self.write(self.text)
        self.run_setup()
        self.assertEqual([r['id'] for r in self.fake.dns], ['mine'])
        self.assertEqual(sorted(a['name'] for a in self.fake.apps), ['agentlab-test', 'payroll'])
        self.assertNotIn('agentlab-test apps', [p['name'] for p in self.fake.policies])
        self.assertEqual({d['type'] for d in self.fake.apps[0]['destinations']}, {'private'})

    def test_include_mode_profiles_get_the_team_domain_and_the_sign_in_provider(self):
        own = [{'host': 'intranet.example.com'}]
        self.fake.profile = {'default': True, 'include': list(own)}
        self.fake.profiles = [
            {'policy_id': 'mac', 'name': 'Macs', 'include': list(own)},
            {'policy_id': 'ops', 'name': 'Ops', 'exclude': [{'address': '10.0.0.0/8'}]},
        ]
        self.fake.idps = [{'id': 'g1', 'type': 'google-apps', 'name': 'Google'}]
        self.run_setup()
        want = ['intranet.example.com', 'example.cloudflareaccess.com', 'accounts.google.com']
        self.assertEqual([e['host'] for e in self.fake.profile['include']], want)
        mac, ops = self.fake.profiles
        self.assertEqual([e['host'] for e in mac['include']], want)
        self.assertNotIn('include', ops)
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            checks = {c[0]: c for c in cloudflare.client_only_checks(config.load(self.config_path))}
        self.assertTrue(checks['client-reauth'][1])

    def test_doctor_names_a_profile_that_cannot_re_authenticate(self):
        self.fake.profile = {'default': True, 'include': [{'host': 'example.cloudflareaccess.com'}]}
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            checks = {c[0]: c for c in cloudflare.client_only_checks(config.load(self.config_path))}
        ok, message = checks['client-reauth'][1:3]
        self.assertFalse(ok)
        self.assertIn('default device profile is in Include mode without accounts.google.com', message)

    def test_someone_elses_route_for_our_name_stops_setup(self):
        self.fake.routes.append({'id': 'x', 'hostname': 'agents.example.com', 'tunnel_id': 'other', 'comment': 'prod'})
        with self.assertRaisesRegex(util.Failed, 'another tunnel'):
            self.run_setup()
        self.assertEqual(self.fake.routes[0]['id'], 'x')

    def test_pair_domain_is_refused(self):
        self.write(
            self.text.replace(
                'hub_domain = "agents-hub.example.com"',
                'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
            )
        )
        with self.assertRaisesRegex(util.Failed, 'pair_domain'):
            config.load(self.config_path)

    def test_the_tunnel_runs_next_to_the_edge_with_no_host_port_80(self):
        cfg = config.load(self.config_path)
        edge = render.edge_service(cfg)
        self.assertNotIn('80', [p.split(':')[-2] for p in edge['ports']])
        self.assertIn('--entrypoints.ingress.address=:80', edge['command'])
        self.assertEqual(edge['networks']['agentlab-edge']['ipv4_address'], render.EDGE_IP)
        self.assertEqual(
            edge['networks']['agentlab-edge']['aliases'], ['edge', 'agents.example.com', 'agents-hub.example.com']
        )
        tunnel = render.core(cfg)['services']['cloudflared']
        self.assertEqual(
            tunnel['extra_hosts'], [f'agents.example.com:{render.EDGE_IP}', f'agents-hub.example.com:{render.EDGE_IP}']
        )
        self.assertEqual(list(tunnel['networks']), ['agentlab-edge'])
        self.assertNotIn('ports', tunnel)
        self.assertIn('--token-file', tunnel['command'])

    def test_the_token_never_appears_in_the_compose_text(self):
        cfg = config.load(self.config_path)
        os.makedirs(f'{cfg["data"]}/secrets', exist_ok=True)
        with open(f'{cfg["data"]}/secrets/cloudflare-tunnel.token', 'w') as f:
            f.write('eyJ-secret-tunnel-token')
        text = render.all_files(cfg)['compose/agentlab-core/docker-compose.yml']
        self.assertNotIn('eyJ-secret-tunnel-token', text)
        self.assertNotIn('TUNNEL_TOKEN', text)

    def test_public_keeps_the_host_tunnel_and_loopback_ingress(self):
        public = resolve(PUBLIC)
        self.assertNotIn('cloudflared', render.core(public)['services'])
        self.assertEqual(render.edge_service(public)['networks']['agentlab-edge']['aliases'], ['edge'])
        self.assertIn('127.0.0.1:8088:8088', render.edge_service(public)['ports'])
        self.assertIn('--entrypoints.ingress.address=:8088', render.edge_service(public)['command'])

    def test_the_tunnel_container_gets_its_own_copy_of_the_token(self):
        cfg = config.load(self.config_path)
        with open(f'{cfg["data"]}/secrets/cloudflare-tunnel.token', 'w') as f:
            f.write('tok\n')
        with mock.patch.object(apply.os, 'chown') as chown:
            apply.tunnel_token_copy(cfg, util.Plan(False))
        dst = f'{cfg["data"]}/{render.TUNNEL_TOKEN_DIR}/token'
        with open(dst) as f:
            self.assertEqual(f.read(), 'tok')
        self.assertEqual(stat.S_IMODE(os.stat(dst).st_mode), 0o400)
        chown.assert_any_call(dst, render.CLOUDFLARED_UID, render.CLOUDFLARED_UID)

    def test_doctor_facts(self):
        self.run_setup()
        cfg = config.load(self.config_path)
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            checks = {cid: ok for cid, ok, *_ in cloudflare.client_only_checks(cfg)}
        self.assertEqual(
            checks,
            {
                'gateway-proxy': True,
                'client-session': True,
                'client-reauth': True,
                'client-sign-in': True,
                'client-enrollment': True,
                'private-app': True,
                'hostname-routes': True,
                'no-public-dns': True,
            },
        )
        self.fake.settings = {'gateway_proxy_enabled': False}
        self.fake.dns.append({'id': 'x', 'name': 'agents.example.com', 'type': 'A', 'content': '1.2.3.4'})
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            checks = {cid: ok for cid, ok, *_ in cloudflare.client_only_checks(cfg)}
        self.assertFalse(checks['gateway-proxy'])
        self.assertFalse(checks['no-public-dns'])

    def test_token_asks_for_the_routes_and_devices_permissions(self):
        keys = cloudflare.needed_permissions(config.load(self.config_path))
        self.assertIn('routes', keys)
        self.assertIn('devices', keys)
        self.assertNotIn('routes', cloudflare.needed_permissions(resolve(PUBLIC)))


class RequireWarp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.tmp.name
        os.makedirs(f'{d}/secrets')
        with open(f'{d}/secrets/cf.token', 'w') as f:
            f.write('api-token')
        self.config_path = f'{d}/cluster.toml'
        text = (
            PUBLIC.replace('data = "/srv/agentlab"', f'data = "{d}"').replace(
                'network = "public"', 'network = "public"\nrequire_warp = true'
            )
            + f'\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "{d}/secrets/cf.token"\n'
        )
        with open(self.config_path, 'w') as f:
            f.write(text)
        self.fake = FakeCloudflare()

    def run_setup(self):
        with (
            mock.patch.object(cloudflare, 'api_for', return_value=self.fake),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            cloudflare.setup(config.load(self.config_path), util.Plan(False), self.config_path)

    def test_policy_requires_the_gateway_check_and_the_app_takes_client_sessions(self):
        self.run_setup()
        (check,) = self.fake.posture
        self.assertEqual(check['type'], 'gateway')
        (people,) = self.fake.policies
        self.assertEqual(people['require'], [{'device_posture': {'integration_uid': check['id']}}])
        self.assertTrue(self.fake.apps[0]['allow_authenticate_via_warp'])
        self.assertTrue(self.fake.dns)

    def test_an_existing_gateway_check_is_reused_and_reruns_change_nothing(self):
        self.fake.posture.append({'id': 'gw', 'type': 'gateway', 'name': 'Gateway'})
        self.run_setup()
        self.assertEqual(len(self.fake.posture), 1)
        self.assertEqual(self.fake.policies[0]['require'], [{'device_posture': {'integration_uid': 'gw'}}])
        before = len(self.fake.writes)
        self.run_setup()
        self.assertEqual(self.fake.writes[before:], [])

    def test_require_warp_with_private_is_a_mistake(self):
        self.assertIn(
            'require_warp', problems(BASE.replace('team = "example"', 'team = "example"\nrequire_warp = true'))
        )


class RemoveNetwork(unittest.TestCase):
    def test_retries_while_a_stack_deleted_in_the_background_is_still_attached(self):
        answers = iter([(1, 'has active endpoints'), (0, '')])

        def fake(cmd, check=True):
            if cmd[:3] == ['docker', 'network', 'inspect']:
                return 0, json.dumps([{'Containers': {'abc': {}}}])
            if cmd[:3] == ['docker', 'network', 'rm']:
                return next(answers)
            return 0, ''

        with mock.patch.object(deploy, 'run', side_effect=fake) as run:
            deploy._disconnect_and_remove('agentlab-x', sleep=lambda s: None)
        rms = [c.args[0] for c in run.call_args_list if c.args[0][:3] == ['docker', 'network', 'rm']]
        self.assertEqual(len(rms), 2)


class HostsFile(unittest.TestCase):
    def test_block_is_added_replaced_and_removed_keeping_everything_else(self):
        tmp = tempfile.mkdtemp()
        path = os.path.join(tmp, 'hosts')
        with open(path, 'w') as f:
            f.write('127.0.0.1 localhost\n::1 localhost')
        names = ['agents.example.com', 'agents-hub.example.com']
        with contextlib.redirect_stdout(io.StringIO()):
            hostsfile.ensure(names, util.Plan(False), path)
            hostsfile.ensure(names, util.Plan(False), path)
        with open(path) as f:
            text = f.read()
        self.assertTrue(text.startswith('127.0.0.1 localhost\n::1 localhost\n'))
        self.assertEqual(text.count(hostsfile.BEGIN), 1)
        self.assertIn('127.0.0.1 agents-hub.example.com\n', text)
        with contextlib.redirect_stdout(io.StringIO()):
            hostsfile.ensure([], util.Plan(False), path)
        with open(path) as f:
            self.assertEqual(f.read(), '127.0.0.1 localhost\n::1 localhost\n')


class WslAutostart(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = {'data': tmp.name, 'wsl_autostart': True}
        self.calls = []
        for p in (mock.patch.object(wslhost, 'is_wsl', return_value=True), mock.patch('os.access', return_value=True)):
            p.start()
            self.addCleanup(p.stop)

    def ensure(self, answer, env=None):
        def ps(command):
            self.calls.append(command)
            return 0, answer

        warned = []
        with (
            mock.patch.object(wslhost, 'ps', side_effect=ps),
            mock.patch.object(wslhost, 'warn', side_effect=warned.append),
            mock.patch.dict(os.environ, env or {}, clear=False),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            wslhost.ensure(self.cfg, util.Plan(False))
        return ' '.join(warned)

    def test_the_task_runs_the_loop_itself_for_this_distro(self):
        args = wslhost.arguments('Ubuntu-24.04')
        code = base64.b64decode(args.split()[-1]).decode('utf-16-le')
        self.assertTrue(code.startswith("$Distro = 'Ubuntu-24.04'\n"))
        self.assertIn('wsl.exe -d $Distro -u root --exec /bin/sleep infinity', code)
        self.assertNotIn('# ', code.splitlines()[1])

    def test_one_call_registers_it_and_the_distro_name_is_remembered_for_systemd_runs(self):
        self.ensure('boot', {'WSL_DISTRO_NAME': 'Ubuntu-24.04'})
        self.assertEqual(len(self.calls), 1)
        self.assertIn('-AtStartup', self.calls[0])
        with mock.patch.dict(os.environ, {'WSL_DISTRO_NAME': ''}):
            self.assertEqual(wslhost.distro(self.cfg), 'Ubuntu-24.04')

    def test_falling_back_to_sign_in_says_how_to_start_at_boot(self):
        self.assertIn('administrator', self.ensure('sign-in', {'WSL_DISTRO_NAME': 'Ubuntu'}))

    def test_without_a_distro_name_nothing_is_registered(self):
        with mock.patch.dict(os.environ, {'WSL_DISTRO_NAME': ''}):
            self.assertIn('from a WSL terminal', self.ensure('boot'))
        self.assertEqual(self.calls, [])

    def test_turned_off_removes_an_existing_task(self):
        self.cfg['wsl_autostart'] = False
        self.ensure('found')
        self.assertIn('Unregister-ScheduledTask', self.calls[-1])

    def test_not_wsl_does_nothing(self):
        with mock.patch.object(wslhost, 'is_wsl', return_value=False):
            self.ensure('boot', {'WSL_DISTRO_NAME': 'Ubuntu'})
        self.assertEqual(self.calls, [])


class SafeSwitch(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.tmp.name
        os.makedirs(f'{d}/secrets')
        with open(f'{d}/secrets/cf.token', 'w') as f:
            f.write('api-token')
        self.config_path = f'{d}/cluster.toml'
        self.private = BASE.replace('data = "/srv/agentlab"', f'data = "{d}"') + (
            f'\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "{d}/secrets/cf.token"\n'
        )
        self.public = self.private.replace('team = "example"', 'team = "example"\nnetwork = "public"')
        self.fake = FakeCloudflare()
        self.go(self.public)
        self.fake.writes.clear()
        self.fake.calls.clear()

    def go(self, text, dry=False):
        with open(self.config_path, 'w') as f:
            f.write(text)
        with (
            mock.patch.object(cloudflare, 'api_for', return_value=self.fake),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            cloudflare.setup(config.load(self.config_path), util.Plan(dry), self.config_path)

    def public_still_works(self):
        conf = self.fake.configs['t1']['config']
        self.assertTrue(any(r.get('hostname') for r in conf['ingress']))
        self.assertTrue(self.fake.dns)

    def test_a_missing_permission_stops_before_any_change(self):
        self.fake.denied = {'/zerotrust/routes'}
        with self.assertRaises(util.Needs) as e:
            self.go(self.private)
        self.assertIn('Cloudflare One Networks', str(e.exception))
        self.assertIn('keeps working', str(e.exception))
        self.assertEqual(self.fake.writes, [])
        self.public_still_works()

    def test_the_dry_run_shows_the_same_gaps(self):
        self.fake.denied = {'/devices/settings'}
        with self.assertRaisesRegex(util.Needs, 'Zero Trust → Edit'):
            self.go(self.private, dry=True)
        self.assertEqual(self.fake.writes, [])

    def test_the_tokens_own_permissions_catch_a_read_only_grant(self):
        self.fake.own_groups = ['DNS Write', 'Access: Apps and Policies Write', 'Cloudflare One Connector Read']
        with self.assertRaisesRegex(util.Needs, 'can read but not change'):
            self.go(self.private)
        self.assertEqual(self.fake.writes, [])

    def test_a_refused_edit_mid_run_is_exit_2_and_leaves_public_working(self):
        self.fake.denied_writes = {'/zerotrust/routes'}
        with self.assertRaisesRegex(util.Needs, 'Cloudflare refused to route'):
            self.go(self.private)
        self.public_still_works()

    def test_gateway_proxy_off_is_turned_on_and_never_off(self):
        self.fake.settings = {'gateway_proxy_enabled': False, 'gateway_udp_proxy_enabled': False, 'other': 'kept'}
        self.go(self.private)
        self.assertEqual(
            self.fake.settings, {'gateway_proxy_enabled': True, 'gateway_udp_proxy_enabled': True, 'other': 'kept'}
        )
        before = len(self.fake.writes)
        self.go(self.private)
        self.assertNotIn(('PATCH', '/accounts/acc/devices/settings'), self.fake.writes[before:])

    def test_client_session_duration_is_set_only_while_it_has_none(self):
        self.fake.org = {'auth_domain': 'example.cloudflareaccess.com', 'name': 'netzero', 'created_at': 'x'}
        self.go(self.private)
        self.assertEqual(self.fake.org['warp_auth_session_duration'], '24h')
        self.assertEqual(self.fake.org['name'], 'netzero')
        self.assertNotIn('allow_authenticate_via_warp', self.fake.org)
        self.fake.org['warp_auth_session_duration'] = '8h'
        before = len(self.fake.writes)
        self.go(self.private)
        self.assertEqual(self.fake.org['warp_auth_session_duration'], '8h')
        self.assertNotIn('PUT', [m for m, p in self.fake.writes[before:] if p.endswith('/access/organizations')])

    def test_no_permission_to_set_it_stops_before_anything_else(self):
        self.fake.org.pop('warp_auth_session_duration')
        self.fake.denied_writes = {'/access/organizations'}
        with self.assertRaises(util.Needs) as e:
            self.go(self.private)
        self.assertIn('Access: Organizations → Edit', str(e.exception))
        self.assertEqual(self.fake.writes, [('PUT', '/accounts/acc/access/organizations')])
        self.public_still_works()

    def test_people_may_enroll_the_client_and_other_policies_stay(self):
        self.go(self.private)
        ours = next(p['id'] for p in self.fake.policies if p['name'] == 'agentlab-test')
        self.assertEqual(self.fake.enroll['policies'], [{'id': 'db', 'precedence': 1}, {'id': ours, 'precedence': 2}])
        self.assertEqual(self.fake.enroll['type'], 'warp')
        before = len(self.fake.writes)
        self.go(self.private)
        self.assertNotIn(('PUT', '/accounts/acc/access/apps/enroll'), self.fake.writes[before:])

    def test_cloudflares_12130_anyway_is_exit_2_not_a_failure(self):
        self.fake.org.pop('warp_auth_session_duration')
        with (
            mock.patch.object(cloudflare.Setup, 'preflight', return_value=[]),
            mock.patch.object(cloudflare.Setup, 'prerequisites'),
            self.assertRaises(util.Needs) as e,
        ):
            self.go(self.private)
        self.assertIn('session duration', str(e.exception))
        self.public_still_works()

    def test_an_account_that_allows_client_sign_in_everywhere_needs_no_per_app_flag(self):
        self.fake.org['allow_authenticate_via_warp'] = True
        self.fake.refuse_app_flag = True
        self.go(self.private)
        app = next(a for a in self.fake.apps if a['name'] == 'agentlab-test')
        self.assertFalse(app.get('allow_authenticate_via_warp'))
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            checks = {c[0]: c[1] for c in cloudflare.client_only_checks(config.load(self.config_path))}
        self.assertTrue(checks['client-sign-in'])

    def test_a_private_app_sends_no_public_domain(self):
        self.go(self.private)
        app = next(a for a in self.fake.apps if a['name'] == 'agentlab-test')
        self.assertNotIn('domain', app)
        self.assertTrue(all(d['type'] == 'private' for d in app['destinations']))

    def test_an_invalid_request_is_not_mistaken_for_the_session_duration(self):
        e = cloudflare.ApiError('HTTP 400 [{"code": 12130, "message": "access.api.error.invalid_request: x"}]', 400)
        self.assertIsNone(cloudflare.refused(e, 'update Access application'))

    def test_a_refusal_shows_cloudflares_own_words(self):
        self.fake.refuse_app_flag = True
        with self.assertRaises(util.Needs) as e:
            self.go(self.private)
        self.assertIn('Cloudflare said:', str(e.exception))
        self.assertIn('12130', str(e.exception))

    def test_order_routes_and_app_before_the_switch_and_dns_last(self):
        self.go(self.private)
        writes = self.fake.writes
        route = next(i for i, (m, p) in enumerate(writes) if m == 'POST' and p.endswith('/routes/hostname'))
        app = next(i for i, (m, p) in enumerate(writes) if '/access/apps/' in p and m == 'PUT')
        switch = next(i for i, (m, p) in enumerate(writes) if p.endswith('/configurations'))
        dns = [i for i, (m, p) in enumerate(writes) if '/dns_records/' in p and m == 'DELETE']
        self.assertLess(route, switch)
        self.assertLess(app, switch)
        self.assertTrue(dns)
        self.assertGreater(min(dns), switch)

    def test_netzeros_half_switched_state_finishes_on_the_next_run(self):
        self.fake.configs['t1'] = {
            'config': {'ingress': [{'service': 'http_status:404'}], 'warp-routing': {'enabled': True}}
        }
        for host in ('agents.example.com', 'agents-hub.example.com'):
            self.fake.routes.append({'id': host, 'hostname': host, 'tunnel_id': 't1', 'comment': 'agentlab-test'})
        self.fake.dns.clear()
        self.fake.org.pop('warp_auth_session_duration')
        self.fake.denied_writes = {'/access/organizations'}
        with self.assertRaises(util.Needs) as e:
            self.go(self.private)
        self.assertIn('not reachable', str(e.exception))
        self.fake.denied_writes = set()
        self.go(self.private)
        app = next(a for a in self.fake.apps if a['name'] == 'agentlab-test')
        self.assertEqual({d['type'] for d in app['destinations']}, {'private'})
        self.assertTrue(app['allow_authenticate_via_warp'])
        self.assertEqual(self.fake.configs['t1']['config']['ingress'], [{'service': 'http_status:404'}])

    def test_back_to_public_makes_dns_first_and_drops_only_our_routes(self):
        self.go(self.private)
        self.fake.routes.append({'id': 'prod', 'hostname': 'db.example.com', 'tunnel_id': 'x', 'comment': 'prod'})
        self.fake.writes.clear()
        self.go(self.public)
        writes = self.fake.writes
        dns = next(i for i, (m, p) in enumerate(writes) if p.endswith('/dns_records') and m == 'POST')
        switch = next(i for i, (m, p) in enumerate(writes) if p.endswith('/configurations'))
        drop = [i for i, (m, p) in enumerate(writes) if '/routes/hostname/' in p and m == 'DELETE']
        self.assertLess(dns, switch)
        self.assertGreater(min(drop), switch)
        self.assertEqual([r['id'] for r in self.fake.routes], ['prod'])


class EnrollmentExposure(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.tmp.name
        os.makedirs(f'{d}/secrets')
        with open(f'{d}/secrets/cf.token', 'w') as f:
            f.write('api-token')
        self.config_path = f'{d}/cluster.toml'
        text = (
            BASE.replace('data = "/srv/agentlab"', f'data = "{d}"').replace(
                'admins = ["boss@example.com"]', 'admins = ["boss@example.com"]\nallow_domains = ["example.com"]'
            )
            + f'\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "{d}/secrets/cf.token"\n'
        )
        with open(self.config_path, 'w') as f:
            f.write(text)
        self.fake = FakeCloudflare()
        with (
            mock.patch.object(cloudflare, 'api_for', return_value=self.fake),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            cloudflare.setup(config.load(self.config_path), util.Plan(False), self.config_path)

    def checks(self):
        with mock.patch.object(cloudflare, 'api_for', return_value=self.fake):
            return {c[0]: c for c in cloudflare.client_only_checks(config.load(self.config_path))}

    def test_another_app_admitting_the_whole_domain_is_a_warning_and_untouched(self):
        self.fake.policies.append(
            {'id': 'dbp', 'name': 'DB everyone', 'include': [{'email_domain': {'domain': 'Example.com'}}]}
        )
        self.fake.apps.append({'id': 'db', 'name': 'company-db', 'policies': [{'id': 'dbp'}], 'destinations': []})
        self.fake.apps.append(
            {
                'id': 'pay',
                'name': 'payroll',
                'policies': [{'id': 'x', 'include': [{'email': {'email': 'a@example.com'}}]}],
            }
        )
        before = len(self.fake.writes)
        check = self.checks()['enrollment-exposure']
        self.assertEqual(check[4], 'warning')
        self.assertIn('company-db admits everyone @example.com', check[2])
        self.assertNotIn('payroll', check[2])
        self.assertNotIn('agentlab', check[2])
        self.assertEqual(len(self.fake.writes), before)

    def test_no_warning_when_other_apps_list_people(self):
        self.assertNotIn('enrollment-exposure', self.checks())

    def test_private_routes_without_an_app_are_an_info_line(self):
        self.fake.ip_routes = [
            {'network': '10.0.5.0/24', 'tunnel_name': 'prod'},
            {'network': '10.0.9.7/32', 'tunnel_name': 'prod'},
        ]
        self.fake.apps.append(
            {'id': 'db', 'name': 'db', 'policies': [], 'destinations': [{'type': 'private', 'cidr': '10.0.9.0/24'}]}
        )
        check = self.checks()['uncovered-routes']
        self.assertEqual(check[4], 'info')
        self.assertIn('10.0.5.0/24 (prod)', check[2])
        self.assertNotIn('10.0.9.7', check[2])


class HostTunnelCheck(unittest.TestCase):
    def checks(self, text):
        c = health.Checks()
        with (
            mock.patch.object(doctor, '_active', return_value=False),
            mock.patch.object(doctor, '_domain_levels'),
            mock.patch.object(doctor, '_tunnel_log', return_value=''),
        ):
            doctor._cloudflared(config.resolve(tomllib.loads(text)), c)
        return [i['id'] for i in c.items]

    def test_private_skips_the_host_service(self):
        self.assertNotIn('cloudflared', self.checks(BASE))

    def test_public_still_checks_it(self):
        public = BASE.replace('team = "example"', 'team = "example"\nnetwork = "public"')
        self.assertIn('cloudflared', self.checks(public))

    QUIC = 'ERR Failed to dial a quic connection error="failed to dial to edge with quic: timeout"\n'
    REGISTERED = 'INF Registered tunnel connection connIndex=0 protocol=http2\n'

    def quic(self, log, protocol='auto'):
        c = health.Checks()
        doctor._tunnel_protocol(resolve(cloudflare__protocol=protocol), c, log)
        return c.items[0] if c.items else None

    def test_a_tunnel_stuck_dialing_quic_is_an_error_that_names_http2(self):
        check = self.quic('INF Starting tunnel\n' + self.QUIC * 3)
        self.assertFalse(check['ok'])
        self.assertIn('has not registered since', check['message'])
        self.assertIn('[cloudflare] protocol = "http2"', check['fix'])
        self.assertFalse(self.quic(self.REGISTERED + self.QUIC)['ok'])  # registered once, then lost it

    def test_quic_that_fell_back_and_registered_or_never_failed_is_fine(self):
        self.assertTrue(self.quic(self.QUIC + self.REGISTERED)['ok'])
        self.assertIsNone(self.quic(self.REGISTERED))

    def test_the_tunnel_runs_the_configured_protocol_http2_by_default(self):
        self.assertEqual(resolve()['cloudflare']['protocol'], 'http2')
        command = render.cloudflared_service(resolve())['command']
        self.assertEqual(command[:3], ['tunnel', '--protocol', 'http2'])
        quic = render.cloudflared_service(resolve(cloudflare__protocol='quic'))['command']
        self.assertEqual(quic[:3], ['tunnel', '--protocol', 'quic'])
        self.assertIn('[cloudflare] protocol must be', problems(cloudflare__protocol='udp'))
        self.assertEqual(install.step_env(resolve(), '/etc/agentlab/cluster.toml')['AGENTLAB_TUNNEL_PROTOCOL'], 'http2')


HTTPS = BASE.replace('team = "example"', 'team = "example"\nhttps = true').replace(
    'hub_domain = "agents-hub.example.com"',
    'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
)


class PrivateHttps(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.d = self.tmp.name
        os.makedirs(f'{d}/secrets')
        with open(f'{d}/secrets/cf.token', 'w') as f:
            f.write('api-token')
        self.config_path = f'{d}/cluster.toml'
        self.text = HTTPS.replace('data = "/srv/agentlab"', f'data = "{d}"') + (
            f'\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "{d}/secrets/cf.token"\n'
        )
        self.write(self.text)
        self.fake = FakeCloudflare()
        self.cert = None  # None (nothing trusted yet) or the days the edge's certificate has left
        self.enterContext(mock.patch.object(cloudflare, 'edge_certificate', side_effect=lambda h: (self.cert, 'no')))
        self.enterContext(mock.patch.object(cloudflare, 'api_for', return_value=self.fake))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def write(self, text):
        with open(self.config_path, 'w') as f:
            f.write(text)

    def run_setup(self):
        cfg = config.load(self.config_path)
        cloudflare.setup(cfg, util.Plan(False), self.config_path)
        return cfg

    def finish(self):
        cfg = config.load(self.config_path)
        cloudflare.save_gate_secret(cfg, 'key', 'k' * 64)
        cloudflare.finish_https(cfg, util.Plan(False), wait=0)
        return cfg

    def people(self):
        return next(a for a in self.fake.apps if a['name'] == 'agentlab-test')

    def ports(self):
        return sorted((d['hostname'], d['port_range']) for d in self.people()['destinations'])

    def live(self):
        return os.path.exists(f'{self.d}/secrets/gate/https-live')

    def test_config_allows_pair_domain_only_with_https(self):
        self.assertEqual('', problems(HTTPS))
        self.assertIn('pair_domain', problems(HTTPS.replace('https = true', 'https = false')))
        self.assertIn('https must be true or false', problems(HTTPS.replace('https = true', 'https = "yes"')))
        public = PUBLIC.replace('network = "public"', 'network = "public"\nhttps = true')
        self.assertIn('https is for network = "private"', problems(public))
        cfg = resolve(HTTPS)
        self.assertTrue(config.private_https(cfg) and cfg['auth']['cloudflare']['https'])
        self.assertFalse(resolve(BASE)['auth']['cloudflare']['https'])

    def test_the_sign_in_app_and_its_client_come_first_then_port_80_only_until_the_certificate(self):
        self.run_setup()
        sign_in = next(a for a in self.fake.apps if a['name'] == 'agentlab-test sign-in')
        saas = sign_in['saas_app']
        self.assertEqual((sign_in['type'], saas['auth_type']), ('saas', 'oidc'))
        self.assertEqual(
            sorted(saas['redirect_uris']),
            [
                'https://agents-hub.example.com/_agentlab/oidc/callback',
                'https://agents.example.com/_agentlab/oidc/callback',
            ],
        )
        self.assertEqual(saas['scopes'], ['openid', 'email', 'profile'])
        self.assertEqual(saas['grant_types'], ['authorization_code_with_pkce'])
        self.assertEqual([p['id'] for p in sign_in['policies']], [p['id'] for p in self.people()['policies']])
        self.assertTrue(sign_in['allow_authenticate_via_warp'])
        folder = f'{self.d}/secrets/gate'
        with open(f'{folder}/oidc-client-id') as f:
            self.assertEqual(f.read(), saas['client_id'])
        with open(f'{folder}/oidc-client-secret') as f:
            self.assertEqual(f.read(), 'secret' + saas['client_id'][3:])
        self.assertEqual(stat.S_IMODE(os.stat(f'{folder}/oidc-client-secret').st_mode), 0o400)
        self.assertEqual(self.fake.apps.index(sign_in), 0)
        self.assertEqual({p for _, p in self.ports()}, {'80'})
        self.assertFalse(self.live())
        self.assertIn('sara-t3.example.com', [r['hostname'] for r in self.fake.routes])

    def test_port_443_and_the_redirect_once_the_certificate_is_trusted(self):
        self.run_setup()
        self.finish()
        self.assertEqual({p for _, p in self.ports()}, {'80'})
        self.assertFalse(self.live())
        self.cert = 89
        self.finish()
        self.assertEqual(
            self.ports(),
            [
                ('agents-hub.example.com', '443'),
                ('agents-hub.example.com', '80'),
                ('agents.example.com', '443'),
                ('agents.example.com', '80'),
                ('omar-t3.example.com', '443'),
                ('sara-t3.example.com', '443'),
            ],
        )
        self.assertTrue(self.live())
        before = len(self.fake.writes)
        self.cert = None
        self.run_setup()
        self.finish()
        self.assertEqual(self.fake.writes[before:], [])

    def test_a_lost_client_secret_means_a_new_client_and_the_old_one_goes(self):
        self.run_setup()
        self.fake.apps.append({'id': 'x', 'name': 'payroll', 'type': 'saas', 'saas_app': {'client_id': 'theirs'}})
        os.remove(f'{self.d}/secrets/gate/oidc-client-secret')
        self.run_setup()
        names = [(a['name'], (a.get('saas_app') or {}).get('client_id')) for a in self.fake.apps]
        self.assertIn(('payroll', 'theirs'), names)
        sign_ins = [cid for name, cid in names if name == 'agentlab-test sign-in']
        self.assertEqual(len(sign_ins), 1)
        self.assertNotEqual(sign_ins[0], 'cid1')
        with open(f'{self.d}/secrets/gate/oidc-client-id') as f:
            self.assertEqual(f.read(), sign_ins[0])

    def test_turning_https_off_goes_back_to_port_80_and_removes_only_agentlabs_sign_in(self):
        self.cert = 89
        self.run_setup()
        self.finish()
        self.assertTrue(self.live())
        self.fake.apps.append({'id': 'x', 'name': 'payroll', 'type': 'saas', 'saas_app': {'client_id': 'theirs'}})
        self.write(
            self.text.replace('https = true', 'https = false').replace('pair_domain = "{id}-t3.example.com"', '')
        )
        self.run_setup()
        self.assertEqual({p for _, p in self.ports()}, {'80'})
        self.assertEqual(sorted(a['name'] for a in self.fake.apps), ['agentlab-test', 'payroll'])
        self.assertFalse(self.live())

    def state(self):
        cfg = config.load(self.config_path)
        return cloudflare.Setup(cfg, self.fake, util.Plan(False)).https_facts(self.fake.apps).state()

    def test_the_rollout_moves_one_step_at_a_time_and_back(self):
        moves, real = [], cloudflare.HTTPS.to
        self.enterContext(
            mock.patch.object(cloudflare.HTTPS, 'to', side_effect=lambda s, new: moves.append((s, new)) or real(s, new))
        )
        self.run_setup()
        self.finish()
        self.assertEqual((self.state(), moves), ('sign_in', [('off', 'sign_in')]))
        self.cert = 89
        self.finish()
        self.assertEqual(self.state(), 'live')
        self.assertEqual(moves[1:], [('sign_in', 'port_443'), ('port_443', 'live')])
        self.write(
            self.text.replace('https = true', 'https = false').replace('pair_domain = "{id}-t3.example.com"', '')
        )
        self.run_setup()  # the marker goes first (unchecked: always legal), then 443, then the sign-in app
        self.assertEqual(self.state(), 'off')
        self.assertEqual(moves[3:], [('port_443', 'sign_in'), ('sign_in', 'off')])

    def test_a_step_out_of_order_is_refused_before_it_is_made(self):
        self.cert = 89
        self.run_setup()
        self.finish()
        cfg = config.load(self.config_path)
        s = cloudflare.Setup(cfg, self.fake, util.Plan(False))
        writes = len(self.fake.writes)
        with self.assertRaises(fsm.IllegalStateError):
            s.drop_sign_in()  # while Access covers 443 and the gate redirects to it
        cfg['auth']['cloudflare']['https'] = False
        with self.assertRaises(fsm.IllegalStateError):
            s.access()  # 443 would go while the gate still redirects plain HTTP to it
        self.assertEqual(self.fake.writes[writes:], [])
        self.assertTrue(self.live())

    def test_a_sign_in_app_deleted_by_hand_is_a_warning_and_https_stays_put(self):
        self.run_setup()
        self.fake.apps = [a for a in self.fake.apps if a['name'] != 'agentlab-test sign-in']
        self.cert = 89
        cfg = config.load(self.config_path)
        cloudflare.save_gate_secret(cfg, 'key', 'k' * 64)
        writes = len(self.fake.writes)
        with mock.patch.object(apply, 'warn') as warned:
            apply.finish_https(cfg, util.Plan(False))
        warned.assert_called_once_with(
            'HTTPS is not ready: the sign-in app is missing; run `agentctl cloudflare setup`'
        )
        self.assertEqual(self.fake.writes[writes:], [])
        self.assertEqual({p for _, p in self.ports()}, {'80'})
        self.assertFalse(self.live())
        with (  # any other refusal still fails loudly
            mock.patch.object(cloudflare, 'finish_https', side_effect=fsm.IllegalStateError('a bug')),
            self.assertRaises(fsm.IllegalStateError),
        ):
            apply.finish_https(cfg, util.Plan(False))

    def test_https_states_and_moves(self):
        facts = cloudflare.HttpsFacts
        self.assertEqual(
            [facts(*f).state() for f in itertools.product((False, True), repeat=3)],
            ['off', 'broken', 'broken', 'broken', 'sign_in', 'broken', 'port_443', 'live'],
        )
        for old, new in (('off', 'port_443'), ('sign_in', 'live'), ('live', 'sign_in'), ('port_443', 'off')):
            with self.subTest(old=old, new=new), self.assertRaises(fsm.IllegalStateError):
                cloudflare.HTTPS.to(old, new)
        self.assertEqual(cloudflare.HTTPS.to('broken', 'live'), 'live')  # setup repairs a hand-made mix

    def test_doctor_reports_the_https_pieces(self):
        cfg = self.run_setup()
        checks = {c[0]: c for c in cloudflare.client_only_checks(cfg)}
        self.assertFalse(checks['certificate-agents.example.com'][1])
        self.assertEqual(checks['certificate-agents.example.com'][4], 'error')
        self.assertTrue(checks['sign-in-app'][1])
        self.assertFalse(checks['https-port'][1])
        self.assertFalse(checks['gate-secrets'][1])
        self.cert = 5
        self.finish()
        checks = {c[0]: c for c in cloudflare.client_only_checks(cfg)}
        self.assertFalse(checks['certificate-agents.example.com'][1])
        self.assertEqual(checks['certificate-agents.example.com'][4], 'warning')
        self.assertTrue(checks['https-port'][1] and checks['gate-secrets'][1])
        with mock.patch.object(cloudflare, 'edge_redirect', return_value=(False, 'HTTP 404 without a redirect')):
            checks = {c[0]: c for c in cloudflare.client_only_checks(cfg)}
        self.assertFalse(checks['https-redirect-agents.example.com'][1])
        self.assertIn('404', checks['https-redirect-agents.example.com'][2])
        with mock.patch.object(cloudflare, 'edge_redirect', return_value=(True, '')):
            checks = {c[0]: c for c in cloudflare.client_only_checks(cfg)}
        self.assertTrue(checks['https-redirect-agents.example.com'][1])

    def test_plain_http_has_its_own_router_next_to_the_tls_one(self):
        dynamic = render.edge(resolve(HTTPS))
        routers = dynamic['http']['routers']
        self.assertEqual(routers['in-agent']['entryPoints'], ['websecure'])
        self.assertIn('tls', routers['in-agent'])
        self.assertEqual(routers['in-agent-http']['entryPoints'], ['ingress'])
        self.assertNotIn('tls', routers['in-agent-http'])
        self.assertEqual(routers['in-agent-http']['middlewares'], routers['in-agent']['middlewares'])

    def test_render_serves_443_with_a_dns_challenge_certificate_and_no_token_in_compose(self):
        cfg = resolve(HTTPS)
        edge = render.edge_service(cfg)
        self.assertIn('--entrypoints.websecure.address=:443', edge['command'])
        self.assertIn('--certificatesresolvers.le.acme.dnschallenge.provider=cloudflare', edge['command'])
        self.assertFalse([c for c in edge['command'] if 'httpchallenge' in c])
        self.assertEqual(edge['ports'], [f'127.0.0.1:{render.INGRESS_PORT}:80'])
        self.assertEqual(edge['environment'], {'CF_DNS_API_TOKEN_FILE': render.ACME_TOKEN})
        self.assertIn(f'/srv/agentlab/secrets/cloudflare-api.token:{render.ACME_TOKEN}:ro', edge['volumes'])
        self.assertIn('/srv/agentlab/edge-acme:/acme', edge['volumes'])
        self.assertIn('sara-t3.example.com', edge['networks']['agentlab-edge']['aliases'])
        routers = render.edge(cfg)['http']['routers']
        self.assertEqual(routers['in-agent']['entryPoints'], ['websecure'])
        self.assertEqual(routers['in-agent']['tls'], {'certResolver': 'le', 'domains': [{'main': '*.example.com'}]})
        self.assertEqual(routers['pair-sara']['entryPoints'], ['websecure'])
        self.assertNotIn('gate', routers['pair-sara']['middlewares'])
        forward = render.edge(cfg)['http']['middlewares']['gate']['forwardAuth']
        self.assertIn('X-Agentlab-Proof', forward['authResponseHeaders'])
        core = render.core(cfg)['services']
        self.assertIn(f'/srv/agentlab/secrets/gate:{render.GATE_SECRETS}:ro', core['gate']['volumes'])
        self.assertEqual(core['gate']['environment']['GATE_SECRETS'], render.GATE_SECRETS)
        self.assertIn('sara-t3.example.com:10.207.0.2', core['cloudflared']['extra_hosts'])

    def test_plain_private_renders_as_before(self):
        cfg = resolve(BASE)
        edge = render.edge_service(cfg)
        self.assertNotIn('--entrypoints.websecure.address=:443', edge['command'])
        self.assertNotIn('environment', edge)
        self.assertNotIn('tls', render.edge(cfg)['http']['routers']['in-agent'])

    def test_every_signed_in_mode_gives_the_gate_its_session_key(self):
        # the gate signs X-Agentlab-Proof with it, and the hub trusts nothing else
        gate = render.core(resolve(BASE))['services']['gate']
        self.assertEqual(gate['environment']['GATE_SECRETS'], render.GATE_SECRETS)
        self.assertIn(f'/srv/agentlab/secrets/gate:{render.GATE_SECRETS}:ro', gate['volumes'])
        local = resolve(BASE.replace('mode = "cloudflare-access"', 'mode = "none"'))
        self.assertNotIn('GATE_SECRETS', render.core(local)['services']['gate']['environment'])

        def creates_the_key(cfg):
            util.OUT.changes.clear()
            with contextlib.redirect_stdout(io.StringIO()):
                apply.core_files(cfg, util.Plan(True))
            return "create the gate's session key" in [c['change'] for c in util.OUT.changes]

        self.assertTrue(creates_the_key(resolve(BASE)))
        self.assertFalse(creates_the_key(local))

    def test_setup_writes_https_and_the_t3_names_for_private(self):
        from agentlab import setup as guided  # noqa: PLC0415

        answers = {
            'reach': 'cloudflare',
            'admin': 'boss@example.com',
            'domain': 'agents.example.com',
            'hub_domain': 'agents-hub.example.com',
            'network': 'private',
            'https': True,
            'zone': 'example.com',
            'allow_domains': [],
            'agents': [('boss@example.com', 'boss')],
            'storage': 'shared',
            'android': False,
            'deploy': 'compose',
            'isolation': 'sysbox',
            'name': 'test',
            'tailscale': False,
        }
        cfg = config.resolve(tomllib.loads(guided.toml_text(answers)))
        self.assertTrue(config.private_https(cfg))
        self.assertEqual(cfg['agents'][0]['pair_host'], 'boss-t3.example.com')
