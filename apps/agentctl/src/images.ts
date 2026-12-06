// The agentlab images: built locally (agentlab/<name>:latest, never pulled) or pulled from the [images] registry. Every
// image builds with the repo root as its context, on the Bun the release names (.bun-version). Each built image is
// labelled with what it was built from (the release and its build arguments), so an update with nothing new builds
// nothing and so deploys nothing.
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Cluster } from './config.ts';
import * as pins from './pins.ts';
import { progress } from './steps.ts';
import { Failed, isDir, isFile, readText, REPO, run, say, TimeoutExpired, type Plan } from './util.ts';

export const IMAGE_NAMES = ['agent', 'gate', 'hub', 'companion', 'docket', 'channels'] as const;
export type ImageName = (typeof IMAGE_NAMES)[number];
export const DOCKERFILES: Record<ImageName, string> = {
  agent: 'image/Dockerfile',
  gate: 'apps/gate/Dockerfile',
  hub: 'apps/hub/Dockerfile',
  companion: 'apps/companion/Dockerfile',
  docket: 'apps/docket/Dockerfile',
  channels: 'apps/channels/Dockerfile',
};

export function ref(cfg: Cluster, name: ImageName): string {
  if (cfg.images.registry) return `${cfg.images.registry}/agentlab-${name}:${cfg.images.tag || 'latest'}`;
  return `agentlab/${name}:latest`;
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

export const SOURCE_LABEL = 'agentlab.source';
const RELEASE_NAME = /^[0-9a-f]{40}-[\w-]+$/; // <commit>-<overlay sum or none>, as the launcher names a release

// The release this code runs from by name (the commit and the accepted dependency overlay); a checkout run from source
// is named by its commit while it has no changes, else null and its images always build.
export function releaseName(repo: string = REPO): string | null {
  let real: string;
  try {
    real = realpathSync(repo);
  } catch {
    return null;
  }
  if (RELEASE_NAME.test(basename(real))) return basename(real);
  const [rc, commit] = run(['git', '-C', repo, 'rev-parse', 'HEAD'], { check: false });
  const [dirtyRc, dirty] = run(['git', '-C', repo, 'status', '--porcelain'], { check: false });
  return rc === 0 && dirtyRc === 0 && !dirty ? commit.trim() : null;
}

// The label value for an image built from `release` with these build arguments.
export function sourceKey(release: string, name: ImageName, args: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([release, DOCKERFILES[name], args]))
    .digest('hex')
    .slice(0, 32);
}

function labelOf(image: string, label: string): string {
  const [rc, out] = run(['docker', 'image', 'inspect', '-f', `{{index .Config.Labels "${label}"}}`, image], {
    check: false,
  });
  return rc === 0 ? out.trim() : '';
}

// agentlab/valkey:<version>, the Valkey the agent image copies.
function valkeyImage(cfg: Cluster): string {
  return `agentlab/valkey:${valkeyVersion(cfg)}`;
}

// The build arguments an image builds with now (the agent's name the Valkey image, built only when it builds).
function buildArgs(cfg: Cluster, name: ImageName): string[] {
  const args = ['--build-arg', `BUN_VERSION=${bunVersion()}`];
  if (name === 'agent') {
    const b = pins.builds(cfg);
    args.push('--build-arg', `VALKEY_IMAGE=${valkeyImage(cfg)}`, '--build-arg', `REFRESH=${refreshWeek()}`);
    for (const [k, v] of Object.entries(pins.buildArgs(b))) args.push('--build-arg', `${k}=${v}`);
    args.push('--label', `${BUILDS_LABEL}=${JSON.stringify(b)}`);
  }
  return args;
}

// Whether the image on the host was built from this release with today's build arguments (the agent image's weekly
// REFRESH among them, so its system packages still renew once a week).
export function current(cfg: Cluster, name: ImageName, release: string | null = releaseName()): boolean {
  if (!release) return false;
  return labelOf(ref(cfg, name), SOURCE_LABEL) === sourceKey(release, name, buildArgs(cfg, name));
}

