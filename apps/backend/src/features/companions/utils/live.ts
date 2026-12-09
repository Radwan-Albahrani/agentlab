// This agent's companion bots as the host's watcher last listed them (~/.agentlab/companions.json). Nothing is listed
// before the watcher wrote its list.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { COMPANION_NAME } from '@agentlab/core/names';
import { z } from 'zod';

export const LIVE = join(homedir(), '.agentlab', 'companions.json');

const Live = z.array(z.object({ name: z.string() }));

export function names(path = LIVE): string[] {
  let parsed: z.infer<typeof Live>;
  try {
    parsed = Live.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return [];
  }
  return parsed.map((b) => b.name.trim()).filter((name) => COMPANION_NAME.test(name));
}
