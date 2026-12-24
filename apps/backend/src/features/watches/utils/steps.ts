// A step of the watch that needs digging (a triage, a look into a claim, a fix, the review of a colleague's
// PR) goes to a helper: a child thread the watch's own chat starts. The whole brief, with what the helper has to read, is
// a file only the helper opens; the watch's chat gets a short message, the helper's report and the decision. So the chat
// lives as long as the watch without filling up, and its record (record.md, written from the database before each step)
// holds what it may have lost when T3 compacted it.
import { dirname, join } from 'node:path';
import type { WatchDeps } from './engine.ts';
import * as prompts from './prompts.ts';
import * as store from './store.ts';

export interface Step {
  handover: string; // the file the watch waits for, which only its own chat writes
  about: string; // why the step is taken, for the watch's chat
  brief: (draft: string) => string; // the helper's brief, naming the file it writes for the watch's chat to look over
  decide: string; // what the watch's chat makes of the draft
  worktree?: boolean; // the helper needs a checkout of its own
  draft?: string; // where the brief says its answer lands, when that is not beside the hand-over
  leads?: boolean; // the helper may start helpers too
}

const recordFile = (folder: string): string => join(folder, 'record.md');

// The watch's record as it is now, written to its folder; the file.
export function writeRecord(d: store.Store, folder: string, w: store.WatchRow): string {
  const file = recordFile(folder);
  d.files.make(folder, 0o700);
  d.files.write(file, prompts.recordText(w, store.claimsOf(d, w.id), store.hitsOf(d, w.id)));
  return file;
}

// A decision the watch's chat takes from what it knows, with no helper of its own: what it is told.
export function askMessage(
  d: WatchDeps,
  w: store.WatchRow,
  ask: Omit<Parameters<typeof prompts.fixAsk>[0], 'watch' | 'record' | 'fresh'>,
): string {
  const record = writeRecord(d, dirname(ask.handover), w);
  d.files.remove(ask.handover);
  return prompts.fixAsk({ ...ask, watch: w, record, fresh: !w.thread });
}

// The step's files written, and what its watch's chat is told.
export function stepMessage(d: WatchDeps, w: store.WatchRow, step: Step): string {
  const draft = step.draft ?? step.handover.replace(/\.json$/, '.draft.json');
  const brief = step.handover.replace(/\.json$/, '.brief.md');
  const record = writeRecord(d, dirname(step.handover), w);
  for (const old of [step.handover, draft]) d.files.remove(old);
  d.files.write(brief, prompts.helperBrief(step.brief(draft), step.leads));
  return prompts.leadPrompt({
    ...step,
    draft,
    briefFile: brief,
    record,
    worktree: step.worktree ?? false,
    fresh: !w.thread,
  });
}
