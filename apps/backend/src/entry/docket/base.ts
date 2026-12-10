// What every part of the service is built on: the database, the clock, the cluster, the queue's jobs and the log. The
// features' services take it from the Docket service; the rest of the service reaches them through its Ctx.
import { Context } from 'effect';
import type { Base } from '@/core/base.ts';
import type { Jobs } from '@/core/docket-queue.ts';

export interface DocketBase extends Base {
  jobs: Jobs;
}

export class Docket extends Context.Service<Docket, DocketBase>()('docket/Docket') {}
