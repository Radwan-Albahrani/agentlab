// What every part of the service works with: its base (database, clock, cluster, jobs, log) and the features' services.
import { hubUrls } from '@agentlab/platform/cluster';
import type { GrantOffer } from '@agentlab/core/docket';
import type { Base } from './docket.ts';
import type { CompanionsApi } from '../features/companions/docket/index.ts';
import type { MentionsStore } from '../features/mentions/docket/index.ts';
import type { PeopleApi } from '../features/people/index.ts';
import type { RunsApi } from '../features/runs/docket/index.ts';

export interface Ctx extends Base {
  people: PeopleApi;
  companions: CompanionsApi;
  runs: RunsApi;
  mentions: MentionsStore;
}

// A change Docket refuses, with what to tell the person and, when one tap clears it, what to offer them; status 404
// also hides whether the thing exists.
export class DocketError extends Error {
  readonly status: number;
  readonly offer: GrantOffer | undefined;

  constructor(message: string, status = 400, offer?: GrantOffer) {
    super(message);
    this.name = 'DocketError';
    this.status = status;
    this.offer = offer;
  }
}

// A hub page as people reach it: its published port on the short tailnet name, else hub_domain over HTTPS.
export function hubLink(ctx: Ctx, path: string): string {
  return `${hubUrls(ctx.cluster()).url}${path}`;
}
