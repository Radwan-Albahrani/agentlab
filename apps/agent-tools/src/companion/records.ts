// The companion records as the command reaches them: the Accounts app on loopback, through its contract.
import { accounts, PORT } from '@agentlab/contracts/accounts';
import { CallError, client } from '@agentlab/contracts';
import { Exit, type Records } from './command.ts';

export const ACCOUNTS = `http://127.0.0.1:${PORT}`;

function exit(error: unknown): never {
  if (error instanceof CallError) {
    if (error.status === 0) {
      throw new Exit(`companion: the Accounts app does not answer (${error.message}); its log is ~/logs/accounts.log`);
    }
    throw new Exit(`companion: ${error.message}`);
  }
  throw error;
}

export function accountsRecords(base = ACCOUNTS): Records {
  const api = client(accounts, { base, timeoutMs: 30_000 });
  return {
    list: () => api.companions({}).catch(exit),
    save: (values) => api.saveCompanion(values).catch(exit),
    remove: async (id) => {
      await api.deleteCompanion({ id }).catch(exit);
    },
  };
}
