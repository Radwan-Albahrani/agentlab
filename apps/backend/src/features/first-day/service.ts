// Which first day steps a person still sees. A step goes once it is done or skipped, and stays gone; a person who
// already had projects and notifications at their first look never sees any.
import { Context, Effect, Layer } from 'effect';
import type { AgentFirstDay } from '@agentlab/core/first-day';
import type { FirstDay, FirstDayStep } from '@agentlab/core/hub-first-day';
import { FirstDayRepository } from './repository.ts';

export interface Reach {
  device: boolean; // some device of theirs gets web push
  iphone: boolean | null; // their iPhone is linked; null: this hub has no iPhone pushes
}

const NOTHING: FirstDay = { agent: '', repos: null, notifications: null, qa: null };

type Marks = Context.Service.Shape<typeof FirstDayRepository>;

export class FirstDayService extends Context.Service<
  FirstDayService,
  {
    // `ask` answers undefined while the agent can't be reached: nothing is shown or settled then
    readonly card: (
      email: string,
      agent: string,
      reach: Reach,
      ask: Effect.Effect<AgentFirstDay | undefined>,
    ) => Effect.Effect<FirstDay>;
    readonly skip: (email: string, step: FirstDayStep) => Effect.Effect<void>;
  }
>()('agentlab/first-day/FirstDayService') {
  static make(marks: Marks, now: () => number): Context.Service.Shape<typeof FirstDayService> {
    const card = (email: string, agent: string, reach: Reach, ask: Effect.Effect<AgentFirstDay | undefined>) =>
      Effect.gen(function* card() {
        const kept = new Set(yield* marks.marks(email));
        const settle = (step: 'repos' | 'notifications' | 'all' | 'seen') =>
          Effect.suspend(() => {
            kept.add(step);
            return marks.mark(email, step, now());
          });
        if (kept.has('all') || (kept.has('repos') && kept.has('notifications') && kept.has('qa'))) return NOTHING;
        const a = yield* ask;
        if (!a) return NOTHING;
        const reached = reach.device || reach.iphone === true;
        if (!kept.has('seen')) {
          if (a.projects > 0 && reached) {
            yield* settle('all');
            return NOTHING;
          }
          if (reached) yield* settle('notifications');
          yield* settle('seen');
        }
        if (!kept.has('repos') && a.projects > 0 && a.adding.every((r) => r.state === 'done')) yield* settle('repos');
        if (!kept.has('notifications') && reach.device && reach.iphone !== false) yield* settle('notifications');
        const repos = kept.has('repos') ? null : { github: a.github, adding: a.adding };
        // signed out of GitHub, the sign-in is the one step shown
        const first = repos !== null && !a.github;
        const out: FirstDay = {
          agent,
          repos,
          notifications: first || kept.has('notifications') ? null : reach,
          qa: first || kept.has('qa') || !a.kits.length ? null : { kits: a.kits },
        };
        return out.repos || out.notifications || out.qa ? out : NOTHING;
      });
    return { card, skip: (email, step) => marks.mark(email, step, now()) };
  }

  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* layer() {
      return FirstDayService.make(yield* FirstDayRepository, Date.now);
    }),
  );
}
