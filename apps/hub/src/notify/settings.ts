// Each person's phone-push settings (<data>/notify/<email>.json): their own iPhone, mute, "done" threshold and
// encryption key. Pushes about an agent go to its owner's phone only.
import { randomInt } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ALERT_KINDS, type AlertKind } from '@agentlab/contracts/host';
import { readObject, writeJson } from '../store/files.ts';
import { safeName } from '../store/inbox.ts';

export interface BarkSettings {
  device_key: string;
  sound: string;
  muted: boolean;
  min_minutes: number;
  encrypt: boolean;
  enc_key: string;
  enc_iv: string;
  alerts: Record<AlertKind, boolean>; // an admin's homelab alerts, each kind on or off
  reregister: Reregister | null; // Bark has no push token for the key: the phone must add the server again
}

// When Bark refused a push for want of the phone's push token, and what it said.
export interface Reregister {
  at: number;
  reason: string;
}

export const ALERTS_ON: Readonly<Record<AlertKind, boolean>> = Object.fromEntries(
  ALERT_KINDS.map((k) => [k, true]),
) as Record<AlertKind, boolean>;

export const DEFAULTS: Readonly<BarkSettings> = {
  device_key: '',
  sound: 'multiwayinvitation',
  muted: false,
  min_minutes: 1,
  encrypt: false,
  enc_key: '',
  enc_iv: '',
  alerts: ALERTS_ON,
  reregister: null,
};

const ABC = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function randomText(n = 16): string {
  return Array.from({ length: n }, () => ABC[randomInt(ABC.length)]).join('');
}

export class PhoneSettings {
  readonly folder: string;

  constructor(data: string) {
    this.folder = join(data, 'notify');
  }

  // The person's file; `kind` 'log.json' is their push history.
  path(person: string, kind = 'json'): string {
    return join(this.folder, `${safeName(person)}.${kind}`);
  }

  load(person: string): BarkSettings {
    const kept = readObject(this.path(person)) as Partial<BarkSettings>;
    const s = { ...DEFAULTS, ...kept, alerts: { ...ALERTS_ON, ...kept.alerts } }; // a kind added later starts on
    if (!s.enc_key) {
      // made once; typed into Bark to turn on encryption
      s.enc_key = randomText();
      s.enc_iv = randomText();
      this.save(person, s);
    }
    return s;
  }

  // Whether the person's linked phone must add the server again, read without making their settings file.
  reregister(person: string): Reregister | null {
    const kept = readObject(this.path(person)) as Partial<BarkSettings>;
    return kept.device_key && kept.reregister ? kept.reregister : null;
  }

  save(person: string, s: BarkSettings): void {
    mkdirSync(this.folder, { recursive: true });
    writeJson(this.path(person), s);
  }

  update(person: string, change: Partial<BarkSettings>): BarkSettings {
    const s = { ...this.load(person), ...change };
    this.save(person, s);
    return s;
  }
}
