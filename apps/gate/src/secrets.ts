// GATE_SECRETS: the files agentctl writes (0400) for the gate, re-read when they change. The same files and format as
// the Python gate's, so nothing moves on the upgrade.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const FILES = { clientId: 'oidc-client-id', clientSecret: 'oidc-client-secret', key: 'session.key' } as const;
export const LIVE = 'https-live'; // agentctl writes it once Access covers 443; plain HTTP is then redirected

export type SecretName = keyof typeof FILES;

export class Secrets {
  readonly folder: string;
  private readonly seen = new Map<string, { stamp: string; value: string }>();

  constructor(folder: string) {
    this.folder = folder;
  }

  get(name: SecretName): string {
    const path = join(this.folder, FILES[name]);
    let stamp: string;
    try {
      const st = statSync(path);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return '';
    }
    const seen = this.seen.get(path);
    if (seen?.stamp === stamp) return seen.value;
    let value: string;
    try {
      value = readFileSync(path, 'utf8').trim();
    } catch {
      return '';
    }
    this.seen.set(path, { stamp, value });
    return value;
  }

  ready(): boolean {
    return (Object.keys(FILES) as SecretName[]).every((k) => this.get(k));
  }

  live(): boolean {
    return existsSync(join(this.folder, LIVE));
  }
}
