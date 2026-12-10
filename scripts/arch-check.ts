// How far the code is from the target layout (owner decision "One backend"): apps/web, apps/backend, apps/agentctl and
// apps/local, every backend feature once in apps/backend/src/features, shared helpers in src/utils and one thin entry per
// deploy target in src/entry. It prints every violation by app and feature and fails only when the total is above the
// count recorded in scripts/arch-check.count; a later step records 0, and from then any violation fails.
// Usage: bun scripts/arch-check.ts [root] [--record]   (--record writes the current total as the new count)
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { aliasesOf, aliasTarget } from '../packages/platform/src/imports.ts';
import { BACKEND_TARGETS } from './lint/agentlab-plugin.ts';

export type Rule =
  | 'extra-app'
  | 'loose-file'
  | 'unmerged'
  | 'no-service'
  | 'not-effect'
  | 'console'
  | 'entry-import'
  | 'deep-import'
  | 'relative-import';

export interface Violation {
  place: string; // the app (apps/<x>) or package the violation is in
  feature: string; // the feature folder, or what it is outside one
  rule: Rule;
  file: string;
  why: string;
}

export const COUNT_FILE = 'scripts/arch-check.count';

const CLI_APPS = ['agentctl', 'local'];
const TARGET_APPS = ['web', 'backend', ...CLI_APPS];
const FOLDERS: Record<string, string[]> = {
  web: ['app', 'features', 'shared'],
  backend: ['features', 'utils', 'entry'],
  cli: ['features', 'utils'], // and main.ts
};

// The features each deploy target's entry composes: what its container or program serves, nothing else.
const words = (list: string): string[] => list.split(' ');
export const ENTRIES: Record<string, string[]> = {
  hub: words(
    'people display secrets agents companions channels chats pairing routing-rules inbox push alerts overview jobs stacks storage cleanup deploys computers',
  ),
  docket: words('people boards issues comments files linear agent-link runs mentions companions inbox docket-mcp'),
  accounts: words(
    'agent-settings agents sign-ins models connectors code-index workspace pairing chats waits runs mentions reviews watches agent-link docket-mcp companions channels github',
  ),
  companion: words('companions tasks cases posts outbox channels chats reviews github watches jobs'),
  channels: words('channels'),
  gate: words('sessions pairing'),
  host: words('alerts channels cleanup companions deps deploys events jobs secrets stacks storage throttle'),
  'agent-tools': words('agent-settings cleanup throttle toolbox watches channels companions'),
};

const SERVICE_FILE = /^(?:[\w-]+\.)?service\.ts$/;
const REPOSITORY_FILE = /^(?:[\w-]+\.)?repository\.ts$/;
const EFFECT_SERVICE = /\bextends\s+Context\.Service\s*</;
const CONSOLE = /\bconsole\.\w+/;
// code that is backend by what it does: the backend apps and the two packages that serve them
const BACKEND_PACKAGES = ['packages/platform', 'packages/t3'];

// per extension: a .ts file's `<T>(v: T) =>` is JSX to the tsx loader, and the rest of the file then misparses
const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };
const transpilerFor = (file: string): Bun.Transpiler => (file.endsWith('.tsx') ? transpilers.tsx : transpilers.ts);
const posix = (path: string): string => path.split(sep).join('/');

function sources(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const path = join(abs, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry)) out.push(posix(relative(root, path)));
    }
  };
  if (existsSync(join(root, dir))) walk(join(root, dir));
  return out.sort();
}

const kindOf = (app: string): 'web' | 'backend' | 'cli' =>
  app === 'web' ? 'web' : CLI_APPS.includes(app) ? 'cli' : 'backend';

// the feature a path is in (apps/<a>/src/features/<f>/...) and the path inside it; an index is '' or index.ts(x)
function featureOf(rel: string): { app: string; feature: string; inner: string } | undefined {
  const m = /^apps\/([\w-]+)\/src\/features\/([\w-]+)(?:\/(.*))?$/.exec(rel);
  return m ? { app: m[1] ?? '', feature: m[2] ?? '', inner: m[3] ?? '' } : undefined;
}

// where a relative, @/ or # import points, as a repo-relative path
function targetOf(aliases: readonly [string, string][], file: string, spec: string): string | undefined {
  if (spec.startsWith('.')) return posix(normalize(join(dirname(file), spec)));
  return aliasTarget(aliases, file, spec);
}

