// The host's other safeguards beside earlyoom, written by `apply` (and `update`, through apply): the autoheal timer, which
// restarts a container that stays unhealthy (Docker itself never does) and records each restart for the watcher's
// alerts, the memory reservation that keeps the host's own services (the media server, Docker, Coolify) in RAM while
// the agents' pool is squeezed, compressed RAM swap (zram) for the host, on WSL the cache trim that hands file cache
// back to Windows, and for the disk budget the journal's size cap, BuildKit's GC and the daily trim that lets the disk
// images shrink. A failure only warns.
import { rmSync } from 'node:fs';
import * as config from '../../../utils/config.ts';
import type { Cluster } from '../../../utils/config.ts';
import { disks } from '../../storage/index.ts';
import { folder as hostAgentFolder } from '../../host-agent/index.ts';
import * as storagegc from './storagegc.ts';
import { exists, readText, run, warn, writeIfChanged, type Plan } from '../../../utils/util.ts';

export const files = {
  script: '/usr/local/sbin/agentlab-autoheal',
  service: '/etc/systemd/system/agentlab-autoheal.service',
  timer: '/etc/systemd/system/agentlab-autoheal.timer',
  reserve: '/etc/systemd/system/system.slice.d/50-agentlab-memory-low.conf',
  watchdog: '/etc/systemd/system.conf.d/50-agentlab-watchdog.conf',
  softdog: '/etc/modules-load.d/agentlab-softdog.conf',
  watchdogDevice: '/dev/watchdog0',
  zramScript: '/usr/local/sbin/agentlab-zram',
  zramService: '/etc/systemd/system/agentlab-zram.service',
  trimScript: '/usr/local/sbin/agentlab-cache-trim',
  trimService: '/etc/systemd/system/agentlab-cache-trim.service',
  trimTimer: '/etc/systemd/system/agentlab-cache-trim.timer',
  trimLog: '/var/log/agentlab-cache-trim.log',
  journald: '/etc/systemd/journald.conf.d/50-agentlab.conf',
  dockerDaemon: '/etc/docker/daemon.json',
  fstrimScript: '/usr/local/sbin/agentlab-fstrim',
  fstrimService: '/etc/systemd/system/agentlab-fstrim.service',
  fstrimTimer: '/etc/systemd/system/agentlab-fstrim.timer',
  fstrimLog: '/var/log/agentlab-fstrim.log',
  // what an admin made by hand before agentlab owned these; apply replaces them
  handTimer: '/etc/systemd/system/homelab-autoheal.timer',
  handService: '/etc/systemd/system/homelab-autoheal.service',
  handScript: '/usr/local/sbin/homelab-autoheal',
  handReserve: '/etc/systemd/system.control/system.slice.d/50-MemoryLow.conf', // `systemctl set-property`'s
  handZramService: '/etc/systemd/system/homelab-zram.service',
  handZramScript: '/usr/local/sbin/homelab-zram',
  handTrimTimer: '/etc/systemd/system/homelab-cache-trim.timer',
  handTrimService: '/etc/systemd/system/homelab-cache-trim.service',
  handTrimScript: '/usr/local/sbin/homelab-cache-trim',
  handJournald: '/etc/systemd/journald.conf.d/size.conf',
};

export const AUTOHEAL = 'agentlab-autoheal';
export const CHECK_LABEL = 'agentlab.check'; // scripts/check.sh and apps/web/test.sh label their containers with it
export const FAILED_CHECKS = 6; // health checks failed in a row before a restart (several minutes)
export const SYSTEM_RESERVE = '6G'; // system.slice's MemoryLow: the host's services keep this much

// Where each restart is recorded, one JSON line, for the watcher (apps/host watch/alerts.ts).
export function autohealLog(cfg: Pick<Cluster, 'data'>): string {
  return `${cfg.data}/hub/watch/autoheal.jsonl`;
}

