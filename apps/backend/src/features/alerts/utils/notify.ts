// The hub's side of an alert: each notice the host raised goes to every admin whose phone is linked, not muted and has
// that kind on. What has gone out is remembered in hub.db, so a notice raised while the hub was down (the host just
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

export interface Sources {
  settings: PushApi;
  sent: SentApi;
  notices: () => Promise<AlertNotice[]>;
  admins: () => readonly string[];
  deliver: (p: Ping) => Promise<unknown>;
  url?: string; // where a push opens
}

export function pingOf(url: string, person: string, n: AlertNotice): Ping {
  const alert = n.phase === 'alert';
  return ping({
    person,
    title: `${alert ? ICONS[n.kind] : '✅'} ${n.title}`,
    body: n.body,
    subtitle: 'Homelab',
    level: alert && !n.quiet ? 'timeSensitive' : 'active',
    group: 'homelab',
    kind: `alert-${n.kind}`,
    url,
  });
}

// One look: every notice not yet sent goes to each admin who wants it; it is marked sent once handed on.
export async function round(from: Sources, at: number): Promise<number> {
  const kept = from.sent.alertsSent();
  const since = kept.at ?? at - BACKLOG_S; // notices older than this are done
  if (kept.at === undefined) from.sent.addAlerts([{ id: '', at: since }]); // the first start's floor, kept as a row
  const fresh = (await from.notices()).filter((n) => n.at >= since && !kept.ids.has(n.id));
  let count = 0;
  for (const n of fresh) {
    for (const person of from.admins()) {
      const s = from.settings.settings(person);
      if (!s.device_key || s.reregister || s.muted || !s.alerts[n.kind]) continue;
      await from.deliver(pingOf(from.url ?? '', person, n));
      count += 1;
    }
    from.sent.addAlerts([{ id: n.id, at: n.at }]);
  }
  return count;
}
