// The agentlab images: built locally (agentlab/<name>:latest, never pulled) or pulled from the [images] registry. Every
// image builds with the repo root as its context, on the Bun the release names (.bun-version).
import { join } from 'node:path';
import type { Cluster } from './config.ts';
import * as pins from './pins.ts';
import { Failed, isDir, isFile, readText, REPO, run, say, type Plan } from './util.ts';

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

// agentlab/valkey:<version>: Valkey built from source, static (host/valkey/Dockerfile); the agent image copies it.
export async function buildValkey(cfg: Cluster, plan: Plan): Promise<string> {
  const version = valkeyVersion(cfg);
  const image = `agentlab/valkey:${version}`;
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

export async function build(cfg: Cluster, plan: Plan, names?: ImageName[], force = false): Promise<void> {
  for (const name of names ?? needed(cfg)) {
    const image = ref(cfg, name);
    if (!force && present(image)) continue;
    const dockerfile = join(REPO, DOCKERFILES[name]);
    if (!isFile(dockerfile)) throw new Failed(`${dockerfile} missing: cannot build ${image}`);
    const args = ['--build-arg', `BUN_VERSION=${bunVersion()}`];
    if (name === 'agent') {
      const b = pins.builds(cfg);
      args.push(
        '--build-arg',
        `VALKEY_IMAGE=${await buildValkey(cfg, plan)}`,
        '--build-arg',
        `REFRESH=${refreshWeek()}`,
      );
      for (const [k, v] of Object.entries(pins.buildArgs(b))) args.push('--build-arg', `${k}=${v}`);
      args.push('--label', `${BUILDS_LABEL}=${JSON.stringify(b)}`);
    }
    if (name === 'companion') await companionTemplate(plan);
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
  }
}

export async function pull(cfg: Cluster, plan: Plan, names?: ImageName[]): Promise<void> {
  if (local(cfg)) throw new Failed('[images] registry is empty: images are built locally (agentctl images build)');
  for (const name of names ?? needed(cfg))
    await plan.do(`pull ${ref(cfg, name)}`, ['docker', 'pull', '-q', ref(cfg, name)]);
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