export function script(cfg: Pick<Cluster, 'data'>): string {
  return [
    '#!/bin/bash',
    `# agentlab: restarts a container whose health check failed ${FAILED_CHECKS} times in a row. Written by agentctl apply;`,
    `# run every minute by ${AUTOHEAL}.timer. Each restart goes to the journal and to ${autohealLog(cfg)}.`,
    `log=${autohealLog(cfg)}`,
    `# a check's throwaway containers (label ${CHECK_LABEL}) are no deployment: never restarted, never an alert`,
    `for id in $(docker ps --filter health=unhealthy --format '{{.ID}} {{.Label "${CHECK_LABEL}"}}' | awk '$2 == "" {print $1}'); do`,
    '  streak=$(docker inspect -f \'{{.State.Health.FailingStreak}}\' "$id" 2>/dev/null || echo 0)',
    '  name=$(docker inspect -f \'{{.Name}}\' "$id" | tr -d /)',
    `  [ "\${streak:-0}" -ge ${FAILED_CHECKS} ] || continue`,
    '  echo "restarting $name: unhealthy, $streak failed checks in a row"',
    '  ok=true',
    '  docker restart -t 30 "$id" >/dev/null || { ok=false; echo "restart of $name failed"; }',
    '  mkdir -p "$(dirname "$log")"',
    '  printf \'{"at":%s,"container":"%s","streak":%s,"ok":%s}\\n\' "$(date +%s)" "$name" "$streak" "$ok" >>"$log"',
    'done',
    '',
  ].join('\n');
}

export function service(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: restart containers that stay unhealthy',
    'After=docker.service',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${files.script}`,
    'MemoryMax=128M',
    'MemorySwapMax=0',
    '',
  ].join('\n');
}

export function timer(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: check container health every minute',
    '[Timer]',
    'OnBootSec=3min',
    'OnUnitActiveSec=1min',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

export function reserve(): string {
  return [
    "# agentlab: the host's services (system.slice: Docker, the media server, Coolify) keep this much memory while the",
    '# agents (agentlab.slice) are squeezed. Written by agentctl apply.',
    '[Slice]',
    `MemoryLow=${SYSTEM_RESERVE}`,
    '',
  ].join('\n');
}

// Compressed RAM swap for the host's own services: a quarter of the RAM, at most 8 GiB. agentlab's units and check
// containers never swap (MemorySwapMax=0, --memory-swap = --memory), and earlyoom still acts at 6% free memory once half
// the swap is used too.
export const ZRAM = 'agentlab-zram';
export const ZRAM_MAX = 8 * 2 ** 30;

export function zramSize(ram: number): string {
  return `${Math.floor(Math.min(ram / 4, ZRAM_MAX) / 2 ** 20)}M`;
}

export function zramScript(ram: number): string {
  return [
    '#!/bin/bash',
    `# agentlab: compressed RAM swap (zram, ${zramSize(ram)}) for the host, used before any disk swap. Written by`,
    `# agentctl apply; run at boot by ${ZRAM}.service. A zram swap already on is left as it is.`,
    'set -e',
    'modprobe zram',
    "if ! grep -q '^/\\(dev/\\)\\?zram' /proc/swaps; then",
    '  # some kernels (WSL) load zram with no devices: add one (it prints its number)',
    '  [ -e /sys/block/zram0 ] && [ "$(cat /sys/block/zram0/disksize)" = 0 ] && n=0 || n=$(cat /sys/class/zram-control/hot_add)',
    "  avail=$(tr -d '[]' </sys/block/zram$n/comp_algorithm)",
    '  for algo in zstd lz4 lzo-rle lzo; do [[ " $avail " == *" $algo "* ]] && break; done',
    `  zramctl /dev/zram$n --algorithm "$algo" --size ${zramSize(ram)}`,
    '  mkswap -L zram /dev/zram$n >/dev/null',
    '  swapon -p 100 /dev/zram$n',
    'fi',
    'sysctl -q vm.swappiness=100 vm.page-cluster=0 # zram is fast: swap idle pages early, one page at a time',
    '',
  ].join('\n');
}

