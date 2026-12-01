"""`agentctl setup`: guided setup; re-runnable, stops only where a person must act."""

import json
import os
import re
import socket
import sys
import tomllib
from collections.abc import Callable
from typing import Literal, TypedDict

from . import apply, cloudflare, config, doctor, init, install, names, secret, wslhost
from .config import Cluster
from .util import OUT, Failed, Needs, Plan, run, say, write_if_changed

TextKey = Literal['admin', 'domain', 'hub_domain', 'tinyauth_domain', 'people', 'agents', 'allow_domains']
ChoiceKey = Literal['reach', 'network', 'storage']


class Flags(TypedDict, total=False):
    """`agentctl setup`'s command-line answers; None = not given."""

    reach: str | None
    admin: str | None
    domain: str | None
    hub_domain: str | None
    tinyauth_domain: str | None
    people: str | None
    agents: str | None
    allow_domains: str | None
    storage: str | None
    android: bool | None
    deploy: str | None
    isolation: str | None
    name: str | None
    network: str | None
    https: bool | None
    yes: bool
    config_only: bool


class Facts(TypedDict):
    name: str
    tailnet: str
    kvm: bool
    wsl: bool


class Answers(TypedDict, total=False):
    """What toml_text writes; keys appear as answers() works through the questions."""

    reach: str  # a REACH key
    admin: str | None
    domain: str | None
    hub_domain: str | None
    network: str  # a NETWORK key
    https: bool
    zone: str
    tinyauth_domain: str | None
    allow_domains: list[str]
    agents: list[tuple[str, str]]  # (owner email, agent id)
    storage: str
    android: bool | None
    deploy: str
    isolation: str
    name: str
    tailscale: bool


class Steps(TypedDict):
    init: Callable[[], object]
    install: Callable[[Cluster], object]
    cloudflare: Callable[[Cluster], object]
    apply: Callable[[Cluster], object]


class Where(TypedDict):
    hub: str


class SetupResult(TypedDict, total=False):
    config: str
    open: Where


REACH = {
    'me': 'just me, on my own network: plain ports over my tailnet or LAN, no sign-in page',
    'tailnet': 'several people on one tailnet: HTTPS by tailscale serve, the tailnet is the sign-in',
    'cloudflare': 'Cloudflare: a tunnel plus Cloudflare Access (Google, Microsoft or a code by email)',
    'tinyauth': 'Google sign-in on the server itself (public ports)',
}
NETWORK = {
    'private': 'only devices on your Cloudflare One (WARP) client, over the tunnel: no public address at all',
    'public': 'a public address with a Cloudflare sign-in page in front',
}
FIRST_PORT, PORT_STEP, HUB_PORT = 7101, 10, 7190
TOOLS = ('t3', 'accounts', 'browser', 'terminal', 'files')


def machine_name() -> str:
    return socket.gethostname().split('.')[0].lower()


def tailnet_name() -> str:
    cli = doctor.tailscale_cli()
    if not cli:
        return ''
    rc, out = run([cli, 'status', '--json'], check=False)
    try:
        return (json.loads(out).get('Self') or {}).get('DNSName', '').rstrip('.') if rc == 0 else ''
    except ValueError:
        return ''


def facts() -> Facts:
    return {
        'name': machine_name(),
        'tailnet': tailnet_name(),
        'kvm': os.path.exists('/dev/kvm'),
        'wsl': wslhost.is_wsl(),
    }


def parse_people(text: str) -> list[tuple[str, int]]:
    """'sara@example.com=2, omar@example.com' -> [('sara@example.com', 2), ('omar@example.com', 1)]."""
    out = []
    for part in re.split(r'[,\s]+', text.strip()):
        if not part:
            continue
        email, _, n = part.partition('=')
        if not names.EMAIL.match(email):
            raise Failed(f'{email!r} is not an email address')
        if n and not n.isdigit():
            raise Failed(f'{part!r}: the number of agents must be a whole number')
        out.append((email.lower(), int(n or 1)))
    return out


def agent_ids(people: list[tuple[str, int]], given: list[str] | None = None) -> list[tuple[str, str]]:
    if given:
        return [(people[0][0], n) for n in given]
    out: list[tuple[str, str]] = []
    used: set[str] = set()
    for email, count in people:
        base = re.sub(r'[^a-z0-9-]+', '-', email.split('@')[0].lower()).strip('-')[:24] or 'agent'
        if not base[0].isalpha():
            base = 'a-' + base
        for i in range(count):
            aid = base if i == 0 else f'{base}-{i + 1}'
            while aid in used or aid in names.RESERVED:
                aid += '-x'
            used.add(aid)
            out.append((email, aid))
    return out


