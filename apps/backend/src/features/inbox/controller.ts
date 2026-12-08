// The person's own inbox: a row put off (or brought back), never an answer to it. The page counts in seconds.
import { asString as str } from '@agentlab/platform/utils/json';
import { route, type Route } from '../../hub/routes.ts';
import { answered } from '../../hub/utils/answer.ts';

export const INBOX_ROUTES: readonly Route[] = [
  route('POST', '/api/inbox/snooze', 'overview.needs', (v, _m, b) =>
    answered(
      'hub.inbox.snooze',
      v.hub.inbox.snooze(v.ctx.viewer.email, str(b['key']), Math.trunc((Number(b['until']) || 0) * 1000)),
    ),
  ),
];

// {row key: until} in seconds, for the rows the person put off.
export function snoozedSeconds(snoozed: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(snoozed).map(([key, ms]) => [key, Math.trunc(ms / 1000)]));
}