export function zramService(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: compressed RAM swap (zram) for the host',
    'After=local-fs.target',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    `ExecStart=${files.zramScript}`,
    'MemoryMax=128M',
    'MemorySwapMax=0',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

// WSL only: the Linux file cache counts as the VM's memory on Windows until it is dropped, so every 15 minutes the cache
// above 4 GiB goes back to Windows. Each release is one line of its log, which doctor reads.
export const CACHE_TRIM = 'agentlab-cache-trim';
export const CACHE_KEEP_MB = 4096;

export function trimScript(): string {
  return [
    '#!/bin/bash',
    `# agentlab: hands the file cache above ${CACHE_KEEP_MB} MB back to Windows. Written by agentctl apply; run every 15`,
    `# minutes by ${CACHE_TRIM}.timer. Each release goes to ${files.trimLog} (the last 1000 are kept).`,
    `log=${files.trimLog}`,
    "cache() { free -m | awk '/^Mem:/ {print $6}'; }",
    'before=$(cache)',
    `[ "$before" -gt ${CACHE_KEEP_MB} ] || exit 0`,
    'sync',
    'echo 1 >/proc/sys/vm/drop_caches',
    'after=$(cache)',
    'echo "$(date \'+%F %T\') cache $before MB -> $after MB: released $((before - after)) MB" >>"$log"',
    '[ "$(wc -l <"$log")" -le 2000 ] || { tail -n 1000 "$log" >"$log.new" && mv "$log.new" "$log"; }',
    '',
  ].join('\n');
}

export function trimService(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    `Description=agentlab: release WSL file cache above ${CACHE_KEEP_MB} MB back to Windows`,
    '[Service]',
    'Type=oneshot',
    `ExecStart=${files.trimScript}`,
    'MemoryMax=128M',
    'MemorySwapMax=0',
    '',
  ].join('\n');
}

