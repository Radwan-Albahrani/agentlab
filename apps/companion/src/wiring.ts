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
  posts.register();
  polls.register();
  errands.register();
  drafts.register();
  inbox.register();
  routing.register();
}
