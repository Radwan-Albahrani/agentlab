// earlyoom on the host: it kills the largest runaway (a test suite, a browser, an agent's build) while the host can
// still act, before the kernel's OOM killer comes too late and a WSL host freezes whole. Installed, configured and
// enabled by `install`, `apply` and `update` (through apply), like the base packages.
import { readText, run, warn, which, writeIfChanged, type Plan } from '../../../utils/util.ts';

export const files = { config: '/etc/default/earlyoom' };

// What it may kill first (our tools and agents' work) and what it must never (the host's services and the data stores).
const PREFER = ['bun', 'node', 'vitest', 'chromium', 'chrome', 'playwright', 'claude', 'tsc', 'esbuild', 'cc1plus'];
const AVOID = [
  'systemd',
  'init',
  'dockerd',
  'containerd',
  'containerd-shim.*',
  'jellyfin',
  'postgres',
  'coolify',
  'sshd',
  'tailscaled',
  'valkey-server',
  'redis-server',
];

const names = (list: readonly string[]): string => `(^|/)(${list.join('|')})$`;

export function render(): string {
  return [
    '# Kill the largest runaway before WSL freezes: act at 6% free RAM (and 50% free swap). Written by agentctl.',
    `EARLYOOM_ARGS="-m 6 -s 50 -r 3600 --prefer '${names(PREFER)}' --avoid '${names(AVOID)}'"`,
    '',
  ].join('\n');
}

export const host = {
  installed: (): boolean =>
    !which('dpkg') || run(['dpkg', '-s', 'earlyoom'], { check: false })[1].includes('Status: install ok installed'),
  active: (): boolean => run(['systemctl', 'is-active', 'earlyoom'], { check: false })[1].trim() === 'active',
  enabled: (): boolean => run(['systemctl', 'is-enabled', 'earlyoom'], { check: false })[1].trim() === 'enabled',
};

// Install it when apt can, write its settings, and keep it enabled and running; a failure only warns.
export async function ensure(plan: Plan, aptInstall: (packages: string[]) => void): Promise<void> {
  if (!host.installed()) {
    await plan.do('install earlyoom (kills a runaway before the host freezes)', null, () => {
      aptInstall(['earlyoom']);
    });
  }
  const want = render();
  const changed = readText(files.config) !== want;
  if (changed) {
    await plan.do(`write ${files.config}: act at 6% free memory, ours first, never the host's services`, null, () =>
      writeIfChanged(files.config, want),
    );
  }
  if (plan.dry || !host.installed()) return;
  const step = !host.enabled() || !host.active() ? ['enable', '--now'] : changed ? ['restart'] : [];
  if (!step.length) return;
  await plan.do(`${step[0]} earlyoom`, null, () => {
    const [rc, out] = run(['systemctl', ...step, 'earlyoom'], { check: false });
    const why = out.trim().split('\n').at(-1) || `exit ${rc}`;
    if (rc) warn(`earlyoom not running (${why}): run sudo systemctl enable --now earlyoom`);
  });
}
