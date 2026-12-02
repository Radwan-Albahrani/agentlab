// JSON shapes the web app understands: server-described buttons and epoch-second times.

export interface LinkButton {
  type: 'link';
  label: string;
  href: string;
  icon: string | null;
  primary: boolean;
}

export interface PostButton {
  type: 'post';
  label: string;
  url: string;
  icon: string | null;
  body: Record<string, unknown>;
  confirm: string | null;
  primary: boolean;
}

export type Button = LinkButton | PostButton;

export function link(label: string, href: string, icon: string | null = null, primary = false): LinkButton {
  return { type: 'link', label, href, icon, primary };
}

export function post(label: string, url: string, icon: string | null = null): PostButton {
  return { type: 'post', label, url, icon, body: {}, confirm: null, primary: false };
}

// Epoch seconds from a number or an ISO time; 0 when unreadable.
export function epoch(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || !value) return 0;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) || !value.includes('T') ? value : `${value}Z`);
  return Number.isNaN(ms) ? 0 : ms / 1000;
}

// A JSON value as text: a string as is, a number or boolean written out, nothing as ''; an object or list as JSON.
export function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value.toString();
  if (value === undefined || value === null) return '';
  return JSON.stringify(value);
}

export function now(): number {
  return Date.now() / 1000;
}
