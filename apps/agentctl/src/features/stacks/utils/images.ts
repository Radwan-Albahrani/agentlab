// The agentlab images: built locally (agentlab/<name>:latest, or :runtime for those that hold no app code; never pulled)
// or pulled from the [images] registry. Every image builds with the repo root as its context, on the Bun the release
// names (.bun-version). Each built image is labelled with what it was built from (a hash of its input files and build
// arguments), so an update builds only the images its change reaches, and deploys only those.
import { SOURCE_LABEL } from '@agentlab/platform/storage/docker';
import { workspaceMembers, type Member } from '@agentlab/platform/workspace';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as builder from './builder.ts';
import type { Cluster } from '../../../utils/config.ts';
import * as pins from './pins.ts';
import { progress } from '../../../utils/steps.ts';
import { hashTree } from '../../../utils/treehash.ts';
import {
  Failed,
  isDir,
  isFile,
  readText,
  REPO,
  run,
  runAsync,
  say,
  TimeoutExpired,
  type Plan,
} from '../../../utils/util.ts';

export const IMAGE_NAMES = ['agent', 'gate', 'hub', 'companion', 'docket', 'channels'] as const;
export type ImageName = (typeof IMAGE_NAMES)[number];
export const DOCKERFILES: Record<ImageName, string> = {
  agent: 'image/Dockerfile',
  gate: 'apps/backend/docker/gate.Dockerfile',
  hub: 'apps/backend/docker/hub.Dockerfile',
  companion: 'apps/backend/docker/companion.Dockerfile',
  docket: 'apps/backend/docker/docket.Dockerfile',
  channels: 'apps/backend/docker/channels.Dockerfile',
};

// The images that hold only their runtime: their code is the current release, mounted into the container (release.ts).
// Their own tag, so the images from before that (agentlab/<name>:latest, code inside) stay on the host for a rollback
// to a release from before.
export const RUNTIME_ONLY: ReadonlySet<ImageName> = new Set(['agent', 'gate', 'hub', 'docket', 'channels']);

export function ref(cfg: Cluster, name: ImageName): string {
  if (cfg.images.registry) return `${cfg.images.registry}/agentlab-${name}:${cfg.images.tag || 'latest'}`;
  return `agentlab/${name}:${RUNTIME_ONLY.has(name) ? 'runtime' : 'latest'}`;
}

export function local(cfg: Cluster): boolean {
  return !cfg.images.registry;
}

// The images the cluster runs; an agent with its own `image` doesn't need ours. A companion talks through its person's
// channels service, so that runs wherever there is a channel or a companion.
export function needed(cfg: Cluster): ImageName[] {
  const agent: ImageName[] = cfg.agents.some((a) => !a.image) ? ['agent'] : [];
  const channels: ImageName[] = cfg.channels.length || cfg.companions.length ? ['channels'] : [];
  return [...agent, 'gate', 'hub', 'docket', ...(cfg.companions.length ? (['companion'] as const) : []), ...channels];
}

// Whether `image` is one agentlab builds on the host (agentlab/<name>, valkey too), never one to pull.
export function builtHere(image: string): boolean {
  return image.startsWith('agentlab/');
}

export function present(image: string): boolean {
  return run(['docker', 'image', 'inspect', image], { check: false })[0] === 0;
}

export function bunVersion(): string {
  return (readText(join(REPO, '.bun-version')) ?? '').trim();
}

// The Valkey version the stacks' image names (the dependency upgrade moves it); the agent image builds the same one.
export function valkeyVersion(cfg: Cluster): string {
  return /:(\d+\.\d+\.\d+)/.exec(pins.image(cfg, 'valkey'))?.[1] ?? '';
}

