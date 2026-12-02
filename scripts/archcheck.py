#!/usr/bin/env python3
"""Every repo-level rule about the Python sources, in one table (RULES), checked over each part's import graph, and
the contracts between parts (lists kept in several parts, a writer and its reader, the environment).

A new rule is a row here, with its reason; nothing else checks the sources' structure. One rule has no row, as it has
no exceptions: no module uses another first-party module's private (_underscored) names; a name another module needs is
public. Stdlib only.
Usage: archcheck.py                 check every rule (scripts/check.sh lint)
       archcheck.py copies [--fix]  only the copies; --fix copies each source over its copy (FIX=1 scripts/check.sh)
       archcheck.py scripts         the Python scripts without .py (found by their shebang), for ruff"""

import ast
import fnmatch
import json
import os
import re
import shutil
import sys
import tomllib
from collections.abc import Callable
from pathlib import Path
from typing import Any, NamedTuple

REPO = Path(__file__).resolve().parent.parent

# Each part's import roots: a module's name is its path from the deepest root holding it. The image's accounts and
# throttle scripts run from their own folder, so it is a root of its own.
PARTS = {
    'cli': ('cli',),
    'host': ('host',),
    'gate': ('gate',),
    'companion': ('companion',),
    'hub': ('hub',),
    'image': ('image', 'image/accounts', 'image/throttle'),
}
SKIP = {
    'tests',
    'tests_apps',
    'tests_telegram',
    'tests_whatsapp',
    'web',
    'node_modules',
    '__pycache__',
    '.ruff_cache',
    '.mypy_cache',
}


class Copy(NamedTuple):
    """`copy` is byte for byte `source`: each image builds from its own folder, so code two of them run is copied.
    Both have the same ruff target (per-file-target-version on the copy), so a fix never rewrites one alone."""

    source: str
    copy: str
    why: str


class Cycle(NamedTuple):
    """An import cycle (strongly connected modules) that exists today; any other cycle fails, and so does this row
    once the cycle is gone."""

    part: str
    modules: frozenset[str]
    why: str


class Late(NamedTuple):
    """`src` imports `dst` inside a function; any other first-party import in a function fails, and so does this row
    once the import is gone."""

    part: str
    src: str
    dst: str
    why: str


class Forbid(NamedTuple):
    """Modules matching `src` import no first-party module matching `dst` (fnmatch patterns on module names)."""

    part: str
    src: tuple[str, ...]
    dst: tuple[str, ...]
    why: str


class Only(NamedTuple):
    """Modules matching `src` import no first-party module but those matching `allowed`."""

    part: str
    src: tuple[str, ...]
    allowed: tuple[str, ...]
    why: str


class OnlyFrom(NamedTuple):
    """No first-party module imports `dst` but those matching `src`."""

    part: str
    dst: str
    src: tuple[str, ...]
    why: str


class StdlibOnly(NamedTuple):
    """Modules matching `src` import the standard library and their own part, nothing installed."""

    part: str
    src: tuple[str, ...]
    why: str


class OnlyIn(NamedTuple):
    """Source text matching `pattern` appears only in `files` (repo paths), among the sources whose path starts with
    `within` (every part's, by default)."""

    pattern: str
    files: tuple[str, ...]
    why: str
    within: str = ''


class Same(NamedTuple):
    """Each side (a label and how to read it from the repo) names the same set: a list kept in several parts."""

    what: str
    sides: tuple[tuple[str, Callable[[Path], set[str]]], ...]
    why: str


class Contract(NamedTuple):
    """A writer and its reader in different parts agree: `check(repo)` lists where they don't."""

    what: str
    check: Callable[[Path], list[str]]
    why: str


Rule = Copy | Cycle | Late | Forbid | Only | OnlyFrom | StdlibOnly | OnlyIn | Same | Contract

T3SCHEMA = ('image/t3schema.py', 'companion/t3schema.py', 'hub/notify/t3schema.py')
LIMITS = ('companion/bot/limits.py', 'image/limits.py', 'hub/notify/limits.py')
SETTINGS_RULE = ('companion/settings_rule.py', 'hub/store/settings_rule.py', 'host/watch/settings_rule.py')
COMPANION_CONFIG = 'companion/bot/config.py'
SECRETS_MAP = 'hub/secrets-map.json'
COMPANION_KEY = 'companions/{companion}/'


# --- reading the parts' contracts (Same and Contract rows) ---------------------------------------------------------


def assigned(repo: Path, path: str, name: str) -> ast.expr:
    """The value a module-level assignment (annotated or not) gives `name` in the Python file at `path`."""
    for node in ast.parse((repo / path).read_bytes()).body:
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, ast.AnnAssign):
            targets, value = [node.target], node.value
        else:
            continue
        if value is not None and any(isinstance(t, ast.Name) and t.id == name for t in targets):
            return value
    raise LookupError(f'{path}: no module-level {name} =')


def strings(node: ast.expr) -> list[str]:
    """The string constants of a literal, in order: a dict's keys, else every one in it (Literal[...], tuples)."""
    found = node.keys if isinstance(node, ast.Dict) else list(ast.walk(node))
    return [n.value for n in found if isinstance(n, ast.Constant) and isinstance(n.value, str)]


def companion_secrets(repo: Path) -> dict[str, dict[str, Any]]:
    """{file: entry} of secrets-map.json's companion secrets, in its order."""
    described = json.loads((repo / SECRETS_MAP).read_text(encoding='utf-8'))
    return {k[len(COMPANION_KEY) :]: v for k, v in described.items() if k.startswith(COMPANION_KEY)}


def map_apps(repo: Path) -> set[str]:
    return {a for e in companion_secrets(repo).values() for a in e.get('companion_apps', ())}


def map_groups(repo: Path) -> set[str]:
    return {e['group'] for e in companion_secrets(repo).values() if e.get('companion_apps')}


def required_by_app(repo: Path) -> list[str]:
    """run.py's REQUIRED_BY_APP against the map's required entries, app by app in the map's order."""
    run = assigned(repo, 'companion/base/run.py', 'REQUIRED_BY_APP')
    assert isinstance(run, ast.Dict)
    have = {
        str(ast.literal_eval(k)): tuple(ast.literal_eval(v)) for k, v in zip(run.keys, run.values, strict=True) if k
    }
    secrets = companion_secrets(repo)
    want = {
        app: tuple(f for f, e in secrets.items() if e.get('required') and app in e.get('companion_apps', ()))
        for app in map_apps(repo)
    }
    return [] if have == want else [f'companion/base/run.py REQUIRED_BY_APP is {have}, {SECRETS_MAP} says {want}']