export function trimTimer(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: release WSL file cache every 15 minutes',
    '[Timer]',
    'OnBootSec=10min',
    'OnUnitActiveSec=15min',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

export const host = {
  active: (unit: string): boolean => run(['systemctl', 'is-active', unit], { check: false })[1].trim() === 'active',
  enabled: (unit: string): boolean => run(['systemctl', 'is-enabled', unit], { check: false })[1].trim() === 'enabled',
  ramBytes: (): number => config.ramBytes(),
};

function systemctl(...args: string[]): void {
  const [rc, out] = run(['systemctl', ...args], { check: false });
  if (rc) warn(`systemctl ${args.join(' ')} failed (${out.trim().split('\n').at(-1) || `exit ${rc}`})`);
}

// A safeguard as systemd units: the hand-made one it replaces stopped, disabled and removed, its files written, and its
// unit (a timer, or a boot-time service) enabled and running.
async function ensureUnits(
  plan: Plan,
  unit: string,
  hand: { what: string; unit: string; paths: string[] },
  writes: (readonly [path: string, text: string, mode: number, what: string])[],
): Promise<void> {
  const found = hand.paths.filter(exists);
  if (found.length) {
    await plan.do(
      `replace the hand-made ${hand.what} with ${unit.replace(/\.(timer|service)$/, '')}: stop and disable it, remove ${found.join(', ')}`,
      null,
      () => {
        if (exists(hand.paths[0] ?? '')) systemctl('disable', '--now', hand.unit);
        for (const f of found) rmSync(f, { force: true });
      },
    );
  }
  let changed = false;
  for (const [path, text, mode, what] of writes) {
    if (readText(path) === text) continue;
    changed = true;
    await plan.do(`write ${path} (${what})`, null, () => writeIfChanged(path, text, mode));
  }
  if (changed || found.length) {
    await plan.do('reload systemd', null, () => {
      systemctl('daemon-reload');
    });
  }
  if (host.enabled(unit) && host.active(unit)) return;
  await plan.do(`enable and start ${unit}`, null, () => {
    systemctl('enable', '--now', unit);
  });
}

export async function ensureAutoheal(cfg: Pick<Cluster, 'data'>, plan: Plan): Promise<void> {
  await ensureUnits(
    plan,
    `${AUTOHEAL}.timer`,
    {
      what: 'homelab-autoheal timer',
      unit: 'homelab-autoheal.timer',
      paths: [files.handTimer, files.handService, files.handScript],
    },
    [
      [files.script, script(cfg), 0o755, `restarts a container unhealthy for ${FAILED_CHECKS} checks, records it`],
      [files.service, service(), 0o644, 'runs the script, capped at 128M'],
      [files.timer, timer(), 0o644, 'every minute, from 3 minutes after boot'],
    ],
  );
}

export async function ensureZram(plan: Plan): Promise<void> {
  const size = zramSize(host.ramBytes());
  await ensureUnits(
    plan,
    `${ZRAM}.service`,
    { what: 'homelab-zram swap', unit: 'homelab-zram.service', paths: [files.handZramService, files.handZramScript] },
    [
      [files.zramScript, zramScript(host.ramBytes()), 0o755, `a zram swap of ${size} unless one is on, swappiness 100`],
      [files.zramService, zramService(), 0o644, 'runs the script at boot, capped at 128M'],
    ],
  );
}

export async function ensureCacheTrim(plan: Plan, wsl: boolean): Promise<void> {
  if (!wsl) return;
  await ensureUnits(
    plan,
    `${CACHE_TRIM}.timer`,
    {
      what: 'homelab-cache-trim timer',
      unit: 'homelab-cache-trim.timer',
      paths: [files.handTrimTimer, files.handTrimService, files.handTrimScript],
    },
    [
      [files.trimScript, trimScript(), 0o755, `drops the file cache above ${CACHE_KEEP_MB} MB, logs what it released`],
      [files.trimService, trimService(), 0o644, 'runs the script, capped at 128M'],
      [files.trimTimer, trimTimer(), 0o644, 'every 15 minutes, from 10 minutes after boot'],
    ],
  );
}

export async function ensureReserve(plan: Plan): Promise<void> {
  const hand = exists(files.handReserve);
  const want = reserve();
  const changed = readText(files.reserve) !== want;
  if (!hand && !changed) return;
  if (hand) {
    // it outranks /etc/systemd/system, so ours would never apply while it is there
    await plan.do(`remove ${files.handReserve} (set by hand; agentlab's own drop-in replaces it)`, null, () => {
      rmSync(files.handReserve, { force: true });
    });
  }
  if (changed) {
    await plan.do(`write ${files.reserve} (system.slice keeps ${SYSTEM_RESERVE} of memory)`, null, () =>
      writeIfChanged(files.reserve, want),
    );
  }
  await plan.do(`reload systemd and apply MemoryLow=${SYSTEM_RESERVE} to system.slice now`, null, () => {
    systemctl('daemon-reload');
    systemctl('set-property', '--runtime', 'system.slice', `MemoryLow=${SYSTEM_RESERVE}`);
  });
}

// A Linux or VM host's out-of-band recovery: systemd pets the hardware watchdog (softdog when the machine has none), so
// a hung kernel reboots instead of hanging. WSL has no watchdog device: the Windows freeze watchdog covers it.
export const RUNTIME_WATCHDOG = '30s';
export const REBOOT_WATCHDOG = '10min';

export function watchdogConf(): string {
  return [
    '# agentlab: systemd pets the watchdog; a host hung for longer reboots. Written by agentctl apply.',
    '[Manager]',
    `RuntimeWatchdogSec=${RUNTIME_WATCHDOG}`,
    `RebootWatchdogSec=${REBOOT_WATCHDOG}`,
    '',
  ].join('\n');
}

export const SOFTDOG =
  '# agentlab: a software watchdog for systemd to pet (this machine has no hardware one)\nsoftdog\n';

export const machine = {
  hasWatchdog: (): boolean => exists(files.watchdogDevice),
};

export async function ensureWatchdog(plan: Plan, wsl: boolean): Promise<void> {
  if (wsl) return;
  if (!machine.hasWatchdog() && readText(files.softdog) !== SOFTDOG) {
    await plan.do('load softdog (no hardware watchdog here), now and at every boot', null, () => {
      writeIfChanged(files.softdog, SOFTDOG);
      const [rc, out] = run(['modprobe', 'softdog'], { check: false });
      if (rc) warn(`softdog not loaded (${out.trim().split('\n').at(-1) || `exit ${rc}`}): the host has no watchdog`);
    });
  }
  if (readText(files.watchdog) === watchdogConf()) return;
  await plan.do(
    `write ${files.watchdog} (RuntimeWatchdogSec=${RUNTIME_WATCHDOG}: a hung host reboots) and re-execute systemd`,
    null,
    () => {
      writeIfChanged(files.watchdog, watchdogConf());
      systemctl('daemon-reexec');
    },
  );
}

// The journal counts toward agentlab's disk budget (its logs share): it keeps at most this much.
export const JOURNAL_MAX = '500M';

export function journald(): string {
  return [
    "# agentlab: the journal's size on disk, part of agentlab's disk budget. Written by agentctl apply.",
    '[Journal]',
    `SystemMaxUse=${JOURNAL_MAX}`,
    '',
  ].join('\n');
}

function maxUse(text: string | undefined): string {
  return /^\s*SystemMaxUse=(\S+)/m.exec(text ?? '')?.[1] ?? '';
}

// A drop-in made by hand that sets only the journal's size: ours replaces it.
function sizeOnly(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim());
  return lines.filter((l) => l && !l.startsWith('#')).every((l) => l === '[Journal]' || l.startsWith('SystemMaxUse='));
}

