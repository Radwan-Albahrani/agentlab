"""cluster.toml -> the resolved cluster (cluster.json); validation is strict and names the exact key."""

import ipaddress
import json
import os
import re
import tomllib
from typing import Any, Literal, TypedDict, cast, get_args

from .names import COMPANION_NAME, EMAIL, ID, RESERVED
from .util import Failed, gb, load_json, size_bytes, stamp, warn, write_if_changed

Json = dict[str, Any]  # parsed TOML/JSON before validation
AuthMode = Literal['cloudflare-access', 'tailscale', 'tinyauth', 'none']
Ingress = Literal['cloudflared', 'tailscale', 'public', 'loopback']
Deploy = Literal['coolify', 'compose']
Isolation = Literal['sysbox', 'unconfined']
StorageMode = Literal['shared', 'per-person']
Filesystem = Literal['btrfs', 'ext4']  # an agent disk image's (disks.py): btrfs clones worktrees and resizes live
CompanionApp = Literal['slack', 'telegram', 'whatsapp']
TunnelProtocol = Literal['auto', 'http2', 'quic']  # how cloudflared reaches Cloudflare (QUIC needs UDP 7844 out)


class AgentCfg(TypedDict):
    id: str
    owner: str
    memory: str
    cpus: float
    upstream: str
    hostname: str
    image: str
    publish: dict[str, int]  # tool (PUBLISHABLE) -> host port
    path: str
    storage_unit: str
    subnet: str
    pair_host: str
    color: str  # '' or one of COLORS


class CompanionCfg(TypedDict):
    name: str
    display_name: str
    agent: str
    apps: list[CompanionApp]  # its home app first


class CompanionState(TypedDict):
    """<data>/state/companions.json: entries are CompanionCfg plus created_at, unvalidated until from_state."""

    companions: list[Json]
    seeded: list[str]


class AuthCloudflare(TypedDict):
    team: str
    audience: str
    network: Literal['private', 'public', '']  # '' unless mode is cloudflare-access
    require_warp: bool
    https: bool


class AuthTinyauth(TypedDict):
    domain: str


class AuthCfg(TypedDict):
    mode: AuthMode
    ingress: Ingress
    admins: list[str]
    allow_domains: list[str]
    cloudflare: AuthCloudflare
    tinyauth: AuthTinyauth
    hub_port: int


class ExtraSecrets(TypedDict):
    folder: str
    map: str
    label: str


class HubCfg(TypedDict):
    publish: int
    extra_stacks: list[str]
    extra_secrets: ExtraSecrets


class BarkCfg(TypedDict):
    url: str
    public: str
    port: int  # agentlab runs its own Bark server on this host port; 0: none (url points at one elsewhere)
    hostname: str  # its private name over the tunnel (network = "private"), no gate; '' otherwise


class DefaultsCfg(TypedDict):
    memory: str
    cpus: float


class StorageCfg(TypedDict):
    mode: StorageMode
    pool_size: str
    pool_image: str
    person_size: str
    host_reserve: str
    filesystem: Filesystem


class Throttle(TypedDict):
    agent_gb: float
    pool_gb: float
    io_psi_max: float


class LimitsCfg(TypedDict):
    total_memory: str
    host_reserve: str
    throttle: Throttle


class AndroidCfg(TypedDict):
    enabled: bool
    system_image: str


class BackupsCfg(TypedDict):
    enabled: bool
    keep_days: int
    time: str


class CompanionPolicy(TypedDict):
    self_service: bool
    max_per_agent: int


class UpdatesCfg(TypedDict):
    agentlab: Literal['off', 'daily']
    time: str
    branch: str
    agent_tools_hours: float
    wait_hours: float
    on_busy: Literal['defer', 'resume']


class HostAgentCfg(TypedDict):
    """T3 Code with Claude Code and Codex as root on the host, for admins (hostagent.py)."""

    enabled: bool
    port: int  # T3's port on the host
    address: str  # the address T3 listens on
    home: str  # its HOME: tools, sign-ins, T3's data
    workspace: str


class CloudflareCfg(TypedDict):
    account_id: str
    zone: str
    api_token_file: str
    acme_token_file: str
    login_method: str
    client_session: str
    protocol: TunnelProtocol


class CoolifyCfg(TypedDict):
    url: str
    token_file: str
    project: str


class ImagesCfg(TypedDict):
    registry: str
    tag: str


class TinyauthCfg(TypedDict):
    domain: str
    google_client_id_file: str
    google_client_secret_file: str
    image: str


class ClusterJson(TypedDict):
    """cluster.json: what the gate, hub, edge and host read."""

    name: str
    domain: str
    timezone: str
    data: str
    deploy: Deploy
    isolation: Isolation
    wsl_autostart: bool
    auth: AuthCfg
    hub_domain: str
    publish_address: str
    hub: HubCfg
    coolify_domain: str
    pair_domain: str
    agents: list[AgentCfg]
    defaults: DefaultsCfg
    storage: StorageCfg
    limits: LimitsCfg
    android: AndroidCfg
    backups: BackupsCfg
    companions: list[CompanionCfg]
    companion_policy: CompanionPolicy
    updates: UpdatesCfg


class Cluster(ClusterJson):
    """The resolved cluster.toml: cluster.json plus agentctl's own keys (PRIVATE)."""

    bark: BarkCfg
    seed: list[str]
    cloudflare: CloudflareCfg
    coolify: CoolifyCfg
    images: ImagesCfg
    tinyauth: TinyauthCfg
    person_sizes: dict[str, str]  # owner email -> size
    host_agent: HostAgentCfg


