// Whether this machine's internet is down: the one reading every part of agentlab asks before it calls something failed.
// Work that needs the network waits while it is down and goes on once it is back.
import { connect } from 'node:net';

// A call that never got an answer: a name that didn't resolve, no route, a connection cut or timed out.
const NETWORK = new RegExp(
  String.raw`\b(EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE)\b` +
    String.raw`|error connecting to|connection (dropped|reset|closed|error)|socket connection was closed` +
    String.raw`|could not resolve host|temporary failure in name resolution|no such host|network is unreachable` +
    String.raw`|fetch failed|unable to connect|timed? ?out` +
    // another of our services saying it can't get through itself: a channel not live, an agent or upstream not there
    String.raw`|is not live yet|try again once it is live|not answering|not reachable|unreachable`,
  'i',
);
// The part of those where nothing left this machine: the name never resolved.
const UNRESOLVED =
  /\b(EAI_AGAIN|ENOTFOUND)\b|could not resolve host|temporary failure in name resolution|no such host/i;
const DEPTH = 5; // causes read below an error

export function networkError(error: unknown): boolean {
  return says(error, NETWORK);
}

// Whether the call failed before anything went out, so making it again can't do its work twice.
export function neverLeft(error: unknown): boolean {
  return says(error, UNRESOLVED);
}

function says(error: unknown, words: RegExp): boolean {
  let at = error;
  for (let i = 0; i < DEPTH && at !== undefined && at !== null; i++) {
    if (typeof at === 'string') return words.test(at);
    const { code, message, cause } = at as { code?: unknown; message?: unknown; cause?: unknown };
    if ([code, message].some((said) => typeof said === 'string' && words.test(said))) return true;
    at = cause;
  }
  return false;
}

// Asked by name, so a dead resolver counts as down. One that answers is enough: a firewall may block the others.
const PEERS = ['api.github.com', 'api.anthropic.com', 'one.one.one.one'];
const ANSWER_MS = 4_000;
const KEEP_MS = 5_000; // a burst of failures asks once

export type Dial = (host: string) => Promise<void>;

const dial: Dial = (host) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host, port: 443, timeout: ANSWER_MS });
    const end = (error?: Error): void => {
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.once('connect', () => {
      end();
    });
    socket.once('timeout', () => {
      end(new Error('timed out'));
    });
    socket.once('error', end);
  });

export interface Online {
  readonly online: () => Promise<boolean>;
  // Whether `error` is only this machine's internet being down.
  readonly offline: (error: unknown) => Promise<boolean>;
}

export interface Watched extends Online {
  // Since when (epoch ms) every look found the internet down; null while it is up.
  readonly offlineSince: () => Promise<number | null>;
}

export function onlineOf(peers: readonly string[] = PEERS, call: Dial = dial, now: () => number = Date.now): Watched {
  let last: { at: number; answer: Promise<boolean> } | undefined;
  let since: number | null = null;
  const online = (): Promise<boolean> => {
    if (last && now() - last.at < KEEP_MS) return last.answer;
    const at = now();
    const answer = Promise.any(peers.map((p) => call(p))).then(
      () => {
        since = null;
        return true;
      },
      () => {
        since ??= at;
        return false;
      },
    );
    last = { at, answer };
    return answer;
  };
  return {
    online,
    offline: async (error) => networkError(error) && !(await online()),
    offlineSince: async () => ((await online()) ? null : since),
  };
}

export const { online, offline, offlineSince } = onlineOf();
