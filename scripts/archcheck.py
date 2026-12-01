#!/usr/bin/env python3
"""Every repo-level rule about the Python sources, in one table (RULES), checked over each part's import graph.

A new rule is a row here, with its reason; nothing else checks the sources' structure. Stdlib only.
Usage: archcheck.py                 check every rule (scripts/check.sh lint)
       archcheck.py copies [--fix]  only the copies; --fix copies each source over its copy (FIX=1 scripts/check.sh)
       archcheck.py scripts         the Python scripts without .py (found by their shebang), for ruff"""

import ast
import fnmatch
import re
import shutil
import sys
import tomllib
from pathlib import Path
from typing import NamedTuple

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
SKIP = {'tests', 'tests_apps', 'tests_telegram', 'web', 'node_modules', '__pycache__', '.ruff_cache', '.mypy_cache'}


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


class StdlibOnly(NamedTuple):
    """Modules matching `src` import the standard library and their own part, nothing installed."""

    part: str
    src: tuple[str, ...]
    why: str


class OnlyIn(NamedTuple):
    """Source text matching `pattern` appears only in `files` (repo paths)."""

    pattern: str
    files: tuple[str, ...]
    why: str


Rule = Copy | Cycle | Forbid | Only | StdlibOnly | OnlyIn

T3SCHEMA = ('image/t3schema.py', 'companion/t3schema.py', 'hub/notify/t3schema.py')
LIMITS = ('companion/bot/limits.py', 'image/limits.py', 'hub/notify/limits.py')

