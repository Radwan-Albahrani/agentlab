// Every way a T3 call fails, as a tagged error (what callers branch on, with catchTag) carrying an evlog structured error
// (what the log says: why it happened and how to fix it). One catalog for every service that controls T3.
import { Data } from 'effect';
import { defineErrorCatalog, type EvlogError } from 'evlog';

export const T3Errors = defineErrorCatalog('t3', {
  T3_UNREACHABLE: {
    message: 'T3 could not be reached',
    status: 503,
    why: "T3's server did not answer, mostly because it is restarting",
    fix: 'Nothing to do: it is tried again. If it lasts, check that T3 runs in the agent.',
  },
  T3_REFUSED: {
    message: 'T3 refused the request',
    status: 502,
    why: 'T3 answered but did not take it (a bad thread, a mode it will not switch to, a disabled provider)',
    fix: "Read T3's reason, fix it in T3, then try again.",
  },
  CHAT_GONE: {
    message: 'The chat is gone from T3',
    status: 410,
    why: 'The chat was archived or deleted in T3',
    fix: 'Start a new chat, or bring the old one back in T3.',
  },
  NOT_SETTLED: {
    message: 'The chat did not settle',
    status: 409,
    why: 'T3 took the stop, but its database still shows the chat or a chat it started running',
    fix: 'Stop it again, or stop it in T3 itself.',
  },
  NO_DEVICE: {
    message: 'No such device',
    status: 404,
    why: 'T3 has no device paired by a pairing link under that id (other sessions are never revoked here)',
    fix: 'Reload the devices list: it may be revoked already.',
  },
});

type Entry = Exclude<keyof typeof T3Errors, '_prefix' | '_codes' | 'is'>;

function explained(entry: Entry, why: string): EvlogError {
  return T3Errors[entry]({ why: `${T3Errors[entry].why}: ${why}` });
}

// Each carries `why` as its message too, so a promise caller's rejection reads the same.
interface Said {
  why: string;
  message: string;
  cause: EvlogError;
}

export class T3Unreachable extends Data.TaggedError('T3Unreachable')<Said> {
  static of(why: string) {
    return new T3Unreachable({ why, message: why, cause: explained('T3_UNREACHABLE', why) });
  }
}

// T3 answered no: `why` is T3's own reason.
export class T3Refused extends Data.TaggedError('T3Refused')<Said> {
  static of(why: string) {
    return new T3Refused({ why, message: why, cause: explained('T3_REFUSED', why) });
  }
}

export class ChatGone extends Data.TaggedError('ChatGone')<Said> {
  static of(why: string) {
    return new ChatGone({ why, message: why, cause: explained('CHAT_GONE', why) });
  }
}

export class NotSettled extends Data.TaggedError('NotSettled')<Said> {
  static of(why: string) {
    return new NotSettled({ why, message: why, cause: explained('NOT_SETTLED', why) });
  }
}

export class NoDevice extends Data.TaggedError('NoDevice')<Said> {
  static of(why: string) {
    return new NoDevice({ why, message: why, cause: explained('NO_DEVICE', why) });
  }
}

export type T3Error = T3Unreachable | T3Refused | ChatGone | NotSettled | NoDevice;

// A failed call's words: a socket that dropped, a server that is down or a timeout is T3 unreachable; anything else
// is T3's refusal.
const UNREACHABLE =
  /ECONNREFUSED|ConnectionRefused|ECONNRESET|EPIPE|socket|closed|timed? ?out|not running|unavailable|fetch failed|Unable to connect/i;

export function failure(label: string, error: unknown): T3Unreachable | T3Refused {
  const why = `${label}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
  return UNREACHABLE.test(why) ? T3Unreachable.of(why) : T3Refused.of(why);
}
