// Homelab alerts to the admins' iPhones: the host watcher's notices (memory pressure, an autoheal restart, a service
// down, the freeze watchdog having fired), each one a `bark` job for every admin whose phone is linked, not muted and
// has that kind on. What has gone out is remembered in hub.db, so a notice raised while the hub was down (the host just
// came back) still goes out once, and a hub's first start sends no old backlog.
import type { AlertNotice } from '@agentlab/core/host';
import { ping, type Ping, type PushApi, type SentApi } from '@/features/push/index.ts';

export const POLL = 10; // s
export const BACKLOG_S = 30 * 60; // a first start sends notices this recent, no older

const ICONS: Readonly<Record<AlertNotice['kind'], string>> = {
  memory: '🧠',
  autoheal: '🩹',
  services: '🛑',
  watchdog: '🐕',
  storage: '💾',
};

export class Alerts {
  private readonly settings: PushApi;
  private readonly sent: SentApi;
  private readonly notices: () => Promise<AlertNotice[]>;
  private readonly admins: () => readonly string[];
  private readonly deliver: (p: Ping) => Promise<unknown>;
  private readonly url: string;

  constructor(opts: {
    settings: PushApi;
    sent: SentApi;
    notices: () => Promise<AlertNotice[]>;
    admins: () => readonly string[];
    deliver: (p: Ping) => Promise<unknown>;
    url?: string; // where a push opens
  }) {
    this.settings = opts.settings;
    this.sent = opts.sent;
    this.notices = opts.notices;
    this.admins = opts.admins;
    this.deliver = opts.deliver;
    this.url = opts.url ?? '';
  }

  // One look: every notice not yet sent goes to each admin who wants it; it is marked sent once handed on.
  async round(at = Date.now() / 1000): Promise<number> {
    const kept = this.sent.alertsSent();
    const from = kept.at ?? at - BACKLOG_S; // notices older than this are done
    if (kept.at === undefined) this.sent.addAlerts([{ id: '', at: from }]); // the first start's floor, kept as a row
    const fresh = (await this.notices()).filter((n) => n.at >= from && !kept.ids.has(n.id));
    let count = 0;
    for (const n of fresh) {
      for (const person of this.admins()) {
        const s = this.settings.settings(person);
        if (!s.device_key || s.reregister || s.muted || !s.alerts[n.kind]) continue;
        await this.deliver(this.ping(person, n));
        count += 1;
      }
      this.sent.addAlerts([{ id: n.id, at: n.at }]);
    }
    return count;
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
