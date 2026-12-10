// Web push for what needs you (the installed hub app, or a browser that allows it; on an iPhone only once the hub is on
// the Home Screen): the hub's VAPID key, made once (<data>/push/vapid.pem, 0600, PKCS8 as the Python hub made it), and
// the push itself, encrypted for one subscription (the subscriptions are in hub.db). A push names who waits and where,
// never the message.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { now } from '@/core/utils/shapes.ts';
import { b64 } from './utils/base64.ts';
import { encrypt, rawPublic } from './utils/encrypt.ts';

export const CONTACT = 'mailto:hub@agentlab.invalid'; // push services want a contact in the key's claims; no one's real

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  at: number; // ms
}

// {title, body, url} and what the Pusher adds (tag, badge): one notification
export type Message = Record<string, unknown>;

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
