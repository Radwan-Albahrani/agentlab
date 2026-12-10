// The companion records as the command reaches them: the Accounts app on loopback, through its contract, with the
// agent's Accounts key (the hub's and the gate's; its companions have none).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { accounts, KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { CallError, client } from '@agentlab/core';
import { Exit } from '@/core/utils/exit.ts';
import type { Records } from './utils/command.ts';

export const ACCOUNTS = `http://127.0.0.1:${PORT}`;

export class AccountsRecords implements Records {
  private readonly api: ReturnType<typeof client<typeof accounts>>;

  constructor(base = ACCOUNTS, home = process.env['HOME'] ?? homedir()) {
    this.api = client(accounts, { base, timeoutMs: 30_000, headers: { [KEY_HEADER]: this.key(home) } });
  }

  private key(home: string): string {
    try {
      return readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
    } catch {
      return '';
    }
  }

  private exit(error: unknown): never {
    if (error instanceof CallError) {
      if (error.status === 0) {
        throw new Exit(
          `companion: the Accounts app does not answer (${error.message}); its log is ~/logs/accounts.log`,
        );
      }
      throw new Exit(`companion: ${error.message}`);
    }
    throw error;
  }

  list(): ReturnType<Records['list']> {
    return this.api.companions({}).catch((e: unknown) => this.exit(e));
  }

  save(values: Parameters<Records['save']>[0]): ReturnType<Records['save']> {
    return this.api.saveCompanion(values).catch((e: unknown) => this.exit(e));
  }

  async remove(id: string): Promise<void> {
    await this.api.deleteCompanion({ id }).catch((e: unknown) => this.exit(e));
  }
}

export const accountsRecords = (base?: string, home?: string): Records => new AccountsRecords(base, home);