class Asker:
    """Takes each answer from its flag, else asks at a terminal, else uses the default; collects what's missing."""

    def __init__(self, flags: Flags, interactive: bool, ask: Callable[[str], str] = input) -> None:
        self.flags, self.interactive, self.ask = flags, interactive, ask
        self.missing: list[str] = []

    def get(
        self,
        key: TextKey,
        question: str,
        default: str | None = None,
        flag: str | None = None,
        check: Callable[[str], object] | None = None,
    ) -> str | None:
        value = self.flags.get(key)
        if value in (None, '', []) and self.interactive:
            shown = f' [{default}]' if default not in (None, '') else ''
            while True:
                value = self.ask(f'{question}{shown}: ').strip() or default
                try:
                    if check and value not in (None, ''):
                        check(value)
                    break
                except Failed as e:
                    print(f'  {e}', file=sys.stderr)
        if value in (None, '', []):
            value = default
        if value in (None, '', []):
            self.missing.append(f'--{(flag or key).replace("_", "-")}')
        elif check:
            check(value)
        return value

    def choose(self, key: ChoiceKey, question: str, options: dict[str, str], default: str) -> str:
        if self.interactive and not self.flags.get(key):
            say(question)
            keys = list(options)
            for i, k in enumerate(keys, 1):
                say(f'  {i}. {options[k]}')
            while True:
                pick = self.ask(f'Choose 1-{len(keys)} [{keys.index(default) + 1}]: ').strip()
                if not pick:
                    return default
                if pick.isdigit() and 1 <= int(pick) <= len(keys):
                    return keys[int(pick) - 1]
                if pick in options:
                    return pick
        value = self.flags.get(key) or default
        if value not in options:
            raise Failed(f'--{key.replace("_", "-")} must be one of: {", ".join(options)}')
        return value

    def yes(self, question: str, default: bool = True) -> bool:
        if not self.interactive:
            return default
        reply = self.ask(f'{question} [{"Y/n" if default else "y/N"}]: ').strip().lower()
        return default if not reply else reply.startswith('y')


def answers(flags: Flags, asker: Asker, machine: Facts) -> Answers:
    a: Answers = {'reach': asker.choose('reach', 'How will you reach your agents?', REACH, flags.get('reach') or 'me')}
    reach = a['reach']
    a['admin'] = asker.get('admin', 'Your email (you are the admin)', check=_email)
    if reach == 'me':
        default_host = machine['tailnet'].split('.')[0] if machine['tailnet'] else machine['name']
        a['domain'] = asker.get('domain', 'The name you reach this machine by', default_host)
        wanted = asker.get('agents', 'Your agents (names, comma separated)', 'main', check=_names)
        a['agents'] = agent_ids([(a['admin'] or 'you@example.com', 1)], _split(wanted))
    else:
        if reach == 'tailnet':
            a['domain'] = asker.get('domain', "This machine's tailnet name", machine['tailnet'] or None)
            a['hub_domain'] = a['domain']
        else:
            a['domain'] = asker.get('domain', 'The address for the agents, e.g. agents.example.com')
            zone = '.'.join(str(a['domain'] or 'example.com').split('.')[1:]) or 'example.com'
            a['hub_domain'] = asker.get('hub_domain', 'The address for the dashboard', f'agents-hub.{zone}')
            if reach == 'cloudflare':
                a['network'] = asker.choose('network', 'Who can reach the addresses?', NETWORK, 'private')
                a['https'] = a['network'] == 'private' and flags.get('https') is not False
                a['zone'] = zone
            if reach == 'tinyauth':
                a['tinyauth_domain'] = asker.get(
                    'tinyauth_domain', 'The address for the sign-in page', f'agents-auth.{zone}'
                )
            a['allow_domains'] = _split(
                asker.get('allow_domains', 'Let everyone with an email at these domains sign in (optional)', '-')
            )
        people = asker.get(
            'people',
            'Who gets agents? emails, "=N" for more than one (e.g. sara@example.com=2, omar@example.com)',
            f'{a["admin"]}' if a['admin'] else None,
            check=parse_people,
        )
        a['agents'] = agent_ids(parse_people(people)) if people else []
    owners = {email for email, _ in a['agents']}
    a['storage'] = asker.choose(
        'storage',
        'Disk space:',
        {
            'shared': 'one pool for everyone (simplest)',
            'per-person': "a capped disk per person (one can't fill it for all)",
        },
        'per-person' if len(owners) > 1 else 'shared',
    )
    a['android'] = flags.get('android')
    if a['android'] is None:
        a['android'] = machine['kvm'] and asker.yes('Add the Android emulator (needs about 5 GB)?', machine['kvm'])
    a['deploy'] = flags.get('deploy') or 'compose'
    a['isolation'] = flags.get('isolation') or ('unconfined' if machine['wsl'] else 'sysbox')
    a['name'] = flags.get('name') or machine['name']
    a['tailscale'] = bool(machine['tailnet'])
    return a