DEFAULT_PATH = os.environ.get('AGENTLAB_CONFIG', '/etc/agentlab/cluster.toml')
DOMAIN = re.compile(r'^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$')
TIME = re.compile(r'^([01]\d|2[0-3]):[0-5]\d$')
SUBNET = '10.207.{n}.0/24'  # agent n's network; 10.207.0.0/24 is the edge's
TINYAUTH_IMAGE = 'ghcr.io/tinyauthapp/tinyauth:v5.1.3'  # >= 5.1.3 for CVE-2026-77560 and GHSA-r27r-rr9v-vv37

MODES: dict[AuthMode, tuple[Ingress, set[Ingress]]] = {
    'cloudflare-access': ('cloudflared', {'cloudflared'}),
    'tailscale': ('tailscale', {'tailscale'}),
    'tinyauth': ('public', {'public', 'cloudflared'}),
    'none': ('loopback', {'loopback'}),
}

SCHEMA: dict[str, dict[str, Any]] = {  # section -> {key: default}; None = required
    'cluster': {
        'name': None,
        'domain': None,
        'hub_domain': '',
        'coolify_domain': '',
        'pair_domain': '',
        'timezone': 'UTC',
        'data': '/srv/agentlab',
        'deploy': 'compose',
        'isolation': 'sysbox',
        'publish_address': '127.0.0.1',
        'wsl_autostart': True,
    },
    'hub': {
        'publish': 0,
        'extra_stacks': [],
        'bark_port': 0,
        'bark_url': '',
        'bark_public': '',
        'bark_hostname': '',
        'extra_secrets': '',
        'extra_secrets_map': '',
        'extra_secrets_label': 'Other secrets',
    },
    'auth': {
        'mode': 'cloudflare-access',
        'ingress': '',
        'admins': None,
        'allow_domains': [],
        'hub_port': 8443,
        'cloudflare': {},
        'tinyauth': {},
    },
    'auth.cloudflare': {
        'team': '',
        'audience': '',
        'login_method': '',
        'network': 'private',
        'require_warp': False,
        'client_session': '24h',
        'https': False,
    },
    'auth.tinyauth': {
        'domain': '',
        'google_client_id_file': '',
        'google_client_secret_file': '',
        'image': TINYAUTH_IMAGE,
    },
    'defaults': {'memory': '12g', 'cpus': 4},
    'storage': {
        'mode': 'shared',
        'pool_size': '',
        'pool_image': '',
        'person_size': '80G',
        'person_sizes': {},
        'host_reserve': '15%',
        'filesystem': 'btrfs',
    },
    'limits': {'total_memory': '96g', 'host_reserve': '15%', 'throttle_io_psi_max': 25},
    'android': {'enabled': False, 'system_image': 'system-images;android-35;google_apis;x86_64'},
    'backups': {'enabled': True, 'keep_days': 14, 'time': '03:30'},
    'cloudflare': {'account_id': '', 'zone': '', 'api_token_file': '', 'acme_token_file': '', 'protocol': 'http2'},
    'coolify': {'url': 'http://127.0.0.1:8000', 'token_file': '', 'project': 'agentlab'},
    'images': {'registry': '', 'tag': 'latest'},
    'updates': {
        'agentlab': 'off',
        'time': '04:30',
        'branch': 'main',
        'agent_tools_hours': 6,
        'wait_hours': 4,
        'on_busy': 'defer',
    },
    'companion_policy': {'self_service': True, 'max_per_agent': 0},  # 0 = no cap
    'host_agent': {'enabled': False, 'port': 0, 'address': ''},
}
AGENT_KEYS = {'id', 'owner', 'memory', 'cpus', 'publish', 'hostname', 'image', 'color'}
# Must match hub/web/src/theme/hues.ts.
COLORS = ('green', 'pink', 'violet', 'amber', 'sky', 'red', 'teal', 'indigo')
PUBLISHABLE = ('t3', 'accounts', 'browser', 'terminal', 'files')
COMPANION_KEYS = {'name', 'agent', 'apps', 'display_name'}
COMPANION_APPS: tuple[CompanionApp, ...] = (
    'slack',
    'telegram',
    'whatsapp',
)  # the container gets its list as COMPANION_APPS
PROJECT = re.compile(r'^[a-z0-9][a-z0-9_-]*$')  # what Docker Compose accepts as a project name
HOST_AGENT_ID = 'host'  # how the hub knows the host agent
HOST_AGENT_ADDRESS = '10.207.0.1'  # the host on agentlab-edge (render.EDGE_SUBNET): its Accounts app listens there
PRIVATE = ('cloudflare', 'coolify', 'images', 'tinyauth', 'person_sizes', 'seed', 'bark', 'host_agent')


def load(path: str = DEFAULT_PATH) -> Cluster:
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read()
    except FileNotFoundError:
        raise Failed(f'{path} not found: copy cluster.example.toml there and edit it') from None
    new = migrate(text)
    if new != text:  # an unattended update must not stop on a key a newer agentlab renamed: rewrite it, keep the old
        with open(path + '.before-migrate', 'w', encoding='utf-8') as f:
            f.write(text)
        with open(path, 'w', encoding='utf-8') as f:
            f.write(new)
        warn(f'{path}: renamed keys to their current names (the old file is {path}.before-migrate)')
    return loads(new, path)


# A companion's single chat app (`app`, earlier `kind`) became its list `apps`.
_ONE_APP = re.compile(r'^(\s*)(?:app|kind)(\s*)=(\s*)"([a-z]+)"')


def migrate(text: str) -> str:
    """cluster.toml with keys from older agentlab versions renamed (comments and layout kept)."""
    out: list[str] = []
    table = ''
    for line in text.splitlines(keepends=True):
        if line.lstrip().startswith('['):
            table = line.strip()
        m = _ONE_APP.match(line) if table == '[[companions]]' else None
        out.append(f'{m[1]}apps{m[2]}={m[3]}["{m[4]}"]{line[m.end() :]}' if m else line)
    return ''.join(out)


