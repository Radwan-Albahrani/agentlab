// Each person's phone-push settings (<data>/notify/<email>.json): their own iPhone, mute, "done" threshold and
// encryption key. Pushes about an agent go to its owner's phone only.
import { randomInt } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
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
}

export const DEFAULTS: Readonly<BarkSettings> = {
  device_key: '',
  sound: 'multiwayinvitation',
  muted: false,
  min_minutes: 1,
  encrypt: false,
  enc_key: '',
  enc_iv: '',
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
    const s = { ...DEFAULTS, ...(readObject(this.path(person)) as Partial<BarkSettings>) };
    if (!s.enc_key) {
      // made once; typed into Bark to turn on encryption
      s.enc_key = randomText();
      s.enc_iv = randomText();
      this.save(person, s);
    }
    return s;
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