RULES: tuple[Rule, ...] = (
    Copy('image/t3schema.py', 'companion/t3schema.py', "the companion reads the agent's T3 database"),
    Copy('image/t3schema.py', 'hub/notify/t3schema.py', "the hub's notifier reads the agents' T3 databases"),
    Copy('companion/tables.py', 'hub/store/companion_tables.py', "the hub reads the companions' databases"),
    Copy('companion/bot/limits.py', 'image/limits.py', 'the agent reads the usage limits the companion reads'),
    Copy('companion/bot/limits.py', 'hub/notify/limits.py', 'the hub reads the usage limits the companion reads'),
    Copy('host/fsm.py', 'cli/agentlab/fsm.py', 'the same Machine; the host programs and agentctl ship apart'),
    Cycle('companion', frozenset({'bot.errands', 'bot.tasks', 'bot.posts'}), 'errands start tasks that post'),
    Cycle('cli', frozenset({'agentlab.convert', 'agentlab.disks'}), 'a disk conversion and its disk checks'),
    Cycle('cli', frozenset({'agentlab.cloudflare', 'agentlab.gateway'}), 'the gateway and its Cloudflare tunnel'),
    Cycle(
        'cli',
        frozenset({'agentlab.apply', 'agentlab.companions', 'agentlab.doctor', 'agentlab.health', 'agentlab.update'}),
        'apply, update and doctor share their health checks',
    ),
    Cycle(
        'hub',
        frozenset({'domains', 'store', 'store.companions', 'store.jobs', 'store.secrets', 'store.watch'}),
        "store.watch reads the agents' domains, which import the store package, whose __init__ imports every store",
    ),
    Forbid(
        'companion',
        ('tables', 't3schema', 'companion', 'reviewer', 'reviewer.*'),
        ('bot', 'bot.*'),
        'the database contract, the T3 reader, the template tool and the reviewer stand without the bot',
    ),
    Forbid('companion', ('base.run',), ('*',), 'the launcher is baked into the image alone'),
    Forbid(
        'hub',
        ('store', 'store.*'),
        ('routes', 'screens', 'actions'),
        'storage knows nothing of the web layer above it',
    ),
    Only('cli', ('agentlab.config',), ('agentlab.util',), 'the cluster config is read before anything else'),
    StdlibOnly('cli', ('agentlab', 'agentlab.*', 'agentctl'), 'agentctl runs on the bare host python3'),
    StdlibOnly('host', ('*',), 'the host programs run on the bare host python3'),
    StdlibOnly('companion', ('base.run',), "the launcher runs before the companion's packages are installed"),
    OnlyIn(
        r"\.lstrip\(['\"]-['\"]\)\.isdigit\(\)",
        ('companion/bot/chat.py', 'hub/actions.py'),
        'which app a chat id belongs to: one place per part until they share it',
    ),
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
        ),
        "T3's times are read with t3schema.epoch and written with t3schema.stamp",
    ),
    OnlyIn(
        r'write_in_place',
        ('hub/store/files.py', 'hub/store/secrets.py'),
        'only a bind-mounted secret is overwritten in place (same inode, owner and mode); everything else is atomic',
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


def imports(mod: Module, names: dict[Path, set[str]]) -> tuple[set[str], set[str]]:
    """(first-party modules, other top-level names) `mod` imports, anywhere in it (functions, TYPE_CHECKING)."""
    tree = ast.parse(mod.path.read_bytes(), str(mod.path))
    own = names[mod.root]
    others = [n for r, n in names.items() if r != mod.root]
    first: set[str] = set()
    third: set[str] = set()

    def resolve(dotted: str) -> str | None:  # the longest first-party module `dotted` names
        for known in (own, *others):
            parts = dotted.split('.')
            for i in range(len(parts), 0, -1):
                if '.'.join(parts[:i]) in known:
                    return '.'.join(parts[:i])
        return None

    is_package = mod.path.name == '__init__.py'
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                target = resolve(alias.name)
                if target:
                    first.add(target)
                else:
                    third.add(alias.name.split('.')[0])
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = mod.name.split('.') if is_package else mod.name.split('.')[:-1]
                base = base[: len(base) - (node.level - 1)]
                full = '.'.join([*base, *([node.module] if node.module else [])])
            else:
                full = node.module or ''
            for alias in node.names:
                target = resolve(f'{full}.{alias.name}') if full else resolve(alias.name)
                target = target or resolve(full)
                if target:
                    first.add(target)
                elif not node.level:
                    third.add(full.split('.')[0])
    first.discard(mod.name)
    return first, third


def graph(repo: Path, part: str) -> tuple[list[Module], dict[str, set[str]], dict[str, set[str]]]:
    """A part's modules, their first-party imports and their other imports (top-level names)."""
    mods = modules(repo, part)
    names: dict[Path, set[str]] = {repo / r: set() for r in PARTS[part]}
    for m in mods:
        names[m.root].add(m.name)
    edges: dict[str, set[str]] = {}
    other: dict[str, set[str]] = {}
    for m in mods:
        edges[m.name], other[m.name] = imports(m, names)
    return mods, edges, other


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
        (want, _), (got, named) = ruff_target(repo, source), ruff_target(repo, copy)
        if not named:
            problems.append(f'{rule.copy}: name it in per-file-target-version of its ruff.toml ({want})')
        elif got != want:
            problems.append(f'{rule.copy}: ruff target {got}, but its source {rule.source} has {want}')
    return problems


def check(repo: Path) -> list[str]:
    problems = check_copies(repo)
    graphs = {part: graph(repo, part) for part in PARTS}
    for part, (mods, edges, other) in graphs.items():
        allowed = {r.modules for r in RULES if isinstance(r, Cycle) and r.part == part}
        found = set(cycles(edges))
        problems += [f'{part}: new import cycle {sorted(c)}' for c in found - allowed]
        problems += [f'{part}: listed cycle {sorted(c)} no longer exists: remove its row' for c in allowed - found]
        for rule in RULES:
            if isinstance(rule, Forbid | Only | StdlibOnly) and rule.part == part:
                problems += broken(rule, mods, edges, other)
    texts = {m.path: m.path.read_text() for _, (mods, _, _) in graphs.items() for m in mods}
    for rule in RULES:
        if isinstance(rule, OnlyIn):
            for path, text in texts.items():
                rel = path.relative_to(repo).as_posix()
                if rel not in rule.files and re.search(rule.pattern, text):
                    problems.append(f'{rel}: {rule.pattern} belongs only in {", ".join(rule.files)} ({rule.why})')
    return problems


def broken(
    rule: Forbid | Only | StdlibOnly, mods: list[Module], edges: dict[str, set[str]], other: dict[str, set[str]]
) -> list[str]:
    problems = []
    for m in mods:
        if not matches(m.name, rule.src):
            continue
        if isinstance(rule, Forbid):
            bad = sorted(t for t in edges[m.name] if matches(t, rule.dst))
        elif isinstance(rule, Only):
            bad = sorted(t for t in edges[m.name] if not matches(t, rule.allowed))
        else:
            bad = sorted(t for t in other[m.name] if t not in sys.stdlib_module_names)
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
