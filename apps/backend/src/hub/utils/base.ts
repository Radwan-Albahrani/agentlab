// What the features' services are built on: hub.db, the clock (ms), the cluster and the log.
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import { Context } from 'effect';
import type { HubDb } from './db.ts';

export interface Base {
  db: HubDb;
  now: () => number;
  cluster: () => ClusterJson;
  log: Logger;
}

export class HubBase extends Context.Service<HubBase, Base>()('hub/HubBase') {}
