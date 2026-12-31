// What the memory guard (agentctl's memguard.sh) ended, one JSON line each in the watcher's memguard.jsonl.
import { join } from 'node:path';
import { SECOND_MS } from '@agentlab/platform/utils/time';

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
