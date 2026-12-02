const pad = (n: number) => String(n).padStart(2, '0');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function ago(t: number | null | undefined, now = Date.now() / 1000): string {
  if (!t) return '';
  const d = now - t;
  if (d < 45) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  const date = new Date(t * 1000);
  if (d < 7 * 86400) return `${DAYS[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return `${MONTHS[date.getMonth()]} ${pad(date.getDate())}`;
}

export function exact(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function duration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${pad(Math.floor((s % 3600) / 60))} m`;
}

/** A longer stretch in its two largest units: 1 w 2 d, 2 d 20 h, 3 h 49 m, 12 min. */
export function span(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const [w, d, h, m] = [
    Math.floor(s / 604_800),
    Math.floor((s % 604_800) / 86_400),
    Math.floor((s % 86_400) / 3600),
    Math.floor((s % 3600) / 60),
  ];
  if (w) return d ? `${w} w ${d} d` : `${w} w`;
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return m ? `${h} h ${m} m` : `${h} h`;
  return `${Math.max(1, m)} min`;
}

/** A stopwatch: 4:07, or 1:04:07 past an hour. */
export function elapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

export const gb = (bytes: number | null | undefined, digits = 1) => `${((bytes || 0) / 2 ** 30).toFixed(digits)} GB`;

/** Megabytes (the hub's memory figures) as gigabytes, the number alone: 1536 -> "1.5". */
export const gbFromMB = (mb: number, digits = 1) => (mb / 1024).toFixed(digits);

/** 12,345 in the reader's locale. */
export const thousands = (n: number) => n.toLocaleString();

export const pct = (part: number, whole: number) => (whole ? (100 * part) / whole : 0);

export const toneFor = (p: number) => (p >= 90 ? 'bad' : p >= 75 ? 'warn' : 'ok');

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** 20261028-144742 -> 2026-10-28 14:47 */
export const versionLabel = (v: string) => v.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)\d\d$/, '$1-$2-$3 $4:$5');

/** Strips the stack uuid Coolify appends to container names. */
export const containerLabel = (name: string) => name.replace(/-[a-z0-9]{24}$/, '');

/** "Thu 2:00 PM" */
export const clock = (t: number) =>
  new Date(t * 1000).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true });

/** "2:00 PM" */
export const timeOfDay = (t: number) =>
  new Date(t * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });

/** "14:00:05" in the reader's locale: the status line's clock. */
export const wallClock = (t: number) =>
  new Date(t * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** "Thu, Oct 28" in the reader's locale. */
export const dateLabel = (t: number) =>
  new Date(t * 1000).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** Today, Yesterday, or the date, for grouping by day. */
export function dayLabel(t: number, now = Date.now() / 1000): string {
  const day = (s: number) => new Date(s * 1000).toDateString();
  if (day(t) === day(now)) return 'Today';
  if (day(t) === day(now - 86400)) return 'Yesterday';
  return dateLabel(t);
}

/** Epoch seconds <-> a datetime-local input's value. */
export const toLocalInput = (t: number) => {
  const d = new Date(t * 1000);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
export const fromLocalInput = (v: string) => new Date(v).getTime() / 1000;
