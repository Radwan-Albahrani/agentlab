// The memory guard: a small bash service (memguard.sh) that ends a runaway job in an agent before it stalls the server,
// and records each one for the watcher, which tells the agent. Its files are written by units.service.ts.
import type { Cluster } from '@/core/config.ts';
import { sizeBytes } from '@/core/util.ts';
import script from './memguard.sh' with { type: 'text' };

export const MEMGUARD = 'agentlab-memguard';

export function memguardLog(cfg: Pick<Cluster, 'data'>): string {
  return `${cfg.data}/hub/watch/memguard.jsonl`;
}

export function memguardScript(): string {
  return script;
}

export function memguardService(
  cfg: { data: string; limits: Pick<Cluster['limits'], 'job_memory'> },
  wsl: boolean,
): string {
  const job = cfg.limits.job_memory;
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: end a runaway job before it stalls the server',
    '[Service]',
    `ExecStart=/usr/local/sbin/${MEMGUARD}`,
    `ExecStopPost=/usr/local/sbin/${MEMGUARD} --restore`,
    `Environment=JOB_MEMORY=${job === 'auto' || job === '0' ? job : sizeBytes(job)}`,
    `Environment=KILL_LOG=${memguardLog(cfg)}`,
    // Windows' connections into WSL each need a free 512 KiB block
    ...(wsl ? ['Environment=COMPACT_FILE=/proc/sys/vm/compact_memory'] : []),
    `RuntimeDirectory=${MEMGUARD}`,
    'RuntimeDirectoryPreserve=yes', // a restart must still find a limit it left raised
    'Restart=always',
    'RestartSec=2',
    // it has to run when memory is short
    'OOMScoreAdjust=-1000',
    'MemoryMin=32M',
    'Nice=-10',
    'CPUWeight=1000',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}