def companion_secret_literals(repo: Path) -> list[str]:
    """Every secret file the companion opens by name is a companion secret of the map."""
    known = set(companion_secrets(repo))
    found = re.compile(r"['\"]([\w.-]+\.(?:txt|pem|env))['\"]|secret\(\s*['\"]([^'\"]+)['\"]")
    problems = []
    for path in sorted((repo / 'companion').rglob('*.py')):
        rel = path.relative_to(repo).as_posix()
        if SKIP & set(path.relative_to(repo).parts):
            continue
        for m in found.finditer(path.read_text(encoding='utf-8')):
            name = m.group(1) or m.group(2)
            if name not in known and name != 'requirements.txt':
                problems.append(f'{rel}: {name!r} is no companion secret of {SECRETS_MAP}')
    return problems


def body_keys(tree: ast.AST, body: str) -> set[str]:
    """The keys read from the dict named `body`: body['k'], body.get('k')."""
    keys = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Subscript) and isinstance(n.value, ast.Name) and n.value.id == body:
            keys |= {n.slice.value} if isinstance(n.slice, ast.Constant) else set()
        if (
            isinstance(n, ast.Call)
            and isinstance(n.func, ast.Attribute)
            and n.func.attr == 'get'
            and isinstance(n.func.value, ast.Name)
            and n.func.value.id == body
            and n.args
            and isinstance(n.args[0], ast.Constant)
        ):
            keys.add(n.args[0].value)
    return keys


def functions(tree: ast.Module) -> dict[str, ast.FunctionDef]:
    return {f.name: f for f in tree.body if isinstance(f, ast.FunctionDef)}


def is_path(test: ast.expr, name: str) -> str | None:
    """The string `test` compares `name` with (`name == 'x'`), else None."""
    if (
        isinstance(test, ast.Compare)
        and isinstance(test.left, ast.Name)
        and test.left.id == name
        and isinstance(test.ops[0], ast.Eq)
        and isinstance(test.comparators[0], ast.Constant)
    ):
        return str(test.comparators[0].value)
    return None


def reads_with_helpers(nodes: list[ast.stmt], funcs: dict[str, ast.FunctionDef], body: str) -> set[str]:
    """The body keys these statements read, also through a module function they hand `body` to."""
    keys: set[str] = set()
    for stmt in nodes:
        keys |= body_keys(stmt, body)
        for call in ast.walk(stmt):
            helper = call.func.id if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) else ''
            if helper in funcs and any(isinstance(a, ast.Name) and a.id == body for a in call.args):
                keys |= body_keys(funcs[helper], body)
    return keys


def bridge_api(repo: Path) -> list[str]:
    """Each bridge('/api/t3/...', {...}) the companion makes is a route of the agent's bridge, with the keys it reads."""
    tree = ast.parse((repo / 'image/accounts/bridge.py').read_bytes())
    routes = set(strings(assigned(repo, 'image/accounts/bridge.py', 'ROUTES')))
    funcs = functions(tree)
    reads: dict[str, set[str]] = {}
    rest = funcs['handle'].body  # each `if path == ...:` answers one route; what follows them answers the last
    for stmt in funcs['handle'].body:
        route = is_path(stmt.test, 'path') if isinstance(stmt, ast.If) else None
        if route:
            reads[route] = reads_with_helpers(stmt.body, funcs, 'body')
            rest = rest[rest.index(stmt) + 1 :]
    reads |= {r: reads_with_helpers(rest, funcs, 'body') for r in routes - set(reads)}
    problems = []
    for call in ast.walk(ast.parse((repo / 'companion/bot/t3.py').read_bytes())):
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == 'bridge'):
            continue
        if not (len(call.args) == 2 and isinstance(call.args[0], ast.Constant) and isinstance(call.args[1], ast.Dict)):
            continue
        path, sent = call.args[0].value, set(strings(call.args[1]))
        if path not in routes:
            problems.append(f'companion/bot/t3.py calls {path}, not in image/accounts/bridge.py ROUTES')
        elif sent != reads[path]:
            problems.append(
                f'companion/bot/t3.py sends {sorted(sent)} to {path}; the bridge reads {sorted(reads[path])}'
            )
    return problems


def agent_requests(repo: Path) -> list[str]:
    """Each request the agent's `companion` command writes is an action of the host's watcher, with the payload keys
    its handler reads."""
    host = 'host/watch/agent_requests.py'
    tree = ast.parse((repo / host).read_bytes())
    actions = set(strings(assigned(repo, host, 'Action')))
    funcs = functions(tree)
    table = assigned(repo, host, 'HANDLERS')
    assert isinstance(table, ast.Dict)
    handler = {
        str(k.value): v.id
        for k, v in zip(table.keys, table.values, strict=True)
        if isinstance(k, ast.Constant) and isinstance(v, ast.Name)
    }
    for stmt in ast.walk(funcs['decide']):  # `if action == 'secret': return _secret(...)`
        action = is_path(stmt.test, 'action') if isinstance(stmt, ast.If) else None
        call = stmt.body[0].value if action and isinstance(stmt.body[0], ast.Return) else None
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Name):
            handler[action] = call.func.id
    script = ast.parse((repo / 'image/companion').read_bytes())
    problems = []
    plain = set(strings(assigned(repo, 'image/companion', 'ACTIONS')))
    problems += [f'image/companion ACTIONS has {a!r}, no action of {host}' for a in sorted(plain - actions)]
    for call in ast.walk(script):
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == 'request'):
            continue
        if not isinstance(call.args[0], ast.Constant):
            continue  # cmd_action's request(action, name): ACTIONS, checked above
        action = str(call.args[0].value)
        if action not in actions:
            problems.append(f'image/companion requests {action!r}, no action of {host}')
            continue
        payload = call.args[2] if len(call.args) > 2 else None
        if isinstance(payload, ast.Dict):
            reads = body_keys(funcs[handler[action]], 'payload')
            if set(strings(payload)) != reads:
                problems.append(
                    f'image/companion sends {sorted(strings(payload))} with {action}; {host} reads {sorted(reads)}'
                )
    return problems


def gate_files(repo: Path) -> list[str]:
    """The gate reads its sign-in files by the names agentctl writes them under."""
    gate = ast.literal_eval(assigned(repo, 'gate/gate/oidc.py', 'FILES'))
    cli = ast.literal_eval(assigned(repo, 'cli/agentlab/cloudflare.py', 'GATE_FILES'))
    return [] if gate == cli else [f'gate/gate/oidc.py FILES {gate} != cli/agentlab/cloudflare.py GATE_FILES {cli}']


def bridge_key_check(repo: Path) -> list[str]:
    """The agent's bridge compares the companion's key with hmac.compare_digest, never with == or !=."""
    path = 'image/accounts/bridge.py'
    check = functions(ast.parse((repo / path).read_bytes()))['authorized']
    calls = {
        f'{n.func.value.id}.{n.func.attr}'
        for n in ast.walk(check)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Name)
    }
    plain = [
        n
        for n in ast.walk(check)
        if isinstance(n, ast.Compare) and any(isinstance(o, ast.Eq | ast.NotEq) for o in n.ops)
    ]
    problems = [] if 'hmac.compare_digest' in calls else [f'{path} authorized() does not use hmac.compare_digest']
    return problems + [f'{path}:{n.lineno} authorized() compares with == or !=' for n in plain]


