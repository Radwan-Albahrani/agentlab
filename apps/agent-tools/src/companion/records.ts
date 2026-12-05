// The companion records as the command reaches them: the Accounts app on loopback, through its contract, with the
// agent's Accounts key (the hub's and the gate's; its companions have none).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { accounts, KEY_HEADER, PORT } from '@agentlab/contracts/accounts';
import { CallError, client } from '@agentlab/contracts';
import { Exit, type Records } from './command.ts';

export const ACCOUNTS = `http://127.0.0.1:${PORT}`;

function accountsKey(home: string): string {
  try {
    return readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
  } catch {
    return '';
  }
}

function exit(error: unknown): never {
  if (error instanceof CallError) {
    if (error.status === 0) {
      throw new Exit(`companion: the Accounts app does not answer (${error.message}); its log is ~/logs/accounts.log`);
    }
    throw new Exit(`companion: ${error.message}`);
  }
  throw error;
}

export function accountsRecords(base = ACCOUNTS, home = process.env['HOME'] ?? homedir()): Records {
  const api = client(accounts, { base, timeoutMs: 30_000, headers: { [KEY_HEADER]: accountsKey(home) } });
  return {
    list: () => api.companions({}).catch(exit),
    save: (values) => api.saveCompanion(values).catch(exit),
    remove: async (id) => {
      await api.deleteCompanion({ id }).catch(exit);
    },
  };
}
