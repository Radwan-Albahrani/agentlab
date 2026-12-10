// What a call to an agent that gave up shows, and what trying it again does: a mention's is the mentions feature's, every
// other call is a run's.
import { Context, Effect, Layer } from 'effect';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';
import { MentionsViewService, type MentionNotFound } from '@/features/mentions/index.ts';
import type { AgentCallRefused } from './errors.ts';
import { AgentLinkRunsService } from './runs.service.ts';

export class AgentLinkCallsService extends Context.Service<
  AgentLinkCallsService,
  {
    readonly unreached: (d: DispatchData, why: string) => Effect.Effect<void, AgentCallRefused | MentionNotFound>;
    readonly retrying: (d: DispatchData) => Effect.Effect<void, AgentCallRefused>;
  }
>()('agentlab/agent-link/AgentLinkCallsService') {
  static readonly make = Effect.gen(function* make() {
    const mentions = yield* MentionsViewService;
    const runs = yield* AgentLinkRunsService;
    return {
      unreached: (d, why) => (d.call === 'runMention' ? mentions.unreached(d, why) : runs.unreached(d, why)),
      retrying: (d) => (d.call === 'runMention' ? mentions.retrying(d) : runs.retrying(d)),
    } satisfies AgentLinkCallsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AgentLinkRunsService.layer));
}
