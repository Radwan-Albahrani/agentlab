// The Services and Configs pages' routes: the stacks' containers (restart, logs) and their rendered compose files.
import { asString as str } from '@agentlab/platform/utils/json';
import { NotFound, route, type Route } from '@/entry/hub/routes.ts';
import { act, config, configs, logs, services } from './utils/screens.ts';

export const STACKS_ROUTES: readonly Route[] = [
  route('GET', '/api/services', 'page.services', (v) => services(v)),
  route('GET', '/api/logs', 'page.services', (v, _m, q) => logs(v, str(q['name']))),
  route('GET', '/api/configs', 'page.config', (v) => configs(v)),
  route('GET', '/api/config', 'page.config', async (v, _m, q) => {
    const found = await config(v, str(q['id']));
    if (!found) throw new NotFound();
    return found;
  }),
  route('POST', '/api/services/(restart|logs)', 'page.services', (v, m, b) => act(v, m[0] ?? '', b)),
];