export async function ensureJournald(plan: Plan): Promise<void> {
  const hand = readText(files.handJournald);
  const replace = hand !== undefined && sizeOnly(hand);
  if (hand !== undefined && !replace && maxUse(hand)) {
    warn(`${files.handJournald} sets the journal's size too and outranks agentlab's ${files.journald}`);
  }
  const want = journald();
  const ours = readText(files.journald);
  const before = maxUse(ours) || (replace ? maxUse(hand) : '');
  if (replace) {
    await plan.do(`remove ${files.handJournald} (set by hand; agentlab's own drop-in replaces it)`, null, () => {
      rmSync(files.handJournald, { force: true });
    });
  }
  if (ours === want) return;
  await plan.do(`write ${files.journald} (the journal keeps at most ${JOURNAL_MAX})`, null, () =>
    writeIfChanged(files.journald, want),
  );
  if (before === JOURNAL_MAX) return; // the limit it had already: no restart needed
  await plan.do(`restart systemd-journald (it keeps at most ${JOURNAL_MAX} now)`, null, () => {
    systemctl('restart', 'systemd-journald');
  });
}

// BuildKit's own GC, so the build cache stays at its cap between agentctl's prunes; Docker's size units are binary.
export function keepStorage(bytes: number): string {
  return bytes % 2 ** 30 === 0 ? `${bytes / 2 ** 30}GB` : `${Math.floor(bytes / 2 ** 20)}MB`;
}

// daemon.json with BuildKit's GC on, keeping `keep`, and every other setting as it was; null when it is so already.
// Throws when the file is not JSON.
export function daemonJson(text: string | undefined, keep: string): string | null {
  const got = (text?.trim() ? JSON.parse(text) : {}) as Record<string, unknown>;
  const builder = (got['builder'] ?? {}) as Record<string, unknown>;
  const gc = (builder['gc'] ?? {}) as Record<string, unknown>;
  if (gc['enabled'] === true && gc['defaultKeepStorage'] === keep) return null;
  const next = { ...got, builder: { ...builder, gc: { ...gc, enabled: true, defaultKeepStorage: keep } } };
  return `${JSON.stringify(next, null, 2)}\n`;
}

