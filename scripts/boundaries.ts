// The workspace's architecture rules (archcheck's, from the Python parts' days): who may import whom, and which code
// lives in one place only. Usage: bun scripts/boundaries.ts [root]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
// by path: the members are read the way CI's selection reads them, before anything is installed
import { workspaceMembers } from '../packages/platform/src/workspace.ts';

interface Member {
  name: string; // @agentlab/<x>
  dir: string; // repo-relative, e.g. packages/platform
  kind: 'package' | 'app';
  deps: Set<string>; // the @agentlab/* it lists
}

interface OnlyIn {
  pattern: RegExp;
  allowed: string[]; // globs of repo-relative paths
  why: string;
}

const ONLY_IN: OnlyIn[] = [
  {
    pattern: /\bcreateHmac\(/,
    // GOWA's webhook signature, checked where the webhook arrives (and made by the tests' fake GOWA)
    allowed: [
      'packages/platform/src/auth/**',
      'packages/platform/src/chat/whatsapp/link.ts',
      'packages/platform/src/chat/whatsapp/fake.ts',
    ],
    why: 'keys and MACs are derived in @agentlab/platform/auth alone',
  },
  {
    pattern: /\brenameSync\(/,
    allowed: ['packages/platform/src/files/**', 'apps/companion/launcher/**'], // the launcher imports only node:*
    why: 'files are replaced through @agentlab/platform/files (atomic, secrets 0600 from creation)',
  },
  {
    pattern: /\bnew (Queue|Worker|FlowProducer|QueueEvents)\((?!new URL\()/, // a thread Worker takes its module's URL
    allowed: ['packages/platform/src/queue/**'],
    why: 'queues and workers come from @agentlab/platform/queue, so every job gets the same retries and stalled-job recovery',
  },
  {
    pattern: /creationSource|relationshipToParent/,
    allowed: ['packages/t3/src/db/**', 'packages/t3/src/cli.ts'], // and the source a message @agentlab/t3 sends names
    why: "which chat is a worker or a subagent: @agentlab/t3/db's isWorker, isSubagent",
  },
  {
    pattern:
      /orchestration\.dispatchCommand|['"]thread['"],\s*['"](start|send)['"]|['"]project['"],\s*['"]add['"]|['"]auth['"],\s*['"](session|pairing)['"]|['"]t3 (auth|thread|project)\b/,
    allowed: ['packages/t3/**', '**/*.test.ts'],
    why: "T3's CLI and RPC are called by @agentlab/t3 alone (typed errors, one wide event per action)",
  },
  {
    // T3's browser sign-in: its session cookie, its session check and its one-time credential's redemption
    pattern: /t3_session_|\/api\/auth\/(session|browser-session)/,
    allowed: ['packages/t3/**', '**/*.test.ts', 'apps/gate/src/testing.ts', 'apps/hub/test/**'],
    why: 'pairing and sign-in to T3 go through @agentlab/t3/auth alone (typed errors, one wide event per call)',
  },
  {
    pattern: /server-runtime\.json/,
    allowed: ['packages/t3/**', 'apps/accounts/src/docket/core/t3-sim.ts', '**/*.test.ts'],
    why: 'when T3 restarted is read by @agentlab/t3 (serverStarted, its restart rule) alone',
  },
  {
    pattern:
      /import\s*\{[^}]*\b(readT3|openT3|Run|Thread|Message|Request|TurnItem|Project)\b[^}]*\}\s*from\s*['"]@agentlab\/t3\/db['"]/,
    // beside them: the hub's pings (many agents' databases, no T3 client), the agent-t3 helper @agentlab/t3 calls,
    // the host agent's setup, and tests
    allowed: [
      'packages/t3/**',
      'apps/hub/src/notify/**',
      'apps/hub/src/db/testing.ts',
      'apps/hub/test/**',
      'apps/agent-tools/src/**',
      'apps/agentctl/src/hostagent.ts',
    ],
    why: "T3's database is queried by @agentlab/t3/db's reads, run through @agentlab/t3",
  },
  {
    pattern: /from ['"]bun:sqlite['"]/,
    // beside them: @agentlab/platform/changes, which writes a service's changes table through the connection it is given
    allowed: [
      'packages/t3/src/db/**',
      'packages/platform/src/companion/**',
      'packages/platform/src/changes/**',
      'apps/*/src/db/**',
    ],
    why: 'a database is opened by the package or db module that owns its schema',
  },
];

// A job's data is kept in its queue's append-only file: no secret value may be part of it.
const JOB_SECRET = /\b(value|token|password|secret)\s*:\s*z\./;

// per extension: a .ts file's `<T>(v: T) =>` is JSX to the tsx loader, and the rest of the file then misparses
const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };
const transpilerFor = (file: string): Bun.Transpiler => (file.endsWith('.tsx') ? transpilers.tsx : transpilers.ts);

function members(root: string): Member[] {
  return workspaceMembers(root).map((m) => ({
    name: m.name,
    dir: m.dir,
    kind: m.dir.startsWith('apps/') ? 'app' : 'package',
    deps: new Set(m.deps),
  }));
}

function sources(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const path = join(abs, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
    }
  };
  walk(join(root, dir));
  return out.sort();
}

function cycles(list: Member[]): string[] {
  const byName = new Map(list.map((m) => [m.name, m]));
  const problems: string[] = [];
  const done = new Set<string>();
  const visit = (name: string, path: string[]): void => {
    if (path.includes(name)) {
      problems.push(`package cycle: ${[...path.slice(path.indexOf(name)), name].join(' -> ')}`);
      return;
    }
    if (done.has(name)) return;
    for (const dep of byName.get(name)?.deps ?? []) visit(dep, [...path, name]);
    done.add(name);
  };
  for (const m of list) visit(m.name, []);
  return problems;
}

// The hub's web app reads the hub's answers as the contracts' types: it imports them as types only and never declares
// one of their names again by hand. Values it takes only from core's rule modules, which import no other value (no
// Zod), so the rules the backends check are the ones the web shows and nothing else of the workspace is bundled.
const WEB = 'apps/web/src';
const HUB_CONTRACTS = /^packages\/core\/src\/hub(?:-[a-z]+)?\.ts$/;
const WEB_VALUES = /^@agentlab\/(?:core\/(?:[a-z]+-rules|chat-apps|emoji)|ui(?:\/[\w.]+)?)$/;
const WEB_PACKAGES = /^@agentlab\/(?:core|ui)(?:\/|$)/;

// The web app's layers: app composes features, a feature reaches another only through its index.ts, and shared sits
// below both.
function webLayer(rel: string): { layer: 'app' | 'shared' | 'feature' | 'other'; feature?: string } {
  const m = /^apps\/web\/src\/(app|shared|features)\/(?:([^/]+)\/)?/.exec(rel);
  if (!m) return { layer: 'other' };
  if (m[1] === 'features') return { layer: 'feature', feature: m[2] ?? '' };
  return { layer: m[1] === 'app' ? 'app' : 'shared' };
}

function webLayerProblem(rel: string, target: string): string | undefined {
  const from = webLayer(rel);
  const to = webLayer(target);
  if (from.layer === 'shared' && (to.layer === 'feature' || to.layer === 'app'))
    return `${rel}: imports ${target}; shared sits below the features and the app`;
  if (from.layer === 'feature' && to.layer === 'app')
    return `${rel}: imports ${target}; a feature never imports the app`;
  const index = new RegExp(`^apps/web/src/features/${to.feature ?? ''}/index\\.tsx?$`);
  if (from.layer === 'feature' && to.layer === 'feature' && from.feature !== to.feature && !index.test(target))
    return `${rel}: imports ${target}; another feature is reached only through its index.ts`;
  return undefined;
}
const RULES = /^packages\/core\/src\/(?:[a-z]+-rules|chat-apps|emoji)\.ts$/;

function webProblems(root: string, contracts: string[]): string[] {
  if (!existsSync(join(root, WEB))) return [];
  const names = new Set<string>();
  for (const file of contracts) {
    const rel = relative(root, file).split(sep).join('/');
    if (!HUB_CONTRACTS.test(rel)) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/^export (?:const|type) (\w+)/gm)) names.add(m[1] ?? '');
  }
  const problems: string[] = [];
  for (const file of contracts) {
    const rel = relative(root, file).split(sep).join('/');
    if (!RULES.test(rel)) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm)) {
      if (!/^\.\/[a-z]+-rules\.ts$/.test(m[1] ?? ''))
        problems.push(`${rel}: imports ${m[1]} as a value; a rule module the web app bundles imports only types`);
    }
  }
  for (const file of sources(root, WEB)) {
    const rel = relative(root, file).split(sep).join('/');
    const code = readFileSync(file, 'utf8');
    // types too, which the transpiler's scan leaves out
    for (const m of code.matchAll(/(?:\bfrom\s+|\bimport\(\s*)'(@agentlab\/[^']+)'/g)) {
      if (!WEB_PACKAGES.test(m[1] ?? ''))
        problems.push(`${rel}: imports ${m[1]}; the web app imports only @agentlab/ui and @agentlab/core`);
    }
    for (const { path, kind } of transpilerFor(file).scanImports(code)) {
      if (!path.startsWith('.') || kind === 'dynamic-import') continue;
      const target = relative(root, resolve(dirname(file), path))
        .split(sep)
        .join('/');
      // the file it names: as written, with an extension, or a folder's index
      const at = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
        .map((x) => target + x)
        .find((p) => existsSync(join(root, p)) && statSync(join(root, p)).isFile());
      const problem = webLayerProblem(rel, at ?? target);
      if (problem) problems.push(problem);
    }
    for (const m of code.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+'(@agentlab\/[^']+)'/gm)) {
      if (WEB_PACKAGES.test(m[1] ?? '') && !WEB_VALUES.test(m[1] ?? ''))
        problems.push(`${rel}: imports ${m[1]} as a value; the web app takes types, and values only from core's rules`);
    }
    for (const m of code.matchAll(/^(?:export\s+)?(?:interface|type)\s+(\w+)\b/gm)) {
      if (names.has(m[1] ?? '')) problems.push(`${rel}: declares ${m[1]}, which the hub's contracts own`);
    }
  }
  return problems;
}

