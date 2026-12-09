// Every chat app listener and button handler, registered once the transports are in (main.ts at start; the tests'
// harness once per process): a handler registered before chat.use() would reach no app.
import { Effect } from 'effect';
import * as config from '../entry/companion/config.ts';
import { chat, slackOrNull } from '../features/channels/index.ts';
import * as drafts from './drafts.ts';
import * as errands from './errands.ts';
import * as inbox from './inbox.ts';
import * as jobs from './jobs.ts';
import * as later from './later.ts';
import * as machine from './machine.ts';
import * as notices from './notices.ts';
import * as prompts from './prompts.ts';
import { mirror } from '../features/cases/index.ts';
import { GithubService } from '../features/github/index.ts';
import { polls, posts } from '../features/posts/index.ts';
import { startReviews } from '../features/reviews/index.ts';
import * as routing from './routing.ts';
import { useService } from './runtime.ts';
import * as store from './state.ts';
import * as tasks from './tasks.ts';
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

let done = false;

export async function wire(): Promise<void> {
  if (done) return;
  done = true;
  useReviews();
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