def companion_name_rule(repo: Path) -> list[str]:
    """The agent's companion command takes the names the host takes (it has no copy of names.py)."""

    def pattern(path: str, name: str) -> str:
        value = assigned(repo, path, name)
        return (
            str(value.args[0].value) if isinstance(value, ast.Call) and isinstance(value.args[0], ast.Constant) else ''
        )

    image, rule = pattern('image/companion', 'NAME_RE'), pattern('cli/agentlab/names.py', 'COMPANION_NAME')
    return (
        [] if image == rule else [f'image/companion NAME_RE {image!r} != cli/agentlab/names.py COMPANION_NAME {rule!r}']
    )


def chat_ids_ts(repo: Path) -> set[str]:
    text = (repo / 'hub/web/src/api/types.ts').read_text(encoding='utf-8')
    m = re.search(r'^export type ChatAppId = ([^;]+);', text, re.M)
    return set(re.findall(r"'([^']+)'", m.group(1))) if m else set()


def chat_transports(repo: Path) -> set[str]:
    """The apps chat.py imports a transport for."""
    return set(re.findall(r"_app == '(\w+)'", (repo / 'companion/bot/chat.py').read_text(encoding='utf-8')))


WHATSAPP = 'companion/bot/whatsapp.py'
# the only edits: its own messages in the self chat, a file's caption there, and a person's status message (its
# neutral words, or the answer it becomes)
EDITORS = ('update', 'update_caption', '_set_status', '_into_status')


def whatsapp_sends(repo: Path) -> list[str]:
    """In the WhatsApp transport, _send is the one function that calls GOWA's send and change routes, and it asks
    _may_send first: every other _call names a read route of ENDPOINTS, _send's route is its parameter, and only
    _call and _static (a GET of GOWA's files) make requests (_http); only EDITORS send the edit route."""
    tree = ast.parse((repo / WHATSAPP).read_bytes())
    endpoints = {r for _m, r in ast.literal_eval(assigned(repo, WHATSAPP, 'ENDPOINTS').args[0])}
    reads = {r for r in endpoints if not r.startswith(('/send/', '/message/')) or r.endswith('/download')}
    problems = []
    for fn in [f for f in ast.walk(tree) if isinstance(f, ast.FunctionDef)]:
        calls = [n for n in ast.walk(fn) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)]
        if fn.name == '_send' and '_may_send' not in {c.func.id for c in calls}:
            problems.append(f'{WHATSAPP}: _send must ask _may_send before it sends')
        for call in calls:
            first = call.args[0] if call.args else None
            route = call.args[1] if len(call.args) > 1 else None
            if call.func.id == '_http' and not (
                fn.name == '_call'
                or (fn.name == '_static' and isinstance(first, ast.Constant) and first.value == 'GET')
            ):
                problems.append(
                    f'{WHATSAPP}:{call.lineno} {fn.name} requests GOWA itself: only _call (and _static) may'
                )
            edits = isinstance(first, ast.Constant) and first.value == '/message/{id}/update'
            if call.func.id == '_send' and edits and fn.name not in EDITORS:
                problems.append(f'{WHATSAPP}:{call.lineno} {fn.name} edits a message: only {", ".join(EDITORS)} may')
            if call.func.id != '_call':
                continue
            if fn.name == '_send':
                if not (isinstance(route, ast.Name) and route.id == 'route'):
                    problems.append(f'{WHATSAPP}:{call.lineno} _send calls _call with a route of its own')
            elif not (isinstance(route, ast.Constant) and route.value in reads):
                problems.append(f'{WHATSAPP}:{call.lineno} {fn.name} calls _call for a send: only _send may')
    return problems


def literal_of(path: str, name: str) -> Callable[[Path], set[str]]:
    return lambda repo: set(strings(assigned(repo, path, name)))


# Every environment variable the Python sources read, with the repo files that set it. () = nobody in the repo: the
# OS or the person sets it, or it overrides a default (a mount point) for a test or a manual run.
ENV: dict[str, tuple[str, ...]] = {
    'AGENTLAB_CONFIG': ('cli/agentlab/install.py', 'host/systemd/agentlab-watch.service'),
    'AGENTLAB_CLUSTER': ('host/systemd/agentlab-watch.service', 'host/watch/storage.py'),
    'AGENTLAB_UPDATE_FROM': ('cli/agentlab/update.py',),  # set for the re-executed agentctl
    'AGENT_ID': ('cli/agentlab/render.py',),
    'AGENT_OWNER': ('cli/agentlab/render.py',),
    'AGENTLAB_DOMAIN': ('cli/agentlab/render.py',),
    'AGENTLAB_HUB_DOMAIN': ('cli/agentlab/render.py',),
    'AGENTLAB_PAIR_HOST': ('cli/agentlab/render.py',),
    'AGENTLAB_AUTH_MODE': ('cli/agentlab/render.py',),
    'AGENTLAB_PUBLISHED': ('cli/agentlab/render.py',),
    'AGENTLAB_PUBLISHED_HUB': ('cli/agentlab/render.py',),
    'AGENTLAB_UPDATE_HOURS': ('cli/agentlab/render.py',),
    'AGENTLAB_UPDATE_WAIT_HOURS': ('cli/agentlab/render.py',),
    'AGENTLAB_ON_BUSY': ('cli/agentlab/render.py',),
    # the host agent runs the image's Accounts app on the host, with its own folders and ports
    'AGENT_WORKSPACE': ('cli/agentlab/hostagent.py',),
    'AGENT_SUPERVISOR_CONF': ('cli/agentlab/hostagent.py',),
    'AGENT_T3_URL': ('cli/agentlab/hostagent.py',),
    'ACCOUNTS_BIND': ('cli/agentlab/hostagent.py',),
    'AGENT_REAL_GIT': (),  # the git agent-git-worktree runs, for its tests
    'COMPANION_NAME': ('cli/agentlab/render.py',),
    'COMPANION_ID': ('cli/agentlab/render.py',),
    'COMPANION_AGENT': ('cli/agentlab/render.py',),
    'COMPANION_APPS': ('cli/agentlab/render.py',),
    'COMPANION_NEEDS_SETUP': ('companion/base/run.py',),  # the apps it left out of its child's COMPANION_APPS
    'GATE_SECRETS': ('cli/agentlab/render.py',),
    'GATE_ALLOW_NONE': ('cli/agentlab/render.py',),
    'HUB_CONFIG': ('cli/agentlab/render.py',),
    'HUB_ALLOW_NONE': ('cli/agentlab/render.py',),
    'HUB_PUBLISHED_OWNER': ('cli/agentlab/render.py',),
    'HUB_EXTRA_SECRETS': ('cli/agentlab/render.py',),
    'HUB_EXTRA_SECRETS_MAP': ('cli/agentlab/render.py',),
    'HUB_EXTRA_SECRETS_LABEL': ('cli/agentlab/render.py',),
    'BARK_URL': ('cli/agentlab/render.py',),
    'BARK_PUBLIC': ('cli/agentlab/render.py',),
    # the throwaway hub (hub/test.sh) points these at its example data; in the image they are its mount points
    'HUB_PORT': ('hub/test.sh',),
    'HUB_AGENT_URL': ('hub/test.sh',),
    'AGENTS_DIR': ('hub/test.sh',),
    'NOTIFY_DATA': ('hub/test.sh',),
    'NOTIFY_T3': ('hub/test.sh',),
    'COMPANIONS_DIR': ('hub/test.sh',),
    'SECRETS_DIR': ('hub/test.sh',),
    'RENDERED_DIR': ('hub/test.sh',),
    'WATCH_DIR': ('hub/test.sh',),
    'HUB_GATE_KEY': (),
    'GATE_CONFIG': (),
    'GATE_PORT': (),
    'COMPANION_SECRETS': (),
    'COMPANION_DATA': (),
    'COMPANION_FILES': (),
    'COMPANION_T3': (),
    'COMPANION_BRIDGE': (),
    'CODEX_HOME': (),  # Codex's own
    'T3CODE_THREAD_ID': (),  # T3 sets it for each chat's tools: docket-mcp hands it to Docket's server
    'DRY': (),  # the janitor's and agent-worktree-remove's dry run, by hand
    'BROWSER_MCP_IDLE_MINUTES': (),  # the agent's optional idle timeouts (image/README.md)
    'DOCKER_IDLE_MINUTES': (),
    'JANITOR_IDLE_MINUTES': (),
    'SUDO_USER': (),
    'EDITOR': (),
    'VISUAL': (),
    'WSL_DISTRO_NAME': (),
}
ENV_READ = re.compile(r"\b(?:environ(?:\.get\(|\[)|getenv\()\s*['\"]([A-Z][A-Z0-9_]*)['\"]")
# removed: nothing set or read them any more (HUB_ACCESS_CERTS_URL: the gate alone checks Access tokens)
DEAD_ENV = ('AGENTLAB_COMPANIONS', 'AGENTLAB_MODE', 'HUB_PUSHES', 'HUB_ACCESS_CERTS_URL')
TEXT_SUFFIXES = ('.py', '.sh', '.md', '.toml', '.json', '.service', '.ts', '.tsx', '.yml', '.conf', '')


