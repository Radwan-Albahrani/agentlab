// The shell's routes: the menu, Home, the live board, the activity feed and search.
import { asString as str } from '@agentlab/platform/utils/json';
import { route, type Route } from '../../hub/routes.ts';
import { int } from '../../hub/utils/query.ts';
import { activity, nav, now, overview, search } from './utils/screens.ts';

export const OVERVIEW_ROUTES: readonly Route[] = [
  route('GET', '/api/nav', null, (v) => nav(v)),
  route('GET', '/api/overview', null, (v) => overview(v)),
  route('GET', '/api/now', null, (v) => now(v)),
  route('GET', '/api/activity', 'overview.activity', (v, _m, q) =>
    activity(v, str(q['show']) || 'all', int(q['page'], 0)),
  ),
  route('GET', '/api/search', null, (v, _m, q) => search(v, str(q['q']))),
];
