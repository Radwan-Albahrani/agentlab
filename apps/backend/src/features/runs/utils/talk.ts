// What the owner says after the hand-over, in the work chat or on the issue: talking is free. While the chat is at it
// the run stays where it is and nothing merges; the first sign that it changes the work takes the run back to it.
import { join } from 'node:path';
import { Effect } from 'effect';
import { readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import type { Turn } from '@agentlab/t3';
import { stageOf } from '@/features/runs/machine.ts';
import { follow, observed, restoreTurn, saveTurn } from '@/features/runs/turn.machine.ts';
import type { GitHubFailed, T3Unreachable } from '@/features/runs/errors.ts';
import { folder, RESTART_GRACE_MS, type Facts, type Loaded } from './pipeline.ts';
import { apply, patch } from './moves.ts';
import { Deps, nowMs, prState, T3, type Services } from './services.ts';

// What keeps a chat at its turn after it ended; a PR watch or a schedule can last days and changes nothing by itself.
const AT_IT: ReadonlySet<string> = new Set(['background', 'helper', 'queued', 'limit', 'restart']);

// The work as it is now, to tell a later change from it.
export function handedNow(
  facts: Facts,
  worktree: string,
): Effect.Effect<NonNullable<Facts['handedOver']>, never, Services> {
  return Effect.gen(function* handedNow() {
    const d = yield* Deps;
    const tree = worktree ? yield* Effect.promise(() => d.workspace.checkout(worktree, '')) : undefined;
    const pr = yield* prState(facts).pipe(Effect.orElseSucceed(() => undefined));
    return { head: tree?.head ?? '', dirty: tree?.dirty ?? [], pr: pr?.head ?? '' };
  });
}

// Uncommitted changes, new commits (here or, with `pushed`, on the PR) or a new card.json since the hand-over.
function changed(
  runId: string,
  run: Loaded,
  saw: Turn,
  pushed: boolean,
): Effect.Effect<boolean, GitHubFailed, Services> {
  return Effect.gen(function* changed() {
    const d = yield* Deps;
    const card = readJsonLoose(join(folder(d, runId), 'card.json'));
    if (isRecord(card) && Object.keys(card).length) return true;
    const before = run.facts.handedOver;
    if (!before) return false;
    if (saw.worktree && before.head) {
      const tree = yield* Effect.promise(() => d.workspace.checkout(saw.worktree, before.head));
      if (tree && (tree.ahead || tree.dirty.some((one) => !before.dirty.includes(one)))) return true;
    }
    if (!pushed || !before.pr) return false;
    const pr = yield* prState(run.facts);
    return Boolean(pr?.head) && pr?.head !== before.pr;
  });
}

// One look at a run past its hand-over. changed: it went back to work; busy: the chat is still at the owner's words.
export function ownerTalk(
  runId: string,
  run: Loaded,
): Effect.Effect<'changed' | 'busy' | 'quiet', T3Unreachable | GitHubFailed, Services> {
  return Effect.gen(function* ownerTalk() {
    const thread = run.chats.work;
    if (!thread) return 'quiet';
    const d = yield* Deps;
    const t3 = yield* T3;
    const saw = yield* t3.turn(thread);
    const read = run.facts.read[thread];
    if (read === undefined) {
      // a run that came back to its chat: where the chat was is noted first
      yield* patch(runId, (f) => {
        f.read[thread] = saw.run;
      }).pipe(Effect.ignore);
    }
    const wrote = read !== undefined && saw.byOwner && saw.run !== read;
    if (!wrote && !run.facts.talk) {
      if (!run.facts.handedOver && saw.state !== 'running') {
        const now = yield* handedNow(run.facts, saw.worktree);
        yield* patch(runId, (f) => {
          f.handedOver = now;
        }).pipe(Effect.ignore);
      }
      return 'quiet';
    }
    const before = restoreTurn(run.facts.turns[thread]);
    const key = before.context.key;
    const landed = before.value === 'owed' && key !== '' && (yield* t3.landed([key])).has(key);
    const turn = follow(before, observed(before, { state: saw.state, run: saw.run, landed, gone: saw.gone !== '' }));
    // a run saved before the hand-over was kept: what is there now is the best there is
    const handed = run.facts.handedOver ?? (yield* handedNow(run.facts, saw.worktree));
    // a comment sent meanwhile has a turn of its own: this look says nothing about it
    const same = (f: Facts) => (f.turns[thread]?.key ?? '') === key;
    yield* patch(runId, (f) => {
      f.talk = true;
      f.handedOver ??= handed;
      if (same(f) && turn !== before) f.turns[thread] = saveTurn(turn);
    }).pipe(Effect.ignore);
    let busy = false;
    if (saw.gone === '') {
      const now = yield* nowMs;
      const restarted = yield* t3.restarted;
      busy =
        (turn.value === 'owed' && !landed) ||
        saw.state === 'running' ||
        d.ctx.t3.endedBy(saw, restarted, now) === 'unsure' ||
        (turn.value === 'cut' && now < restarted + RESTART_GRACE_MS) ||
        AT_IT.has(saw.waiting?.kind ?? '');
    }
    // the PR's head is read once the turn is over: while it goes, its worktree shows the change and GitHub is let be
    if (yield* changed(runId, { ...run, facts: { ...run.facts, handedOver: handed } }, saw, !busy)) {
      const detail = 'You asked for a change in its chat: back to work, and reviewed again after';
      const moved = yield* apply(
        runId,
        { type: 'steered' },
        { detail },
        (f) => {
          Object.assign(f, { note: '', holding: '', talk: false });
        },
        stageOf(run.snapshot),
      );
      return moved ? 'changed' : 'busy';
    }
    if (busy) return 'busy';
    yield* patch(runId, (f) => {
      if (!same(f)) return;
      f.talk = false;
      f.read[thread] = saw.run;
    }).pipe(Effect.ignore);
    return 'quiet';
  });
}