def env_inventory(repo: Path) -> list[str]:
    """Each variable read is in ENV, its setters set it, and each ENV row is still read."""
    read: dict[str, str] = {}
    for part in PARTS:
        for m in modules(repo, part):
            for name in ENV_READ.findall(m.path.read_text(encoding='utf-8')):
                read.setdefault(name, m.path.relative_to(repo).as_posix())
    problems = []
    for name, where in sorted(read.items()):
        if name not in ENV:
            problems.append(f'{where} reads {name}: add it to ENV in scripts/archcheck.py with who sets it')
    problems += [f'ENV lists {name}, which nothing reads: remove its row' for name in sorted(set(ENV) - set(read))]
    for name, setters in ENV.items():
        for path in setters:
            if name not in (repo / path).read_text(encoding='utf-8'):
                problems.append(f'ENV: {path} does not set {name}')
    return problems


def dead_env(repo: Path) -> list[str]:
    """The removed variables appear nowhere: code, scripts, tests or docs."""
    problems = []
    for folder, dirs, files in os.walk(repo):
        dirs[:] = sorted(d for d in dirs if d not in {'.git', 'node_modules', 'dist', '__pycache__'})
        for name in sorted(files):
            path = Path(folder, name)
            rel = path.relative_to(repo).as_posix()
            if rel in ('scripts/archcheck.py', 'scripts/test_archcheck.py') or path.suffix not in TEXT_SUFFIXES:
                continue
            text = path.read_text(encoding='utf-8', errors='replace')
            problems += [f'{rel}: {dead} was removed' for dead in DEAD_ENV if dead in text]
    return problems


