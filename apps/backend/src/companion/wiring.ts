// Every chat app listener and button handler, registered once the transports are in (main.ts at start; the tests'
// harness once per process): a handler registered before chat.use() would reach no app.
import { Effect } from 'effect';
import * as config from '../entry/companion/config.ts';
import { chat, slackOrNull } from '../features/channels/index.ts';
import * as drafts from './drafts.ts';
import * as errands from './errands.ts';
import * as inbox from './inbox.ts';
import { cases, mirror } from '../features/cases/index.ts';
import { GithubService } from '../features/github/index.ts';
import { gate, notices, outbox, useOutboxHost } from '../features/outbox/index.ts';
import { polls, posts } from '../features/posts/index.ts';
import { startReviews } from '../features/reviews/index.ts';
import {
  jobs,
  laters as later,
  machine,
  prompts,
  store,
  tasking as tasks,
  useTasksHost,
} from '../features/tasks/index.ts';
import * as routing from '../entry/companion/routing.ts';
import { useService } from './runtime.ts';
import * as watches from './watches.ts';

// The reviews get what they need of the companion (and register their jobs); once, before anything asks for a review.
export function useReviews(): void {
  startReviews({
    config,
    jobs,
    later,
    machine,
    notices,
    prompts,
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
  useTasksHost({ config, cases, drafts, errands, gate, inbox, notices, polls, posts });
  useOutboxHost({ config, errands, polls, posts });
}

let done = false;

export async function wire(): Promise<void> {
  if (done) return;
  done = true;
  useReviews();
  useHosts();
  outbox.register();
  const slack = slackOrNull();
  if (slack) {
    const slackMirror = await import('./chat/slack-mirror.ts'); // Slack only: it needs the Slack transport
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