// The ISO week (2026-W49): the agent image's system packages (gh, Chrome, Docker, Debian's fixes) are fetched afresh
// once a week, since Docker's layer cache would otherwise keep the first build's forever.
export function refreshWeek(at = new Date()): string {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export const PREVIOUS_AGENT = 'agentlab/agent:previous';
export const BUILDS_LABEL = 'agentlab.builds';
// Coolify's nightly cleanup removes every tagged image no container runs unless it carries this label, which took
// images built for a deploy that had not started yet.
export const KEEP = ['--label', 'coolify.managed=true'];

// The build pins an image was built from (its label), or null for an image without them.
export function builtFrom(image: string): Record<string, string> | null {
  const [rc, out] = run(['docker', 'image', 'inspect', '-f', `{{index .Config.Labels "${BUILDS_LABEL}"}}`, image], {
    check: false,
  });
  if (rc !== 0) return null;
  try {
    const got = JSON.parse(out.trim()) as unknown;
    return typeof got === 'object' && got !== null ? (got as Record<string, string>) : null;
  } catch {
    return null;
  }
}

// Keep the agent image about to be replaced as agentlab/agent:previous (a rollback re-tags it); its build pins.
export function keepPrevious(cfg: Cluster): Record<string, string> | null {
  const current = ref(cfg, 'agent');
  if (!local(cfg) || !present(current)) return null;
  run(['docker', 'tag', current, PREVIOUS_AGENT]);
  return builtFrom(PREVIOUS_AGENT) ?? {};
}

export { SOURCE_LABEL };

// The workspace members an image runs (with every member they depend on); the companion image installs from the
// template instead, and the runtime-only images run none: their members are the release's.
const RUNS: Record<ImageName, string[]> = {
  agent: [],
  gate: [],
  hub: [],
  docket: [],
  channels: [],
  companion: [],
};
// What else of the repo its Dockerfile copies.
const ALSO: Record<ImageName, string[]> = {
  agent: ['image'],
  gate: [],
  hub: [],
  docket: [],
  channels: [],
  companion: ['apps/backend/docker/companion-launcher.ts'],
};

// What the companion image installs from: the template's manifests and lock. Its code is the companion's checkout
// (template.ts merges the template into it and restarts it), so a change of code alone never rebuilds the image.
const TEMPLATE = 'dist/companion-template';
function templateInstall(repo: string): string[] {
  const packages = join(repo, TEMPLATE, 'packages');
  const members = isDir(packages) ? readdirSync(packages).map((d) => `${TEMPLATE}/packages/${d}/package.json`) : [];
  return [
    `${TEMPLATE}/package.json`,
    `${TEMPLATE}/apps/backend/package.json`,
    `${TEMPLATE}/bun.lock`,
    `${TEMPLATE}/bunfig.toml`,
    ...members,
  ];
}
// Every workspace install reads these and each member's package.json.
const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

// Each workspace member by package name.
function members(repo: string): Map<string, Member> {
  return new Map(workspaceMembers(repo).map((m) => [m.name, m]));
}

// The member folders an image's code is made of: those it runs and every one they depend on, transitively (imports
// follow package.json, scripts/boundaries.ts).
export function memberDirs(repo: string, runs: readonly string[]): string[] {
  const all = members(repo);
  const byDir = new Map([...all.values()].map((m) => [m.dir, m]));
  const seen = new Set<string>();
  const visit = (dir: string): void => {
    const m = byDir.get(dir);
    if (!m || seen.has(dir)) return;
    seen.add(dir);
    for (const d of m.deps) visit(all.get(d)?.dir ?? '');
  };
  for (const dir of runs) visit(dir);
  return [...seen].sort();
}

// The repo paths an image is built from: its Dockerfile, .dockerignore, the workspace's install files and every
// member's package.json (bun install reads them all), its members' folders and what else its Dockerfile copies.
export function inputs(name: ImageName, repo: string = REPO): string[] {
  const out = [DOCKERFILES[name], '.dockerignore', ...ALSO[name]];
  if (name === 'companion') out.push(...templateInstall(repo));
  if (RUNS[name].length) {
    out.push(...WORKSPACE_FILES, ...memberDirs(repo, RUNS[name]));
    for (const m of members(repo).values()) out.push(`${m.dir}/package.json`);
  }
  return [...new Set(out)].sort();
}

// The label value for an image: a hash of its build arguments and the content of every file it is built from, so a
// release that changes none of them builds (and so deploys) nothing new.
export function sourceKey(name: ImageName, args: readonly string[], repo: string = REPO): string {
  return hashTree(repo, inputs(name, repo), [DOCKERFILES[name], args]);
}

// {image: its id and source label} for those of `images` that are on the host, asked of Docker in one call.
function onHost(images: readonly string[]): Map<string, { id: string; label: string }> {
  const format = `{{join .RepoTags " "}}\t{{.Id}}\t{{index .Config.Labels "${SOURCE_LABEL}"}}`;
  const [, out] = run(['docker', 'image', 'inspect', '-f', format, ...images], { check: false });
  const found = new Map<string, { id: string; label: string }>();
  for (const line of out.split('\n')) {
    const [tags, id, label] = line.split('\t');
    if (id === undefined || label === undefined) continue; // Docker's complaint about an image that is not there
    for (const tag of (tags ?? '').split(' ')) if (images.includes(tag)) found.set(tag, { id, label: label.trim() });
  }
  return found;
}

// The id of each image the cluster needs ('' for one not on the host), in the order of needed(): what a deploy runs.
export function ids(cfg: Cluster): string[] {
  const names = needed(cfg);
  const there = onHost(names.map((n) => ref(cfg, n)));
  return names.map((n) => there.get(ref(cfg, n))?.id ?? '');
}

// agentlab/valkey:<version>, the Valkey the agent image copies.
function valkeyImage(cfg: Cluster): string {
  return `agentlab/valkey:${valkeyVersion(cfg)}`;
}

// The agent commands (their entry files in apps/backend/src/entry/agent-tools), whose bundles in the release the agent
// image links into /usr/local/bin: the image is rebuilt when one is added or removed, never when one changes.
export function agentCommands(repo: string = REPO): string[] {
  return readdirSync(join(repo, 'apps', 'backend', 'src', 'entry', 'agent-tools'))
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => f.slice(0, -3))
    .toSorted();
}