RULES: tuple[Rule, ...] = (
    Copy('image/t3schema.py', 'companion/t3schema.py', "the companion reads the agent's T3 database"),
    Copy('image/t3schema.py', 'hub/notify/t3schema.py', "the hub's notifier reads the agents' T3 databases"),
    Copy('companion/tables.py', 'hub/store/companion_tables.py', "the hub reads the companions' databases"),
    Copy('companion/settings_rule.py', 'hub/store/settings_rule.py', 'the hub writes the settings the companion reads'),
    Copy('companion/settings_rule.py', 'host/watch/settings_rule.py', "the host writes an agent's settings request"),
    Copy('companion/policy.py', 'hub/policy.py', "the hub's dry run decides where a notice goes as the bot does"),
    Copy('companion/bot/limits.py', 'image/limits.py', 'the agent reads the usage limits the companion reads'),
    Copy('companion/bot/limits.py', 'hub/notify/limits.py', 'the hub reads the usage limits the companion reads'),
    Copy('host/fsm.py', 'cli/agentlab/fsm.py', 'the same Machine; the host programs and agentctl ship apart'),
    Copy('cli/agentlab/names.py', 'host/names.py', "the host checks the names agents' requests carry"),
    Copy('cli/agentlab/names.py', 'hub/names.py', 'the hub checks the names its forms take'),
    Copy(SECRETS_MAP, 'image/secrets-map.json', "the agent's companion command says which secrets a companion has"),
    Copy('gate/gate/proof.py', 'hub/proof.py', 'the hub checks the X-Agentlab-Proof the gate signs'),
    # No Cycle rows: every part's imports are acyclic, and a new cycle fails.
    Late('companion', 'bot.mirror', 'bot.slack_mirror', 'Slack only: it imports the Slack transport'),
    Only(
        'companion',
        ('bot.chat', 'bot.slack', 'bot.telegram', 'bot.whatsapp'),
        (
            'bot.chat',
            'bot.slack',
            'bot.telegram',
            'bot.telegram_format',
            'bot.whatsapp',
            'bot.whatsapp_format',
            'bot.config',
            'bot.jobs',
            'bot.shapes',
            'bot.text',
            'bot.when',
            'tables',  # the contract: a Channel is what the heartbeat lists
        ),
        'the chat apps carry messages for the services above them and know none of them',
    ),
    Only(
        'companion',
        ('bot.jobs',),
        ('bot.config',),
        'the one background guard sits below everything, the transports included (they run handlers under it)',
    ),
    Forbid(
        'companion',
        ('bot.tasks',),
        ('bot.errands', 'bot.requests', 'bot.inbox', 'bot.routing', 'bot.asks', 'bot.decisions', 'bot.publish'),
        'a task runs a turn; what starts tasks or hangs on their end (errands: tasks.on_turn_end) sits above it',
    ),
    OnlyFrom(
        'companion',
        'bot.publish',
        ('bot.asks', 'bot.main'),
        'publish reads every service for the hub, so only the start-up and the hub asks it serves import it',
    ),
    Forbid('hub', ('actions',), ('screens',), "the page's actions don't read its screens: rules live below both"),
    Forbid('cli', ('agentlab.gateway',), ('agentlab.cloudflare',), 'gateway plans the rules; cloudflare writes them'),
    Forbid('cli', ('agentlab.disks',), ('agentlab.convert',), 'apply starts the conversions disks.ensure names'),
    Forbid(
        'companion',
        ('tables', 'settings_rule', 'policy', 't3schema', 'companion', 'reviewer', 'reviewer.*'),
        ('bot', 'bot.*'),
        'the contract, the settings rule, the notice policy, the T3 reader, the template tool and the reviewer stand'
        ' without the bot',
    ),
    OnlyFrom(
        'companion',
        'policy',
        ('bot.notices', 'bot.tasks'),
        'one place asks the policy where a notice goes (notices); tasks names the kind of its turn-end notice',
    ),
    Forbid('companion', ('base.run',), ('*',), 'the launcher is baked into the image alone'),
    Forbid(
        'hub',
        ('store', 'store.*'),
        ('routes', 'screens', 'actions'),
        'storage knows nothing of the web layer above it',
    ),
    Only(
        'cli',
        ('agentlab.config',),
        ('agentlab.util', 'agentlab.names'),
        'the cluster config is read before anything else',
    ),
    StdlibOnly('cli', ('agentlab', 'agentlab.*', 'agentctl'), 'agentctl runs on the bare host python3'),
    StdlibOnly('host', ('*',), 'the host programs run on the bare host python3'),
    StdlibOnly('companion', ('base.run',), "the launcher runs before the companion's packages are installed"),
    StdlibOnly('companion', ('policy',), 'the notice policy is pure: no IO, so the hub runs the same decision'),
    OnlyIn(
        r"\.lstrip\(['\"]-['\"]\)\.isdigit\(\)",
        ('companion/bot/chat.py',),
        "which app a chat id belongs to: chat.app_of; the hub reads a channel's app from the heartbeat",
    ),
    OnlyIn(
        r"[=!]=\s*['\"](slack|telegram|whatsapp)['\"]|['\"](slack|telegram|whatsapp)['\"]\s*([=!]=|in\b|not in\b)",
        (
            'companion/bot/chat.py',
            'companion/bot/slack.py',
            'companion/bot/telegram.py',
            WHATSAPP,
            COMPANION_CONFIG,
        ),
        'what an app does differently is a transport capability asked through chat (public_bot, topics, history...)',
        within='companion/',
    ),
    OnlyIn(
        r"['\"](owner|bot-token|app-token|user-token|telegram-owner|telegram-bot-token|github-app-id)\.txt['\"]"
        r"|['\"]github-app-key\.pem['\"]|['\"]whatsapp-gowa\.env['\"]",
        (COMPANION_CONFIG, 'companion/bot/slack.py', 'companion/bot/reviews.py', 'companion/base/run.py'),
        f"which secret files a companion has is {SECRETS_MAP}'s: agentctl, the watcher, the hub and the agent read it",
    ),
    Same(
        'chat app ids',
        (
            (f'{SECRETS_MAP} companion_apps', map_apps),
            (f'{SECRETS_MAP} chat app groups', map_groups),
            ('cli/agentlab/config.py COMPANION_APPS', literal_of('cli/agentlab/config.py', 'COMPANION_APPS')),
            ('companion/base/run.py REQUIRED_BY_APP', literal_of('companion/base/run.py', 'REQUIRED_BY_APP')),
            ('companion/bot/chat.py AppId', literal_of('companion/bot/chat.py', 'AppId')),
            ('companion/bot/chat.py transports', chat_transports),
            ('hub/store/companions.py APPS', literal_of('hub/store/companions.py', 'APPS')),
            ('hub/store/companions.py DMS', literal_of('hub/store/companions.py', 'DMS')),
            ('hub/cluster.py CHAT_APPS', literal_of('hub/cluster.py', 'CHAT_APPS')),
            ('image/companion APPS', literal_of('image/companion', 'APPS')),
            ('hub/web/src/api/types.ts ChatAppId', chat_ids_ts),
        ),
        'COMPANION_APPS carries these ids from cluster.toml to the bot, the hub and the agent',
    ),
    Contract('companion names', companion_name_rule, 'a name the agent may type is one the host answers'),
    Contract('required secrets', required_by_app, 'the launcher waits for the files the map says the bot needs'),
    Contract(
        'WhatsApp sends',
        whatsapp_sends,
        "on WhatsApp the companion is the owner's own account: one function decides where it may write (_may_send),"
        ' and nothing reaches the send routes but through it',
    ),
    Contract('companion secret files', companion_secret_literals, 'the bot reads only secret files the map describes'),
    Contract('agent bridge API', bridge_api, "the companion calls the agent's Accounts bridge with what it reads"),
    Contract('agent requests', agent_requests, 'the companion command writes the requests the host watcher answers'),
    Contract('gate sign-in files', gate_files, 'agentctl writes the files the gate signs people in with'),
    # Identity: the gate checks every sign-in; behind it, one proof (proof.py and its copy) is all anyone checks.
    OnlyIn(
        r'\bhmac\.new\(',
        (
            'gate/gate/proof.py',
            'hub/proof.py',
            WHATSAPP,  # GOWA's webhook signature, checked where the webhook arrives (whatsapp.signed)
        ),
        'keys and MACs are derived in proof.py alone (the gate signs, the hub checks; cookie keys use proof.derive)',
    ),
    OnlyIn(
        r'\burllib\b',
        (),
        "the hub verifies no sign-in itself (no Access keys to fetch): it checks the gate's proof",
        within='hub/access.py',
    ),
    Contract('agent bridge key', bridge_key_check, "a plain comparison leaks the companion's key through timing"),
    Contract('environment', env_inventory, 'every variable read is set somewhere, or known to come from outside'),
    Contract('removed variables', dead_env, 'the removed variables (DEAD_ENV) have no reader or writer'),
    # One atomic writer per part: a file written in place can be read half-written, and a secret's tmp made before
    # its chmod is readable for a moment. The parts' helpers first, then the reasoned exceptions.
    OnlyIn(
        r'json\.dump\(',
        (
            'host/watch/store.py',
            'hub/store/files.py',
            'companion/base/run.py',  # the launcher is baked into the image alone: it imports nothing of ours
            'image/throttle/run.py',  # the throttle shim runs from its own folder, without the accounts helpers
            'image/agent-updater',  # the image's standalone scripts (installed in /usr/local/bin) import nothing
            'image/browser-mcp-lazy',  # of the accounts helpers
            'image/companion',
        ),
        "JSON files are written through their part's helper (atomic; cli and the companion use json.dumps in theirs)",
    ),
    OnlyIn(
        r'os\.replace\(',
        (
            'cli/agentlab/util.py',
            'host/watch/store.py',
            'hub/store/files.py',
            'companion/companion.py',
            'image/accounts/util.py',
            'host/safe.py',  # root's dir-fd writes inside agent folders, never following a link
            'host/janitor/dedupe.py',  # swaps a duplicate for a hard link
            'host/watch/secrets.py',  # installs a secret copy for the agent, owned and 0600 before the rename
            'cli/agentlab/backup.py',  # moves a finished SQLite backup copy into place
            'cli/agentlab/convert.py',  # moves a converted disk image into place
            'companion/bot/outbox.py',  # renames a taken hand-over aside, so it is taken once
            'companion/base/run.py',  # baked into the image alone
            'image/throttle/run.py',  # runs from its own folder
            'image/browser-mcp-lazy',  # standalone scripts
            'image/companion',
        ),
        "files are replaced through their part's atomic writer",
    ),
    # T3's database is read through t3schema.py's named reads: what its rows mean lives in one file (and its copies).
    OnlyIn(
        r'completed_at\.is_\(None\)',
        T3SCHEMA,
        "whether a run is open, in progress or active: t3schema's is_open, in_progress, is_active",
    ),
    OnlyIn(
        r'creationSource|relationshipToParent',
        T3SCHEMA,
        "which chat is a worker or a subagent: t3schema's is_worker, is_subagent",
    ),
    OnlyIn(
        r'fromisoformat',
        (
            *T3SCHEMA,
            *LIMITS,  # copied into three images that import it differently: it cannot import t3schema
            'hub/shapes.py',  # epoch: a number or an ISO time from the hub's own files, 0 when unreadable
            'companion/bot/polls.py',  # a poll's closing time, local and without Z
            'companion/bot/posts.py',
            'companion/reviewer/github.py',  # GitHub's token expiry
            'cli/agentlab/backup.py',  # a backup folder's date
            'cli/agentlab/deploy.py',  # Docker's nanosecond times
            WHATSAPP,  # GOWA's RFC 3339 times
        ),
        "T3's times are read with t3schema.epoch and written with t3schema.stamp",
    ),
    OnlyIn(
        r'\b(PERSON_ID|GITHUB_LOGIN)\b',
        SETTINGS_RULE,
        "what a person's id or a GitHub login may be: settings_rule.normalise, for the bot, the hub and the host alike",
    ),
    OnlyIn(
        r'write_in_place',
        ('hub/store/files.py', 'hub/store/secrets.py'),
        'only a bind-mounted secret is overwritten in place (same inode, owner and mode); everything else is atomic',
    ),
    # The companion's owner: who they are, what they may press, and the settings about them, each read in one place.
    OnlyIn(r'def is_owner\b', (COMPANION_CONFIG,), 'who the owner is: config.is_owner, whichever app they write from'),
    OnlyIn(
        r'\bOWNERS\b',
        (COMPANION_CONFIG, 'companion/bot/chat.py'),
        "the owner's id in an app: config.owner_in(app), or chat.owner(where) for a conversation",
    ),
    OnlyIn(
        r"setting\(['\"]access['\"]\)",
        (COMPANION_CONFIG,),
        'the people given access: config.access_list() (config.has_access asks about one person)',
    ),
    OnlyIn(
        r"\bmode\(\)[^\n]*['\"]owner['\"]",
        (COMPANION_CONFIG,),
        "dry run is config.dry_run(); 'owner' is only how settings.json stores it",
    ),
    OnlyIn(
        r"is_owner\(a\[['\"]user['\"]\]\)",
        ('companion/bot/buttons.py',),
        'an owner button is registered through buttons.owner_only (or owner_action), the one gate on who pressed it',
    ),
    OnlyIn(
        r'config\.db',
        (
            'hub/store/companion_config.py',  # its one writer
            'companion/companion.py',  # its one reader, Companion.config
            'companion/tables.py',  # the contract, and its hub copy
            'hub/store/companion_tables.py',
        ),
        "what the owner sets on the hub has one writer and one reader; companion.db stays the bot's alone",
    ),
    OnlyIn(
        r'\bdm_owner\(',
        (
            'companion/bot/chat.py',  # the interface, and each transport's own
            'companion/bot/slack.py',
            'companion/bot/telegram.py',
            WHATSAPP,
            'companion/bot/notices.py',  # where an owner notice goes: the policy's answer
            'companion/bot/cases.py',  # a case's threads live in its conversation's app
            'companion/bot/polls.py',  # a poll's replies go about that conversation, in its app
            'companion/bot/requests.py',  # Slack-only owner-token features about the owner's own Slack conversations
            'companion/bot/errands.py',
        ),
        'where a message to the owner goes is notices.place (the policy); no other module picks the DM itself',
        within='companion/bot/',
    ),
    OnlyIn(
        r'\bconfig\.paused\(',
        ('companion/bot/chat.py',),
        'which apps are paused is read once, by chat (PAUSED): it refuses their sends and skips serving them',
    ),
    OnlyIn(
        r'\bCHANNEL\.to\(',
        ('companion/bot/publish.py',),
        "a chat app's connection state moves on the beat alone (publish._channels), from what the transports say",
    ),
    # A state record kept by one module is read through it (drafts.waiting, inbox.asks).
    OnlyIn(
        r"state(\[|\.get\(|\.setdefault\(|\.pop\()['\"]_?drafts(_retry)?['\"]",
        ('companion/bot/drafts.py',),
        "the product-update drafts are drafts.py's: others read drafts.waiting() or drafts.for_thread()",
    ),
    OnlyIn(
        r"state(\[|\.get\(|\.setdefault\(|\.pop\()['\"]inbox['\"]",
        ('companion/bot/inbox.py',),
        "the requests channel's asks are inbox.py's: others read inbox.asks()",
    ),
    # Failure handling: one owner per failure meaning.
    OnlyIn(
        r'raise\b[^\n]*last_error\(\)',
        ('companion/bot/chat.py',),
        "a send the caller can't do without goes through chat.must, which raises chat.RefusedError with the app's reason",
    ),
    OnlyIn(
        r"message_not_found|cant_update_message|edit_window_closed|message to edit not found|['\"]ratelimited['\"]",
        ('companion/bot/slack.py', 'companion/bot/telegram.py', 'companion/bot/slack_mirror.py'),
        "what an app's error says is its transport's (GONE, asked through chat.gone); slack_mirror calls Slack itself",
    ),
    OnlyIn(
        r'threading\.Thread\(',
        ('companion/bot/jobs.py', 'companion/bot/chat.py', 'companion/bot/main.py'),
        "later jobs run through jobs.run_later (under jobs.guarded); only main's loops and chat.serve's per-app threads"
        ' start threads of their own',
        within='companion/bot/',
    ),
    OnlyIn(
        r'except\b[^\n]*:\n\s+_\w+\[[^\]\n]+\]\s*=',
        (),
        'a failed lookup is never cached: the next call asks again',
        within='companion/bot/',
    ),
    OnlyIn(
        r'\bprint\(|\bimport logging\b|\blogging\.',
        (COMPANION_CONFIG,),
        'the bot logs through config.log: one timestamped line format',
        within='companion/bot/',
    ),
    OnlyIn(
        r'(?s:cluster\.call\(.*cluster\.call\()',
        (),
        "the hub reaches an agent's Accounts app through routes._agent, its one reachability check",
        within='hub/routes.py',
    ),
    # Code mode is opt-in per agent: one service starts pctx, and only while the owner has it on.
    OnlyIn(
        r'\bpctx\b',
        ('image/accounts/codeservice.py', 'image/accounts/codemode.py'),
        "pctx is configured and started by codeservice.py alone, run as codemode's service only while code_mode is on",
        within='image/',
    ),
    OnlyIn(
        r'\bcodeservice\.serve\(',
        ('image/accounts/codemode.py',),
        'the service starts through codemode.serve, which refuses while code mode is off',
        within='image/',
    ),
    OnlyIn(
        r'\bneeds_owner\(',
        ('image/accounts/codeservice.py',),
        "which connector tools a script may not call (they need the owner's OK) is decided in one place:"
        ' codeservice.needs_owner',
        within='image/',
    ),
    OnlyIn(
        r"['\"]code_mode['\"]",
        ('image/accounts/codemode.py', 'image/agent-config'),
        'the code_mode setting has one writer (codemode.turn) and one other reader (the notes say when to use it)',
        within='image/',
    ),
    # Docket: one board per agent, in the agent's own home, with one writer.
    OnlyIn(
        r'docket\.(db|json)\b|\bsqlite3\b',
        ('image/accounts/docket.py',),
        "the Docket's cards, history and settings are docket.py's: the pipeline and the Linear sync change them"
        ' through it',
        within='image/accounts/',
    ),
    Only(
        'image',
        ('docketmcp',),
        ('docket', 'util'),
        "Docket's MCP tools are thin wrappers over docket.py's functions: no second write path, and no way to the "
        "pipeline's merge, the Linear sync or the owner's decisions",
    ),
    OnlyIn(
        r'\bdocket\.grant\(',
        ('image/accounts/mentions.py', 'image/accounts/bridge.py'),
        "a chat speaks for a companion only when Docket started it as that companion (a mention, or the companion's "
        'bot): the MCP server reads grants, never makes them',
        within='image/',
    ),
    OnlyIn(
        r'\bset_stage\(|[\'"]pr[\'"],\s*[\'"]merge[\'"]',
        ('image/accounts/docket.py', 'image/accounts/pipeline.py'),
        "a card's run moves through the pipeline alone, and only it merges (after the owner's OK)",
        within='image/accounts/',
    ),
    OnlyIn(
        r'api\.linear\.app|linear-key\b',
        ('image/accounts/linear.py',),
        "one module talks to Linear and reads the owner's key: the sync is deterministic code, never the model",
        within='image/accounts/',
    ),
    OnlyIn(
        r"open\([^\n]*events\.jsonl[^\n]*['\"][aw]['\"]",
        ('host/watch/store.py', 'cli/agentlab/convert.py'),
        "the host appends to the hub's event feed through watch.store.event; agentctl (convert) has its own, as it "
        'imports nothing of the host',
    ),
)


