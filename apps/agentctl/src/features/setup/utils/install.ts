// `agentctl install`: one-time host setup via the host/install/ steps, then the images.
import { readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { cloudflare } from '../../network/index.ts';
import { portsOnly, privateNetwork, type Cluster } from '../../../utils/config.ts';
import { images } from '../../stacks/index.ts';
import * as preflight from './preflight.ts';
import {
  CHECKOUT,
  exists,
  Failed,
  Needs,
  needRoot,
  OUT,
  Plan,
  REPO,
  run,
  say,
  sizeBytes,
  warn,
} from '../../../utils/util.ts';

// Where the host runs agentctl and the host programs from (cli/agentctl, the launcher, keeps these current).
export const BUN = '/opt/agentlab/bun/current/bun';
export const RELEASE = '/opt/agentlab/releases/current';
// The host's Valkey (from the pinned image's binary, as agentlab-queue.service runs it), for queues outside Docker.
export const HOST_VALKEY = '/opt/agentlab/valkey/valkey-server';

export function stepEnv(cfg: Cluster, configPath: string): Record<string, string | undefined> {
  const total = sizeBytes(cfg.limits.total_memory);
  return {
    ...process.env,
    AGENTLAB_REPO: REPO,
    AGENTLAB_CHECKOUT: CHECKOUT,
    AGENTLAB_BUN: BUN,
    AGENTLAB_RELEASE: RELEASE,
    AGENTLAB_VALKEY: HOST_VALKEY,
    AGENTLAB_CONFIG: resolve(configPath),
    AGENTLAB_DATA: cfg.data,
    AGENTLAB_DEPLOY: cfg.deploy,
    AGENTLAB_ISOLATION: cfg.isolation,
    AGENTLAB_INGRESS: cfg.auth.ingress,
    AGENTLAB_CF_NETWORK: privateNetwork(cfg) ? 'private' : '',
    AGENTLAB_HUB_PORT: String(cfg.auth.hub_port),
    AGENTLAB_ANDROID: cfg.android.enabled ? '1' : '',
    AGENTLAB_SYSTEM_IMAGE: cfg.android.system_image,
    AGENTLAB_MEMORY_MAX: String(total),
    AGENTLAB_MEMORY_HIGH: String(Math.max(total - 2 * 2 ** 30, Math.floor(total * 0.9))),
    AGENTLAB_SERVE: portsOnly(cfg) ? '' : '1',
    AGENTLAB_COOLIFY_TOKEN: cfg.coolify.token_file,
    AGENTLAB_COOLIFY_URL: cfg.coolify.url,
    AGENTLAB_COOLIFY_DOMAIN: cfg.coolify_domain,
    AGENTLAB_ADMIN_EMAIL: cfg.auth.admins[0] ?? '',
    AGENTLAB_TUNNEL_TOKEN: `${cfg.data}/secrets/cloudflare-tunnel.token`,
    AGENTLAB_TUNNEL_PROTOCOL: cfg.cloudflare.protocol,
  };
}

// Re-render the host's systemd units on an installed host, e.g. the slice's cap after total_memory changes; the host's
// Valkey first, since a new release may name a new version and the queue unit runs it.
export function units(cfg: Cluster, configPath: string, plan: Plan): void {
  if (!exists('/etc/systemd/system/agentlab.slice')) return;
  if (plan.dry) {
    const [, out] = run(['bash', join(REPO, 'host', 'install', '70-units.sh')], {
      check: false,
      env: { ...stepEnv(cfg, configPath), AGENTLAB_DRY: '1' },
    });
    for (const line of out.split('\n')) if (line.startsWith('would') || line.startsWith('    ')) say(`  ${line}`);
    return;
  }
  for (const [step, only] of [
    ['15-valkey.sh', 'valkey'],
    ['70-units.sh', 'units'],
  ] as const) {
    const [rc, out] = run(['bash', join(REPO, 'host', 'install', step)], {
      check: false,
      env: stepEnv(cfg, configPath),
    });
    for (const line of out.split('\n')) if (line.startsWith('changed')) say(`  ${line}`);
    if (rc) {
      warn(`host ${only} not updated (exit ${rc}): run agentctl install --only ${only}`);
      return;
    }
  }
}

// preflight.BASE packages added after this host's install (btrfs-progs), installed by apply and update with
// host/install/lib.sh's apt_install; a failure is a warning with its fix, the other steps go on.
export async function basePackages(plan: Plan): Promise<void> {
  const missing = preflight.missingBase();
  if (missing.length) {
    await plan.do(`install missing host packages: ${missing.join(', ')}`, null, () => {
      aptInstall(missing);
    });
  }
}

export function aptInstall(packages: string[]): void {
  const lib = join(REPO, 'host', 'install', 'lib.sh');
  const [rc, out] = run(['bash', '-c', 'source "$0" && apt_install "$@"', lib, ...packages], { check: false });
  if (rc) {
    const why = out.trim().split('\n').at(-1) || `exit ${rc}`;
    warn(`host packages not installed (${why}): run sudo apt-get install -y ${packages.join(' ')}`);
  }
}

// Create the tunnel token before the cloudflared step when the API token is saved.
export async function tunnelFirst(
  cfg: Cluster,
  env: Record<string, string | undefined>,
  configPath: string,
): Promise<void> {
  if (cfg.auth.ingress !== 'cloudflared' || exists(env['AGENTLAB_TUNNEL_TOKEN'] ?? '')) return;
  if (!exists(cfg.cloudflare.api_token_file)) return;
  say('  creating the Cloudflare tunnel first (agentctl cloudflare setup)');
  await cloudflare.setup(cfg, new Plan(false), configPath);
}

export function steps(): string[] {
  const folder = join(REPO, 'host', 'install');
  if (!exists(folder)) return [];
  return readdirSync(folder)
    .filter((n) => /^\d\d-.*\.sh$/.test(n))
    .sort()
    .map((n) => join(folder, n));
}

function stepName(path: string): string {
  return basename(path).slice(3, -3);
}

export async function install(
  cfg: Cluster,
  configPath: string,
  only: string[] | null = null,
  skipImages = false,
): Promise<{ steps: string[] }> {
  needRoot('agentctl install');
  const blocked = preflight.problems(cfg, true);
  if (blocked.length) throw new Needs(blocked.map(([, message, fix]) => `${message} (fix: ${fix})`).join('; '));
  const env = stepEnv(cfg, configPath);
  const manual: string[] = [];
  for (const path of steps()) {
    const name = stepName(path);
    if (only?.length && !only.includes(name)) continue;
    say(`== ${name}`);
    if (name === 'cloudflared') await tunnelFirst(cfg, env, configPath);
    const [rc, out] = run(['bash', path], { check: false, capture: OUT.json, env });
    for (const line of out ? out.split('\n') : []) say(`  ${line}`);
    if (rc === 2) manual.push(name);
    else if (rc) throw new Failed(`install step ${name} failed (exit ${rc})`);
  }
  if (!skipImages && !only?.length) {
    say('== images');
    await images.ensure(cfg, new Plan(false));
  }
  if (manual.length)
    throw new Needs(`steps that need you (${manual.join(', ')}): see above, then run agentctl setup again`);
  return { steps: steps().map(stepName) };
}
