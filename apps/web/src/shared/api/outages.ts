// The times this device couldn't open the hub: the offline page (public/sw.js) notes them, in this browser only. Nothing
// of it goes to the hub.
import { useQuery } from '@tanstack/react-query';

const CACHE = 'hub-outages'; // sw.js writes these names
const KEY = '/kept/outages';
const RECENT_MS = 60_000; // an outage still being tried this lately ended now, not when it was last tried

export interface Outage {
  from: number;
  last: number; // the last try
  tries: number;
  to?: number; // unset while it lasts
  restarted?: boolean | null; // null: not known
}

/** The newest first. */
export async function outages(): Promise<Outage[]> {
  if (!('caches' in window) || !(await caches.has(CACHE))) return [];
  const found = await caches.match(KEY, { cacheName: CACHE });
  return found ? ((await found.json()) as Outage[]) : [];
}

export const useOutages = () =>
  useQuery({ queryKey: ['outages'], queryFn: outages, refetchInterval: false, staleTime: 0 });

export async function dropOutages(): Promise<void> {
  if ('caches' in window) await caches.delete(CACHE);
}

/** Ends an outage the offline page left open (the person reloaded it themselves), once the hub answers. It never
 * fails: with no answer the next open tries again. */
export async function closeOutage(): Promise<void> {
  await close().catch(() => undefined);
}

async function close(): Promise<void> {
  const [open, ...older] = await outages();
  if (!open || open.to !== undefined) return;
  const res = await fetch('/health', { cache: 'no-store', redirect: 'manual' });
  if (!res.ok || !res.headers.has('X-Hub-Build')) return;
  const now = Date.now();
  const recent = now - open.last < RECENT_MS;
  const uptime = res.headers.get('X-Hub-Uptime');
  const ended: Outage = {
    ...open,
    to: recent ? now : open.last,
    restarted: recent && uptime ? Number(uptime) * 1000 < now - open.from : null,
  };
  const cache = await caches.open(CACHE);
  await cache.put(KEY, Response.json([ended, ...older]));
}