// The build arguments an image builds with now (the agent's name the Valkey image, built only when it builds).
function buildArgs(cfg: Cluster, name: ImageName): string[] {
  const args = ['--build-arg', `BUN_VERSION=${bunVersion()}`];
  if (name === 'agent') {
    const b = pins.builds(cfg);
    args.push('--build-arg', `VALKEY_IMAGE=${valkeyImage(cfg)}`, '--build-arg', `REFRESH=${refreshWeek()}`);
    args.push('--build-arg', `COMMANDS=${agentCommands().join(' ')}`);
    for (const [k, v] of Object.entries(pins.buildArgs(b))) args.push('--build-arg', `${k}=${v}`);
    args.push('--label', `${BUILDS_LABEL}=${JSON.stringify(b)}`);
  }
  return args;
}

// The images (of `names`, else those the cluster needs) that are not on the host at all.
export function absent(cfg: Cluster, names?: ImageName[]): ImageName[] {
  const all = names ?? needed(cfg);
  const there = onHost(all.map((n) => ref(cfg, n)));
  return all.filter((n) => !there.has(ref(cfg, n)));
}

// The images (of `names`, else those the cluster needs) not built from this code yet: an image is built from these
// files with today's build arguments (the agent image's weekly REFRESH among them, so its system packages still renew
// once a week) when its label says so. The keys come from the files and one call to Docker, so an image that is
// current costs no build.
export function stale(cfg: Cluster, names?: ImageName[]): ImageName[] {
  const all = names ?? needed(cfg);
  const there = onHost(all.map((n) => ref(cfg, n)));
  return all.filter((n) => there.get(ref(cfg, n))?.label !== sourceKey(n, buildArgs(cfg, n)));
}

// agentlab/valkey:<version>: Valkey built from source, static (host/valkey/Dockerfile); the agent image copies it.
export async function buildValkey(cfg: Cluster, plan: Plan): Promise<string> {
  const version = valkeyVersion(cfg);
  const image = valkeyImage(cfg);
  if (present(image)) return image;
  const cmd = [
    'docker',
    'build',
    '--progress=plain', // a failure's log then ends with its cause, not only the step's command
    '-t',
    image,
    ...KEEP,
    '--build-arg',
    `VALKEY_VERSION=${version}`,
    join(REPO, 'host', 'valkey'),
  ];
  const what = `build ${image} from host/valkey/Dockerfile`;
  if (plan.dry) await plan.do(what, cmd);
  else await plan.do(what, null, () => runAsync(cmd, { env: builder.buildEnv(cfg), timeout: BUILD_TIMEOUT_S }));
  return image;
}

// The companion template with its bun.lock (dist/companion-template): the launcher makes it with each release, and
// the companion image installs from it; a checkout running agentctl from source makes it here.
async function companionTemplate(plan: Plan): Promise<void> {
  if (isDir(join(REPO, 'dist', 'companion-template'))) return;
  await plan.do('build the companion template (dist/companion-template)', [
    process.execPath,
    join(REPO, 'apps', 'agentctl', 'src', 'features', 'companions', 'utils', 'prebuild.ts'),
  ]);
}

export const CODE_INDEX_IN_IMAGE = '/usr/local/bin/codebase-memory-mcp';

