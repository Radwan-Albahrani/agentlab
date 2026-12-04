// The host's other safeguards beside earlyoom, written by `apply` (and `update`, through apply): the autoheal timer, which
// restarts a container that stays unhealthy (Docker itself never does) and records each restart for the watcher's
// alerts, and the memory reservation that keeps the host's own services (the media server, Docker, Coolify) in RAM
// while the agents' pool is squeezed. A failure only warns.
import { rmSync } from 'node:fs';
import type { Cluster } from './config.ts';
import { exists, readText, run, warn, writeIfChanged, type Plan } from './util.ts';

export const files = {
  script: '/usr/local/sbin/agentlab-autoheal',
  service: '/etc/systemd/system/agentlab-autoheal.service',
  timer: '/etc/systemd/system/agentlab-autoheal.timer',
  reserve: '/etc/systemd/system/system.slice.d/50-agentlab-memory-low.conf',
  watchdog: '/etc/systemd/system.conf.d/50-agentlab-watchdog.conf',
  softdog: '/etc/modules-load.d/agentlab-softdog.conf',
  watchdogDevice: '/dev/watchdog0',
  // what an admin made by hand before agentlab owned these; apply replaces them
  handTimer: '/etc/systemd/system/homelab-autoheal.timer',
  handService: '/etc/systemd/system/homelab-autoheal.service',
  handScript: '/usr/local/sbin/homelab-autoheal',
  handReserve: '/etc/systemd/system.control/system.slice.d/50-MemoryLow.conf', // `systemctl set-property`'s
};

export const AUTOHEAL = 'agentlab-autoheal';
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
    'for id in $(docker ps -q --filter health=unhealthy); do',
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

export const host = {
  timerActive: (): boolean =>
    run(['systemctl', 'is-active', `${AUTOHEAL}.timer`], { check: false })[1].trim() === 'active',
  timerEnabled: (): boolean =>
    run(['systemctl', 'is-enabled', `${AUTOHEAL}.timer`], { check: false })[1].trim() === 'enabled',
};

function systemctl(...args: string[]): void {
  const [rc, out] = run(['systemctl', ...args], { check: false });
  if (rc) warn(`systemctl ${args.join(' ')} failed (${out.trim().split('\n').at(-1) || `exit ${rc}`})`);
}

export async function ensureAutoheal(cfg: Pick<Cluster, 'data'>, plan: Plan): Promise<void> {
  const hand = [files.handTimer, files.handService, files.handScript].filter(exists);
  if (hand.length) {
    await plan.do(
      `replace the hand-made homelab-autoheal timer with ${AUTOHEAL}: stop and disable it, remove ${hand.join(', ')}`,
      null,
      () => {
        if (exists(files.handTimer)) systemctl('disable', '--now', 'homelab-autoheal.timer');
        for (const f of hand) rmSync(f, { force: true });
      },
    );
  }
  let changed = false;
  for (const [path, text, mode, what] of [
    [files.script, script(cfg), 0o755, `restarts a container unhealthy for ${FAILED_CHECKS} checks, records it`],
    [files.service, service(), 0o644, 'runs the script, capped at 128M'],
    [files.timer, timer(), 0o644, 'every minute, from 3 minutes after boot'],
  ] as const) {
    if (readText(path) === text) continue;
    changed = true;
    await plan.do(`write ${path} (${what})`, null, () => writeIfChanged(path, text, mode));
  }
  if (changed || hand.length) {
    await plan.do('reload systemd', null, () => {
      systemctl('daemon-reload');
    });
  }
  if (host.timerEnabled() && host.timerActive()) return;
  await plan.do(`enable and start ${AUTOHEAL}.timer`, null, () => {
    systemctl('enable', '--now', `${AUTOHEAL}.timer`);
  });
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

export async function ensure(cfg: Pick<Cluster, 'data'>, plan: Plan, wsl: boolean): Promise<void> {
  await ensureAutoheal(cfg, plan);
  await ensureReserve(plan);
  await ensureWatchdog(plan, wsl);
}
