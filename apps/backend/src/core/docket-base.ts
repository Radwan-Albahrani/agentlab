// What every part of the Docket service is built on: the database, the clock, the cluster, the queue's jobs and the
// log. The features' services take it from here; the parts not on Effect yet reach them through the Docket Ctx.
import { Context, Layer } from 'effect';
import type { Base } from './base.ts';
import type { Jobs } from './docket-queue.ts';

export interface DocketBaseApi extends Base {
  jobs: Jobs;
}

export class DocketBase extends Context.Service<DocketBase, DocketBaseApi>()('agentlab/DocketBase') {
  static layer(base: DocketBaseApi): Layer.Layer<DocketBase> {
    return Layer.succeed(DocketBase, base);
  }
}