function layout(app: string, rel: string, src: string): Violation | undefined {
  const first = rel.split('/')[0] ?? '';
  const kind = kindOf(app);
  const folders = FOLDERS[kind] ?? [];
  const ok = folders.includes(first) && rel.includes('/');
  const main = kind === 'cli' && rel === 'main.ts';
  if (ok || main) return undefined;
  const allowed = kind === 'cli' ? `${folders.join('/, ')}/ or main.ts` : `${folders.join('/, ')}/`;
  return {
    place: `apps/${app}`,
    feature: '(src root)',
    rule: 'loose-file',
    file: `${src}/${rel}`,
    why: `src holds only ${allowed}`,
  };
}

function backendFeatures(root: string, app: string): Violation[] {
  const out: Violation[] = [];
  const dir = `apps/${app}/src/features`;
  if (!existsSync(join(root, dir))) return out;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const base = { place: `apps/${app}`, feature: entry.name };
    const folder = `${dir}/${entry.name}`;
    const inFolder = readdirSync(join(root, folder), { withFileTypes: true });
    // a folder of one target's own code (features/<f>/<target>/), until the feature is merged for all of them
    const sides = inFolder.filter((e) => e.isDirectory() && BACKEND_TARGETS.has(e.name)).map((e) => e.name);
    for (const side of sides)
      out.push({
        ...base,
        rule: 'unmerged',
        file: `${folder}/${side}`,
        why: `the ${side} target's code sits beside the feature's; merge it into the feature`,
      });
    // the feature itself, and each folder of a target's code as the feature that target had
    for (const where of [folder, ...sides.map((s) => `${folder}/${s}`)]) {
      if (where === folder && sides.length > 0) continue;
      const own = readdirSync(join(root, where), { withFileTypes: true }).filter((e) => e.isFile());
      if (!own.some((e) => SERVICE_FILE.test(e.name)))
        out.push({ ...base, rule: 'no-service', file: where, why: 'the feature has no service' });
      for (const e of own.filter((f) => SERVICE_FILE.test(f.name) || REPOSITORY_FILE.test(f.name))) {
        const file = `${where}/${e.name}`;
        if (!EFFECT_SERVICE.test(readFileSync(join(root, file), 'utf8')))
          out.push({ ...base, rule: 'not-effect', file, why: 'declares no Context.Service class' });
      }
    }
  }
  return out;
}

function consoleCalls(root: string, place: string, file: string): Violation[] {
  const text = readFileSync(join(root, file), 'utf8');
  if (!text.includes('console.')) return [];
  // the transpiler drops the comments, so a word in one is not a call
  const lines = transpilerFor(file).transformSync(text).split('\n');
  const feature = featureOf(file)?.feature ?? '(outside features)';
  return lines.flatMap((line) =>
    CONSOLE.test(line)
      ? [{ place, feature, rule: 'console' as const, file, why: `${line.trim()} (backend logs go through evlog)` }]
      : [],
  );
}