def loads(text: str, where: str = 'cluster.toml') -> Cluster:
    try:
        raw = tomllib.loads(text)
    except tomllib.TOMLDecodeError as e:
        raise Failed(f'{where}: {e}') from None
    data = str((raw.get('cluster') or {}).get('data') or SCHEMA['cluster']['data']).rstrip('/')
    return resolve(
        raw,
        previous_subnets(load_json(os.path.join(data, 'rendered', 'cluster.json'), {})),
        load_state(data),
    )


def load_state(data: str) -> CompanionState:
    """{companions: [...], seeded: [names]}; seeded remembers which cluster.toml entries were already taken over."""
    state = load_json(state_file(data), {})
    if isinstance(state, list):
        state = {'companions': state}
    return {'companions': list(state.get('companions') or []), 'seeded': list(state.get('seeded') or [])}


def state_file(data: str) -> str:
    return os.path.join(data, 'state', 'companions.json')


def save_state(data: str, state: CompanionState) -> None:
    path = state_file(data)
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    write_if_changed(path, json.dumps(state, indent=1) + '\n', mode=0o600)


def persist_seeds(cfg: Cluster) -> None:
    """Record the cluster.toml companions this apply takes over (call only when really applying)."""
    if not cfg.get('seed'):
        return
    state = load_state(cfg['data'])
    for c in cfg['companions']:
        if c['name'] in cfg['seed']:
            state['companions'].append({**c, 'created_at': stamp(utc=True)})
    state['seeded'] = sorted(set(state['seeded']) | set(cfg['seed']))
    save_state(cfg['data'], state)


def previous_subnets(cluster_json: Json) -> dict[str, int]:
    """{agent id: n} from the last cluster.json, so an agent keeps its subnet."""
    out: dict[str, int] = {}
    for a in cluster_json.get('agents') or []:
        m = re.match(r'^10\.207\.(\d+)\.0/24$', str(a.get('subnet', '')))
        if m and a.get('id'):
            out[a['id']] = int(m.group(1))
    return out


def _section(given: object, name: str, problems: list[str]) -> Json:
    label = f'[{name}]'
    if not isinstance(given, dict):
        problems.append(f'{label} must be a table')
        given = {}
    out: Json = {}
    for key, default in SCHEMA[name].items():
        if key in given:
            out[key] = given[key]
        elif default is None:
            problems.append(f'{label} {key} is required')
        else:
            out[key] = default
    problems += [f'{label} unknown key {k!r}' for k in given if k not in SCHEMA[name]]
    return out


def _size(value: object, where: str, problems: list[str]) -> str:
    try:
        size_bytes(value)
    except ValueError as e:
        problems.append(f'{where}: {e}')
        return str(value)
    return str(value).lower().removesuffix('b')


def _reserve(value: object, where: str, problems: list[str]) -> str:
    """A share ("15%") or a size ("4g") kept back for the host."""
    reserve = str(value).strip()
    if reserve.endswith('%'):
        if not reserve[:-1].isdigit() or not 0 <= int(reserve[:-1]) < 100:
            problems.append(f'{where}: a percentage must be 0% to 99%')
        return reserve
    return _size(reserve, where, problems)


def reserved(reserve: str, total: int) -> int:
    return total * int(reserve[:-1]) // 100 if reserve.endswith('%') else size_bytes(reserve)


def ram_bytes() -> int:
    try:
        with open('/proc/meminfo') as f:
            return int(next(line for line in f if line.startswith('MemTotal')).split()[1]) * 1024
    except (OSError, StopIteration, ValueError):
        return 0


def _total_memory(limits: Json, problems: list[str]) -> str:
    """[limits] total_memory; "auto" is this host's RAM minus host_reserve."""
    limits['host_reserve'] = _reserve(limits['host_reserve'], '[limits] host_reserve', problems)
    if str(limits['total_memory']).strip().lower() != 'auto':
        return _size(limits['total_memory'], '[limits] total_memory', problems)
    ram = ram_bytes()
    try:
        left = ram - reserved(limits['host_reserve'], ram)
    except ValueError:
        left = 0
    if left < 2**30:
        problems.append('[limits] total_memory "auto": under 1 GiB of RAM is left after host_reserve')
        return '1g'
    return f'{left // 2**20}m'


def _memory(value: object, total: str, where: str, problems: list[str]) -> str:
    """An agent's memory; "auto" lets it use all of total_memory."""
    return total if str(value).strip().lower() == 'auto' else _size(value, where, problems)


def _cpus(value: object, where: str, problems: list[str]) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or value <= 0:
        problems.append(f'{where}: cpus must be a positive number')
        return 1
    return value


LABEL = re.compile(r'^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')


def _hostname(value: object, where: str, problems: list[str], required: bool = True, local: bool = False) -> str:
    """A DNS name; `local` also allows a single-label name or an IP (tailscale/none setups)."""
    value = str(value or '').lower()
    if not value and not required:
        return value
    if DOMAIN.match(value) or (local and (LABEL.match(value) or _is_ip(value))):
        return value
    problems.append(f'{where} {value!r} is not a hostname' + (', a machine name or an IP address' if local else ''))
    return value


def _is_ip(value: str) -> bool:
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return False
    return True


