// The Jobs page's routes: every job the viewer may see, and the controls on them.
import { asString as str } from '@agentlab/platform/utils/json';
import { route, type Route } from '../../../hub/routes.ts';
import { jobAct, jobBulk, jobDetail, jobsPage, queueAct, scheduleAct } from './utils/screens.ts';

export const JOBS_ROUTES: readonly Route[] = [
  // every background job the viewer may see (theirs to control, others' status for an admin); the service scopes each
  route('GET', '/api/jobs', 'page.jobs', (v) => jobsPage(v)),
  route('GET', '/api/jobs/one', 'page.jobs', (v, _m, q) =>
    jobDetail(v, str(q['source']), str(q['queue']), str(q['id'])),
  ),
  route('POST', '/api/jobs/act', 'page.jobs', (v, _m, b) => jobAct(v, b)),
  route('POST', '/api/jobs/bulk', 'page.jobs', (v, _m, b) => jobBulk(v, b)),
  route('POST', '/api/jobs/queue', 'page.jobs', (v, _m, b) => queueAct(v, b)),
  route('POST', '/api/jobs/schedule', 'page.jobs', (v, _m, b) => scheduleAct(v, b)),
];
