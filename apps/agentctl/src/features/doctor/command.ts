// `agentctl doctor`: every check the cluster depends on, each with its fix.
import { publicCluster } from '@agentlab/platform/cluster';
import { gigabytes, GIB } from '@agentlab/core/size-rules';
import { BLOCK_AT, type Budget, gb, type Level, levelOf, overCap } from '@agentlab/core/storage';
import { du, measure, placesOf } from '@agentlab/platform/storage/measure';
import { accessSync, constants, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { release } from 'node:os';
import { dirname } from 'node:path';
import * as apply from '@/features/apply/command.ts';
import { backup } from '@/features/backups/index.ts';
import { cloudflare } from '@/features/network/index.ts';
import { codeindex } from '@/features/code-index/index.ts';
import * as config from '@/utils/config.ts';
import type { Cluster, CompanionCfg } from '@/utils/config.ts';
import { convert, diskimages, disks, poolfolders } from '@/features/storage/index.ts';
import { coolify, deploy, health, Checks, type Check, pins, queues, render } from '@/features/stacks/index.ts';
import { deps } from '@/features/deps/index.ts';
import { earlyoom, safeguards as guards, storagegc, wslhost } from '@/features/safeguards/index.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import * as lock from '@/utils/lock.ts';
import { preflight } from '@/features/setup/index.ts';
import { template } from '@/features/companions/index.ts';
import * as update from '@/features/updates/command.ts';
import {
  clock,
  errorText,
  exists,
  isDir,
  isFile,
  isMount,
  isRoot,
  LOCK,
  lockHolder,
  readText,
  run,
  sizeBytes,
  str,
  which,
} from '@/utils/util.ts';

export const LOCK_HOURS = 6;
export const PF_EXITING = 0x4;
export const DUMPING = ['do_coredump', 'coredump_wait', 'wait_task_inactive'];
export const WINDOWS_TAILSCALE = '/mnt/c/Program Files/Tailscale/tailscale.exe';
// The host's services; the janitor, backups and updates are schedules of the host queue now, not timers.
export const UNITS = [
  'agentlab-disks.service',
  'agentlab-throttle.service',
  'agentlab-watch.service',
  'agentlab-queue.service',
  'agentlab-firewall.service',
];

// What doctor reads from the host; tests replace these.
export const host = {
  oldSysboxDropin: '/etc/systemd/system/sysbox-mgr.service.d/agentlab.conf', // 20-sysbox.sh removes it
  release: (): string => release(),
  osRelease: (): string | undefined => {
    try {
      return readFileSync('/etc/os-release', 'utf8');
    } catch {
      return undefined;
    }
  },
  memTotal: (): number => config.ramBytes(),
  budget: (cfg: Cluster): Budget => measure(placesOf(publicCluster(cfg))),
  dockerRoot: (): string => {
    const [rc, out] = run(['docker', 'info', '-f', '{{.DockerRootDir}}'], { check: false, timeout: 20 });
    return rc ? '' : out.trim();
  },
  // the filesystem a path is on: its device, and bytes used and free as df counts them
  filesystem: (path: string): { dev: number; used: number; avail: number } | null => {
    const fs = isDir(path) ? disks.usage(path) : null;
    return fs ? { dev: statSync(path).dev, used: fs.used, avail: fs.avail } : null;
  },
  active: (unit: string): boolean => run(['systemctl', 'is-active', unit], { check: false })[1].trim() === 'active',
  // a unit's property ('' unit: the service manager's own), '' when systemctl can't say
  show: (unit: string, prop: string): string => {
    const [rc, out] = run(['systemctl', 'show', ...(unit ? [unit] : []), '-p', prop, '--value'], { check: false });
    return rc ? '' : out.trim();
  },
  read: (path: string): string | undefined => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  listening: async (port: number, hostname = '127.0.0.1'): Promise<boolean> => {
    try {
      const s = await Promise.race([
        Bun.connect({ hostname, port, socket: { data() {} } }),
        Bun.sleep(2000).then(() => null),
      ]);
      s?.end();
      return s !== null;
    } catch {
      return false;
    }
  },
  fetchOk: async (url: string, headers: Record<string, string>): Promise<boolean> => {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'manual' });
      return r.status < 400;
    } catch {
      return false;
    }
  },
};