def _host_agent(given: object, c: Json, mode: str, taken: list[int], problems: list[str]) -> HostAgentCfg:
    s = _section(given, 'host_agent', problems)
    folder = f'{str(c.get("data", "")).rstrip("/")}/hostagent'
    out: HostAgentCfg = {
        'enabled': s['enabled'] is True,
        'port': 0,
        'address': str(s['address'] or c.get('publish_address') or ''),
        'home': f'{folder}/home',
        'workspace': f'{folder}/workspace',
    }
    if not isinstance(s['enabled'], bool):
        problems.append('[host_agent] enabled must be true or false')
    if not out['enabled']:
        return out
    out['port'] = _port(s['port'], '[host_agent] port', problems)
    if mode not in ('tailscale', 'none'):  # reached on its own port: the gate and edge are not in its path
        problems.append('[host_agent] is reached on its own port, so it needs auth.mode "tailscale" or "none"')
    if out['port'] in taken:
        problems.append(f'[host_agent] port {out["port"]} is already a published port')
    if not _is_ip(out['address']):
        problems.append(f'[host_agent] address {out["address"]!r} must be an IP address')
    return out


def person(email: str) -> str:
    """An owner's storage name: their email as a slug (sara@example.com -> sara-example-com)."""
    return re.sub(r'[^a-z0-9]+', '-', email.lower()).strip('-')


def _storage(raw: Json, problems: list[str]) -> Json:
    s = _section(raw.get('storage', {}), 'storage', problems)
    if s['mode'] not in ('shared', 'per-person'):
        problems.append('[storage] mode must be "shared" or "per-person"')
        s['mode'] = 'shared'
    if s['filesystem'] not in get_args(Filesystem):
        problems.append('[storage] filesystem must be "btrfs" or "ext4"')
        s['filesystem'] = 'btrfs'
    if s['pool_size']:
        s['pool_size'] = _size(s['pool_size'], '[storage] pool_size', problems)
    if str(s['person_size']).lower() == 'auto':
        s['person_size'] = 'auto'
    else:
        s['person_size'] = _size(s['person_size'], '[storage] person_size', problems)
    s['host_reserve'] = _reserve(s['host_reserve'], '[storage] host_reserve', problems)
    if s['pool_image'] and not str(s['pool_image']).startswith('/'):
        problems.append('[storage] pool_image must be an absolute path')
    if not isinstance(s['person_sizes'], dict):
        problems.append('[storage] person_sizes must be a table of "email" = "size"')
        s['person_sizes'] = {}
    s['person_sizes'] = {
        str(k).lower(): _size(v, f'[storage] person_sizes {k}', problems) for k, v in s['person_sizes'].items()
    }
    return s


def _port(value: object, where: str, problems: list[str]) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        problems.append(f'{where}: {value!r} is not a port number')
        return 0
    return value


def _publish(value: object, where: str, problems: list[str]) -> dict[str, int]:
    """{tool: host port} an agent's tools are also published on."""
    if not isinstance(value, dict):
        problems.append(f'{where} must be a table like {{ t3 = 7101 }}')
        return {}
    problems += [f'{where}: unknown tool {k!r} (use {", ".join(PUBLISHABLE)})' for k in value if k not in PUBLISHABLE]
    return {k: _port(v, f'{where}.{k}', problems) for k, v in value.items() if k in PUBLISHABLE}


def companion_apps(value: object) -> list[CompanionApp]:
    """A companion's chat apps (home app first); raises ValueError unless a non-empty list of distinct known apps."""
    if not isinstance(value, list) or not value:
        raise ValueError(f'apps must be a non-empty list of {", ".join(COMPANION_APPS)}')
    bad = [a for a in value if a not in COMPANION_APPS]
    if bad:
        raise ValueError(f'apps: {", ".join(map(repr, bad))} not one of {", ".join(COMPANION_APPS)}')
    if len(set(value)) != len(value):
        raise ValueError('apps lists an app twice')
    return [cast(CompanionApp, a) for a in value]


def _state_apps(e: Json) -> list[CompanionApp] | None:
    """The entry's apps; a state file written before apps existed has one `app` (or `kind`): migrated to [app]."""
    raw = e['apps'] if 'apps' in e else [e.get('app') or e.get('kind') or 'slack']
    try:
        return companion_apps(raw)
    except ValueError:
        return None


def from_state(entries: list[Json], agent_ids: list[str]) -> list[CompanionCfg]:
    """Valid companions from the state file; broken ones are skipped with a warning, never an error."""
    out: list[CompanionCfg] = []
    taken: set[str] = set()
    for e in entries:
        name = str(e.get('name', '')) if isinstance(e, dict) else ''
        apps = _state_apps(e) if isinstance(e, dict) else None
        ok = (
            COMPANION_NAME.match(name)
            and name not in RESERVED
            and name not in taken
            and e.get('agent') in agent_ids
            and apps
        )
        if not ok or not apps:
            warn(f'companion {name or e!r} in the state file skipped (invalid, a duplicate, or its agent is gone)')
            continue
        taken.add(name)
        out.append(
            {
                'name': name,
                'display_name': str(e.get('display_name') or name)[:60],
                'agent': e['agent'],
                'apps': apps,
            }
        )
    return out


def _subnets(ids: list[str], previous: dict[str, int]) -> dict[str, int]:
    """A stable /24 per agent: kept from the last apply, new agents take the lowest free number."""
    taken = {previous[i] for i in ids if i in previous}
    out: dict[str, int] = {}
    free = (n for n in range(1, 255) if n not in taken)
    for i in ids:
        out[i] = previous[i] if i in previous else next(free)
    return out


