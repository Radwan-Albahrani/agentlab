// agentlab's Docker in the agents' pool. Its BuildKit (@agentlab/platform/storage/docker BUILDER): a docker-container
// builder whose state, the build cache, is the build-cache folder in the pool, so the pool's cap holds it and its own
// GC keeps it to its share; agentctl's builds and the host agent's go through it. And the checks' cache volumes
// (scripts/check.sh, apps/web/test.sh), bound to folders in the pool's volumes folder. Where the pool can't hold them,
// Docker's own builder and store.
import { caps, gb, poolFolders } from '@agentlab/core/storage';
import { BUILDER, BUILDER_VOLUME, POOL_LABEL } from '@agentlab/platform/storage/docker';
import { mkdirSync } from 'node:fs';
import type { Cluster } from '../../../utils/config.ts';
import { differs, exists, type Plan, run, sizeBytes, writeAtomic } from '../../../utils/util.ts';

function inPool(cfg: Cluster, name: 'build-cache' | 'volumes'): string {
  return poolFolders(cfg.data, '').find(([n]) => n === name)?.[2] ?? '';
}

// Its state: the build-cache folder in the pool.
export function state(cfg: Cluster): string {
  return inPool(cfg, 'build-cache');
}

// BUILDX_CONFIG: buildx's record of its builders, shared by agentctl's runs and the host agent's (whose HOME differs).
export function configDir(cfg: Cluster): string {
  return `${cfg.data}/state/buildx`;
}

export function on(cfg: Cluster): boolean {
  return cfg.storage.mode === 'shared' && Boolean(cfg.storage.pool_size);
}

// Whether apply has made the builder yet: an update builds before it applies, so the first one after the move can't use it.
export function made(cfg: Cluster): boolean {
  return exists(`${configDir(cfg)}/instances/${BUILDER}`);
}

// What a build's or a check's environment adds to use them: each only once it exists; nothing without a pool.
export function env(cfg: Cluster): Record<string, string> {
  if (!on(cfg)) return {};
  const volumes = inPool(cfg, 'volumes');
  return {
    ...(made(cfg) ? { BUILDX_CONFIG: configDir(cfg), BUILDX_BUILDER: BUILDER } : {}),
    ...(exists(volumes) ? { AGENTLAB_CHECK_VOLUMES: volumes } : {}),
  };
}

export function buildEnv(cfg: Cluster): Record<string, string | undefined> {
  return { ...process.env, ...env(cfg) };
}

// BuildKit's own GC keeps the cache to its share of the pool between agentctl's prunes.
export function buildkitd(cap: number): string {
  return (
    "# agentlab's BuildKit, written by agentctl apply: its cache kept to its share of the agents' pool.\n" +
    '[worker.oci]\n' +
    '  gc = true\n' +
    `  maxUsedSpace = "${Math.floor(cap / 1e6)}MB"\n`
  );
}

// On apply, once its folder is in the pool: its state volume bound to that folder, its GC at the cache's cap, and the
// builder made (a new config or folder makes it again; the cache in the pool stays).
export async function ensure(cfg: Cluster, plan: Plan): Promise<void> {
  const dir = state(cfg);
  if (!on(cfg) || !exists(dir)) return;
  const cap = caps(sizeBytes(cfg.storage.budget))['build-cache'];
  const toml = `${configDir(cfg)}/buildkitd.toml`;
  const text = buildkitd(cap);
  const e = buildEnv(cfg);
  const [rc, device] = run(['docker', 'volume', 'inspect', '-f', '{{index .Options "device"}}', BUILDER_VOLUME], {
    check: false,
  });
  const bound = rc === 0 && device.trim() === dir;
  const made = run(['docker', 'buildx', 'inspect', BUILDER], { check: false, env: e })[0] === 0;
  if (bound && made && !differs(toml, text)) return;
  await plan.do(
    `set up agentlab's BuildKit: its build cache in the agents' pool (${dir}), kept to ${gb(cap)}`,
    null,
    () => {
      mkdirSync(configDir(cfg), { recursive: true, mode: 0o700 });
      writeAtomic(toml, text);
      if (made) run(['docker', 'buildx', 'rm', '--keep-state', BUILDER], { check: false, env: e });
      if (!bound) {
        if (rc === 0) run(['docker', 'volume', 'rm', '-f', BUILDER_VOLUME], { check: false }); // Docker's store, not the pool
        run([
          'docker',
          'volume',
          'create',
          '--label',
          `${POOL_LABEL}=1`,
          '--opt',
          'type=none',
          '--opt',
          'o=bind',
          '--opt',
          `device=${dir}`,
          BUILDER_VOLUME,
        ]);
      }
      run(
        [
          'docker',
          'buildx',
          'create',
          '--name',
          BUILDER,
          '--driver',
          'docker-container',
          '--driver-opt',
          'default-load=true',
          '--buildkitd-config',
          toml,
        ],
        { env: e },
      );
    },
  );
}