function can(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

// Whether a root-only file exists, or null when this user can't look (a 0700 secrets folder).
export function privateFile(path: string): boolean | null {
  if (!path) return false;
  if (isRoot() || can(dirname(path) || '/', constants.X_OK)) return isFile(path);
  return null;
}

export function kernel(text: string = host.release()): [number, number] {
  const m = /^(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

function atLeast(v: [number, number], w: [number, number]): boolean {
  return v[0] > w[0] || (v[0] === w[0] && v[1] >= w[1]);
}

export function osName(): [name: string, id: string, version: string] {
  const text = host.osRelease();
  if (text === undefined) return ['unknown', '', ''];
  const info = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) info.set(line.slice(0, at), line.slice(at + 1).trimEnd());
  }
  const unquote = (s: string | undefined): string => (s ?? '').replace(/^"+|"+$/g, '');
  return [unquote(info.get('PRETTY_NAME')), info.get('ID') ?? '', unquote(info.get('VERSION_ID'))];
}

export function hostChecks(cfg: Cluster, c: Checks): void {
  const [name, distro, version] = osName();
  c.add(
    'os',
    (distro === 'ubuntu' && ['22.04', '24.04'].includes(version)) ||
      (distro === 'debian' && ['12', '13'].includes(version)),
    `OS: ${name}`,
    'agentlab is built on Ubuntu 24.04 and runs on Ubuntu 22.04 and Debian 12 and 13; others may work',
    'warning',
  );
  // Sysbox needs ID-mapped mounts (Linux 5.12+).
  const k = kernel();
  const usable = atLeast(k, [5, 12]);
  c.add(
    'kernel',
    atLeast(k, [5, 19]) || cfg.isolation !== 'sysbox',
    `kernel ${host.release()}`,
    usable
      ? 'Sysbox works on Linux 5.12+ but runs best on 5.19+: upgrade the kernel'
      : 'Sysbox needs Linux 5.12+ (ID-mapped mounts): upgrade the kernel',
    usable ? 'warning' : 'error',
  );
  if (cfg.isolation === 'sysbox' && wslhost.isWsl()) {
    c.add(
      'wsl-sysbox',
      false,
      'isolation = "sysbox" on WSL',
      'Sysbox cannot run on WSL: set isolation = "unconfined" (one person only) or use a Linux server',
    );
  }
  if (wslhost.isWsl() && cfg.wsl_autostart) {
    wslTasks(cfg, c);
    wslDisk(cfg, c);
  }
  const owners = new Set(cfg.agents.map((a) => a.owner));
  c.add(
    'isolation',
    cfg.isolation === 'sysbox' || owners.size <= 1,
    `isolation = ${cfg.isolation} with ${owners.size} people`,
    'unconfined containers are not a boundary between people: agentctl install (Sysbox), then set ' +
      'isolation = "sysbox"',
    'warning',
  );
  const total = host.memTotal();
  const want = sizeBytes(cfg.limits.total_memory);
  const reserve = cfg.limits.host_reserve || 'auto';
  c.add(
    'memory',
    total && want <= total - config.reserved(reserve, total),
    `limits.total_memory ${cfg.limits.total_memory} of ${gigabytes(total, 0)} GiB RAM`,
    `leave [limits] host_reserve (${reserve}) to the host: lower total_memory, or set it to "auto"`,
    want > total ? 'error' : 'warning',
  );
  storage(cfg, c);
}

// agentlab's Windows tasks: present, enabled, at boot, their last results, their scripts current, the watchdog's state.
export function wslTasks(cfg: Cluster, c: Checks): void {
  if (!wslhost.host.canRun(wslhost.POWERSHELL)) return;
  const boot = `${wslhost.TASK_PATH}${wslhost.BOOT_TASK}`;
  const watchdog = `${wslhost.TASK_PATH}${wslhost.WATCHDOG_TASK}`;
  const found = wslhost.tasks([boot, watchdog, ...cfg.wsl.retire_tasks]).tasks;
  const find = (n: string): wslhost.Task | undefined => found.find((t) => `${t.path}${t.name}` === n);
  const apply = 'sudo agentctl apply, from a WSL terminal opened as administrator';
  const b = find(boot);
  c.add(
    'wsl-boot',
    b?.state === 'Running' && b.trigger === 'boot',
    b ? `WSL boot task: ${b.state.toLowerCase()}, starts at ${b.trigger}` : `WSL boot task: ${boot} not registered`,
    b?.trigger !== 'boot'
      ? apply
      : b.state === 'Disabled'
        ? `WSL is kept down on purpose? Enable-ScheduledTask -TaskPath '\\agentlab\\' -TaskName ${wslhost.BOOT_TASK}`
        : `Start-ScheduledTask -TaskPath '\\agentlab\\' -TaskName ${wslhost.BOOT_TASK}; its log: ${wslhost.WINDOWS_DATA}\\boot.log`,
    'warning',
  );
  if (cfg.wsl.watchdog) {
    const w = find(watchdog);
    const age = w?.last_run ? clock.now() - Date.parse(w.last_run) / 1000 : Infinity;
    const runs = w !== undefined && w.state !== 'Disabled' && age < 10 * 60 && w.last_result === 0;
    c.add(
      'wsl-watchdog',
      runs,
      w
        ? `WSL watchdog task: ${w.state.toLowerCase()}, last ran ${w.last_run ? `${Math.round(age / 60)} min ago` : 'never'} (result ${String(w.last_result)})`
        : `WSL watchdog task: ${watchdog} not registered`,
      w && w.state !== 'Disabled' ? `its log: ${wslhost.WINDOWS_DATA}\\watchdog.log` : apply,
      'warning',
    );
    let state = '';
    try {
      const s = wslhost.watchdogState(readText(wslhost.WATCHDOG_STATE));
      state = s.state === 'missing' ? `missing (${String(s.misses)} of ${String(wslhost.WATCHDOG_LIMIT)})` : s.state;
    } catch (error) {
      state = errorText(error);
    }
    // what its last run actually saw: only an answer within 10 minutes shows it really probes
    const saw = (readText(wslhost.WATCHDOG_LAST) ?? '').trim();
    const sawAt = Date.parse(saw.split(' ')[0] ?? '');
    const sawWhat = saw.slice(saw.indexOf(' ') + 1);
    const probes = sawWhat === 'answered' && Date.now() - sawAt < 10 * 60 * 1000;
    c.add(
      'wsl-watchdog-probe',
      probes,
      saw
        ? `WSL watchdog's last probe: ${sawWhat} at ${saw.split(' ')[0] ?? ''}`
        : "WSL watchdog's last probe: none seen",
      saw ? `its log: ${wslhost.WINDOWS_DATA}\\watchdog.log` : apply,
      'warning',
    );
    const last = wslhost.watchdogEvents(readText(wslhost.WATCHDOG_EVENTS)).at(-1);
    c.add(
      'wsl-watchdog-fired',
      true,
      `WSL watchdog: ${state}; ${last ? `last fired ${last.at} (${last.action}: ${last.reason})` : 'never fired'}`,
      '',
      'info',
    );
  }
  const name = wslhost.distro(cfg, false);
  const stale = name ? wslhost.scripts(cfg, name).filter((s) => readText(s.path) !== s.text) : [];
  c.add(
    'wsl-scripts',
    !stale.length,
    stale.length
      ? `WSL task scripts out of date: ${stale.map((s) => s.windows).join(', ')} (the tasks run what is there)`
      : 'WSL task scripts current',
    wslhost.STALE_FIX,
    'warning',
  );
  const left = cfg.wsl.retire_tasks.filter((n) => find(n));
  c.add(
    'wsl-retired',
    !left.length,
    left.length ? `hand-made tasks still registered: ${left.join(', ')}` : 'no hand-made WSL tasks left',
    `${apply} (it retires them once agentlab's boot task runs)`,
    'warning',
  );
}

// On WSL: the distro's whole disk capped at [storage] budget + [wsl] disk_headroom, and the boot task's last
// compaction of it (a fixed disk is never resized or compacted).
export function wslDisk(cfg: Cluster, c: Checks): void {
  const disk = wslhost.host.rootDisk();
  const cap = wslhost.diskCap(cfg);
  const log = `its log: ${wslhost.WINDOWS_DATA}\\boot.log`;
  if (cfg.wsl.disk_type === 'fixed') {
    if (disk) {
      const now = `WSL disk: a fixed ${diskimages.gib(disk.size)}, ${diskimages.gib(disk.used)} used`;
      c.add(
        'wsl-disk',
        disk.size === cap.bytes,
        disk.size === cap.bytes
          ? now
          : `${now}; [storage] budget + [wsl] disk_headroom says ${diskimages.gib(cap.bytes)}`,
        'a fixed disk is never resized: set [wsl] disk_headroom so the budget plus it matches the disk, or rebuild the disk',
        'warning',
      );
    }
    c.add('wsl-compact', true, 'WSL disk is fixed-size, so it is never compacted', '', 'warning');
    return;
  }
  if (disk) {
    const now = `WSL disk: ${diskimages.gib(disk.size)}, ${diskimages.gib(disk.used)} used`;
    c.add(
      'wsl-disk',
      !cap.held && disk.size === cap.bytes,
      cap.held || disk.size === cap.bytes
        ? `${now}${cap.held ? '' : ', capped at [storage] budget + [wsl] disk_headroom'}`
        : `${now}; [storage] budget + [wsl] disk_headroom caps it at ${diskimages.gib(cap.bytes)}`,
      cap.held ||
        `the boot task resizes it the next time WSL starts (sudo agentctl apply first if the WSL task scripts are ` +
          `out of date, then wsl --shutdown from Windows); ${log}`,
      'warning',
    );
  }
  const last = wslhost.lastCompaction(readText(wslhost.linuxPath(wslhost.COMPACT_LAST)));
  const asked = (readText(wslhost.linuxPath(wslhost.COMPACT_REQUEST)) ?? '').trim();
  const days = last ? (clock.now() - Date.parse(last.at) / 1000) / 86400 : 0;
  const pending = asked ? `; asked to compact again at ${cfg.wsl.compact_time} (${asked})` : '';
  c.add(
    'wsl-compact',
    !last || (last.ok && days < 8),
    last
      ? `WSL disk last compacted ${last.at} (${last.why}): ${last.ok ? last.detail : `failed: ${last.detail}`}${pending}`
      : `WSL disk not compacted yet: the boot task compacts it weekly at ${cfg.wsl.compact_time}${pending}`,
    last && !last.ok ? log : `the boot task compacts it weekly at ${cfg.wsl.compact_time}; ${log}`,
    'warning',
  );
}

// Every filesystem holding Docker's data, containerd's or agentlab's has room: a warning from 80% used, a failure from
// 95% (writes start failing).
export function room(cfg: Cluster, c: Checks): void {
  const on = new Map<number, { paths: string[]; used: number; avail: number }>();
  for (const path of [host.dockerRoot(), '/var/lib/containerd', cfg.data]) {
    const fs = path ? host.filesystem(path) : null;
    if (!fs) continue;
    const seen = on.get(fs.dev);
    if (seen) seen.paths.push(path);
    else on.set(fs.dev, { paths: [path], used: fs.used, avail: fs.avail });
  }
  for (const { paths, used, avail } of on.values()) {
    const level = levelOf(used, used + avail);
    const pct = used + avail ? Math.round((100 * used) / (used + avail)) : 0;
    c.add(
      `room-${paths[0] ?? ''}`,
      level === 'ok',
      `disk room for ${paths.join(', ')}: ${gb(used)} used, ${gb(avail)} free (${String(pct)}%)`,
      (level === 'block' ? `past ${String(BLOCK_AT)}% writes start failing: ` : '') +
        `free space (sudo agentctl storage clean) or give it a bigger disk` +
        (wslhost.isWsl() ? ' (on WSL [storage] budget + [wsl] disk_headroom sizes it)' : ''),
      level === 'block' ? 'error' : 'warning',
    );
  }
}

function allocated(path: string): number {
  try {
    return statSync(path).blocks * 512;
  } catch {
    return 0;
  }
}

export function storage(cfg: Cluster, c: Checks): void {
  const fs = disks.usage(isDir(cfg.data) ? cfg.data : '/');
  if (!fs) return;
  const units = disks.units(cfg);
  if (!units.length) {
    c.add(
      'storage',
      true,
      `shared folder ${cfg.data}/agents on the host disk: ` +
        `${gigabytes(fs.used, 0)} of ${gigabytes(fs.size, 0)} GiB used`,
    );
    return;
  }
  const taken = units.reduce((sum, u) => sum + allocated(u.image), 0);
  const promised = units.reduce((sum, u) => sum + sizeBytes(u.size), 0);
  c.add(
    'storage-budget',
    promised - taken <= fs.avail,
    `storage images may grow by ${gigabytes(promised - taken, 0)} GiB; ` +
      `${gigabytes(fs.avail, 0)} GiB free on the host disk`,
    'lower [storage] pool_size / person_size, or free space on the host',
    'warning',
  );
  const images = new Map(diskimages.listing(cfg).map((i) => [i.path, i]));
  const [stored] = disks.stored(cfg);
  for (const u of units) {
    const i = images.get(u.image); // sparse: `ls` shows what it can hold, not what it takes
    const use = isMount(u.mount) ? disks.usage(u.mount) : null;
    let mine = 0;
    for (const [a, b] of stored) if (u.stacks.includes(`agentlab-agent-${a}`)) mine += b;
    c.add(
      `storage-${u.name}`,
      use !== null,
      `${u.name} disk mounted at ${u.mount}` +
        (use ? `: ${gigabytes(use.used, 1)} of ${gigabytes(use.size, 0)} GiB used` : '') +
        (use && mine ? `, its agents store ${gigabytes(mine, 1)} GiB (last scan)` : '') +
        (i ? ` (image ${diskimages.gib(i.real)} on the host disk)` : ''),
      'agentctl apply',
    );
    const want = sizeBytes(u.size);
    const big = Math.max(use?.size ?? 0, i?.size ?? 0);
    if (use)
      c.add(
        `storage-${u.name}-size`,
        big <= want + GIB,
        `${u.name} disk: filesystem ${gigabytes(use.size, 0)} GiB, image ${gigabytes(i?.size ?? 0, 0)} GiB; ` +
          `its size is ${gigabytes(want, 0)} GiB`,
        'sudo agentctl apply (it resizes the filesystem, then the image; never by hand)',
        'warning',
      );
  }
  for (const i of diskimages.orphans(cfg)) {
    c.add(
      `storage-unused-${i.person}`,
      false,
      `${i.path}: not used by any agent (${diskimages.gib(i.real)} on disk, last changed ${diskimages.day(i.changed)})`,
      `archive or remove it (${diskimages.removeCommand(i.person)} [--archive]); agentlab never deletes a disk itself`,
      'warning',
    );
  }
  for (const [disk, [moving, text]] of convert.lines(cfg)) {
    const fix = text.includes('Waiting for') ? 'sudo agentctl update' : 'sudo agentctl apply';
    c.add(`convert-${disk}`, moving, `${disk} disk: ${text}`, fix, 'warning');
  }
}

const FREE_SPACE = 'free space (sudo agentctl storage clean) or raise [storage] budget';

// The disk budget ([storage] budget, the agents' pool's size), measured now, and on WSL the distro's disk: each a
// warning from 80%, a failure from 95% (new builds and heavy jobs are refused), and a warning for each part of the pool
// past its share.
export function budget(cfg: Cluster, c: Checks): void {
  if (!isRoot()) {
    c.sudo('budget', "the disk budget (the agents' pool and what is in it, Docker's images)");
    return;
  }
  const b = host.budget(cfg);
  const listed = (inPool: boolean): string =>
    b.parts
      .filter((p) => p.inPool === inPool && p.bytes > 0)
      .toSorted((x, y) => y.bytes - x.bytes)
      .map((p) => `${p.label.toLowerCase()} ${gb(p.bytes)}`)
      .join(', ') || 'nothing';
  const failing = (level: Level) => (level === 'block' ? 'error' : 'warning');
  const fix = (level: Level) =>
    level === 'block' ? `new builds and heavy jobs are refused: ${FREE_SPACE}` : FREE_SPACE;
  c.add(
    'budget',
    b.pool === 'ok',
    `disk budget (the agents' pool): ${gb(b.used)} of ${gb(b.budget)} (${b.pct}%): ${listed(true)}; ` +
      `also ${listed(false)}`,
    fix(b.pool),
    failing(b.pool),
  );
  if (b.wsl)
    c.add(
      'budget-wsl',
      b.wsl.level === 'ok',
      `WSL disk: ${gb(b.wsl.free)} free of ${gb(b.wsl.size)} (${b.wsl.pct}% full)`,
      fix(b.wsl.level),
      failing(b.wsl.level),
    );
  for (const p of overCap(b)) {
    c.add(
      `budget-${p.key}`,
      false,
      `${p.label}: ${gb(p.bytes)}, past its share of ${gb(p.cap)}`,
      FREE_SPACE,
      'warning',
    );
  }
}

export function docker(cfg: Cluster, c: Checks): boolean {
  const has = which('docker') !== null;
  const [rc, version] = has ? run(['docker', 'version', '--format', '{{.Server.Version}}'], { check: false }) : [1, ''];
  if (rc && has && !isRoot() && version.toLowerCase().includes('permission denied')) {
    c.sudo('docker', 'Docker and everything running in it (this user cannot reach the Docker socket)');
    return false;
  }
  c.add('docker', rc === 0, rc === 0 ? `Docker ${version}` : 'Docker not running', 'agentctl install');
  if (rc) return false;
  c.add(
    'compose',
    run(['docker', 'compose', 'version'], { check: false })[0] === 0,
    'docker compose plugin',
    'agentctl install',
  );
  if (cfg.isolation === 'sysbox') sysbox(c);
  return true;
}

export function sysbox(c: Checks): void {
  const runtimes = run(['docker', 'info', '--format', '{{json .Runtimes}}'], { check: false })[1];
  c.add(
    'sysbox',
    runtimes.includes('sysbox-runc') && host.active('sysbox'),
    'Sysbox runtime',
    'agentctl install (installs Sysbox CE and registers sysbox-runc)',
  );
  c.add(
    'sysbox-dropin',
    !exists(host.oldSysboxDropin),
    'no leftover sysbox-mgr options',
    'agentctl install --only sysbox (removes an earlier agentlab drop-in that stops sysbox-mgr from starting)',
  );
}

export function android(cfg: Cluster, c: Checks): void {
  if (!cfg.android.enabled) return;
  const kvm = exists('/dev/kvm') && (!isRoot() || can('/dev/kvm', constants.R_OK | constants.W_OK));
  c.add(
    'kvm',
    kvm,
    '/dev/kvm usable',
    'enable virtualization (VT-x/AMD-V) in the BIOS, then agentctl install; or set [android] enabled = false',
  );
  const sdk = `${cfg.data}/shared/android-sdk`;
  c.add('android-sdk', exists(`${sdk}/emulator/emulator`), `Android SDK in ${sdk}`, 'agentctl install');
}

// [volumes]: a source the admin named that isn't there (a disk not mounted) gives its agents an empty folder.
export function volumes(cfg: Cluster, c: Checks): void {
  for (const v of cfg.volumes) {
    if (v.default_source) continue;
    c.add(`volume-${v.name}`, isDir(v.source), `volume ${v.name}: ${v.source}`, `mount or create ${v.source}`);
  }
}

export function domainLevels(cfg: Cluster, c: Checks): void {
  const zone = cfg.cloudflare.zone;
  if (!zone) return;
  for (const name of render.publicHosts(cfg)) {
    const oneBelow = name.endsWith(`.${zone}`) && !name.slice(0, -zone.length - 1).includes('.');
    c.add(
      `level-${name}`,
      oneBelow,
      `${name} is one label below ${zone}`,
      `Cloudflare's free certificate covers only <name>.${zone}: use a name like agents.${zone}`,
      'warning',
    );
  }
}

export async function access(cfg: Cluster, c: Checks): Promise<void> {
  const { mode, ingress } = cfg.auth;
  if (mode === 'none' && !config.portsOnly(cfg)) {
    c.add(
      'auth',
      false,
      'auth.mode = "none": only this machine can reach the agents, and everyone is admin',
      'for real use set [auth] mode to cloudflare-access, tailscale or tinyauth',
      'warning',
    );
  }
  if (ingress === 'cloudflared') cloudflared(cfg, c);
  const tokenFile = cfg.cloudflare.api_token_file;
  const usesCloudflare = ingress === 'cloudflared' || mode === 'cloudflare-access';
  if (usesCloudflare && tokenFile && !can(tokenFile, constants.R_OK)) {
    if (!isRoot() && privateFile(tokenFile) !== false) {
      c.sudo('cloudflare-token', `the Cloudflare API token in ${tokenFile} and what it can reach`);
    }
  } else if (usesCloudflare && cloudflare.configured(cfg)) {
    await cloudflareToken(cfg, c);
  }
  if (mode === 'cloudflare-access') {
    await cloudflareAccess(cfg, c);
    if (config.privateNetwork(cfg) || cfg.auth.cloudflare.require_warp) await clientOnly(cfg, c);
    if (config.privateNetwork(cfg) && cfg.bark.port) bark(cfg, c);
  }
  if (mode === 'tailscale') tailscale(cfg, c);
  if (mode === 'tinyauth') await tinyauth(cfg, c);
  if (ingress === 'public') {
    for (const port of [80, 443]) {
      c.add(
        `public-${port}`,
        await host.listening(port),
        `edge listening on :${port}`,
        `agentctl apply; then open port ${port} in the server's and the network's firewall`,
      );
    }
  }
  const published = [...cfg.agents.flatMap((a) => Object.values(a.publish)), cfg.hub.publish].filter(Boolean);
  if (published.length) {
    c.add(
      'published',
      false,
      `ports published on ${cfg.publish_address}: ${published.join(', ')} (they skip the edge and the gate)`,
      'fine for a one-person setup behind your own firewall; remove [agents.publish] / [hub] publish otherwise',
      'warning',
    );
  }
}

export function cloudflared(cfg: Cluster, c: Checks): void {
  const token = `${cfg.data}/secrets/cloudflare-tunnel.token`;
  const present = privateFile(token);
  if (present === null) c.sudo('tunnel-token', `tunnel token in ${token}`);
  else c.add('tunnel-token', present, `tunnel token in ${token}`, 'agentctl cloudflare setup');
  if (!config.privateNetwork(cfg)) {
    c.add(
      'cloudflared',
      which('cloudflared') !== null && host.active('cloudflared'),
      'cloudflared running',
      'agentctl install (after agentctl cloudflare setup wrote the token)',
    );
  }
  tunnelProtocol(cfg, c, tunnelLog(cfg));
  domainLevels(cfg, c);
}

// The last 10 minutes of cloudflared's log: the core stack's container, or the host unit for public names.
export function tunnelLog(cfg: Cluster): string {
  if (!config.privateNetwork(cfg)) {
    return run(['journalctl', '-u', 'cloudflared', '--since', '-10min', '-o', 'cat'], { check: false })[1];
  }
  const [id] = deploy.containers(cfg, 'agentlab-core', 'cloudflared');
  return id ? run(['docker', 'logs', '--since', '10m', id], { check: false })[1] : '';
}

// A tunnel that keeps failing to dial QUIC and never registers since: outbound UDP 7844 is blocked.
export function tunnelProtocol(cfg: Cluster, c: Checks, log: string): void {
  const lines = log.split('\n');
  const failed = lines.flatMap((l, i) =>
    l.includes('dial a quic connection') || l.includes('edge with quic') ? [i] : [],
  );
  const registered = lines.flatMap((l, i) => (l.includes('Registered tunnel connection') ? [i] : []));
  const lastFailed = failed.at(-1);
  if (lastFailed === undefined) return;
  const protocol = cfg.cloudflare.protocol;
  const lastRegistered = registered.at(-1);
  const recovered = lastRegistered !== undefined && lastRegistered > lastFailed;
  c.add(
    'tunnel-quic',
    recovered,
    recovered
      ? `cloudflared (${protocol}) failed to dial QUIC, then registered`
      : `cloudflared (${protocol}) keeps failing to dial QUIC and has not registered since: the tunnel is down`,
    protocol !== 'http2'
      ? 'this network blocks outbound UDP 7844: set [cloudflare] protocol = "http2" in cluster.toml, then agentctl apply'
      : 'agentctl apply (the running tunnel predates protocol = "http2")',
  );
}

// Phones on the client reach only routed private names: bark_public must be one (the default is Bark's own).
export function bark(cfg: Cluster, c: Checks): void {
  const pub = cfg.bark.public;
  let hostname = '';
  try {
    hostname = new URL(pub).hostname;
  } catch {
    hostname = '';
  }
  const routed = render.privateNames(cfg).includes(hostname);
  c.add(
    'bark-private',
    routed,
    routed
      ? `phones link Bark at ${pub}, a private name over the tunnel`
      : `[hub] bark_public ${pub} is not a private name routed over the tunnel: phones cannot link Bark`,
    `remove [hub] bark_public (the default is https://${cfg.bark.hostname}, or http:// without https), ` +
      'then agentctl apply',
    'warning',
  );
}

export async function cloudflareToken(cfg: Cluster, c: Checks): Promise<void> {
  let probes: Awaited<ReturnType<typeof cloudflare.probeToken>>;
  try {
    probes = await cloudflare.probeToken(cfg);
  } catch (error) {
    c.add(
      'cloudflare-token',
      false,
      `Cloudflare API: ${errorText(error)}`,
      'agentctl secret set cloudflare-api (a new token)',
    );
    return;
  }
  if (probes === null) {
    c.add(
      'cloudflare-token',
      false,
      'Cloudflare API token is valid',
      'the token was refused (expired, revoked or mistyped): create a new one in My Profile → API Tokens, ' +
        'then agentctl secret set cloudflare-api',
    );
    return;
  }
  c.add('cloudflare-token', true, 'Cloudflare API token is valid');
  for (const [name, ok] of probes) {
    c.add(
      `cloudflare-token-${name}`,
      ok,
      ok ? `token reaches ${name}` : `token lacks ${cloudflare.PERMISSIONS[name]}`,
      `edit the token (My Profile → API Tokens) and add: ${cloudflare.PERMISSIONS[name]}`,
    );
  }
}

async function cloudflareAccess(cfg: Cluster, c: Checks): Promise<void> {
  c.add(
    'audience',
    Boolean(cfg.auth.cloudflare.team && cfg.auth.cloudflare.audience),
    'Cloudflare Access application known (team and audience)',
    'agentctl cloudflare setup (finds the team and creates the application); until then the gate refuses everyone',
  );
  const tokenFile = cfg.cloudflare.api_token_file;
  if (!isRoot() && tokenFile && !can(tokenFile, constants.R_OK) && privateFile(tokenFile) !== false) {
    c.sudo('cloudflare-api', 'the Access login methods (the API token is root-only)');
    return;
  }
  if (!cloudflare.configured(cfg)) {
    c.add(
      'cloudflare-api',
      false,
      'Cloudflare API token saved',
      'create a token (My Profile → API Tokens) and save it: agentctl secret set cloudflare-api',
      'warning',
    );
    return;
  }
  let idps: Awaited<ReturnType<typeof cloudflare.identityProviders>>;
  try {
    idps = await cloudflare.identityProviders(cfg);
  } catch (error) {
    c.add(
      'cloudflare-api',
      false,
      `Cloudflare API: ${errorText(error)}`,
      'agentctl secret set cloudflare-api (a new token)',
    );
    return;
  }
  const names = idps.map((i) => str(i['name']));
  const wanted = cfg.cloudflare.login_method;
  if (wanted) {
    c.add(
      'login-method',
      names.some((n) => n.trim().toLowerCase() === wanted.trim().toLowerCase()),
      `login method '${wanted}' exists in Cloudflare Zero Trust`,
      `set [auth.cloudflare] login_method to one of: ${names.join(', ') || '(none yet: add one in Zero Trust)'}`,
    );
    return;
  }
  const offered = names.join(', ');
  c.add(
    'login-methods',
    true,
    `Zero Trust login methods offered: ${offered || 'none listed (the one-time PIN by email still works)'}` +
      (offered ? '; [auth.cloudflare] login_method can pin people to one' : ''),
  );
}

async function clientOnly(cfg: Cluster, c: Checks): Promise<void> {
  if (!cloudflare.configured(cfg) || (!isRoot() && !can(cfg.cloudflare.api_token_file, constants.R_OK))) return;
  let facts: cloudflare.Fact[];
  try {
    facts = await cloudflare.clientOnlyChecks(cfg);
  } catch (error) {
    c.add(
      'client-only',
      false,
      `Cloudflare API: ${errorText(error)}`,
      'agentctl secret set cloudflare-api (a new token)',
    );
    return;
  }
  for (const [id, ok, message, fix, severity] of facts)
    c.add(id, ok, message, fix, severity === 'info' ? 'warning' : severity);
}

// The tailscale command: Linux's own, or on WSL the Windows one.
export function tailscaleCli(): string | null {
  if (which('tailscale')) return 'tailscale';
  if (wslhost.isWsl() && can(WINDOWS_TAILSCALE, constants.X_OK)) return WINDOWS_TAILSCALE;
  return null;
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const got: unknown = JSON.parse(text);
    return typeof got === 'object' && got !== null && !Array.isArray(got) ? (got as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function tailscale(cfg: Cluster, c: Checks): void {
  const cli = tailscaleCli();
  const [rc, out] = cli ? run([cli, 'status', '--json'], { check: false }) : [1, ''];
  const status = rc === 0 ? parseObject(out) : {};
  const state = typeof status['BackendState'] === 'string' ? status['BackendState'] : '';
  c.add(
    'tailscale',
    state === 'Running',
    `Tailscale ${state || 'not running'}${cli === WINDOWS_TAILSCALE ? ' (Windows)' : ''}`,
    'install Tailscale and run: sudo tailscale up (on WSL: Tailscale for Windows, signed in)',
  );
  if (config.portsOnly(cfg)) {
    c.add(
      'tailscale-ports',
      true,
      'everything is on published ports over your tailnet: tailscale serve and tailnet HTTPS are not used',
    );
    c.add(
      'tailscale-acl',
      false,
      "who may reach the published ports is decided by your tailnet ACL and this host's firewall",
      'manual: allow only your own devices to reach this node on the published ports',
      'warning',
    );
    return;
  }
  if (state === 'Running') {
    const certs = status['CertDomains'];
    c.add(
      'tailscale-https',
      Array.isArray(certs) && certs.length > 0,
      'tailnet HTTPS certificates (tailscale serve needs them)',
      'manual: Tailscale admin console → DNS → enable MagicDNS and HTTPS Certificates',
    );
  }
  const serve = cli ? run([cli, 'serve', 'status', '--json'], { check: false })[1] : '';
  const want = [`127.0.0.1:${render.INGRESS_PORT}`, `127.0.0.1:${render.HUB_INGRESS_PORT}`];
  c.add(
    'tailscale-serve',
    want.every((w) => serve.includes(w)),
    'tailscale serve maps 443 and the hub port to the edge',
    'agentctl install (step tailscale)',
  );
  c.add(
    'tailscale-acl',
    false,
    'who may reach this machine is decided by your tailnet ACL',
    'manual: in the Tailscale admin console, allow exactly the agent owners and admins to reach this node on ' +
      `443 and ${cfg.auth.hub_port}`,
    'warning',
  );
}

export function tinyauthFixed(image: string): boolean {
  const m = /:v?(\d+)\.(\d+)\.(\d+)$/.exec(image);
  if (!m) return false;
  const [a, b, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return a > 5 || (a === 5 && (b > 1 || (b === 1 && d >= 3)));
}

async function tinyauth(cfg: Cluster, c: Checks): Promise<void> {
  const t = cfg.tinyauth;
  for (const key of ['google_client_id_file', 'google_client_secret_file'] as const) {
    const words = key.replaceAll('_', ' ');
    if (privateFile(t[key]) === null) {
      c.sudo(`tinyauth-${key}`, `tinyauth ${words}: ${t[key]}`);
      continue;
    }
    c.add(
      `tinyauth-${key}`,
      isFile(t[key]),
      `tinyauth ${words}: ${t[key]}`,
      `create a Google OAuth client (redirect https://${t.domain}/api/oauth/callback/google), then agentctl ` +
        'secret set tinyauth-google-id and agentctl secret set tinyauth-google-secret',
    );
  }
  const image = t.image || pins.image(cfg, 'tinyauth');
  c.add(
    'tinyauth-version',
    tinyauthFixed(image),
    `tinyauth image ${image}`,
    `use ${config.TINYAUTH_IMAGE} or newer (fixes CVE-2026-77560 and GHSA-r27r-rr9v-vv37)`,
    'warning',
  );
  const ok = await host.fetchOk(`http://127.0.0.1:${render.INGRESS_PORT}/`, { Host: t.domain });
  c.add('tinyauth', ok, `tinyauth answers on ${t.domain}`, 'agentctl apply; then agentctl status');
}

export async function coolifyCheck(cfg: Cluster, c: Checks): Promise<void> {
  if (cfg.deploy !== 'coolify') return;
  if (privateFile(cfg.coolify.token_file) === null) {
    c.sudo('coolify', 'the Coolify API (its token is root-only)');
    return;
  }
  try {
    await new coolify.Api(cfg).call('GET', '/version');
    c.add('coolify', true, 'Coolify API reachable');
  } catch (error) {
    c.add(
      'coolify',
      false,
      `Coolify: ${errorText(error)}`,
      `create an API token in Coolify (${cfg.coolify.url} → Keys & Tokens → API tokens, permission root), ` +
        'then agentctl secret set coolify',
    );
  }
}

export async function cluster(cfg: Cluster, c: Checks): Promise<void> {
  for (const a of cfg.agents) {
    c.add(`agent-dir-${a.id}`, isDir(`${a.path}/home`), `${a.id} files at ${a.path}`, 'agentctl apply');
  }
  for (const unit of UNITS) c.add(`unit-${unit}`, host.active(unit), `${unit} active`, 'agentctl install');
  backups(cfg, c);
  safeguards(cfg, c);
  updates(cfg, c);
  dependencies(cfg, c);
  await hostQueue(c);
  c.add('slice', isDir('/sys/fs/cgroup/agentlab.slice'), 'agentlab.slice memory cap', 'agentctl install');
  lockCheck(c);
  await stuck(c);
  if (!isRoot()) {
    c.sudo('firewall', 'the agentlab firewall table (nft needs root)');
  } else {
    const rules = run(['nft', 'list', 'set', 'inet', 'agentlab', 'agents'], { check: false })[1];
    const missing = cfg.agents.filter((a) => !rules.includes(config.agentIp(a))).map((a) => a.id);
    c.add(
      'firewall',
      !missing.length,
      missing.length ? `firewall misses ${missing.join(', ')}` : 'firewall covers every agent',
      'agentctl install && agentctl apply',
    );
  }
  for (const [name] of deploy.networks(cfg)) {
    c.add(
      `network-${name}`,
      run(['docker', 'network', 'inspect', name], { check: false })[0] === 0,
      `network ${name}`,
      'agentctl apply',
    );
  }
  stacks(cfg, c);
  gateKeys(cfg, c);
}

// The running gate's group id, or null when no gate runs.
function gateGid(cfg: Cluster): number | null {
  const id = deploy.containers(cfg, 'agentlab-core', 'gate')[0];
  if (!id) return null;
  const [rc, out] = run(['docker', 'exec', id, 'id', '-g'], { check: false });
  return rc === 0 && /^\d+$/.test(out.trim()) ? Number(out.trim()) : null;
}

// The gate reads each agent's Accounts key through its group; without it, it can't tell anyone's onboarding state.
export function gateKeys(cfg: Cluster, c: Checks, gid: number | null = gateGid(cfg)): void {
  if (!isRoot()) {
    c.sudo('gate-keys', "the gate's access to the Accounts keys");
    return;
  }
  const dir = `${cfg.data}/${render.ACCOUNTS_KEYS_DIR}`;
  const keys = isDir(dir) ? readdirSync(dir).filter((n) => n.endsWith('.key')) : [];
  const bad = [
    ...(apply.gateReadable(dir, 0o750) ? [] : [dir]),
    ...keys.map((n) => `${dir}/${n}`).filter((p) => !apply.gateReadable(p, 0o640)),
  ];
  const group = gid !== null && gid !== render.GATE_UID;
  c.add(
    'gate-keys',
    !bad.length && !group,
    group
      ? `the gate runs as group ${gid}, but the Accounts keys are group ${render.GATE_UID}'s`
      : bad.length
        ? `the gate can't read ${bad.join(', ')} (not root:${render.GATE_UID} 0750/0640)`
        : 'the gate reads the Accounts keys',
    'agentctl apply',
  );
}

// Every stack up, each of its containers running; a companion stopped until its owner sets it up is a warning.
export function stacks(cfg: Cluster, c: Checks): void {
  const companions = new Map(cfg.companions.map((comp) => [`agentlab-companion-${comp.name}`, comp]));
  for (const stack of render.stacks(cfg).keys()) {
    const up = new Set(deploy.containers(cfg, stack));
    const down = deploy.containers(cfg, stack, undefined, true).filter((id) => !up.has(id));
    const names = down.map((id) =>
      run(['docker', 'inspect', '-f', '{{.Name}}', id], { check: false })[1].trim().replace(/^\/+/, ''),
    );
    const comp = companions.get(stack);
    const unset = !up.size && comp ? unconfigured(cfg, comp) : '';
    if (unset && comp) {
      // stopped by design until its owner adds its chat-app secrets: theirs to do, not the admin's
      const owner = render.agentOf(cfg, comp).owner;
      c.add(
        `stack-${stack}`,
        false,
        `${comp.name} companion (${owner}) is not configured: missing ${unset}`,
        `${owner} adds them on the hub (Companions → ${comp.display_name}), then restarts it`,
        'warning',
      );
    } else if (!up.size) {
      c.add(`stack-${stack}`, false, `${stack} not running`, 'agentctl apply');
    } else {
      // one stopped container (the hub after a disk shrink) takes a site down while the rest runs
      c.add(
        `stack-${stack}`,
        !down.length,
        down.length ? `${stack}: ${names.join(', ')} stopped` : `${stack} running`,
        down.length ? `docker start ${names.join(' ')}` : 'agentctl apply',
      );
    }
  }
}

// What a companion that stopped as "not configured" misses ("owner.txt, bot-token.txt"), from its status.json;
// '' when it is not in that state.
export function unconfigured(cfg: Cluster, comp: CompanionCfg): string {
  const s = template.status(cfg, comp) ?? {};
  if (s['state'] !== 'not configured') return '';
  const error = typeof s['error'] === 'string' ? s['error'] : '';
  const at = error.indexOf('missing ');
  const rest = at < 0 ? '' : error.slice(at + 'missing '.length);
  return rest.split(' (')[0] || 'its secrets';
}

export function prerequisites(cfg: Cluster, c: Checks): void {
  const blocked = preflight.problems(cfg);
  for (const [id, message, fix] of blocked) {
    c.add(id, false, message, fix, id === 'host-packages' && message.includes('empty') ? 'warning' : 'error');
  }
  if (!blocked.length) c.add('host-supported', true, 'this host has what the install steps need');
  const missing = preflight.missingBase();
  c.add(
    'host-base',
    !missing.length,
    missing.length ? `host packages not installed: ${missing.join(', ')}` : 'host packages installed',
    `sudo agentctl update (or apply) installs them; by hand: sudo apt-get install -y ${missing.join(' ')}`,
  );
}

// Nightly backups are on by default; one that hasn't run for two days is a warning.
export function backups(cfg: Cluster, c: Checks, today: Date = new Date()): void {
  if (!cfg.backups.enabled) {
    c.add('backups', true, 'nightly backups are off ([backups] enabled = false); `agentctl backup run` still works');
    return;
  }
  const folder = backup.root(cfg);
  const days = isDir(folder)
    ? readdirSync(folder)
        .filter((n) => /^\d{4}-\d\d-\d\d$/.test(n))
        .sort()
    : [];
  const newest = days.at(-1);
  const age = newest ? (today.getTime() - Date.parse(`${newest}T00:00:00Z`)) / 86_400_000 : Infinity;
  c.add(
    'backups',
    age < 2,
    newest ? `newest backup ${newest} (nightly at ${cfg.backups.time})` : `no backup in ${folder} yet`,
    "look at the host queue's backup job on the hub (Jobs), or run `agentctl backup run`",
    'warning',
  );
  if (!isRoot()) return; // the sets are root's alone
  const sets = backup.setSizes(cfg);
  const cap = backup.backupsCap(cfg);
  const used = du(folder); // the whole folder: anything else kept there counts too
  const tooBig = backup.newestTooBig({ newest: sets.at(-1)?.[1] ?? 0, cap });
  c.add(
    'backups-size',
    used <= cap,
    tooBig || `backups take ${gb(used)} of their ${gb(cap)} cap (${sets.length} ${sets.length === 1 ? 'set' : 'sets'})`,
    tooBig
      ? 'raise [storage] budget'
      : sets.length > 1
        ? 'the next backup run removes the oldest sets until they fit'
        : `move what else is in ${folder} elsewhere: only the nightly sets are rotated`,
    'warning',
  );
}

// The host's safeguards apply owns (earlyoom, autoheal, the services' memory reservation, zram, on WSL the cache trim,
// elsewhere the watchdog): each as observed on the host.
export function safeguards(cfg: Cluster, c: Checks): void {
  c.add(
    'earlyoom',
    host.active('earlyoom') && host.read(earlyoom.files.config) === earlyoom.render(),
    "earlyoom runs with agentlab's settings (kills a runaway at 6% free memory)",
    'agentctl apply',
  );
  c.add(
    'autoheal',
    host.active(`${guards.AUTOHEAL}.timer`) && host.read(guards.files.script) === guards.script(cfg),
    `${guards.AUTOHEAL}.timer restarts containers unhealthy for ${guards.FAILED_CHECKS} checks`,
    'agentctl apply',
  );
  const reserve = host.show('system.slice', 'MemoryLow');
  c.add(
    'services-reserve',
    reserve !== '' && reserve !== 'infinity' && Number(reserve) >= sizeBytes(guards.SYSTEM_RESERVE),
    `system.slice keeps ${guards.SYSTEM_RESERVE} of memory for the host's services (MemoryLow=${reserve || '?'})`,
    'agentctl apply',
    'warning',
  );
  zram(c);
  diskGuards(cfg, c);
  if (wslhost.isWsl()) {
    cacheTrim(c);
    return; // the Windows freeze watchdog covers a WSL host
  }
  const watchdog = host.show('', 'RuntimeWatchdogUSec');
  c.add(
    'watchdog',
    watchdog !== '' && watchdog !== '0' && watchdog !== 'infinity',
    `systemd pets the watchdog (RuntimeWatchdogUSec=${watchdog || '?'}): a hung host reboots`,
    'agentctl apply',
    'warning',
  );
}

const size = (bytes: number): string =>
  bytes >= GIB ? `${gigabytes(bytes, 1)} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`;

// The zram swap the kernel has on (/proc/swaps; some kernels list it as /zram0) and what it holds, from the device.
export function zram(c: Checks): void {
  const ours = host.active(`${guards.ZRAM}.service`);
  const line = (host.read('/proc/swaps') ?? '').split('\n').find((l) => /^\/(dev\/)?zram\d+\s/.test(l));
  if (!line) {
    c.add(
      'zram',
      false,
      `no zram swap is on (${guards.ZRAM}.service is ${ours ? 'active' : 'not active'})`,
      `agentctl apply, or see journalctl -u ${guards.ZRAM}`,
      'warning',
    );
    return;
  }
  const [path = '', , kib = '0'] = line.trim().split(/\s+/);
  const dev = path.replace(/^\/(dev\/)?/, '');
  const algo = /\[([^\]]+)\]/.exec(host.read(`/sys/block/${dev}/comp_algorithm`) ?? '')?.[1] ?? '?';
  const [stored = 0, compressed = 0] = (host.read(`/sys/block/${dev}/mm_stat`) ?? '').trim().split(/\s+/).map(Number);
  c.add(
    'zram',
    ours,
    `${dev}: ${size(Number(kib) * 1024)} compressed swap on (${algo}), holding ${size(stored)} in ${size(compressed)}` +
      (ours ? '' : `, but not from ${guards.ZRAM}.service`),
    'agentctl apply',
    'warning',
  );
}

// The disk budget's safeguards: the journal's size cap, BuildKit's GC in daemon.json, and the daily trim.
export function diskGuards(cfg: Cluster, c: Checks): void {
  c.add(
    'journald',
    host.read(guards.files.journald) === guards.journald(),
    `the journal keeps at most ${guards.JOURNAL_MAX} (${guards.files.journald})`,
    'agentctl apply',
    'warning',
  );
  const keep = guards.keepStorage(storagegc.cacheCap(cfg));
  let current = false;
  try {
    current = guards.daemonJson(host.read(guards.files.dockerDaemon), keep) === null;
  } catch {
    current = false;
  }
  c.add(
    'buildkit-gc',
    current,
    `BuildKit's GC keeps the build cache to ${keep} (${guards.files.dockerDaemon}; Docker reads it when it starts)`,
    'agentctl apply',
    'warning',
  );
  fstrim(c);
}

// When the daily trim last ran (its log's first field) and how it went; under 2 days and ok is fine.
export function fstrim(c: Checks): void {
  const timer = host.active(`${guards.FSTRIM}.timer`);
  const last = (host.read(guards.files.fstrimLog) ?? '').trim().split('\n').at(-1) ?? '';
  const m = /^(\d+) (ok|failed)/.exec(last);
  const uptimeS = Number((host.read('/proc/uptime') ?? '0').split(' ')[0]);
  const agoH = m ? (clock.now() - Number(m[1])) / 3600 : Infinity;
  const ran = m
    ? `last ran ${Math.round(agoH)} h ago (${m[2]})`
    : `has not run yet (up ${Math.round(uptimeS / 60)} min; first run 30 min after boot)`;
  const ok = timer && (m ? m[2] === 'ok' && agoH < 48 : uptimeS < 3600);
  c.add(
    'fstrim',
    ok,
    `${guards.FSTRIM}.timer ${timer ? 'is active' : 'is NOT active'}: ${ran}`,
    `agentctl apply, or see journalctl -u ${guards.FSTRIM}.service and ${guards.files.fstrimLog}`,
    'warning',
  );
}

// WSL: when the cache trim last ran (systemd's monotonic clock against the uptime) and the last release in its log.
export function cacheTrim(c: Checks): void {
  const unit = `${guards.CACHE_TRIM}.service`;
  const timer = host.active(`${guards.CACHE_TRIM}.timer`);
  const ranUs = Number(host.show(unit, 'ExecMainExitTimestampMonotonic') || 0);
  const status = host.show(unit, 'ExecMainStatus');
  const uptimeS = Number((host.read('/proc/uptime') ?? '0').split(' ')[0]);
  const agoMin = Math.round((uptimeS - ranUs / 1e6) / 60);
  const last = (host.read(guards.files.trimLog) ?? '').trim().split('\n').at(-1) ?? '';
  const m = /^(\S+ \S+) cache (\d+) MB -> (\d+) MB/.exec(last);
  const released = m
    ? `last released ${Number(m[2]) - Number(m[3])} MB at ${m[1]} (cache ${m[2]} -> ${m[3]} MB)`
    : `no release logged yet in ${guards.files.trimLog}`;
  const ran = ranUs
    ? `last ran ${agoMin} min ago (exit ${status || '?'})`
    : `has not run since boot (up ${Math.round(uptimeS / 60)} min; first run 10 min after boot)`;
  const ok = timer && (ranUs ? agoMin <= 30 && status === '0' : uptimeS < 15 * 60);
  c.add(
    'cache-trim',
    ok,
    `${guards.CACHE_TRIM}.timer ${timer ? 'is active' : 'is NOT active'}: ${ran}; ${released}`,
    `agentctl apply, or see journalctl -u ${unit}`,
    'warning',
  );
}

export function updates(cfg: Cluster, c: Checks): void {
  if (cfg.updates.agentlab !== 'daily') {
    c.add('updates', true, 'nightly self-update is off ([updates] agentlab = "off"); `agentctl update` works by hand');
  }
  const last = update.last(cfg);
  if (!Object.keys(last).length) return;
  if (last.result === 'failed') {
    c.add(
      'update-last',
      false,
      `the last update (${last.at ?? '?'}) failed: ${last.error ?? ''}`,
      'fix the cause, then `agentctl update`',
      last.scheduled ? 'warning' : 'info',
    );
  } else if (last.result === 'rolled_back' || last.result === 'held') {
    c.add(
      'update-last',
      false,
      last.result === 'rolled_back'
        ? `the last update (${last.at ?? '?'}) came up unhealthy and went back to ${last.rolled_back_to ?? 'the last good release'}: ${last.error ?? ''}`
        : `the last update (${last.at ?? '?'}) found its release held back after a rollback; it waits for a newer commit`,
      'fix the cause and push it; the next update deploys the new commit',
      'warning',
    );
  } else if (last.result === 'postponed') {
    c.add(
      'update-last',
      false,
      `the last update (${last.at ?? '?'}) was postponed: ${last.error ?? 'heavy work was running'}`,
      'it runs again on its next schedule, or `agentctl update` once the heavy work is done',
      'info',
    );
  } else if (last.agents_deferred?.length) {
    c.add(
      'update-last',
      false,
      `the last update (${last.at ?? '?'}) left ${last.agents_deferred.join(', ')} for later: busy all window`,
      'it goes on the next update, or `agentctl apply --force` now (interrupts the running turn)',
      'info',
    );
  } else {
    c.add('update-last', true, `last update ${last.at ?? '?'}: ${last.commit ?? ''} ok`);
  }
}

// Dependencies the upgrade job held back: a note, and a warning once one has been held for two weeks.
export function dependencies(cfg: Cluster, c: Checks, now: number = Date.now()): void {
  const d = deps.read(cfg);
  if (!d.held.length) {
    c.add('dependencies', true, `dependencies: ${deps.line(d)}`);
    return;
  }
  for (const h of d.held) {
    const days = Math.floor((now - h.at) / 86_400_000);
    c.add(
      `dependency-${h.name}`,
      false,
      `${deps.shortName(h.name)} ${deps.shortVersion(h.version)} held back for ${days} days: it fails ${h.check}`,
      'see the deps-upgrade job (or, for a rollback, agentctl update) on the hub for the failing check; it is tried ' +
        'again with a newer version',
      days >= deps.HELD_WARN_DAYS ? 'warning' : 'info',
    );
  }
}

// The host queue's failed jobs: each waits for a person to retry or dismiss it on the hub.
export async function hostQueue(c: Checks): Promise<void> {
  const jobs = await queues.hostJobs();
  if (jobs === null) {
    c.add(
      'host-queue',
      false,
      `the host queue (${queues.HOST_QUEUE_SOCKET}) does not answer`,
      'systemctl restart agentlab-queue.service; then agentctl doctor',
      'warning',
    );
    return;
  }
  const failed = jobs.filter((j) => j.state === 'failed');
  c.add(
    'host-jobs',
    !failed.length,
    failed.length
      ? `host jobs failed: ${failed.map((j) => `${j.title} (${j.failedReason ?? 'no reason'})`).join('; ')}`
      : 'no failed host jobs',
    'retry or dismiss them on the hub (Services), after fixing the cause',
    'warning',
  );
}

// A change holding agentctl's lock for hours is likely stuck, and every other change waits behind it.
export function lockCheck(c: Checks, path: string = LOCK, hours: number = LOCK_HOURS): void {
  let fd: number | undefined;
  try {
    fd = lock.openRead(path);
  } catch {
    return;
  }
  try {
    if (lock.tryShared(fd)) return; // free
  } finally {
    lock.close(fd);
  }
  const holder = lockHolder(path);
  let mtime = clock.now();
  try {
    mtime = statSync(path).mtimeMs / 1000;
  } catch {
    // gone since: its age is unknown
  }
  const ageH = (clock.now() - mtime) / 3600;
  c.add(
    'agentctl-lock',
    ageH < hours,
    `agentctl change running: ${holder || 'unknown holder'}`,
    'if that process is stuck, stop it; other changes (the nightly update too) wait behind it',
  );
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function list(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

// {pid: [name, why]} for threads in uninterruptible sleep while dying or dumping core: they never wake.
export function stuckTasks(proc: string): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>();
  for (const pid of list(proc).filter((n) => /^\d+$/.test(n))) {
    let tids: string[];
    try {
      if (!lstatSync(`${proc}/${pid}`).isDirectory()) continue;
      tids = readdirSync(`${proc}/${pid}/task`);
    } catch {
      continue;
    }
    for (const tid of tids) {
      const stat = read(`${proc}/${pid}/task/${tid}/stat`);
      const wchan = read(`${proc}/${pid}/task/${tid}/wchan`)?.trim();
      if (stat === undefined || wchan === undefined) continue;
      const name = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
      const rest = stat
        .slice(stat.lastIndexOf(')') + 2)
        .split(/\s+/)
        .filter(Boolean);
      if (rest[0] !== 'D') continue;
      if (DUMPING.includes(wchan)) out.set(pid, [name, 'dumping core']);
      else if (Number(rest[6]) & PF_EXITING && !out.has(pid)) out.set(pid, [name, 'exiting']);
    }
  }
  return out;
}

export function containerOf(proc: string, pid: string): string {
  const text = read(`${proc}/${pid}/cgroup`);
  const m = text === undefined ? null : /(?:docker-|\/docker\/)([0-9a-f]{64})/.exec(text);
  return m?.[1] ?? '';
}

// A task hung in the kernel can't be killed, and a normal reboot tends to hang waiting on it (#31).
export async function stuck(
  c: Checks,
  proc = '/proc',
  sleep: (seconds: number) => Promise<void> = clock.sleep,
): Promise<void> {
  let found = stuckTasks(proc);
  if (found.size) {
    await sleep(3); // a dying process may be flushing its files: count only what's still there
    const again = stuckTasks(proc);
    found = new Map([...again].filter(([pid]) => found.has(pid)));
  }
  if (!found.size) return;
  const listed = run(['docker', 'ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}}'], { check: false })[1];
  const names = new Map<string, string>();
  for (const line of listed.split('\n')) {
    const at = line.indexOf(' ');
    if (at > 0) names.set(line.slice(0, at), line.slice(at + 1));
  }
  const tasks = [...found]
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([pid, [name, why]]) => {
      const id = containerOf(proc, pid);
      const where = id ? `, ${names.get(id) ?? `removed container ${id.slice(0, 12)}`}` : '';
      return `pid ${pid} ${name} (${why}${where})`;
    });
  c.add(
    'stuck-tasks',
    false,
    `stuck in the kernel, unkillable: ${tasks.join('; ')}`,
    'it goes only with a reboot, and a normal reboot will likely hang on it: plan a forced reset (power-cycle)',
    'warning',
  );
}

export async function runAll(cfg: Cluster): Promise<Check[]> {
  const c = new Checks();
  hostChecks(cfg, c);
  prerequisites(cfg, c);
  budget(cfg, c);
  room(cfg, c);
  const up = docker(cfg, c);
  if (up) {
    await cluster(cfg, c);
    health.coreChecks(cfg, c);
    health.checks(cfg, c);
  }
  android(cfg, c);
  volumes(cfg, c);
  await access(cfg, c);
  hostagent.checks(cfg, c);
  poolfolders.checks(cfg, c);
  await codeindex.checks(cfg, c, up);
  await coolifyCheck(cfg, c);
  return c.items;
}
