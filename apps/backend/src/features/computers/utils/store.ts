// The computers' files: <data>/computers/<agent>.json, one per agent, 0600, so only the hub reads a token.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { COMPUTER_ID } from '@agentlab/core/local-rules';
import { readJson, writeSecret } from '@agentlab/platform/files';
import { Stored } from '@/features/computers/schema.ts';

export interface ComputerStore {
  get(agent: string): Stored | undefined;
  byId(id: string): Stored | undefined;
  save(computer: Stored): void;
  remove(agent: string): void;
}

export function fileStore(folder: string): ComputerStore {
  const file = (agent: string): string => join(folder, `${agent.replace(/[^\w-]/g, '_')}.json`);
  const get = (agent: string): Stored | undefined => {
    try {
      return readJson(file(agent), Stored);
    } catch {
      return undefined; // a broken file reads as none: pairing again replaces it
    }
  };
  return {
    get,
    byId: (id) => {
      if (!COMPUTER_ID.test(id)) return undefined;
      let names: string[];
      try {
        names = readdirSync(folder);
      } catch {
        return undefined;
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const c = get(name.slice(0, -5));
        if (c?.id === id) return c;
      }
      return undefined;
    },
    save: (computer) => {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeSecret(file(computer.agent), JSON.stringify(computer, null, 1));
    },
    remove: (agent) => {
      rmSync(file(agent), { force: true });
    },
  };
}