def _auth(raw: Json, problems: list[str]) -> tuple[Json, Json, Json]:
    a = _section(raw.get('auth', {}), 'auth', problems)
    cf = _section(a.pop('cloudflare') or {}, 'auth.cloudflare', problems)
    ta = _section(a.pop('tinyauth') or {}, 'auth.tinyauth', problems)
    mode = a['mode']
    if mode not in MODES:
        problems.append(f'[auth] mode must be one of {", ".join(MODES)}')
        mode = 'none'
    default, allowed = MODES[mode]
    a['ingress'] = a['ingress'] or default
    if a['ingress'] not in allowed:
        problems.append(f'[auth] ingress {a["ingress"]!r} does not work with mode {mode!r} (use {sorted(allowed)})')
    admins = a.get('admins')
    if not isinstance(admins, list) or not admins or not all(isinstance(x, str) and EMAIL.match(x) for x in admins):
        problems.append('[auth] admins must be a non-empty list of email addresses')
        admins = []
    a['admins'] = [x.lower() for x in admins]
    domains = a['allow_domains']
    if not isinstance(domains, list) or not all(isinstance(d, str) and DOMAIN.match(d.lower()) for d in domains):
        problems.append('[auth] allow_domains must be a list of email domains, e.g. ["example.com"]')
        domains = []
    if domains and mode not in ('cloudflare-access', 'tinyauth'):
        problems.append(
            '[auth] allow_domains works with cloudflare-access and tinyauth (Tailscale: use the tailnet ACL)'
        )
    a['allow_domains'] = sorted({d.lower() for d in domains})
    if cf['network'] not in ('private', 'public'):
        problems.append('[auth.cloudflare] network must be "private" (WARP client only) or "public" (sign-in page)')
    if not isinstance(cf['require_warp'], bool):
        problems.append('[auth.cloudflare] require_warp must be true or false')
    if not re.fullmatch(r'(\d+h)?(\d+m)?', str(cf['client_session'])) or not str(cf['client_session']):
        problems.append('[auth.cloudflare] client_session must look like 24h, 30m or 2h45m')
    if not isinstance(cf['https'], bool):
        problems.append('[auth.cloudflare] https must be true or false')
    if mode == 'cloudflare-access' and cf['network'] == 'public' and cf['https'] is True:
        problems.append('[auth.cloudflare] https is for network = "private"; public names are HTTPS already')
    if mode == 'cloudflare-access' and cf['network'] == 'private' and cf['require_warp'] is True:
        problems.append('[auth.cloudflare] require_warp is for network = "public"; private is WARP-only already')
    if cf['team'] and not re.match(r'^[a-z0-9][a-z0-9-]*$', str(cf['team'])):
        problems.append('[auth.cloudflare] team must be the <team> of <team>.cloudflareaccess.com')
    if mode == 'tinyauth':
        ta['domain'] = _hostname(ta['domain'], '[auth.tinyauth] domain', problems)
        for key in ('google_client_id_file', 'google_client_secret_file'):
            if ta[key] and not str(ta[key]).startswith('/'):
                problems.append(f'[auth.tinyauth] {key} must be an absolute path')
    port = a['hub_port']
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535 or port == 443:
        problems.append('[auth] hub_port must be a port number other than 443')
    return a, cf, ta


