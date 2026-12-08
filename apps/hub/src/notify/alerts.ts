// Homelab alerts to the admins' iPhones: the host watcher's notices (memory pressure, an autoheal restart, a service
// down, the freeze watchdog having fired), each one a `bark` job for every admin whose phone is linked, not muted and
// has that kind on. What has gone out is remembered in <data>/notify/alerts-seen.json, so a notice raised while the hub
// was down (the host just came back) still goes out once, and a hub's first start sends no old backlog.
import type { AlertNotice } from '@agentlab/contracts/host';
import { join } from 'node:path';
import { readJson, writeJson } from '../store/files.ts';
import { ping, type Ping } from './bark.ts';
import type { PhoneSettings } from './settings.ts';

export const POLL = 10; // s
export const BACKLOG_S = 30 * 60; // a first start sends notices this recent, no older
const SEEN_KEPT = 200;

interface Seen {
  at: number; // notices older than this are done
  ids: string[]; // and these, at or after it
}

const ICONS: Readonly<Record<AlertNotice['kind'], string>> = {
  memory: '🧠',
  autoheal: '🩹',
  services: '🛑',
  watchdog: '🐕',
  storage: '💾',
};

export class Alerts {
  private readonly file: string;
  private readonly settings: PhoneSettings;
  private readonly notices: () => Promise<AlertNotice[]>;
  private readonly admins: () => readonly string[];
  private readonly deliver: (p: Ping) => Promise<unknown>;
  private readonly url: string;

  constructor(opts: {
    settings: PhoneSettings;
    notices: () => Promise<AlertNotice[]>;
    admins: () => readonly string[];
    deliver: (p: Ping) => Promise<unknown>;
    url?: string; // where a push opens
  }) {
    this.settings = opts.settings;
    this.file = join(opts.settings.folder, 'alerts-seen.json');
    this.notices = opts.notices;
    this.admins = opts.admins;
    this.deliver = opts.deliver;
    this.url = opts.url ?? '';
  }

  private seen(at: number): Seen {
    const kept = readJson<Partial<Seen> | null>(this.file, null);
    return { at: kept?.at ?? at - BACKLOG_S, ids: kept?.ids ?? [] };
  }

  // One look: every notice not yet sent goes to each admin who wants it; the mark moves only after it was handed on.
  async round(at = Date.now() / 1000): Promise<number> {
    const seen = this.seen(at);
    const done = new Set(seen.ids);
    const fresh = (await this.notices()).filter((n) => n.at >= seen.at && !done.has(n.id));
    let sent = 0;
    for (const n of fresh) {
      for (const person of this.admins()) {
        const s = this.settings.load(person);
        if (!s.device_key || s.reregister || s.muted || !s.alerts[n.kind]) continue;
        await this.deliver(this.ping(person, n));
        sent += 1;
      }
      done.add(n.id);
    }
    const newest = Math.max(seen.at, ...fresh.map((n) => n.at));
    writeJson(this.file, { at: newest, ids: [...done].slice(-SEEN_KEPT) } satisfies Seen, null);
    return sent;
  }

  ping(person: string, n: AlertNotice): Ping {
    const alert = n.phase === 'alert';
    return ping({
      person,
      title: `${alert ? ICONS[n.kind] : '✅'} ${n.title}`,
      body: n.body,
      subtitle: 'Homelab',
      level: alert && !n.quiet ? 'timeSensitive' : 'active',
      group: 'homelab',
      kind: `alert-${n.kind}`,
      url: this.url,
    });
  }
}
