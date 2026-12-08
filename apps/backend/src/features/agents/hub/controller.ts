// The agents' routes (the screens; the changes to an agent are its Accounts app's, called from api.ts).
import { route, type Route } from '../../../hub/routes.ts';
import { agent, agents } from './utils/screens.ts';

export const AGENTS_ROUTES: readonly Route[] = [
  route('GET', '/api/agents', 'page.agents', (v) => agents(v)),
  route('GET', '/api/agents/([\\w-]+)', 'agent:{0}', (v, m) => agent(v, m[0] ?? '')),
];