const MOCKED = /\b(?:mock\.module|vi\.mock|vi\.doMock|vi\.importActual)\(\s*['"](\.\.\/[^'"]*)['"]/g;

// Code imports through an alias (@/ in an app's src, #<name>/ in the root's package.json `imports`), never a path that
// climbs out of its folder.
function relativeImports(root: string, place: string, feature: string, file: string): Violation[] {
  const text = readFileSync(join(root, file), 'utf8');
  if (!text.includes('../')) return [];
  const climbed = transpilerFor(file)
    .scanImports(text)
    .map((i) => i.path)
    .filter((path) => path.startsWith('../'));
  const mocked = [...text.matchAll(MOCKED)].map((m) => m[1] ?? '');
  return [...climbed, ...mocked].map((path) => ({
    place,
    feature,
    rule: 'relative-import' as const,
    file,
    why: `imports ${path}; climbing imports go through the @/ alias (an app's src) or the root's #<name>/ imports (tests)`,
  }));
}

function imports(root: string, aliases: readonly [string, string][], app: string, file: string): Violation[] {
  const out: Violation[] = [];
  const here = featureOf(file);
  // an entry is src/entry/<target>.ts, or one of the agent commands, src/entry/agent-tools/<command>.ts
  const named = /^apps\/backend\/src\/entry\/(?:(agent-tools)\/[\w-]+|([\w-]+))\.ts$/.exec(file);
  const entry = named?.[1] ?? named?.[2];
  // the web app's shell loads a feature's screen lazily, by its path
  const lazy = file.startsWith('apps/web/src/app/');
  out.push(...relativeImports(root, `apps/${app}`, here?.feature ?? '(outside features)', file));
  for (const { path, kind } of transpilerFor(file).scanImports(readFileSync(join(root, file), 'utf8'))) {
    const to = targetOf(aliases, file, path);
    const there = to ? featureOf(to) : undefined;
    if (!there || (here && here.app === there.app && here.feature === there.feature)) continue;
    const base = { place: `apps/${app}`, feature: here?.feature ?? '(outside features)', file };
    // a target's folder in a feature (features/<f>/<target>/) has its own index
    const [first = '', ...more] = there.inner.split('/');
    const inner =
      there.app === 'backend' && BACKEND_TARGETS.has(first) && more.length > 0 ? more.join('/') : there.inner;
    // a CLI's main.ts and a command compose the features' commands, which no index exports (that would loop the indexes)
    const composes = CLI_APPS.includes(app) && inner === 'command.ts' && /(?:^|\/)(?:main|command)\.ts$/.test(file);
    if (!/^(?:index(?:\.tsx?)?)?$/.test(inner) && !(lazy && kind === 'dynamic-import') && !composes)
      out.push({
        ...base,
        rule: 'deep-import',
        why: `imports ${path}; a feature is reached only through its index.ts`,
      });
    if (entry !== undefined && !(ENTRIES[entry] ?? []).includes(there.feature))
      out.push({
        ...base,
        rule: 'entry-import',
        why: `entry ${entry} composes ${there.feature}, which it does not serve`,
      });
  }
  return out;
}

export function check(root: string): Violation[] {
  const out: Violation[] = [];
  const apps = existsSync(join(root, 'apps'))
    ? readdirSync(join(root, 'apps'), { withFileTypes: true }).filter((e) => e.isDirectory())
    : [];
  const aliases = aliasesOf(root);
  for (const { name: app } of apps) {
    const src = `apps/${app}/src`;
    if (!TARGET_APPS.includes(app))
      out.push({
        place: `apps/${app}`,
        feature: '(app)',
        rule: 'extra-app',
        file: `apps/${app}`,
        why: `the target apps are ${TARGET_APPS.join(', ')}; its features move into apps/backend`,
      });
    for (const file of sources(root, src)) {
      const v = layout(app, relative(src, file), src);
      if (v) out.push(v);
      out.push(...imports(root, aliases, app, file));
      if (kindOf(app) === 'backend') out.push(...consoleCalls(root, `apps/${app}`, file));
    }
    if (kindOf(app) === 'backend') out.push(...backendFeatures(root, app));
  }
  for (const file of sources(root, 'tests')) {
    const folder = file.split('/')[1] ?? '';
    out.push(...relativeImports(root, `tests/${folder}`, '(tests)', file));
  }
  for (const pkg of BACKEND_PACKAGES) {
    for (const file of sources(root, `${pkg}/src`)) out.push(...consoleCalls(root, pkg, file));
  }
  return out;
}

export function report(found: Violation[]): string {
  const lines: string[] = [];
  const places = [...new Set(found.map((v) => v.place))].sort();
  for (const place of places) {
    const mine = found.filter((v) => v.place === place);
    lines.push(`${place}: ${mine.length}`);
    for (const feature of [...new Set(mine.map((v) => v.feature))].sort()) {
      const inFeature = mine.filter((v) => v.feature === feature);
      lines.push(`  ${feature}: ${inFeature.length}`);
      for (const v of inFeature) lines.push(`    ${v.rule}: ${v.file}: ${v.why}`);
    }
  }
  const rules = [...new Set(found.map((v) => v.rule))].sort();
  lines.push('', ...rules.map((r) => `${r}: ${found.filter((v) => v.rule === r).length}`));
  return lines.join('\n');
}

export function recorded(root: string): number {
  const file = join(root, COUNT_FILE);
  return existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const root = resolve(args.find((a) => !a.startsWith('--')) ?? join(import.meta.dir, '..'));
  const found = check(root);
  const total = found.length;
  process.stdout.write(`${report(found)}\n`);
  if (args.includes('--record')) {
    writeFileSync(join(root, COUNT_FILE), `${total}\n`);
    process.stdout.write(`arch-check: recorded ${total}\n`);
    process.exit(0);
  }
  const was = recorded(root);
  if (total > was) {
    process.stderr.write(`arch-check: ${total} violation(s), ${total - was} more than the recorded ${was}\n`);
    process.exit(1);
  }
  const lower = total < was ? `; ${was - total} fewer than recorded: bun scripts/arch-check.ts --record` : '';
  process.stdout.write(`arch-check: ${total} violation(s), recorded ${was}${lower}\n`);
}