function imageId(image: string): string {
  const [rc, out] = run(['docker', 'image', 'inspect', '-f', '{{.Id}}', image], { check: false });
  return rc ? '' : out.trim();
}

const codeIndexVersionCommand = (image: string): string[] => [
  'docker',
  'run',
  '--rm',
  '--network',
  'none',
  '--entrypoint',
  CODE_INDEX_IN_IMAGE,
  image,
  '--version',
];

// What the image's codebase-memory-mcp prints for --version, or null when it has none or it does not run.
export function codeIndexVersion(image: string): string | null {
  try {
    const [rc, out] = run(codeIndexVersionCommand(image), { check: false, timeout: 120 });
    return rc ? null : out.trim();
  } catch (error) {
    if (error instanceof TimeoutExpired) return null;
    throw error;
  }
}

// The same, side by side with other places' checks.
export async function codeIndexVersionAsync(image: string): Promise<string | null> {
  try {
    const [rc, out] = await runAsync(codeIndexVersionCommand(image), { check: false, timeout: 120 });
    return rc ? null : out.trim();
  } catch (error) {
    if (error instanceof TimeoutExpired) return null;
    throw error;
  }
}

// Every agent's chats ask the code index, so an agent image without the pinned codebase-memory-mcp never keeps the tag:
// it goes back to the image before (if any) and the build fails (an update's build then holds the new pin, rollout.ts).
function checkCodeIndex(cfg: Cluster, image: string, before: string): void {
  const want = pins.codeIndexVersion(pins.builds(cfg));
  const got = codeIndexVersion(image);
  if (pins.names(got, want)) return;
  if (before) run(['docker', 'tag', before, image], { check: false });
  throw new Failed(
    `${image} does not run codebase-memory-mcp ${want} (${CODE_INDEX_IN_IMAGE} --version: ${got ?? 'missing or failed'}); ` +
      `${before ? 'the tag is back on the image before' : 'no image before it to keep'}. See the build log above`,
  );
}

// Builds at once: Docker runs each one's own stages side by side already, and the host's memory has to hold them all.
export const BUILDS_AT_ONCE = 2;

// One image build's limit: the agent image from cold takes over runAsync's default 10 minutes on a busy host.
export const BUILD_TIMEOUT_S = 3600;