def resolve(raw: Json, previous: dict[str, int] | None = None, state: CompanionState | None = None) -> Cluster:
    """The validated, defaulted config (cluster.json shape plus agentctl's own keys); raises Failed listing every problem."""
    problems: list[str] = []
    unknown = set(raw) - {
        'cluster',
        'hub',
        'auth',
        'defaults',
        'storage',
        'limits',
        'android',
        'backups',
        'cloudflare',
        'coolify',
        'images',
        'updates',
        'companion_policy',
        'host_agent',
        'agents',
        'companions',
    }
    problems += [f'unknown section [{k}]' for k in sorted(unknown)]
    c = _section(raw.get('cluster', {}), 'cluster', problems)
    auth, auth_cf, auth_ta = _auth(raw, problems)
    defaults = _section(raw.get('defaults', {}), 'defaults', problems)
    storage = _storage(raw, problems)
    hub = _section(raw.get('hub', {}), 'hub', problems)
    extra = hub['extra_stacks']
    if not isinstance(extra, list) or not all(isinstance(x, str) and PROJECT.match(x) for x in extra):
        problems.append('[hub] extra_stacks must be a list of Compose project names (lowercase, digits, - and _)')
        hub['extra_stacks'] = []
    for key in ('extra_secrets', 'extra_secrets_map'):
        if hub[key] and not str(hub[key]).startswith('/'):
            problems.append(f'[hub] {key} must be an absolute path on this host')
    if hub['extra_secrets_map'] and not hub['extra_secrets']:
        problems.append('[hub] extra_secrets_map needs extra_secrets (the folder it describes)')
    if hub['bark_port']:
        hub['bark_port'] = _port(hub['bark_port'], '[hub] bark_port', problems)
    for key in ('bark_url', 'bark_public'):
        if hub[key] and not re.match(r'^https?://[^\s/]+', str(hub[key])):
            problems.append(f'[hub] {key} must be an http(s) address, e.g. "http://host.docker.internal:7192"')
    limits = _section(raw.get('limits', {}), 'limits', problems)
    android = _section(raw.get('android', {}), 'android', problems)
    backups = _section(raw.get('backups', {}), 'backups', problems)
    cloudflare = _section(raw.get('cloudflare', {}), 'cloudflare', problems)
    if cloudflare['protocol'] not in get_args(TunnelProtocol):
        problems.append('[cloudflare] protocol must be "http2", "quic" or "auto"')
    coolify = _section(raw.get('coolify', {}), 'coolify', problems)
    images = _section(raw.get('images', {}), 'images', problems)
    updates = _section(raw.get('updates', {}), 'updates', problems)
    if updates['agentlab'] not in ('off', 'daily'):
        problems.append('[updates] agentlab must be "off" or "daily"')
    if not TIME.match(str(updates['time'])):
        problems.append('[updates] time must be HH:MM')
    if updates['on_busy'] not in ('defer', 'resume'):
        problems.append('[updates] on_busy must be "defer" or "resume"')
    for key in ('agent_tools_hours', 'wait_hours'):
        v = updates[key]
        if isinstance(v, bool) or not isinstance(v, int | float) or v < 0:
            problems.append(f'[updates] {key} must be a number of hours (0 or more)')
    if not str(updates['branch']).strip():
        problems.append('[updates] branch must name a branch')
    policy = _section(raw.get('companion_policy', {}), 'companion_policy', problems)
    if not isinstance(policy['self_service'], bool):
        problems.append('[companion_policy] self_service must be true or false')
    if (
        isinstance(policy['max_per_agent'], bool)
        or not isinstance(policy['max_per_agent'], int)
        or policy['max_per_agent'] < 0
    ):
        problems.append('[companion_policy] max_per_agent must be a whole number')
    images['registry'] = str(images['registry']).rstrip('/')
    mode = auth['mode']

    local = mode in ('tailscale', 'none')
    c['domain'] = _hostname(c.get('domain'), '[cluster] domain', problems, local=local)
    if mode == 'tailscale':
        c['hub_domain'] = _hostname(c['hub_domain'] or c['domain'], '[cluster] hub_domain', problems, local=True)
    else:
        c['hub_domain'] = _hostname(c['hub_domain'], '[cluster] hub_domain', problems, local=local)
    c['coolify_domain'] = _hostname(c['coolify_domain'], '[cluster] coolify_domain', problems, required=False)
    hosts = [c['domain'], c['coolify_domain'], auth_ta['domain'] if mode == 'tinyauth' else '']
    if mode != 'tailscale':
        hosts.append(c['hub_domain'])
    hosts = [h for h in hosts if h]
    if len(set(hosts)) != len(hosts):
        problems.append('domain, hub_domain, coolify_domain and the tinyauth domain must all differ')
    pair = str(c['pair_domain'] or '').lower()
    if pair and ('{id}' not in pair or not DOMAIN.match(pair.replace('{id}', 'x'))):
        problems.append('[cluster] pair_domain must be a hostname pattern with {id}, e.g. "{id}-t3.example.com"')
    c['pair_domain'] = pair if mode in ('cloudflare-access', 'tinyauth') else ''
    if pair and mode == 'cloudflare-access' and auth_cf['network'] == 'private' and auth_cf['https'] is not True:
        problems.append(
            '[cluster] pair_domain with network = "private" needs [auth.cloudflare] https = true (the T3 apps only '
            'connect over HTTPS): turn it on, or remove pair_domain'
        )
    if mode == 'cloudflare-access' and auth_cf['require_warp'] is True and pair:
        problems.append('[cluster] pair_domain would bypass require_warp: remove it')
    if c.get('deploy') not in ('coolify', 'compose'):
        problems.append('[cluster] deploy must be "coolify" or "compose"')
    if c.get('isolation') not in ('sysbox', 'unconfined'):
        problems.append('[cluster] isolation must be "sysbox" or "unconfined"')
    if not isinstance(c.get('wsl_autostart'), bool):
        problems.append('[cluster] wsl_autostart must be true or false')
    if not str(c.get('data', '')).startswith('/'):
        problems.append('[cluster] data must be an absolute path')
    c['data'] = str(c.get('data', '')).rstrip('/') or '/'

    total = _total_memory(limits, problems)
    default_memory = _memory(defaults['memory'], total, '[defaults] memory', problems)
    default_cpus = _cpus(defaults['cpus'], '[defaults] cpus', problems)

    agents: list[AgentCfg] = []
    seen: list[str] = []
    raw_agents = raw.get('agents', [])
    if not isinstance(raw_agents, list) or not raw_agents:
        problems.append('at least one [[agents]] entry is required')
        raw_agents = []
    for n, a in enumerate(raw_agents, 1):
        where = f'[[agents]] #{n}'
        if not isinstance(a, dict):
            problems.append(f'{where} must be a table')
            continue
        problems += [f'{where}: unknown key {k!r}' for k in a if k not in AGENT_KEYS]
        aid, owner = str(a.get('id', '')), str(a.get('owner', '')).lower()
        if not ID.match(aid) or aid in RESERVED:
            problems.append(
                f'{where}: id {aid!r} must be lowercase letters, digits and dashes (not {sorted(RESERVED)})'
            )
        if aid in seen:
            problems.append(f'{where}: id {aid!r} is used twice')
        seen.append(aid)
        if not EMAIL.match(owner):
            problems.append(f'{where} ({aid}): owner must be an email address')
        pair_host = c['pair_domain'].replace('{id}', aid) if c['pair_domain'] else ''
        color = str(a.get('color') or '')
        if color and color not in COLORS:
            problems.append(f'{where} ({aid}): color {color!r} must be one of {", ".join(COLORS)}')
        if storage['mode'] == 'per-person':
            unit = f'{c["data"]}/people/{person(owner)}'
            path = f'{unit}/{aid}'
        else:
            unit = f'{c["data"]}/agents' if storage['pool_size'] else ''
            path = f'{c["data"]}/agents/{aid}'
        agents.append(
            {
                'id': aid,
                'owner': owner,
                'memory': _memory(a.get('memory', default_memory), total, f'{where} memory', problems),
                'cpus': _cpus(a.get('cpus', default_cpus), f'{where} cpus', problems),
                'upstream': f'http://agent-{aid}',
                'hostname': str(a.get('hostname') or f'agent-{aid}'),
                'image': str(a.get('image') or ''),
                'publish': _publish(a.get('publish', {}), f'{where} publish', problems),
                'path': path,
                'storage_unit': unit,  # '' = the host's filesystem
                'subnet': '',
                'pair_host': pair_host,
                'color': color,
            }
        )
    published = [p for a in agents for p in a['publish'].values()] + ([hub['publish']] if hub['publish'] else [])
    if published:
        _port(hub['publish'] or 1, '[hub] publish', problems)
        owners = {a['owner'] for a in agents}
        if mode not in ('tailscale', 'none') or len(owners) > 1:
            problems.append(
                'published ports (agents.publish, hub.publish) bypass the gate: they are allowed only '
                'with auth.mode "tailscale" or "none" and a single owner'
            )
        if len(published) != len(set(published)):
            problems.append('a published port is used twice')
    taken = published + ([int(hub['bark_port'])] if hub['bark_port'] else [])
    host_agent = _host_agent(raw.get('host_agent', {}), c, mode, taken, problems)
    if host_agent['enabled'] and HOST_AGENT_ID in seen:
        problems.append(f'an agent is named {HOST_AGENT_ID!r}, which the hub uses for the host agent: rename it')
    slugs: dict[str, list[str]] = {}
    for o in {a['owner'] for a in agents if EMAIL.match(a['owner'])}:
        slugs.setdefault(person(o), []).append(o)
    problems += [
        f'owners {" and ".join(sorted(v))} map to the same storage name; rename one'
        for v in slugs.values()
        if len(v) > 1
    ]
    for email in storage['person_sizes']:
        if email not in {a['owner'] for a in agents}:
            problems.append(f'[storage] person_sizes: {email} owns no agent')
    if len(agents) > 254:
        problems.append('at most 254 agents (one /24 each in 10.207.0.0/16)')
    else:
        subnets = _subnets([a['id'] for a in agents], previous or {})
        for a in agents:
            a['subnet'] = SUBNET.format(n=subnets[a['id']])
    pair_hosts = [a['pair_host'] for a in agents if a['pair_host']]
    if set(pair_hosts) & set(hosts):
        problems.append('a pair host collides with domain, hub_domain or coolify_domain')
    bark_host = ''
    if hub['bark_port'] and mode == 'cloudflare-access' and auth_cf['network'] == 'private':
        zone = str(cloudflare['zone']) or c['domain'].partition('.')[2]
        bark_host = _hostname(hub['bark_hostname'] or f'bark.{zone}', '[hub] bark_hostname', problems)
        if bark_host in hosts + pair_hosts:
            problems.append('[hub] bark_hostname collides with domain, hub_domain, coolify_domain or a pair host')
    elif hub['bark_hostname']:
        problems.append('[hub] bark_hostname is a private name: it needs bark_port and network = "private"')

    companions: list[CompanionCfg] = []
    for n, comp in enumerate(raw.get('companions', []) or [], 1):
        where = f'[[companions]] #{n}'
        if not isinstance(comp, dict):
            problems.append(f'{where} must be a table')
            continue
        problems += [f'{where}: unknown key {k!r}' for k in comp if k not in COMPANION_KEYS]
        name = str(comp.get('name', ''))
        if not COMPANION_NAME.match(name) or name in RESERVED:
            problems.append(f'{where}: name {name!r} must be 2-30 lowercase letters, digits and dashes')
        if comp.get('agent') not in seen:
            problems.append(f'{where} ({name}): agent {comp.get("agent")!r} is not an agent id')
        apps: list[CompanionApp] = ['slack']  # a wrong one is a problem below, so never used
        try:
            apps = companion_apps(comp.get('apps', ['slack']))
        except ValueError as e:
            problems.append(f'{where} ({name}): {e}')
        companions.append(
            {
                'name': name,
                'display_name': str(comp.get('display_name') or name),
                'agent': comp.get('agent', ''),  # a missing agent is a problem above, so never returned
                'apps': apps,
            }
        )
    names = [x['name'] for x in companions]
    problems += [f'companion {x!r} is defined twice' for x in sorted({x for x in names if names.count(x) > 1})]
    state = state or {'companions': [], 'seeded': []}
    live = from_state(state['companions'], seen)
    have, seeded = {c['name'] for c in live}, set(state['seeded'])
    seeds = [c for c in companions if c['name'] not in seeded and c['name'] not in have]
    companions = live + seeds

    if not isinstance(backups['enabled'], bool):
        problems.append('[backups] enabled must be true or false')
    if not TIME.match(str(backups['time'])):
        problems.append('[backups] time must be HH:MM')
    if not isinstance(backups['keep_days'], int) or backups['keep_days'] < 1:
        problems.append('[backups] keep_days must be a whole number of days, at least 1')
    psi = limits['throttle_io_psi_max']
    if not isinstance(psi, int | float) or not 0 < psi <= 100:
        problems.append('[limits] throttle_io_psi_max must be a percentage')
    secrets = f'{c["data"]}/secrets'
    cloudflare['api_token_file'] = str(cloudflare['api_token_file'] or f'{secrets}/cloudflare-api.token')
    cloudflare['acme_token_file'] = str(cloudflare['acme_token_file'] or cloudflare['api_token_file'])
    coolify['token_file'] = str(coolify['token_file'] or f'{secrets}/coolify.token')
    auth_ta['google_client_id_file'] = str(auth_ta['google_client_id_file'] or f'{secrets}/tinyauth-google-id')
    auth_ta['google_client_secret_file'] = str(
        auth_ta['google_client_secret_file'] or f'{secrets}/tinyauth-google-secret'
    )
    if problems:
        raise Failed('cluster.toml has problems:\n  ' + '\n  '.join(problems))

    bark_port = int(hub['bark_port'])
    # with a private name the Bark server is on the edge network only, so the hub reaches it there
    bark_url = 'http://bark:8080' if bark_host else f'http://host.docker.internal:{bark_port}' if bark_port else ''
    scheme = 'https' if auth_cf['https'] is True else 'http'
    return {
        'name': c['name'],
        'domain': c['domain'],
        'timezone': c['timezone'],
        'data': c['data'],
        'deploy': c['deploy'],
        'isolation': c['isolation'],
        'wsl_autostart': c['wsl_autostart'],
        'auth': {
            'mode': mode,
            'ingress': auth['ingress'],
            'admins': auth['admins'],
            'allow_domains': auth['allow_domains'],
            'cloudflare': {
                'team': auth_cf['team'],
                'audience': auth_cf['audience'],
                'network': auth_cf['network'] if mode == 'cloudflare-access' else '',
                'require_warp': auth_cf['require_warp'] is True and mode == 'cloudflare-access',
                'https': auth_cf['https'] is True and mode == 'cloudflare-access' and auth_cf['network'] == 'private',
            },
            'tinyauth': {'domain': auth_ta['domain'] if mode == 'tinyauth' else ''},
            'hub_port': auth['hub_port'],
        },
        'hub_domain': c['hub_domain'],
        'publish_address': str(c['publish_address']),
        'hub': {
            'publish': hub['publish'],
            'extra_stacks': hub['extra_stacks'],
            'extra_secrets': {
                'folder': str(hub['extra_secrets']).rstrip('/'),
                'map': str(hub['extra_secrets_map']),
                'label': str(hub['extra_secrets_label']) or 'Other secrets',
            },
        },
        'bark': {
            'url': str(hub['bark_url'] or bark_url).rstrip('/'),
            'public': str(hub['bark_public'] or (f'{scheme}://{bark_host}' if bark_host else '')).rstrip('/'),
            'port': bark_port,
            'hostname': bark_host,
        },
        'coolify_domain': c['coolify_domain'],
        'pair_domain': c['pair_domain'],
        'agents': agents,
        'defaults': {'memory': default_memory, 'cpus': default_cpus},
        'storage': {
            'mode': storage['mode'],
            'pool_size': storage['pool_size'],
            'pool_image': storage['pool_image'] or f'{c["data"]}/disks/pool.img',
            'person_size': storage['person_size'],
            'host_reserve': str(storage['host_reserve']),
            'filesystem': storage['filesystem'],
        },
        'limits': {
            'total_memory': total,
            'host_reserve': limits['host_reserve'],
            'throttle': {'agent_gb': gb(default_memory), 'pool_gb': gb(total), 'io_psi_max': psi},
        },
        'android': {'enabled': bool(android['enabled']), 'system_image': android['system_image']},
        'backups': {'enabled': backups['enabled'], 'keep_days': backups['keep_days'], 'time': backups['time']},
        'companions': companions,
        'seed': [c['name'] for c in seeds],
        'companion_policy': {'self_service': policy['self_service'], 'max_per_agent': policy['max_per_agent']},
        'updates': {
            'agentlab': updates['agentlab'],
            'time': updates['time'],
            'branch': updates['branch'],
            'agent_tools_hours': updates['agent_tools_hours'],
            'wait_hours': updates['wait_hours'],
            'on_busy': updates['on_busy'],
        },
        # Below: agentctl-only keys (file paths, never secrets), left out of cluster.json.
        'cloudflare': {
            'account_id': cloudflare['account_id'],
            'zone': cloudflare['zone'],
            'api_token_file': cloudflare['api_token_file'],
            'acme_token_file': cloudflare['acme_token_file'],
            'login_method': str(auth_cf['login_method']),
            'client_session': str(auth_cf['client_session']),
            'protocol': cloudflare['protocol'],
        },
        'coolify': {'url': coolify['url'], 'token_file': coolify['token_file'], 'project': coolify['project']},
        'images': {'registry': images['registry'], 'tag': images['tag']},
        'tinyauth': {
            'domain': auth_ta['domain'],
            'google_client_id_file': auth_ta['google_client_id_file'],
            'google_client_secret_file': auth_ta['google_client_secret_file'],
            'image': auth_ta['image'],
        },
        'person_sizes': storage['person_sizes'],
        'host_agent': host_agent,
    }


