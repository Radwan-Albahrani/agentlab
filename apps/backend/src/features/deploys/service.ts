// The hub's side: the changes an admin asks of the machine, each a job on the host's queue (agentctl in its own unit
// with a memory cap, run by applier.service.ts's side). The controller names each one as a wide event.
import { Context, Effect, Layer } from 'effect';
import type { Ctx, ViewServices } from '@/features/display/index.ts';
import { refusing, type Refusal } from '@/core/answer.ts';
import {
  buildsSet,
  configDeploy,
  cpusSet,
  diskSizes,
  httpSet,
  instructionsSet,
  manage,
  shortHost,
  t3Set,
} from './utils/actions.ts';
import type { SavedInstructions } from '@agentlab/core/hub-parts';

type Said = Effect.Effect<string, Refusal>; // the toast text
type Json = Record<string, unknown>;

export class DeploysService extends Context.Service<
  DeploysService,
  {
    readonly agent: (hub: ViewServices, ctx: Ctx, what: string, body: Json) => Said; // add, resize or remove an agent
    readonly disks: (hub: ViewServices, ctx: Ctx, body: Json) => Said;
    readonly address: (hub: ViewServices, ctx: Ctx, body: Json) => Said;
    readonly stack: (hub: ViewServices, ctx: Ctx, body: Json) => Said; // deploy a stack
    readonly t3: (hub: ViewServices, ctx: Ctx, body: Json) => Said; // who may use T3 Connect for what
    readonly http: (hub: ViewServices, ctx: Ctx, body: Json) => Said; // whether published ports take plain http
    readonly builds: (hub: ViewServices, ctx: Ctx, body: Json) => Said; // who may find whose shared builds
    readonly cpus: (hub: ViewServices, ctx: Ctx, body: Json) => Said; // the CPUs agents without their own get
    // "Instructions for everyone": saved at once, so the answer says whether it was
    readonly instructions: (hub: ViewServices, ctx: Ctx, body: Json) => Effect.Effect<SavedInstructions, Refusal>;
  }
>()('agentlab/deploys/DeploysService', {
  make: Effect.sync(() => ({
    agent: (hub, ctx, what, body) => Effect.tryPromise({ try: () => manage(hub, ctx, what, body), catch: refusing }),
    disks: (hub, ctx, body) => Effect.tryPromise({ try: () => diskSizes(hub, ctx, body), catch: refusing }),
    address: (hub, ctx, body) => Effect.tryPromise({ try: () => shortHost(hub, ctx, body), catch: refusing }),
    stack: (hub, ctx, body) => Effect.tryPromise({ try: () => configDeploy(hub, ctx, body), catch: refusing }),
    t3: (hub, ctx, body) => Effect.tryPromise({ try: () => t3Set(hub, ctx, body), catch: refusing }),
    http: (hub, ctx, body) => Effect.tryPromise({ try: () => httpSet(hub, ctx, body), catch: refusing }),
    builds: (hub, ctx, body) => Effect.tryPromise({ try: () => buildsSet(hub, ctx, body), catch: refusing }),
    cpus: (hub, ctx, body) => Effect.tryPromise({ try: () => cpusSet(hub, ctx, body), catch: refusing }),
    instructions: (hub, ctx, body) =>
      Effect.tryPromise({ try: () => instructionsSet(hub, ctx, body), catch: refusing }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
