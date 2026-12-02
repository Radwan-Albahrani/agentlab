import type { Convert, Pool } from '../api/types';
import { dateLabel } from './format';

/** A conversion in words (as `agentctl status` says it): its line, how far for the bar (null: under way, amount
 * unknown; undefined: no bar), and whether it is stuck until someone acts. */
export function convertLine(c: Convert): { text: string; value?: number | null; stuck: boolean } {
  const gb = (b: number) => (b / 2 ** 30).toFixed(0);
  if (c.running === false && ['starting', 'copying', 'waiting', 'switching'].includes(c.state)) {
    return { text: 'Stopped (interrupted): the next update or apply resumes it', stuck: true };
  }
  switch (c.state) {
    case 'starting':
      return { text: 'Starting', value: null, stuck: false };
    case 'copying': {
      const copied = c.copied ?? 0;
      if (!c.fresh || !c.data) {
        return {
          text: `Catching up (pass ${c.passes ?? 1}) · ${(copied / 2 ** 30).toFixed(1)} GB so far`,
          value: null,
          stuck: false,
        };
      }
      const pct = Math.min(99, Math.floor((100 * copied) / c.data));
      const left = c.eta ? ` · ~${minutes(c.eta)} left` : '';
      return { text: `Copying ${pct}% · ${gb(copied)} of ${gb(c.data)} GB${left}`, value: pct, stuck: false };
    }
    case 'waiting': {
      const busy = c.busy ?? [];
      return {
        text: `Copied · switches when its agents are idle${busy.length ? ` (${busy.join(', ')} mid-turn)` : ''}`,
        value: 100,
        stuck: false,
      };
    }
    case 'switching':
      return { text: 'Switching (back in seconds)', value: 100, stuck: false };
    case 'paused':
      return { text: `Paused: ${c.why || 'stopped'}`, stuck: true };
    case 'blocked':
      return { text: `Waiting for ${c.why || 'a package'} · the next update installs it`, stuck: true };
  }
}

/** A disk's filesystem in words: 'ext4 → btrfs · Copying 42% …' while it converts, 'btrfs ✓ converted Tue, Dec 1'
 * after, else as mounted; null when not known (not mounted, or an older watcher). */
export function fsLine(disk: Partial<Pool> | null | undefined, c?: Convert | null): string | null {
  if (c) return `${CONVERTING} · ${convertLine(c).text}`;
  if (disk?.fs === 'btrfs' && disk.converted) return `btrfs ✓ converted ${dateLabel(disk.converted)}`;
  return disk?.fs ?? null;
}

export const CONVERTING = 'ext4 → btrfs';

/** "3 of 4 disks on btrfs", or null when no disk says its filesystem. */
export function btrfsSummary(disks: Partial<Pool>[]): string | null {
  const known = disks.flatMap((d) => (d.fs ? [d.fs] : []));
  if (!known.length) return null;
  const on = known.filter((fs) => fs === 'btrfs').length;
  return known.length === 1 ? `on ${known[0]}` : `${on} of ${known.length} disks on btrfs`;
}

const minutes = (s: number) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))} min` : `${(s / 3600).toFixed(0)} h`);
