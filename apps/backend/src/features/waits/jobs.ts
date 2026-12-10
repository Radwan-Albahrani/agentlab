// The waits feature's job: the timer of a wait (runs.db's waits keeps the wait itself). `resume` is its definition (the
// Accounts app registers it with the agent queue); `WaitsJobs` is what it does when it runs.
import { Context, Effect, Layer } from 'effect';
import { set, withLogger } from 'evlog/effect';
import { NudgeRefused } from './errors.ts';
import { WaitsRepository } from './repository.ts';
import { DROPPED, WaitsService, type Outcome, type ResumeData } from './service.ts';
import { SETTLED } from './utils/nudge.ts';

export { MAX_TRIES, resume } from './utils/resume.ts';

export class WaitsJobs extends Context.Service<
  WaitsJobs,
  {
    // The resume job: "continue" when the chat is still stopped and not settled; a refusal fails, so it is tried again.
    // While T3 can't say which chats are stopped or settled, a scheduled one waits (`later`, without using a try); the
    // hub's "Nudge now" sends anyway.
    readonly resume: (
      data: ResumeData,
      later: () => Promise<never>,
      nowMs: number,
    ) => Effect.Effect<Outcome, NudgeRefused>;
  }
>()('agentlab/waits/WaitsJobs', {
  make: Effect.gen(function* make() {
    const waits = yield* WaitsService;
    const repo = yield* WaitsRepository;
    return {
      resume: (data, later, nowMs) =>
        Effect.gen(function* resume() {
          yield* set({ wait: { run: data.run, by: data.by } });
          const [stopped, why] = yield* Effect.all([waits.stoppedNow, waits.settledNow([data.run])], {
            concurrency: 2,
          });
          const reason = why?.[data.run];
          if (reason) {
            yield* repo.settle(data.run, 'dropped', nowMs);
            return { outcome: 'dropped' as const, note: `${SETTLED}${reason}` };
          }
          if ((!stopped || !why) && data.by === 'schedule') return yield* Effect.promise(later);
          if (stopped && !stopped.some((s) => s.run === data.run)) {
            yield* repo.settle(data.run, 'dropped', nowMs);
            return { outcome: 'dropped' as const, note: DROPPED };
          }
          const said = yield* waits.sayContinue(data.thread);
          if (!said.ok)
            return yield* Effect.fail(new NudgeRefused({ message: said.detail.slice(0, 200) || "T3 didn't take it" }));
          yield* repo.settle(data.run, 'sent', nowMs);
          return { outcome: 'sent' as const };
        }).pipe(withLogger('waits.resume')),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(WaitsService.layer),
    Layer.provide(WaitsRepository.layer),
  );
}
