// The agentlab images: built locally (agentlab/<name>:latest, never pulled) or pulled from the [images] registry. Every
// image builds with the repo root as its context, on the Bun the release names (.bun-version).
import { join } from 'node:path';
import type { Cluster } from './config.ts';
import { Failed, isFile, readText, REPO, run, say, type Plan } from './util.ts';

export const IMAGE_NAMES = ['agent', 'gate', 'hub', 'companion', 'docket'] as const;
export type ImageName = (typeof IMAGE_NAMES)[number];
export const DOCKERFILES: Record<ImageName, string> = {
  agent: 'image/Dockerfile',
  gate: 'apps/gate/Dockerfile',
  hub: 'apps/hub/Dockerfile',
  companion: 'apps/companion/Dockerfile',
  docket: 'apps/docket/Dockerfile',
};

export function ref(cfg: Cluster, name: ImageName): string {
  if (cfg.images.registry) return `${cfg.images.registry}/agentlab-${name}:${cfg.images.tag || 'latest'}`;
  return `agentlab/${name}:latest`;
}

export function local(cfg: Cluster): boolean {
  return !cfg.images.registry;
}

// The images the cluster runs; an agent with its own `image` doesn't need ours.
export function needed(cfg: Cluster): ImageName[] {
  const agent: ImageName[] = cfg.agents.some((a) => !a.image) ? ['agent'] : [];
  return [...agent, 'gate', 'hub', 'docket', ...(cfg.companions.length ? (['companion'] as const) : [])];
}

export function present(image: string): boolean {
  return run(['docker', 'image', 'inspect', image], { check: false })[0] === 0;
}

export function bunVersion(): string {
  return (readText(join(REPO, '.bun-version')) ?? '').trim();
}

export async function build(cfg: Cluster, plan: Plan, names?: ImageName[], force = false): Promise<void> {
  for (const name of names ?? needed(cfg)) {
    const image = ref(cfg, name);
    if (!force && present(image)) continue;
    const dockerfile = join(REPO, DOCKERFILES[name]);
    if (!isFile(dockerfile)) throw new Failed(`${dockerfile} missing: cannot build ${image}`);
    const args = ['--build-arg', `BUN_VERSION=${bunVersion()}`];
    await plan.do(`build ${image} from ${DOCKERFILES[name]}`, [
      'docker',
      'build',
      '-q',
      '-t',
      image,
      '-f',
      dockerfile,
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