def public(cfg: Cluster) -> dict[str, object]:
    """cluster.json: the resolved config minus agentctl's own settings, read by the gate, hub, edge and host. The hub
    lists the host agent like an agent of the first admin's (hub/cluster.py), so only admins see it."""
    out: dict[str, object] = {k: v for k, v in cfg.items() if k not in PRIVATE}
    ha = cfg['host_agent']
    if ha['enabled']:
        out['host_agent'] = {
            'id': HOST_AGENT_ID,
            'owner': cfg['auth']['admins'][0],
            'upstream': f'http://{HOST_AGENT_ADDRESS}',
            'publish': {'t3': ha['port']},
            'host': True,
        }
    return out


def to_json(cfg: Cluster) -> str:
    return json.dumps(public(cfg), indent=2) + '\n'


def private_network(cfg: Cluster) -> bool:
    return cfg['auth']['mode'] == 'cloudflare-access' and cfg['auth']['cloudflare']['network'] == 'private'


def private_https(cfg: Cluster) -> bool:
    return private_network(cfg) and cfg['auth']['cloudflare']['https']


def ports_only(cfg: Cluster) -> bool:
    """One-person setup reached on published ports, not through tailscale serve or the edge's ingress."""
    agents = cfg['agents']
    return bool(cfg['hub']['publish']) and bool(agents) and all('t3' in a['publish'] for a in agents)


def agent(cfg: Cluster, agent_id: str) -> AgentCfg:
    found = next((a for a in cfg['agents'] if a['id'] == agent_id), None)
    if not found:
        raise Failed(f'no agent {agent_id!r} in the config (agentctl agent list)')
    return found


def agent_ip(a: AgentCfg) -> str:
    return a['subnet'].replace('.0/24', '.2')


def gateway(subnet: str) -> str:
    return subnet.replace('.0/24', '.1')
