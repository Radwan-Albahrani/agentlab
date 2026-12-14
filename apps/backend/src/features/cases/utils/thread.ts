// One case per channel thread: every path that looks for "the case of this thread" (routing, the requests channel, vacation
// mode) asks here, so a tag, a follow-up and a vacation message in one thread all land in the same case and chat.
import { isVacation } from './vacation-reply.ts';
import { state, taskIn, type Task } from '@/features/tasks/index.ts';

// The thread's one case: the task anchored in it or a vacation case whose message is in it (a vacation case's chat is in the
// owner's DM, so it is never anchored in the thread; one that only sent an away note has no chat and is no case). When a
// thread has two, the newest is the one that took the chat over (a tie goes to the one made later).
export function threadCase(channel: string, thread: string): Task | undefined {
  const anchored = taskIn(channel, thread);
  const cases = Object.values(state.tasks).filter(
    (t) =>
      t === anchored ||
      (isVacation(t) && t.thread && !t.source_im && t.source_ch === channel && t.source_thread === thread),
  );
  return cases.reduce<Task | undefined>((best, t) => (!best || t.start >= best.start ? t : best), undefined);
}
