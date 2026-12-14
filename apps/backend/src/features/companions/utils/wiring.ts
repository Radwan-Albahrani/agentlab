// Every chat app listener and button handler, registered once the transports are in (the companion at start; the tests'
// harness once per process): a handler registered before chat.use() would reach no app.
import { Effect } from 'effect';
import { chat, slackOrNull } from '@/features/channels/index.ts';
import {
  cases,
  errands,
  inbox,
  loadSlackMirror,
  mirror,
  vacationDigest,
  vacationReply,
  vacationTeam,
} from '@/features/cases/index.ts';
import { conversations, head } from '@/features/conversations/index.ts';
import { GithubService } from '@/features/github/index.ts';
import { gate, notices, outbox, send, useOutboxHost } from '@/features/outbox/index.ts';
import { drafts, polls, posts } from '@/features/posts/index.ts';
import { startReviews, type BoxPlain } from '@/features/reviews/index.ts';
import { watchChat as watches } from '@/features/watches/index.ts';
import {
  jobs,
  laters as later,
  machine,
  prompts,
  showWith,
  store,
  tasking as tasks,
  useTasksHost,
} from '@/features/tasks/index.ts';
import { useService } from '@/core/companion-runtime.ts';
import * as asks from './asks.ts';
import * as pass from './pass.ts';
import * as publish from './publish.ts';
import * as routing from './routing.ts';

// The reviews get what they need of the companion (and register their jobs); once, before anything asks for a review.
export function useReviews(box: BoxPlain): void {
  startReviews({
    box,
    head,
    jobs,
    later,
    machine,
    notices,
    prompts,
    send,
    store,
    tasks,
    github: {
      app: () => useService(GithubService, (s) => s.app),
      get status() {
        return useService(GithubService, (s) => Effect.succeed(s.status));
      },
    },
  });
}

// The tasks and the outbox get what they need of the companion; before anything asks for either.
export function useHosts(): void {
  useTasksHost({ cases, conversations, drafts, errands, gate, inbox, notices, polls, posts });
  useOutboxHost({ cases, errands, polls, posts, vacationDigest, vacationReply, vacationTeam });
}

let done = false;

export async function wire(box: BoxPlain): Promise<void> {
  if (done) return;
  done = true;
  useReviews(box);
  useHosts();
  showWith(publish.card);
  asks.register();
  pass.register();
  outbox.register();
  const slack = slackOrNull();
  if (slack) {
    const slackMirror = await loadSlackMirror();
    mirror.useSlackCopies(slackMirror.copies);
    polls.useSlackPolls(slack); // a poll's voters with their pictures
  }
  chat.onChange(mirror.changed);
  chat.watchLines((ts) => {
    const task = Object.values(store.state.tasks).find((t) => t.line?.ts === ts);
    return task ? { thread: task.thread_ts } : null;
  });
  posts.register();
  polls.register();
  errands.register();
  drafts.register();
  inbox.register();
  routing.register();
  watches.register();
}
