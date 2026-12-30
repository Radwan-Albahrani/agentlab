// What the memory guard (agentctl's memguard.sh) ended, one JSON line each in memguard.jsonl: what the admins are told
// (shown in the hub; pushed once it keeps happening to an agent) and what the agent is told in its T3 (each time).
import { join } from 'node:path';
import { gigabytes } from '@agentlab/core/size-rules';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import type { Reading } from './alerts.ts';

export const JOB_KEY = 'memory:job:'; // then the agent's id
export const AGAIN_MS = 30 * MINUTE_MS; // the same command ended within this is a repeat
export const OFTEN_KILLS = 3; // this many jobs of one agent ended within AGAIN_MS keeps happening
export const OFTEN = ':often'; // the key of that incident, after the agent's

export function memguardLog(watch: string): string {
  return join(watch, 'memguard.jsonl');
}

export interface JobKill {
  at: number; // epoch ms
  cgroup: string;
  command: string;
  bytes: number;
  limit: number; // 0: ended for a stall, not for passing a limit
  why: 'cap' | 'stall' | 'host';
  thread: string; // the T3 chat the job was started from, '' when unknown
}

// The kills in the complete lines of the log's text, and how many bytes those lines took. `at` is in epoch seconds.
export function killsOf(text: string): [JobKill[], number] {
  const end = text.lastIndexOf('\n') + 1;
  const out: JobKill[] = [];
  for (const line of text.slice(0, end).split('\n')) {
    try {
      const k = JSON.parse(line) as Partial<JobKill>;
      if (typeof k.at !== 'number' || typeof k.cgroup !== 'string' || typeof k.command !== 'string') continue;
      out.push({
        at: k.at * SECOND_MS,
        cgroup: k.cgroup,
        command: k.command,
        bytes: Number(k.bytes) || 0,
        limit: Number(k.limit) || 0,
        why: k.why === 'cap' || k.why === 'stall' ? k.why : 'host',
        thread: typeof k.thread === 'string' ? k.thread : '',
      });
    } catch {
      continue;
    }
  }
  return [out, Buffer.byteLength(text.slice(0, end))];
}

const gb = (bytes: number): string => `${gigabytes(bytes, 1)} GB`;

function reason(k: JobKill): string {
  if (k.why === 'cap') return `it used ${gb(k.bytes)} of memory, and one job may use ${gb(k.limit)}`;
  const where = k.why === 'stall' ? 'this agent' : 'the server';
  return `${where} was stalling on memory and it was the job using the most (${gb(k.bytes)})`;
}

// What the agent is told; `again`: the same command was ended shortly before.
export function jobText(k: JobKill, again: boolean): string {
  return (
    `Notice from agentlab: the memory guard ended \`${k.command}\`${again ? ' again' : ''}: ${reason(k)}. ` +
    '`docker run --memory` does not limit anything inside an agent. ' +
    (again
      ? 'Do not run it again while other heavy jobs run. If it was the only one, first fix its memory use (stream, work in batches, stop a loop that never ends).'
      : 'If it is a normal check, run it again by itself, with nothing else heavy running. If not, first fix its memory use (stream, work in batches, stop a loop that never ends).')
  );
}

// The admins' incident for one agent: fired by a kill, clearing while there is none.
export function jobReading(key: string, name: string, k: JobKill | undefined): Reading {
  return {
    key,
    kind: 'memory',
    event: k ? 'fire' : 'good',
    alert: {
      title: `${name}: a job was ended for its memory`,
      body: k ? `The memory guard ended ${k.command}: ${reason(k)}.` : '',
    },
    recovered: { title: `${name}: no more jobs ended`, body: '' },
    quiet: true,
    silent: true,
  };
}

// The pushed incident of an agent whose jobs keep being ended: open while `count` of them lately is enough.
export function oftenReading(key: string, name: string, k: JobKill | undefined, count: number): Reading {
  return {
    key,
    kind: 'memory',
    event: count < OFTEN_KILLS ? 'good' : k ? 'fire' : 'bad',
    alert: {
      title: `${name}: jobs keep being ended for memory`,
      body: k ? `${count} in the last ${AGAIN_MS / MINUTE_MS} minutes, the latest ${k.command}: ${reason(k)}.` : '',
    },
    recovered: { title: `${name}: no more jobs ended`, body: '' },
    quiet: true,
  };
}

// How many of this agent's jobs were ended within AGAIN_MS of `at`, the new kill included; older ones are dropped.
export function lately(recent: Record<string, number[]>, agent: string, at: number, k?: JobKill): number {
  const kept = [...(recent[agent] ?? []), ...(k ? [k.at] : [])].filter((t) => at - t <= AGAIN_MS);
  if (kept.length) recent[agent] = kept;
  else delete recent[agent];
  return kept.length;
}

// Whether this agent's command was ended within AGAIN_MS; records it in `seen`, dropping what is older.
export function repeated(seen: Record<string, number>, agent: string, k: JobKill): boolean {
  for (const [key, at] of Object.entries(seen)) if (k.at - at > AGAIN_MS) delete seen[key];
  const key = `${agent} ${k.command}`;
  const again = key in seen;
  seen[key] = k.at;
  return again;
}