class Module(NamedTuple):
    name: str
    path: Path
    root: Path


def is_python_script(path: Path) -> bool:
    """A file without .py that Python runs: its shebang names python."""
    if path.suffix or not path.is_file():
        return False
    with path.open('rb') as f:
        first = f.readline(200)
    return first.startswith(b'#!') and b'python' in first


def scripts(repo: Path) -> list[Path]:
    """Every extensionless Python script in the parts (tests excluded)."""
    return sorted(m.path for part in PARTS for m in modules(repo, part) if m.path.suffix != '.py')


def modules(repo: Path, part: str) -> list[Module]:
    roots = sorted((repo / r for r in PARTS[part]), key=lambda r: len(r.parts), reverse=True)
    found: dict[Path, Module] = {}
    for path in sorted(roots[-1].rglob('*')):
        rel = path.relative_to(repo)
        if SKIP & set(rel.parts) or not (path.suffix == '.py' or is_python_script(path)):
            continue
        root = next(r for r in roots if path.is_relative_to(r))
        name = '.'.join(path.relative_to(root).with_suffix('').parts)
        if path.suffix != '.py':
            name = str(path.relative_to(root))  # a script is named by its file, dashes and all
        found[path] = Module(name.removesuffix('.__init__'), path, root)
    return list(found.values())


