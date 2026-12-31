// The programs the throttle learned are heavy, per agent, from what the memory guard had to end there.
import { LEARNED_NAME } from '@agentlab/platform/requests/spool';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { z } from 'zod';
import { DEFAULT_MB, LIGHT_MB } from './settings.ts';

export const FORGET_MS = 14 * DAY_MS; // a program not heavy for this long is forgotten

// off: the person's own "leave this one alone", kept for good
export interface Program {
  peakMb: number;
  heavyAt: number; // epoch ms
  off?: boolean | undefined;
}
export type Learned = Record<string, Record<string, Program>>; // by agent, then program

const File = z.record(
  z.string(),
  z.record(z.string(), z.object({ peakMb: z.number(), heavyAt: z.number(), off: z.boolean().optional() })),
);

// The file's text read; nothing learned yet when empty, undefined when it isn't this shape.
export function parseLearned(raw: string): Learned | undefined {
  if (!raw) return {};
  try {
    return File.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

// Shells, interpreters and what agentlab and its agents run themselves: queueing these would hold everything back.
const NEVER = new Set(
  [
    'sh bash zsh dash fish env sudo nice ionice timeout xargs parallel nohup setsid script sleep tail',
    'node python python3 ruby perl php java deno',
    'claude codex t3 git gh ssh chrome chromium chrome-headless-shell headless_shell Xvfb adb qemu-system-x86_64',
    'supervisord dockerd containerd agent-throttle-run shared-build unknown',
  ]
    .join(' ')
    .split(' '),
);

// The program of a kill's "program script-or-task", when it is one to queue; the listed tools queue already.
export function programOf(command: string): string | undefined {
  const [name = ''] = command.split(' ');
  if (!LEARNED_NAME.test(name) || NEVER.has(name) || /^python\d|^node\d/.test(name)) return undefined;
  return name in DEFAULT_MB ? undefined : name;
}

// A run or a kill of `peakMb` at `at`: a heavy one keeps the program, and only a kill (`add`) learns a new one.
export function heard(
  learned: Learned,
  agent: string,
  program: string,
  peakMb: number,
  at: number,
  add: boolean,
): void {
  const known = learned[agent]?.[program];
  if (peakMb < LIGHT_MB || (!known && !add)) return;
  (learned[agent] ??= {})[program] = {
    ...known,
    peakMb: Math.max(peakMb, known?.peakMb ?? 0),
    heavyAt: Math.max(at, known?.heavyAt ?? 0),
  };
}

export function expire(learned: Learned, now: number): void {
  for (const [agent, programs] of Object.entries(learned)) {
    for (const [name, p] of Object.entries(programs)) if (!p.off && now - p.heavyAt > FORGET_MS) delete programs[name];
    if (!Object.keys(programs).length) delete learned[agent];
  }
}

export const listOf = (learned: Learned, agent: string): string[] =>
  Object.entries(learned[agent] ?? {})
    .filter(([, p]) => !p.off)
    .map(([name]) => name)
    .sort();
