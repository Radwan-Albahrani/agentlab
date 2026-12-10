// A tunnel CLI run as this process's child: ready once a line of its output says where it answers, failed when it
// exits first or says nothing in time. It ends with this process, so nothing outlives a stop.
import type { ChildProcess } from 'node:child_process';
import { follow, stopChild } from '@/utils/proc.ts';
import type { Opened } from '@/features/tunnel/types.ts';

export interface Watch {
  ready: (line: string) => string | undefined; // the address, once a line shows it
  error?: (line: string) => string | undefined; // what went wrong, in the person's words
  said?: (line: string) => void;
}

export function openChild(
  command: string,
  args: string[],
  env: Record<string, string>,
  w: Watch,
  timeoutMs = 60_000,
): Promise<Opened> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined = undefined;
    let last = '';
    let done = false;
    const fail = (why: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) void stopChild(child);
      reject(new Error(why));
    };
    const timer = setTimeout(() => {
      fail(`${command} said nothing about its address in ${Math.round(timeoutMs / 1000)} s${last ? `: ${last}` : ''}`);
    }, timeoutMs);
    child = follow(
      command,
      args,
      (line) => {
        w.said?.(line);
        const wrong = w.error?.(line);
        if (wrong) last = wrong;
        const address = done ? undefined : w.ready(line);
        if (!address || !child) return;
        done = true;
        clearTimeout(timer);
        const running = child;
        resolve({
          address,
          stop: () => stopChild(running),
          exited: new Promise((done) => {
            running.once('exit', () => {
              done();
            });
          }),
        });
      },
      env,
    );
    child.once('error', (e) => {
      fail(`${command} did not start: ${e.message}`);
    });
    child.once('exit', (code) => {
      fail(last || `${command} stopped (exit ${code ?? 'signal'}) before it was reachable`);
    });
  });
}
