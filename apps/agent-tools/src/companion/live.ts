// This agent's companion bots as the host's watcher last listed them (~/.agentlab/companions.json): their names and
// chat apps, home app first. Nothing is listed before the watcher wrote its list.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CHAT_APPS, COMPANION_NAME, type ChatApp } from '@agentlab/cluster';
import { z } from 'zod';

export const LIVE = join(homedir(), '.agentlab', 'companions.json');

const Entry = z.union([z.string(), z.object({ name: z.string().optional(), apps: z.array(z.unknown()).nullish() })]);
const Live = z.union([z.array(Entry), z.object({ companions: z.array(Entry) })]);

export interface Bot {
  name: string;
  apps: ChatApp[]; // [] when the list doesn't say
}

export function bots(path = LIVE): Bot[] {
  let parsed: z.infer<typeof Live>;
  try {
    parsed = Live.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed) ? parsed : parsed.companions;
  const out: Bot[] = [];
  for (const entry of entries) {
    const name = (typeof entry === 'string' ? entry : (entry.name ?? '')).trim();
    if (!COMPANION_NAME.test(name)) continue;
    const listed = typeof entry === 'string' ? [] : (entry.apps ?? []);
    out.push({ name, apps: listed.filter((a): a is ChatApp => (CHAT_APPS as readonly unknown[]).includes(a)) });
  }
  return out;
}

export function names(path = LIVE): string[] {
  return bots(path).map((b) => b.name);
}

// A bot's chat apps, home app first; Slack when the list doesn't say (the first companions were Slack only).
export function appsOf(name: string, path = LIVE): ChatApp[] {
  const apps = bots(path).find((b) => b.name === name)?.apps ?? [];
  return apps.length ? apps : ['slack'];
}
