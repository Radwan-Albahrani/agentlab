// Every chat app listener and button handler, registered once the transports are in (main.ts at start; the tests'
// harness once per process): a handler registered before chat.use() would reach no app.
import * as chat from './chat/index.ts';
import { slackOrNull } from './chat/slack-ref.ts';
import * as drafts from './drafts.ts';
import * as errands from './errands.ts';
import * as inbox from './inbox.ts';
import * as mirror from './mirror.ts';
import * as polls from './polls.ts';
import * as posts from './posts.ts';
import * as routing from './routing.ts';
import { state } from './state.ts';
import * as watches from './watches.ts';

let done = false;

export async function wire(): Promise<void> {
  if (done) return;
  done = true;
  const slack = slackOrNull();
  if (slack) {
    const slackMirror = await import('./chat/slack-mirror.ts'); // Slack only: it needs the Slack transport
    mirror.useSlackCopies(slackMirror.copies);
    polls.useSlackPolls(slack); // a poll's voters with their pictures
  }
  chat.onChange(mirror.changed);
  chat.watchLines((ts) => {
    const task = Object.values(state.tasks).find((t) => t.line?.ts === ts);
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