def _email(v: str) -> None:
    if not names.EMAIL.match(str(v)):
        raise Failed(f'{v!r} is not an email address')


def _names(v: str) -> None:
    for n in _split(v):
        if not names.ID.match(n) or n in names.RESERVED:
            raise Failed(f'{n!r}: use lowercase letters, digits and dashes')


def _split(v: str | list[str] | None) -> list[str]:
    if isinstance(v, list):
        return v
    return [x for x in re.split(r'[,\s]+', str(v or '')) if x and x != '-']


def toml_text(a: Answers) -> str:
    """cluster.toml for these answers: only what differs from the defaults."""
    q = json.dumps
    lines = ['# Written by `agentctl setup`. Change anything, then run `agentctl apply`.', '', '[cluster]']
    lines.append(f'name = {q(a["name"])}')
    lines.append(f'domain = {q(a["domain"])}')
    if a.get('hub_domain') and a['reach'] != 'me':
        lines.append(f'hub_domain = {q(a["hub_domain"])}')
    if a.get('https'):
        lines.append(f'pair_domain = {q("{id}-t3." + a["zone"])}')
    if a['reach'] == 'me':
        lines.append(f'hub_domain = {q(a["domain"] if a["tailscale"] else "agentlab-hub")}')
        lines.append('publish_address = "0.0.0.0"          # the tools listen on these ports on your network')
    if a['deploy'] != 'compose':
        lines.append(f'deploy = {q(a["deploy"])}')
    if a['isolation'] != 'sysbox':
        lines.append(
            f'isolation = {q(a["isolation"])}'
            + ('   # Sysbox needs a regular Linux host' if a['isolation'] == 'unconfined' else '')
        )
    mode = {'me': 'tailscale' if a['tailscale'] else 'none', 'tailnet': 'tailscale'}.get(a['reach'], a['reach'])
    mode = 'cloudflare-access' if mode == 'cloudflare' else mode
    lines += ['', '[auth]', f'mode = {q(mode)}', f'admins = [{q(a["admin"])}]']
    if a.get('allow_domains'):
        lines.append(f'allow_domains = {q(a["allow_domains"])}')
    if mode == 'tinyauth':
        lines += ['', '[auth.tinyauth]', f'domain = {q(a["tinyauth_domain"])}']
    if mode == 'cloudflare-access':
        note = '   # only through the Cloudflare One client' if a['network'] == 'private' else ''
        lines += ['', '[auth.cloudflare]', f'network = {q(a["network"])}{note}']
        if a.get('https'):
            lines.append("https = true                       # a Let's Encrypt certificate; nothing on devices")
    if a['storage'] != 'shared':
        lines += ['', '[storage]', f'mode = {q(a["storage"])}']
    if a['android']:
        lines += ['', '[android]', 'enabled = true']
    if a['reach'] == 'me':
        lines += [
            '',
            '[hub]',
            f'publish = {HUB_PORT}                       # the dashboard: http://{a["domain"]}:{HUB_PORT}',
        ]
    for n, (email, aid) in enumerate(a['agents']):
        lines += ['', '[[agents]]', f'id = {q(aid)}', f'owner = {q(email)}']
        if a['reach'] == 'me':
            base = FIRST_PORT + n * PORT_STEP
            lines.append('[agents.publish]')
            lines += [f'{tool} = {base + i}' for i, tool in enumerate(TOOLS)]
    return '\n'.join(lines) + '\n'


def summary(a: Answers) -> list[str]:
    reach = REACH[a['reach']]
    people = sorted({e for e, _ in a['agents']})
    return [
        f'reach: {reach}',
        f'address: {a["domain"]}'
        + (f', dashboard {a["hub_domain"]}' if a.get('hub_domain') and a['reach'] != 'me' else ''),
        f'agents: {", ".join(i for _, i in a["agents"])} for {", ".join(people)}',
        f'storage: {a["storage"]}; Android: {"yes" if a["android"] else "no"}; isolation: {a["isolation"]}',
    ]


def write_config(path: str, text: str, asker: Asker, force: bool | None) -> bool:
    """True when cluster.toml was written; a different existing one is replaced only after a yes, keeping a backup."""
    try:
        with open(path) as f:
            old = f.read()
    except FileNotFoundError:
        old = None
    if old == text:
        say(f'{path} already matches')
        return False
    if old is not None:
        if not (force or asker.yes(f'Replace {path}? (the current one is kept as {path}.before-setup)', False)):
            raise Needs(f'{path} already exists and differs: re-run with --yes to replace it, or edit it directly')
        write_if_changed(path + '.before-setup', old, mode=0o640)
    write_if_changed(path, text, mode=0o640)
    say(f'wrote {path}')
    return True