// The images the cluster needs that aren't built from this release yet.
export function stale(cfg: Cluster, names?: ImageName[]): ImageName[] {
  const release = releaseName();
  return (names ?? needed(cfg)).filter((n) => !current(cfg, n, release));
}

// agentlab/valkey:<version>: Valkey built from source, static (host/valkey/Dockerfile); the agent image copies it.
export async function buildValkey(cfg: Cluster, plan: Plan): Promise<string> {
  const version = valkeyVersion(cfg);
  const image = valkeyImage(cfg);
  if (present(image)) return image;
  await plan.do(`build ${image} from host/valkey/Dockerfile`, [
    'docker',
    'build',
    '--progress=plain', // a failure's log then ends with its cause, not only the step's command
    '-t',
    image,
    ...KEEP,
    '--build-arg',
    `VALKEY_VERSION=${version}`,
    join(REPO, 'host', 'valkey'),
  ]);
  return image;
}

// The companion template with its bun.lock (dist/companion-template): the launcher makes it with each release, and
// the companion image installs from it; a checkout running agentctl from source makes it here.
async function companionTemplate(plan: Plan): Promise<void> {
  if (isDir(join(REPO, 'dist', 'companion-template'))) return;
  await plan.do('build the companion template (dist/companion-template)', [
    process.execPath,
    join(REPO, 'apps', 'agentctl', 'src', 'prebuild.ts'),
  ]);
}

export const CODE_INDEX_IN_IMAGE = '/usr/local/bin/codebase-memory-mcp';

function imageId(image: string): string {
  const [rc, out] = run(['docker', 'image', 'inspect', '-f', '{{.Id}}', image], { check: false });
  return rc ? '' : out.trim();
}

// What the image's codebase-memory-mcp prints for --version, or null when it has none or it does not run.
export function codeIndexVersion(image: string): string | null {
  const cmd = ['docker', 'run', '--rm', '--network', 'none', '--entrypoint', CODE_INDEX_IN_IMAGE, image, '--version'];
  try {
    const [rc, out] = run(cmd, { check: false, timeout: 120 });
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

// Build the images: those missing (force false), every one (true), or those not built from this release ('stale').
// The images it built.
export async function build(
  cfg: Cluster,
  plan: Plan,
  names?: ImageName[],
  force: boolean | 'stale' = false,
): Promise<ImageName[]> {
  const release = releaseName();
  const built: ImageName[] = [];
  const todo = (names ?? needed(cfg)).filter((name) =>
    force === false ? !present(ref(cfg, name)) : force !== 'stale' || !current(cfg, name, release),
  );
  for (const [i, name] of todo.entries()) {
    const image = ref(cfg, name);
    progress({ done: i, total: todo.length, item: name });
    const dockerfile = join(REPO, DOCKERFILES[name]);
    if (!isFile(dockerfile)) throw new Failed(`${dockerfile} missing: cannot build ${image}`);
    const args = buildArgs(cfg, name);
    if (release) args.push('--label', `${SOURCE_LABEL}=${sourceKey(release, name, buildArgs(cfg, name))}`);
    if (name === 'agent') await buildValkey(cfg, plan);
    if (name === 'companion') await companionTemplate(plan);
    const before = name === 'agent' ? imageId(image) : '';
    await plan.do(`build ${image} from ${DOCKERFILES[name]}`, [
      'docker',
      'build',
      '--progress=plain',
      '-t',
      image,
      '-f',
      dockerfile,
      ...KEEP,
      ...args,
      REPO,
    ]);
    if (name === 'agent' && !plan.dry) checkCodeIndex(cfg, image, before);
    built.push(name);
    progress({ done: i + 1, total: todo.length, item: name });
  }
  return built;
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
  const missing = needed(cfg).filter((n) => force || !present(ref(cfg, n)));
  if (missing.length) await pull(cfg, plan, missing);
  else say('  images present');
}
