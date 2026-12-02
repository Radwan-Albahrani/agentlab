// Web push for what needs you (the installed hub app, or a browser that allows it; on an iPhone only once the hub is on
// the Home Screen): the hub's VAPID key, made once (<data>/push/vapid.pem, 0600, PKCS8 as the Python hub made it);
// each person's own subscriptions (<data>/push/<email>.json). A push names who waits and where, never the message.
import {
  createECDH,
  createHash,
  createCipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { now } from '../shapes.ts';
import { readJson, Refusal, writeJson } from '../store/files.ts';
import { safeName } from '../store/inbox.ts';

export const CONTACT = 'mailto:hub@agentlab.invalid'; // push services want a contact in the key's claims; no one's real
export const MAX_SUBSCRIPTIONS = 10; // a person's devices

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  at: number;
}

// {title, body, url} and what the Pusher adds (tag, badge): one notification
export type Message = Record<string, unknown>;

export function b64(b: Uint8Array): string {
  return Buffer.from(b).toString('base64url');
}

export function unb64(s: string): Buffer {
  return Buffer.from(s, 'base64url');
}

export class WebPush {
  readonly folder: string;
  private key: KeyObject | undefined;

  constructor(data: string) {
    this.folder = join(data, 'push');
  }

  // The hub's VAPID key, made the first time it is needed and kept: subscriptions are bound to its public half.
  private signer(): KeyObject {
    if (this.key) return this.key;
    const path = join(this.folder, 'vapid.pem');
    let pem: string;
    try {
      pem = readFileSync(path, 'utf8');
    } catch {
      mkdirSync(this.folder, { recursive: true });
      const made = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
      const text = made.export({ format: 'pem', type: 'pkcs8' }).toString();
      try {
        const fd = openSync(path, 'wx', 0o600);
        try {
          writeSync(fd, text);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      pem = readFileSync(path, 'utf8');
    }
    this.key = createPrivateKey(pem);
    return this.key;
  }

  // What the browser subscribes with (applicationServerKey): the uncompressed P-256 point.
  publicKey(): string {
    return b64(rawPublic(createPublicKey(this.signer())));
  }

  private path(person: string): string {
    return join(this.folder, `${safeName(person)}.json`);
  }

  subscriptions(person: string): Subscription[] {
    const subs: unknown = readJson(this.path(person), []);
    return Array.isArray(subs) ? (subs as Subscription[]) : [];
  }

  // Everyone with a subscription, by their file (the email made safe as a name).
  people(): string[] {
    try {
      return readdirSync(this.folder)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => f.slice(0, -'.json'.length));
    } catch {
      return [];
    }
  }

  // Adds this browser's subscription to the person's own (the newest MAX_SUBSCRIPTIONS).
  subscribe(person: string, sub: unknown): string {
    const given = (typeof sub === 'object' && sub !== null ? sub : {}) as Record<string, unknown>;
    const endpoint = given['endpoint'];
    const keys = given['keys'] as Record<string, unknown> | undefined;
    const ok =
      typeof endpoint === 'string' &&
      endpoint.startsWith('https://') &&
      typeof keys === 'object' &&
      typeof keys['p256dh'] === 'string' &&
      typeof keys['auth'] === 'string';
    if (!ok) throw new Refusal('Not a push subscription.');
    const subs = this.subscriptions(person).filter((s) => s.endpoint !== endpoint);
    subs.push({ endpoint, keys: { p256dh: String(keys['p256dh']), auth: String(keys['auth']) }, at: now() });
    mkdirSync(this.folder, { recursive: true });
    writeJson(this.path(person), subs.slice(-MAX_SUBSCRIPTIONS));
    return 'Notifications are on for this device.';
  }

  unsubscribe(person: string, endpoint: string): string {
    const subs = this.subscriptions(person);
    const kept = subs.filter((s) => s.endpoint !== endpoint);
    if (kept.length !== subs.length) writeJson(this.path(person), kept);
    return 'Notifications are off for this device.';
  }

  // The Authorization header for a push to `endpoint`: a JWT signed with the hub's key (RFC 8292).
  vapid(endpoint: string, at = now()): string {
    const u = new URL(endpoint);
    const head = b64(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = b64(
      Buffer.from(JSON.stringify({ aud: `${u.protocol}//${u.host}`, exp: Math.trunc(at) + 12 * 3600, sub: CONTACT })),
    );
    const signature = sign('sha256', Buffer.from(`${head}.${claims}`), {
      key: this.signer(),
      dsaEncoding: 'ieee-p1363',
    });
    return `vapid t=${head}.${claims}.${b64(signature)}, k=${this.publicKey()}`;
  }

  // One push; the HTTP status (0 when unreachable). The Topic (a hash of the case) replaces an undelivered one.
  async send(sub: Subscription, message: Message, caseKey: string, fetcher: typeof fetch = fetch): Promise<number> {
    try {
      const res = await fetcher(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: this.vapid(sub.endpoint),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '86400',
          Urgency: 'high',
          Topic: createHash('sha256').update(caseKey).digest('hex').slice(0, 32),
        },
        body: encrypt(sub, Buffer.from(JSON.stringify(message))),
        signal: AbortSignal.timeout(15_000),
      });
      await res.arrayBuffer();
      return res.status;
    } catch {
      return 0;
    }
  }
}

function rawPublic(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), unb64(String(jwk.x)), unb64(String(jwk.y))]);
}

function hkdf(salt: Uint8Array, info: Uint8Array, length: number, secret: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, salt, info, length));
}

// The payload for one subscription, as RFC 8291 says (aes128gcm, one record).
export function encrypt(sub: Pick<Subscription, 'keys'>, payload: Buffer): Buffer {
  const uaPublic = unb64(sub.keys.p256dh);
  const auth = unb64(sub.keys.auth);
  const mine = createECDH('prime256v1');
  const asPublic = mine.generateKeys();
  const shared = mine.computeSecret(uaPublic);
  const ikm = hkdf(auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32, shared);
  const salt = randomBytes(16);
  const cek = hkdf(salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16, ikm);
  const nonce = hkdf(salt, Buffer.from('Content-Encoding: nonce\0'), 12, ikm);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(4096, 0);
  header.writeUInt8(asPublic.length, 4);
  return Buffer.concat([salt, header, asPublic, body]);
}
