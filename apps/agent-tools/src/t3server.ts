// This agent's T3 server as the updater asks about it: the Accounts app on loopback, through its contract, with the
// agent's Accounts key. Accounts alone opens T3's database and runs its supervisord program.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { client } from '@agentlab/core';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { runtime } from '@agentlab/core/runtime';

export interface T3Server {
  busy(): Promise<boolean>; // a run is in progress; rejects when Accounts cannot say
  restart(): Promise<void>; // rejects when supervisord refuses
  up(): Promise<boolean>; // T3 answers on its port
}

function accountsKey(home: string): string {
  try {
    return readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
  } catch {
    return '';
  }
}

export function accountsT3(
  base = `http://127.0.0.1:${PORT}`,
  home = process.env['HOME'] ?? homedir(),
  timeoutMs = 150_000, // a restart waits for supervisord
): T3Server {
  const api = client(runtime, { base, timeoutMs, headers: { [KEY_HEADER]: accountsKey(home) } });
  return {
    busy: async () => (await api.busy({})).busy,
    restart: async () => {
      await api.restart({});
    },
    up: async () => (await api.health({})).up,
  };
}
