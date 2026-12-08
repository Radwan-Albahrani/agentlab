// The stacks' queues as agentctl sees them: one command at a time over a queue's unix socket (backups ask each for a
// snapshot), and the host queue's jobs for `status`.
import { queueOf, viewOf, titleOf } from '@agentlab/platform/queue';
import type { JobView } from '@agentlab/core';
import { clock, exists, Failed, type Sleep } from '../../../utils/util.ts';

export const HOST_QUEUE_SOCKET = '/run/agentlab/queue.sock';
export const HOST_QUEUE = 'host';

// RESP for one command.
function encode(args: string[]): string {
  return `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`;
}

// One reply: a simple string, an error, an integer or a bulk string; null for a nil reply or one not complete yet.
export function decode(text: string): { value: string | number | null; error?: string } | null {
  const end = text.indexOf('\r\n');
  if (end < 0) return null;
  const head = text.slice(1, end);
  switch (text.charAt(0)) {
    case '+':
      return { value: head };
    case '-':
      return { value: null, error: head };
    case ':':
      return { value: Number(head) };
    case '$': {
      const n = Number(head);
      if (n < 0) return { value: null };
      if (text.length < end + 2 + n + 2) return null;
      return { value: text.slice(end + 2, end + 2 + n) };
    }
    default:
      return { value: null, error: `unexpected reply ${text.slice(0, 40)}` };
  }
}

// A Valkey user to run a command as, on a queue whose default user may only ping (a person's channels queue).
export interface Auth {
  user: string;
  password: string;
}

// Send one command to the Valkey on `socket` (as `auth`'s user when given) and return its reply.
export async function command(
  socket: string,
  args: string[],
  timeoutS = 10,
  auth?: Auth,
): Promise<string | number | null> {
  return new Promise((resolve, reject) => {
    let got = '';
    let authing = auth !== undefined;
    const timer = setTimeout(() => {
      reject(new Failed(`${socket}: no answer to ${args[0] ?? ''} in ${timeoutS} s`));
    }, timeoutS * 1000);
    Bun.connect({
      unix: socket,
      socket: {
        open(s) {
          s.write((auth ? encode(['AUTH', auth.user, auth.password]) : '') + encode(args));
        },
        data(s, chunk) {
          got += chunk.toString();
          if (authing) {
            // AUTH answers with one line: +OK or an error
            const end = got.indexOf('\r\n');
            if (end < 0) return;
            const answer = decode(got.slice(0, end + 2));
            if (answer?.error) {
              clearTimeout(timer);
              s.end();
              reject(new Failed(`${socket}: ${answer.error}`));
              return;
            }
            authing = false;
            got = got.slice(end + 2);
          }
          const reply = decode(got);
          if (!reply) return;
          clearTimeout(timer);
          s.end();
          if (reply.error) reject(new Failed(`${socket}: ${reply.error}`));
          else resolve(reply.value);
        },
        error(_s, error) {
          clearTimeout(timer);
          reject(new Failed(`${socket}: ${error.message}`));
        },
      },
    }).catch((error: unknown) => {
      clearTimeout(timer);
      reject(new Failed(`${socket}: ${(error as Error).message}`));
    });
  });
}

// A snapshot of the queue on `socket` in its folder's dump.rdb: BGSAVE, then wait for LASTSAVE to move.
export async function snapshot(socket: string, auth?: Auth, waitS = 120, sleep: Sleep = clock.sleep): Promise<void> {
  const before = await command(socket, ['LASTSAVE'], 10, auth);
  await command(socket, ['BGSAVE'], 10, auth);
  const deadline = clock.monotonic() + waitS;
  while (clock.monotonic() < deadline) {
    if ((await command(socket, ['LASTSAVE'], 10, auth)) !== before) return;
    await sleep(0.5);
  }
  throw new Failed(`${socket}: the snapshot did not finish within ${waitS} s`);
}

// The host queue's jobs that need a person (failed) or are under way (active, retrying), for `status`.
export async function hostJobs(socket: string = HOST_QUEUE_SOCKET): Promise<JobView[] | null> {
  if (!exists(socket)) return null;
  const queue = queueOf(HOST_QUEUE, { path: socket, maxRetriesPerRequest: 1, connectTimeout: 2000 });
  try {
    const jobs = await queue.getJobs(['failed', 'active', 'delayed'], 0, 50);
    return await Promise.all(jobs.map((job) => viewOf(queue, job, titleOf([], job))));
  } catch {
    return null;
  } finally {
    await queue.close();
  }
}
