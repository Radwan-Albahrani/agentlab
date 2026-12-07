// Every failure the Docket core names, as a tagged error (what the code branches on, with catchTag) carrying an evlog
// structured error (what the log says: why it happened and how to fix it). One catalog, one class per failure.
import { Data } from 'effect';
import { defineErrorCatalog, type EvlogError } from 'evlog';

export const DocketErrors = defineErrorCatalog('docket', {
  T3_UNREACHABLE: {
    message: 'T3 could not be reached',
    status: 503,
    why: "T3's server did not answer, mostly because it is restarting",
    fix: 'Nothing to do: the effect is tried again under the same key. If it lasts, check that T3 runs in the agent.',
  },
  T3_REFUSED: {
    message: 'T3 refused the request',
    status: 502,
    why: 'T3 answered but did not take it (a bad thread, a mode it will not switch to, a disabled provider)',
    fix: 'Read the reason on the card, fix it in T3, then Nudge the card: it sends again under the same key.',
  },
  CHAT_GONE: {
    message: "The run's chat is gone from T3",
    status: 410,
    why: 'The chat was archived or deleted in T3',
    fix: 'Stop the run, then Resume or Start it again from the card.',
  },
  OWNER_STOPPED: {
    message: 'The owner stopped the chat in T3',
    status: 409,
    why: "An owner's stop in T3 is final: nothing sends to the chat by itself after it",
    fix: 'Nudge or Resume the card to start it again.',
  },
  LINK_DOWN: {
    message: 'The Docket service is not linked',
    status: 503,
    why: 'The link from this agent to the Docket service is down',
    fix: 'Nothing to do: reports wait in the outbox and go in order once the link is back. If it lasts, check the Docket service and the gate.',
  },
  DOCKET_REFUSED: {
    message: 'The Docket service refused the call',
    status: 409,
    why: 'Docket would not take it (a move its card does not allow any more)',
    fix: 'Nothing to do for a report: it is kept in the log and the next one goes on. If a card looks wrong, stop and start its run.',
  },
  HANDOVER_INCOMPLETE: {
    message: 'The hand-over is not whole',
    status: 422,
    why: 'The chat handed over without every plan step done or moved to a new issue',
    fix: 'Nothing to do: the chat is sent the missing steps, then the owner is asked.',
  },
  GITHUB_FAILED: {
    message: 'GitHub could not be asked',
    status: 502,
    why: 'The gh command could not run',
    fix: "Check the agent's GitHub sign-in (gh auth status in its terminal).",
  },
  RUN_MISSING: {
    message: 'No such Docket run on this agent',
    status: 404,
    why: "The run's record is not in runs.db (never started here, or removed)",
    fix: 'Start the card again from Docket.',
  },
  NOT_WAITING: {
    message: 'Nothing waits on that here',
    status: 409,
    why: "The owner's answer reached a run that no longer waits on it (answered already, or it moved on)",
    fix: 'Reload the card: it shows what the run waits on now.',
  },
});

type Entry = Exclude<keyof typeof DocketErrors, '_prefix' | '_codes'>;

function explained(entry: Entry, why: string): EvlogError {
  return DocketErrors[entry]({ why: `${DocketErrors[entry].why}: ${why}` });
}

export class T3Unreachable extends Data.TaggedError('T3Unreachable')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new T3Unreachable({ why, cause: explained('T3_UNREACHABLE', why) });
  }
}

export class T3Refused extends Data.TaggedError('T3Refused')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new T3Refused({ why, cause: explained('T3_REFUSED', why) });
  }
}

export class ChatGone extends Data.TaggedError('ChatGone')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new ChatGone({ why, cause: explained('CHAT_GONE', why) });
  }
}

export class OwnerStopped extends Data.TaggedError('OwnerStopped')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new OwnerStopped({ why, cause: explained('OWNER_STOPPED', why) });
  }
}

export class LinkDown extends Data.TaggedError('LinkDown')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new LinkDown({ why, cause: explained('LINK_DOWN', why) });
  }
}

export class DocketRefused extends Data.TaggedError('DocketRefused')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new DocketRefused({ why, cause: explained('DOCKET_REFUSED', why) });
  }
}

export class HandoverIncomplete extends Data.TaggedError('HandoverIncomplete')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new HandoverIncomplete({ why, cause: explained('HANDOVER_INCOMPLETE', why) });
  }
}

export class GitHubFailed extends Data.TaggedError('GitHubFailed')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new GitHubFailed({ why, cause: explained('GITHUB_FAILED', why) });
  }
}

export class RunMissing extends Data.TaggedError('RunMissing')<{ why: string; cause: EvlogError }> {
  static of(runId: string) {
    return new RunMissing({ why: `no run ${runId}`, cause: explained('RUN_MISSING', runId) });
  }
}

// An owner's answer the run does not wait on: the service gets a 409 with `why` as its message.
export class NotWaiting extends Data.TaggedError('NotWaiting')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new NotWaiting({ why, cause: explained('NOT_WAITING', why) });
  }
}

export type DocketError =
  | T3Unreachable
  | T3Refused
  | ChatGone
  | OwnerStopped
  | LinkDown
  | DocketRefused
  | HandoverIncomplete
  | GitHubFailed
  | RunMissing
  | NotWaiting;

// What a failure says in one line, for a card or a note.
export function said(error: DocketError): string {
  return error.why.slice(0, 300);
}