// [step, of] from a line of `docker build --progress=plain` that starts a Dockerfile step ("#57 [stage-5 31/31] RUN ..."),
// else null.
export function buildStep(line: string): [number, number] | null {
  const m = /^#\d+ \[[^\]]*?(\d+)\/(\d+)\]/.exec(line);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// Build the images: those missing (force false), every one (true), or those not built from this code ('stale'), up to
// BUILDS_AT_ONCE at a time. The images it built, in the order asked; the first failure once the builds running end.
export async function build(
  cfg: Cluster,
  plan: Plan,
  names?: ImageName[],
  force: boolean | 'stale' = false,
): Promise<ImageName[]> {
  const all = names ?? needed(cfg);
  const todo = force === 'stale' ? stale(cfg, all) : force ? all : absent(cfg, all);
  const built = new Set<ImageName>();
  let next = 0;
  const failures: Error[] = [];
  const one = async (name: ImageName): Promise<void> => {
    const image = ref(cfg, name);
    const dockerfile = join(REPO, DOCKERFILES[name]);
    if (!isFile(dockerfile)) throw new Failed(`${dockerfile} missing: cannot build ${image}`);
    if (name === 'agent') await buildValkey(cfg, plan);
    if (name === 'companion') await companionTemplate(plan);
    const args = buildArgs(cfg, name);
    args.push('--label', `${SOURCE_LABEL}=${sourceKey(name, buildArgs(cfg, name))}`);
    const before = name === 'agent' ? imageId(image) : '';
    const cmd = ['docker', 'build', '--progress=plain', '-t', image, '-f', dockerfile, ...KEEP, ...args, REPO];
    const what = `build ${image} from ${DOCKERFILES[name]}`;
    if (plan.dry) await plan.do(what, cmd);
    else {
      // the step Docker is at, so a long build shows it is going on
      const onLine = (line: string): void => {
        const step = buildStep(line);
        if (step) progress({ done: built.size, total: todo.length, item: `${name} step ${step[0]}/${step[1]}` });
      };
      await plan.do(what, null, () => runAsync(cmd, { env: builder.buildEnv(cfg), timeout: BUILD_TIMEOUT_S, onLine }));
    }
    if (name === 'agent' && !plan.dry) checkCodeIndex(cfg, image, before);
    built.add(name);
    progress({ done: built.size, total: todo.length, item: name });
  };
  const worker = async (): Promise<void> => {
    while (next < todo.length && !failures.length) {
      const name = todo[next++] as ImageName;
      try {
        await one(name);
      } catch (error) {
        failures.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
  };
  const [first] = todo;
  if (first) progress({ done: 0, total: todo.length, item: first });
  await Promise.all(Array.from({ length: Math.min(BUILDS_AT_ONCE, todo.length) }, worker));
  if (failures[0]) throw failures[0];
  return todo.filter((n) => built.has(n));
}

export async function pull(cfg: Cluster, plan: Plan, names?: ImageName[]): Promise<void> {
  if (local(cfg)) throw new Failed('[images] registry is empty: images are built locally (agentctl images build)');
  for (const name of names ?? needed(cfg)) {
    const image = ref(cfg, name);
    if (plan.dry) await plan.do(`pull ${image}`, ['docker', 'pull', '-q', image]);
    else await plan.do(`pull ${image}`, null, () => pullOne(image, name));
  }
}

export const DOCKER_SOCKET = '/var/run/docker.sock';

// Docker's pull stream summed over its layers: the bytes downloaded of the bytes to download, and its error if any.
export class PullProgress {
  private readonly layers = new Map<string, [number, number]>();
  error = '';

  add(event: unknown): void {
    if (typeof event !== 'object' || event === null) return;
    const e = event as {
      status?: string;
      id?: string;
      error?: string;
      progressDetail?: { current?: number; total?: number };
    };
    if (e.error) this.error = e.error;
    if (!e.id) return;
    const at = this.layers.get(e.id);
    if (e.status === 'Downloading' && e.progressDetail?.total) {
      this.layers.set(e.id, [e.progressDetail.current ?? 0, e.progressDetail.total]);
    } else if (at && (e.status === 'Download complete' || e.status === 'Pull complete')) at[0] = at[1];
  }

  get done(): number {
    return [...this.layers.values()].reduce((n, [d]) => n + d, 0);
  }

  get total(): number {
    return [...this.layers.values()].reduce((n, [, t]) => n + t, 0);
  }
}

// name:tag (or name@digest) as the Engine API takes it.
export function splitRef(image: string): [string, string] {
  const at = image.indexOf('@');
  if (at >= 0) return [image.slice(0, at), image.slice(at + 1)];
  const colon = image.lastIndexOf(':');
  return colon > image.lastIndexOf('/') ? [image.slice(0, colon), image.slice(colon + 1)] : [image, 'latest'];
}

// One pull, through the Docker socket so its bytes show as it goes. A registry that wants a login (the CLI holds
// those), or no socket, goes through `docker pull`.
export async function pullOne(image: string, item: string, socket = DOCKER_SOCKET): Promise<void> {
  const cli = (): void => {
    run(['docker', 'pull', '-q', image]);
  };
  const res = existsSync(socket) ? await engine(image, socket) : null;
  if (!res?.ok || !res.body) {
    cli();
    return;
  }
  const p = new PullProgress();
  let rest = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    for (const l of lines) {
      try {
        p.add(JSON.parse(l));
      } catch {
        // not a JSON line: Docker sends none, nothing to count
      }
    }
    progress({ done: p.done, total: p.total, item, bytes: true });
  }
  if (!p.error) return;
  if (!/unauthorized|denied|authentication required/i.test(p.error)) {
    throw new Failed(`docker pull ${image} failed: ${p.error}`);
  }
  cli();
}

// The Engine API's pull, its progress streamed as JSON lines; null when the socket doesn't answer.
async function engine(image: string, socket: string): Promise<Response | null> {
  const [from, tag] = splitRef(image);
  const query = `fromImage=${encodeURIComponent(from)}&tag=${encodeURIComponent(tag)}`;
  try {
    return await fetch(`http://docker/images/create?${query}`, { method: 'POST', unix: socket });
  } catch {
    return null;
  }
}

export async function ensure(cfg: Cluster, plan: Plan, force = false): Promise<void> {
  if (local(cfg)) {
    await build(cfg, plan, undefined, force);
    return;
  }
  const missing = force ? needed(cfg) : absent(cfg);
  if (missing.length) await pull(cfg, plan, missing);
  else say('  images present');
}
