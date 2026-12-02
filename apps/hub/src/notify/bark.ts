// Phone pushes through a Bark server (BARK_URL): each person's own iPhone, optionally encrypted with their key, and
// each person's push history (<data>/notify/<email>.log.json, newest first).
import { createCipheriv } from 'node:crypto';
import { readJson, writeJson } from '../store/files.ts';
import { now, text } from '../shapes.ts';
import { randomText, type BarkSettings, type PhoneSettings } from './settings.ts';

export interface Ping {
  person: string;
  title: string;
  body: string;
  subtitle: string;
  level: string; // active | timeSensitive
  group: string;
  kind: string; // question, approval, reply, failed, done, stopped, test
  profile: string; // the agent it is about
  url: string;
}

export interface Sent {
  at: number;
  kind: string;
  profile: string;
  title: string;
  subtitle: string;
  body: string;
  ok: boolean;
  detail: string;
}

export type Result = [ok: boolean, detail: string];

const HISTORY = 30;

export function ping(fields: Partial<Ping> & Pick<Ping, 'person' | 'title' | 'body'>): Ping {
  return { subtitle: '', level: 'active', group: 'agents', kind: 'test', profile: '', url: '', ...fields };
}

// AES-CBC with PKCS7 padding, the key's length picking AES-128, -192 or -256 (Bark's own scheme).
export function aesCbc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export class Bark {
  readonly url: string;
  private readonly settings: PhoneSettings;
  private readonly fetch: typeof fetch;

  constructor(url: string, settings: PhoneSettings, fetcher: typeof fetch = fetch) {
    this.url = url;
    this.settings = settings;
    this.fetch = fetcher;
  }

  history(person: string): Sent[] {
    const kept: unknown = readJson(this.settings.path(person, 'log.json'), []);
    return Array.isArray(kept) ? (kept as Sent[]) : [];
  }

  // Why this person can't be sent anything at all ('' when they can).
  unsendable(s: BarkSettings): string {
    if (!this.url) return 'no Bark server configured (BARK_URL)';
    if (!s.device_key) return 'no device key yet';
    return '';
  }

  // The request body for one push; a long body is cut to fit APNs' 4 KB.
  payload(p: Ping, s: BarkSettings): Record<string, unknown> {
    const msg: Record<string, string> = {};
    const fields: [string, string][] = [
      ['title', p.title],
      ['subtitle', p.subtitle],
      ['body', p.body || ' '],
      ['group', p.group],
      ['level', p.level],
      ['sound', s.sound],
      ['url', p.url],
    ];
    for (const [k, v] of fields) if (v) msg[k] = v;
    const limit = s.encrypt ? 2600 : 3500;
    while (Buffer.byteLength(JSON.stringify(msg)) > limit && (msg['body'] ?? '').length > 200) {
      const body = msg['body'] ?? '';
      const cut = body.slice(0, Math.trunc(body.length * 0.85));
      msg['body'] = `${cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut}…`;
    }
    let out: Record<string, unknown>;
    if (s.encrypt) {
      const iv = randomText();
      const sealed = aesCbc(Buffer.from(s.enc_key), Buffer.from(iv), Buffer.from(JSON.stringify(msg)));
      // body: shown only if the app can't decrypt
      out = {
        device_key: s.device_key,
        ciphertext: sealed.toString('base64'),
        iv,
        level: p.level,
        group: p.group,
        url: p.url,
        body: 'Agent update',
      };
    } else {
      out = { device_key: s.device_key, ...msg };
    }
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
  }

  async post(payload: Record<string, unknown>): Promise<Result> {
    try {
      const res = await this.fetch(`${this.url}/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      const answer = await res.text();
      let said: { code?: unknown; message?: unknown } = {};
      try {
        said = JSON.parse(answer || '{}') as typeof said;
      } catch {
        return [false, (answer || `HTTP ${res.status}`).slice(0, 200)];
      }
      if (!res.ok) return [false, (text(said.message) || `HTTP ${res.status}`).slice(0, 200)];
      return [said.code === 200, text(said.message)];
    } catch (error) {
      return [false, String(error).slice(0, 160)];
    }
  }

  // The person's push log gets this one, newest first, the last HISTORY kept.
  record(p: Ping, result: Result): void {
    const mine = this.history(p.person);
    mine.unshift({
      at: now(),
      kind: p.kind,
      profile: p.profile,
      title: p.title,
      subtitle: p.subtitle,
      body: p.body.slice(0, 160),
      ok: result[0],
      detail: result[0] ? '' : result[1],
    });
    try {
      writeJson(this.settings.path(p.person, 'log.json'), mine.slice(0, HISTORY), null);
    } catch {
      // the log is a convenience: a full disk never stops a push
    }
  }

  // One push now, logged: what the Notifications page's Test button and the iPhone link do (the person waits).
  async send(p: Ping, s: BarkSettings = this.settings.load(p.person)): Promise<Result> {
    const why = this.unsendable(s);
    if (why) return [false, why];
    const result = await this.post(this.payload(p, s));
    this.record(p, result);
    return result;
  }

  // Whether the Bark server knows this device key (the phone added this server and got it from there).
  async registered(key: string): Promise<boolean> {
    try {
      const res = await this.fetch(`${this.url}/register/${encodeURIComponent(key)}`, {
        signal: AbortSignal.timeout(5000),
      });
      const said = (await res.json()) as { code?: unknown };
      return said.code === 200;
    } catch {
      return false;
    }
  }

  async serverUp(): Promise<boolean> {
    if (!this.url) return false;
    try {
      const res = await this.fetch(`${this.url}/ping`, { signal: AbortSignal.timeout(3000) });
      return ((await res.json()) as { code?: unknown }).code === 200;
    } catch {
      return false;
    }
  }
}