// Never restarts Docker (that would restart every container): the setting takes effect at Docker's next start.
export async function ensureBuildkitGc(cfg: Cluster, plan: Plan): Promise<void> {
  const keep = keepStorage(storagegc.cacheCap(cfg));
  let next: string | null;
  try {
    next = daemonJson(readText(files.dockerDaemon), keep);
  } catch {
    warn(`${files.dockerDaemon} is not valid JSON: BuildKit's GC is not set (agentctl still prunes after each build)`);
    return;
  }
  if (next === null) return;
  const text = next;
  await plan.do(
    `set BuildKit's GC in ${files.dockerDaemon} (build cache kept to ${keep}; from Docker's next start, agentctl ` +
      'prunes to it after each build meanwhile)',
    null,
    () => writeIfChanged(files.dockerDaemon, text),
  );
}

// Sparse disk images (the agents' pool, people's disks, the host agent's) and WSL's virtual disk only shrink once the
// blocks freed in them are trimmed: every day, from 30 minutes after boot.
export const FSTRIM = 'agentlab-fstrim';

export function trimPaths(cfg: Cluster): string[] {
  const hostAgent = cfg.host_agent.enabled ? [hostAgentFolder(cfg)] : [];
  return [...new Set(['/', ...disks.units(cfg).map((u) => u.mount), ...hostAgent])];
}

export function fstrimScript(paths: readonly string[]): string {
  return [
    '#!/bin/bash',
    `# agentlab: trims the host's and agentlab's disks, so the disk images and WSL's virtual disk give back what was freed`,
    `# in them. Written by agentctl apply; run daily by ${FSTRIM}.timer. Each run is one line of ${files.fstrimLog}:`,
    '# when, ok or failed, and what each filesystem trimmed (the last 100 runs are kept).',
    `log=${files.fstrimLog}`,
    'status=ok',
    'said=',
    `for m in ${paths.map((p) => `'${p}'`).join(' ')}; do`,
    '  mountpoint -q "$m" || continue',
    '  out=$(fstrim -v "$m" 2>&1) || status=failed',
    '  said="$said; $out"', // fstrim names the path in what it prints, ok or not
    'done',
    'echo "$(date +%s) $status$said" >>"$log"',
    '[ "$(wc -l <"$log")" -le 200 ] || { tail -n 100 "$log" >"$log.new" && mv "$log.new" "$log"; }',
    '[ "$status" = ok ]',
    '',
  ].join('\n');
}

export function fstrimService(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    "Description=agentlab: trim the host's and agentlab's disks so their images shrink",
    '[Service]',
    'Type=oneshot',
    `ExecStart=${files.fstrimScript}`,
    'Slice=agentlab.slice',
    'MemoryMax=128M',
    'MemorySwapMax=0',
    'IOSchedulingClass=idle',
    '',
  ].join('\n');
}

export function fstrimTimer(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    "Description=agentlab: trim the host's and agentlab's disks every day",
    '[Timer]',
    'OnBootSec=30min',
    'OnUnitActiveSec=1d',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

export async function ensureFstrim(cfg: Cluster, plan: Plan): Promise<void> {
  const paths = trimPaths(cfg);
  await ensureUnits(plan, `${FSTRIM}.timer`, { what: '', unit: '', paths: [] }, [
    [files.fstrimScript, fstrimScript(paths), 0o755, `trims ${paths.join(', ')} and logs what each gave back`],
    [files.fstrimService, fstrimService(), 0o644, 'runs the script in agentlab.slice, capped at 128M, idle I/O'],
    [files.fstrimTimer, fstrimTimer(), 0o644, 'every day, from 30 minutes after boot'],
  ]);
}

export async function ensure(cfg: Cluster, plan: Plan, wsl: boolean): Promise<void> {
  await ensureAutoheal(cfg, plan);
  await ensureReserve(plan);
  await ensureWatchdog(plan, wsl);
  await ensureZram(plan);
  await ensureCacheTrim(plan, wsl);
  await ensureJournald(plan);
  await ensureBuildkitGc(cfg, plan);
  await ensureFstrim(cfg, plan);
}
