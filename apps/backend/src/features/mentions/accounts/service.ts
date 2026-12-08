// A companion's @mention run on this agent: the Docket service's dispatch is noted at once, its job drives the run's
// machine (utils/run.ts), and a cancel of the job stops the run's chat. Only the owner's own words start a run.
import { Context, Effect, Layer } from 'effect';
import { MentionsRepository } from './repository.ts';
import { cancel, dispatched, fromOwner, mentionOf, runMention, type Mention, type MentionDeps } from './utils/run.ts';

// What the run needs from the agent beside its rows: its context, chats, link and job queue.
export class MentionHost extends Context.Service<MentionHost, Omit<MentionDeps, 'repo'>>()(
  'agentlab/mentions/MentionHost',
) {}

export class MentionsService extends Context.Service<
  MentionsService,
  {
    readonly fromOwner: (by: Mention['comment']['by']) => boolean;
    // noted as soon as the dispatch arrives, so a re-sent one is seen as the same
    readonly dispatched: (m: Parameters<typeof dispatched>[1]) => Effect.Effect<void>;
    // the job: each step moves the run's machine on until it is over
    readonly run: (
      m: Mention,
      checkpoint: (patch: Partial<Mention>) => Promise<void>,
      cancelled?: AbortSignal,
    ) => Effect.Effect<void, Error>;
    readonly cancel: (m: Mention, by: string) => Effect.Effect<void, Error>;
    readonly stateOf: (mentionId: string) => Effect.Effect<ReturnType<typeof mentionOf>>;
    // the chat of a run's job, which a cancel stops
    readonly chats: MentionDeps['chats'];
  }
>()('agentlab/mentions/MentionsService', {
  make: Effect.gen(function* make() {
    const host = yield* MentionHost;
    const repo = yield* MentionsRepository;
    const d: MentionDeps = { ...host, repo };
    const attempt = <A>(work: () => Promise<A>) =>
      Effect.tryPromise({ try: work, catch: (e) => (e instanceof Error ? e : new Error(String(e))) });
    return {
      fromOwner: (by) => fromOwner(d.ctx, by),
      dispatched: (m) =>
        Effect.sync(() => {
          dispatched(d, m);
        }),
      run: (m, checkpoint, cancelled) => attempt(() => runMention(d, m, checkpoint, cancelled)),
      cancel: (m, by) => attempt(() => cancel(d, m, by)),
      stateOf: (mentionId) => Effect.sync(() => mentionOf(d, mentionId)),
      chats: d.chats,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(MentionsRepository.layer));
}