export function check(root: string): string[] {
  const list = members(root);
  const byName = new Map(list.map((m) => [m.name, m]));
  const problems = cycles(list.filter((m) => m.kind === 'package'));
  for (const m of list) {
    for (const dep of m.deps) {
      const target = byName.get(dep);
      if (!target) problems.push(`${m.dir}/package.json: ${dep} is not in the workspace`);
      else if (m.kind === 'package' && target.kind === 'app')
        problems.push(`${m.dir}: a package depends on app ${dep}`);
      else if (m.kind === 'app' && target.kind === 'app') problems.push(`${m.dir}: an app depends on app ${dep}`);
    }
    for (const file of sources(root, m.dir)) {
      const rel = relative(root, file).split(sep).join('/');
      const code = readFileSync(file, 'utf8');
      const transpiler = transpilerFor(file);
      for (const { path } of transpiler.scanImports(code)) {
        if (path.startsWith('@agentlab/')) {
          const name = path.split('/').slice(0, 2).join('/');
          if (name !== m.name && !m.deps.has(name))
            problems.push(`${rel}: imports ${name}, which ${m.dir} does not list`);
        } else if (path.startsWith('.')) {
          const target = relative(join(root, m.dir), resolve(dirname(file), path));
          if (target.startsWith('..')) problems.push(`${rel}: ${path} reaches outside ${m.dir}; import its package`);
        }
      }
      for (const rule of ONLY_IN) {
        if (rule.pattern.test(code) && !rule.allowed.some((g) => new Bun.Glob(g).match(rel))) {
          problems.push(`${rel}: ${rule.pattern.source} belongs only in ${rule.allowed.join(', ')}: ${rule.why}`);
        }
      }
      if (code.includes('defineJob(') && JOB_SECRET.test(code)) {
        problems.push(`${rel}: a job schema names a secret field; secrets never enter a queue`);
      }
    }
  }
  const contracts = byName.get('@agentlab/core');
  problems.push(...webProblems(root, contracts ? sources(root, contracts.dir) : []));
  return problems;
}

if (import.meta.main) {
  const problems = check(resolve(process.argv[2] ?? join(import.meta.dir, '..')));
  for (const p of problems) process.stderr.write(`${p}\n`);
  process.stdout.write(problems.length ? `boundaries: ${problems.length} problem(s)\n` : 'boundaries ok\n');
  process.exit(problems.length ? 1 : 0);
}
