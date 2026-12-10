// The hub's side: the changes an admin asks of the machine, each a job on the host's queue (agentctl in its own unit
// with a memory cap, run by applier.service.ts's side). The controller names each one as a wide event.
import { Context, Effect, Layer } from 'effect';
import type { Ctx } from '@/features/display/index.ts';
import type { Hub } from '@/entry/hub/hub.ts';
import { refusing, type Refusal } from '@/utils/answer.ts';
import { configDeploy, diskSizes, manage, shortHost } from './utils/actions.ts';

type Said = Effect.Effect<string, Refusal>; // the toast text
type Json = Record<string, unknown>;

export class DeploysService extends Context.Service<
  DeploysService,
  {
    readonly agent: (hub: Hub, ctx: Ctx, what: string, body: Json) => Said; // add, resize or remove an agent
    readonly disks: (hub: Hub, ctx: Ctx, body: Json) => Said;
    readonly address: (hub: Hub, ctx: Ctx, body: Json) => Said;
    readonly stack: (hub: Hub, ctx: Ctx, body: Json) => Said; // deploy a stack
  }
>()('agentlab/deploys/DeploysService') {
  static readonly layer: Layer.Layer<DeploysService> = Layer.succeed(
    DeploysService,
    DeploysService.of({
      agent: (hub, ctx, what, body) => Effect.tryPromise({ try: () => manage(hub, ctx, what, body), catch: refusing }),
      disks: (hub, ctx, body) => Effect.tryPromise({ try: () => diskSizes(hub, ctx, body), catch: refusing }),
      address: (hub, ctx, body) => Effect.tryPromise({ try: () => shortHost(hub, ctx, body), catch: refusing }),
      stack: (hub, ctx, body) => Effect.tryPromise({ try: () => configDeploy(hub, ctx, body), catch: refusing }),
    }),
  );
}