class Imports(NamedTuple):
    first: set[str]  # first-party modules imported anywhere (functions, TYPE_CHECKING)
    other: set[str]  # top-level names of everything else imported
    late: set[str]  # first-party modules imported inside a function
    private: set[str]  # 'module._name' of another first-party module used here


def is_private(name: str) -> bool:
    return name.startswith('_') and not name.startswith('__')


def imports(mod: Module, names: dict[Path, set[str]]) -> Imports:
    """What `mod` imports, and the private names of other first-party modules it reaches into."""
    tree = ast.parse(mod.path.read_bytes(), str(mod.path))
    own = names[mod.root]
    others = [n for r, n in names.items() if r != mod.root]
    known = own.union(*others)
    found = Imports(set(), set(), set(), set())
    in_function = {
        id(n)
        for f in ast.walk(tree)
        if isinstance(f, ast.FunctionDef | ast.AsyncFunctionDef)
        for n in ast.walk(f)
        if isinstance(n, ast.Import | ast.ImportFrom)
    }
    bound: dict[str, str] = {}  # a local name -> the first-party module it is

    def resolve(dotted: str) -> str | None:  # the longest first-party module `dotted` names
        for group in (own, *others):
            parts = dotted.split('.')
            for i in range(len(parts), 0, -1):
                if '.'.join(parts[:i]) in group:
                    return '.'.join(parts[:i])
        return None

    def add(node: ast.Import | ast.ImportFrom, target: str) -> None:
        found.first.add(target)
        if id(node) in in_function:
            found.late.add(target)

    is_package = mod.path.name == '__init__.py'
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                target = resolve(alias.name)
                if target:
                    add(node, target)
                    module = alias.name if alias.asname else alias.name.split('.')[0]
                    if module in known:
                        bound[alias.asname or module] = module
                else:
                    found.other.add(alias.name.split('.')[0])
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = mod.name.split('.') if is_package else mod.name.split('.')[:-1]
                base = base[: len(base) - (node.level - 1)]
                full = '.'.join([*base, *([node.module] if node.module else [])])
            else:
                full = node.module or ''
            for alias in node.names:
                dotted = f'{full}.{alias.name}' if full else alias.name
                target = resolve(dotted) or resolve(full)
                if target:
                    add(node, target)
                    if dotted in known:
                        bound[alias.asname or alias.name] = dotted
                    elif is_private(alias.name) and target != mod.name:
                        found.private.add(f'{target}.{alias.name}')
                elif not node.level:
                    found.other.add(full.split('.')[0])
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and is_private(node.attr):
            target = bound.get(node.value.id)
            if target and target != mod.name:
                found.private.add(f'{target}.{node.attr}')
    found.first.discard(mod.name)
    found.late.discard(mod.name)
    return found


