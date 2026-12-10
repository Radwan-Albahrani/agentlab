// The host's side: a Manage job is one agentctl command (utils/manage.ts) that runs in a transient systemd unit with a
// memory cap (utils/units.ts), so a watcher restart or an update of the host app never cuts it off; its output is the
// job's log, which the hub reads through here.
import type { Manage } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { command } from './utils/manage.ts';
import { logTail } from './utils/units.ts';

export class DeploysApplier extends Context.Service<
  DeploysApplier,
  {
    // [agentctl arguments, title] for a job
    readonly command: (job: Manage) => [argv: string[], title: string];
    // the last `bytes` of a job's log
    readonly log: (jobId: string, bytes: number) => string;
  }
>()('agentlab/deploys/DeploysApplier') {
  static readonly layer: Layer.Layer<DeploysApplier, never, HostContext> = Layer.effect(
    DeploysApplier,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return DeploysApplier.of({ command, log: (jobId, bytes) => logTail(host, jobId, bytes) });
    }),
  );
}
