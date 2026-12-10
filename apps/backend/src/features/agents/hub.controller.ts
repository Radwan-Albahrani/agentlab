// The agents' routes (the screens; the changes to an agent are its Accounts app's, called from api.ts).
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/entry/hub/routes.ts';
import { agent, agents } from './utils/screens.ts';

export class AgentsHubController extends Context.Service<AgentsHubController, { readonly routes: readonly Route[] }>()(
  'agentlab/agents/AgentsHubController',
  {
    make: Effect.sync(() => ({
      routes: [
        route('GET', '/api/agents', 'page.agents', (v) => agents(v)),
        route('GET', '/api/agents/([\\w-]+)', 'agent:{0}', (v, m) => agent(v, m[0] ?? '')),
      ],
    })),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