def needed_secrets(cfg: Cluster) -> list[tuple[str, str]]:
    """Secrets this cluster can't run without that aren't saved yet: [(name, why)]."""
    out = []
    if cfg['auth']['mode'] == 'cloudflare-access' or cfg['auth']['ingress'] == 'cloudflared':
        out.append(
            (
                'cloudflare-api',
                'a Cloudflare API token (My Profile → API Tokens → Create Token → Custom) with '
                + '; '.join(cloudflare.PERMISSIONS[k] for k in cloudflare.needed_permissions(cfg)),
            )
        )
    if cfg['auth']['mode'] == 'tinyauth':
        why = f'a Google OAuth client (redirect https://{cfg["tinyauth"]["domain"]}/api/oauth/callback/google)'
        out += [('tinyauth-google-id', f'the client id of {why}'), ('tinyauth-google-secret', 'its client secret')]
    files = secret.known(cfg)
    return [(n, why) for n, why in out if not os.path.isfile(files[n][1])]


def gather_secrets(cfg: Cluster, asker: Asker) -> None:
    for name, why in needed_secrets(cfg):
        if not asker.interactive:
            raise Needs(f'needed: {why}. Save it with `agentctl secret set {name}`, then run agentctl setup again')
        say(f'agentlab needs {why}.')
        secret.set_secret(cfg, name)


def until_done[T](step: Callable[[], T], asker: Asker, attempts: int = 10) -> T:
    """Run a step; when it needs a person, say what and, at a terminal, wait and retry."""
    for _ in range(attempts):
        try:
            return step()
        except Needs as e:
            if not asker.interactive:
                raise
            say(f'\n{e}')
            asker.ask('Press Enter when that is done (Ctrl-C to stop; `agentctl setup` picks up from here later)')
    return step()


def setup(
    config_path: str,
    flags: Flags,
    ask: Callable[[str], str] = input,
    interactive: bool | None = None,
    steps: Steps | None = None,
) -> SetupResult:
    interactive = (not OUT.json and sys.stdin.isatty()) if interactive is None else interactive
    asker = Asker(flags, interactive, ask)
    steps = steps or {
        'init': lambda: init.init(config_path),
        'install': lambda cfg: install.install(cfg, config_path),
        'cloudflare': lambda cfg: cloudflare.setup(cfg, Plan(False), config_path),
        'apply': lambda cfg: apply.apply(cfg, config_path, False, None, False),
    }
    keep = os.path.exists(config_path) and not _has_answers(flags)
    if keep and interactive:
        keep = asker.yes(f'Keep the configuration in {config_path}?', True)
    if keep:
        say(f'using {config_path}')
    else:
        a = answers(flags, asker, facts())
        if asker.missing:
            raise Needs('setup needs: ' + ', '.join(asker.missing) + ' (or run it at a terminal to be asked)')
        for line in summary(a):
            say(f'  {line}')
        text = toml_text(a)
        config.resolve(tomllib.loads(text))
        if flags.get('config_only'):
            write_config(config_path, text, asker, flags.get('yes'))
            return {'config': config_path}
        if interactive and not asker.yes('Set it up like this?', True):
            raise Failed('stopped; nothing was changed')
        write_config(config_path, text, asker, flags.get('yes'))
    steps['init']()
    cfg = config.load(config_path)
    gather_secrets(cfg, asker)
    until_done(lambda: steps['install'](cfg), asker)
    if cfg['auth']['mode'] == 'cloudflare-access' or cfg['auth']['ingress'] == 'cloudflared':
        until_done(lambda: steps['cloudflare'](cfg), asker)
        cfg = config.load(config_path)  # reload: setup wrote the team and the Access audience
    steps['apply'](cfg)
    return {'config': config_path, 'open': where(cfg)}


def _has_answers(flags: Flags) -> bool:
    return any(flags.get(k) not in (None, '', [], False) for k in ('reach', 'admin', 'domain', 'people', 'agents'))


def where(cfg: Cluster) -> Where:
    if cfg['hub']['publish']:
        hub = f'http://{cfg["domain"]}:{cfg["hub"]["publish"]}'
    elif cfg['auth']['mode'] == 'tailscale':
        hub = f'https://{cfg["hub_domain"]}:{cfg["auth"]["hub_port"]}'
    else:
        hub = f'https://{cfg["hub_domain"]}'
    say(f'\nDone. Open your dashboard at {hub} and sign in to Claude or Codex there.')
    return {'hub': hub}
