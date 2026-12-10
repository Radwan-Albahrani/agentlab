// The Jobs page's routes: every job the viewer may see, and the controls on them; and the host's jobs on the Manage
// page (their log, the schedules, retry, dismiss, run now).
import { asString as str } from '@agentlab/platform/utils/json';
import { Effect } from 'effect';
import { route, type Route } from '@/entry/hub/routes.ts';
import { answered } from '@/utils/answer.ts';
import { JobsService } from './service.ts';

const jobs = Effect.runSync(Effect.service(JobsService).pipe(Effect.provide(JobsService.layer)));

export const JOBS_ROUTES: readonly Route[] = [
  // every background job the viewer may see (theirs to control, others' status for an admin); the service scopes each
  route('GET', '/api/jobs', 'page.jobs', (v) => answered('hub.jobs.page', jobs.page(v))),
  route('GET', '/api/jobs/one', 'page.jobs', (v, _m, q) =>
    answered('hub.jobs.detail', jobs.detail(v, str(q['source']), str(q['queue']), str(q['id']))),
  ),
  route('POST', '/api/jobs/act', 'page.jobs', (v, _m, b) => answered('hub.jobs.act', jobs.act(v, b))),
  route('POST', '/api/jobs/bulk', 'page.jobs', (v, _m, b) => answered('hub.jobs.bulk', jobs.bulk(v, b))),
  route('POST', '/api/jobs/queue', 'page.jobs', (v, _m, b) => answered('hub.jobs.queue', jobs.queue(v, b))),
  route('POST', '/api/jobs/schedule', 'page.jobs', (v, _m, b) => answered('hub.jobs.schedule', jobs.schedule(v, b))),
  route('GET', '/api/manage/jobs/([A-Za-z0-9-]+)/log', 'page.manage', (v, m) =>
    answered('hub.jobs.host-log', jobs.hostLog(v, m[0] ?? '')),
  ),
  route('GET', '/api/host/schedules', 'page.manage', (v) => answered('hub.jobs.host-schedules', jobs.hostSchedules(v))),
  route('POST', '/api/host/jobs/(retry|dismiss)', 'page.manage', (v, m, b) =>
    answered('hub.jobs.host-again', jobs.hostAgain(v, m[0] ?? '', b)),
  ),
  route('POST', '/api/host/schedules/run', 'page.manage', (v, _m, b) =>
    answered('hub.jobs.host-run-now', jobs.hostRunNow(v, b)),
  ),
];