def graph(repo: Path, part: str) -> tuple[list[Module], dict[str, Imports]]:
    """A part's modules and what each imports."""
    mods = modules(repo, part)
    names: dict[Path, set[str]] = {repo / r: set() for r in PARTS[part]}
    for m in mods:
        names[m.root].add(m.name)
    return mods, {m.name: imports(m, names) for m in mods}


def cycles(edges: dict[str, set[str]]) -> list[frozenset[str]]:
    """The strongly connected groups of more than one module (Tarjan)."""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    stack: list[str] = []
    on: set[str] = set()
    found: list[frozenset[str]] = []

    def visit(v: str) -> None:
        index[v] = low[v] = len(index)
        stack.append(v)
        on.add(v)
        for w in edges.get(v, ()):
            if w not in index:
                visit(w)
                low[v] = min(low[v], low[w])
            elif w in on:
                low[v] = min(low[v], index[w])
        if low[v] == index[v]:
            group = set()
            while True:
                w = stack.pop()
                on.discard(w)
                group.add(w)
                if w == v:
                    break
            if len(group) > 1:
                found.append(frozenset(group))

    for v in sorted(edges):
        if v not in index:
            visit(v)
    return found


def matches(name: str, patterns: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatchcase(name, p) for p in patterns)


def ruff_target(repo: Path, path: Path) -> tuple[str, bool]:
    """(the ruff target-version for `path`, whether its nearest ruff.toml names it in per-file-target-version)."""
    config = next(d / 'ruff.toml' for d in path.parents if (d / 'ruff.toml').is_file() or d == repo)
    settings = tomllib.loads(config.read_text())
    rel = path.relative_to(config.parent).as_posix()
    for pattern, target in settings.get('per-file-target-version', {}).items():
        if fnmatch.fnmatchcase(rel, pattern):
            return target, True
    while 'target-version' not in settings and 'extend' in settings:
        config = (config.parent / settings['extend']).resolve()
        settings = tomllib.loads(config.read_text())
    return settings.get('target-version', ''), False


def check_copies(repo: Path, fix: bool = False) -> list[str]:
    problems = []
    for rule in RULES:
        if not isinstance(rule, Copy):
            continue
        source, copy = repo / rule.source, repo / rule.copy
        if fix and source.read_bytes() != copy.read_bytes():
            shutil.copyfile(source, copy)
            print(f'copied {rule.source} over {rule.copy}')
        if source.read_bytes() != copy.read_bytes():
            problems.append(f'{rule.copy} differs from {rule.source}: copy it over (FIX=1 scripts/check.sh lint)')
        if source.suffix != '.py':
            continue  # data, not code: no ruff target
        (want, _), (got, named) = ruff_target(repo, source), ruff_target(repo, copy)
        if not named:
            problems.append(f'{rule.copy}: name it in per-file-target-version of its ruff.toml ({want})')
        elif got != want:
            problems.append(f'{rule.copy}: ruff target {got}, but its source {rule.source} has {want}')
    return problems


def check(repo: Path) -> list[str]:
    problems = check_copies(repo)
    graphs = {part: graph(repo, part) for part in PARTS}
    for part, (mods, found) in graphs.items():
        edges = {name: f.first for name, f in found.items()}
        allowed = {r.modules for r in RULES if isinstance(r, Cycle) and r.part == part}
        groups = set(cycles(edges))
        problems += [f'{part}: new import cycle {sorted(c)}' for c in groups - allowed]
        problems += [f'{part}: listed cycle {sorted(c)} no longer exists: remove its row' for c in allowed - groups]
        problems += late_imports(part, found)
        for name, f in found.items():
            problems += [f"{part}: {name} uses {p}, another module's private name" for p in sorted(f.private)]
        for rule in RULES:
            if isinstance(rule, Forbid | Only | StdlibOnly) and rule.part == part:
                problems += broken(rule, mods, found)
            elif isinstance(rule, OnlyFrom) and rule.part == part:
                users = sorted(n for n, f in found.items() if rule.dst in f.first and not matches(n, rule.src))
                problems += [f'{part}: {n} imports {rule.dst} ({rule.why})' for n in users]
    texts = {m.path: m.path.read_text() for _, (mods, _) in graphs.items() for m in mods}
    for rule in RULES:
        if isinstance(rule, OnlyIn):
            for path, text in texts.items():
                rel = path.relative_to(repo).as_posix()
                if rel.startswith(rule.within) and rel not in rule.files and re.search(rule.pattern, text):
                    problems.append(f'{rel}: {rule.pattern} belongs only in {", ".join(rule.files)} ({rule.why})')
        elif isinstance(rule, Same):
            found = {label: read(repo) for label, read in rule.sides}
            if len({frozenset(s) for s in found.values()}) > 1:
                sides = '; '.join(f'{label}: {sorted(s)}' for label, s in found.items())
                problems.append(f'{rule.what} differ ({rule.why}): {sides}')
        elif isinstance(rule, Contract):
            problems += [f'{rule.what}: {p} ({rule.why})' for p in rule.check(repo)]
    return problems


def late_imports(part: str, found: dict[str, Imports]) -> list[str]:
    """Every first-party import inside a function has a Late row, and every Late row is still needed."""
    rows = [r for r in RULES if isinstance(r, Late) and r.part == part]
    used: set[Late] = set()
    problems = []
    for name, f in found.items():
        for target in sorted(f.late):
            row = next((r for r in rows if r.src == name and r.dst == target), None)
            if row:
                used.add(row)
            else:
                problems.append(f'{part}: {name} imports {target} inside a function: import it at the top')
    problems += [
        f'{part}: late import {r.src} -> {r.dst} no longer exists: remove its row' for r in rows if r not in used
    ]
    return problems


def broken(rule: Forbid | Only | StdlibOnly, mods: list[Module], found: dict[str, Imports]) -> list[str]:
    problems = []
    for m in mods:
        if not matches(m.name, rule.src):
            continue
        if isinstance(rule, Forbid):
            bad = sorted(t for t in found[m.name].first if matches(t, rule.dst))
        elif isinstance(rule, Only):
            bad = sorted(t for t in found[m.name].first if not matches(t, rule.allowed))
        else:
            bad = sorted(t for t in found[m.name].other if t not in sys.stdlib_module_names)
        if bad:
            problems.append(f'{rule.part}: {m.name} imports {", ".join(bad)} ({rule.why})')
    return problems


def main(argv: list[str]) -> int:
    match argv:
        case []:
            problems = check(REPO)
        case ['copies', *rest] if rest in ([], ['--fix']):
            problems = check_copies(REPO, fix=bool(rest))
        case ['scripts']:
            print('\n'.join(p.relative_to(REPO).as_posix() for p in scripts(REPO)))
            return 0
        case _:
            print(__doc__, file=sys.stderr)
            return 2
    for p in problems:
        print(p)
    if not problems:
        print('archcheck ok' if not argv else 'copies ok')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
