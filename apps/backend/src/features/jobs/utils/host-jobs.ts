// The host's jobs on the Manage page: a job's log, the schedules, a failed job tried again or dismissed, a schedule run
// now. Each goes to the host's own jobs API; a Refusal carries the reason for the person.
import { asString as str } from '@agentlab/platform/utils/json';
import type { View } from '@/features/agents/index.ts';
import { Refusal } from '@/utils/answer.ts';

const SCHEDULES = new Set(['janitor', 'backup', 'update', 'deps-upgrade']);

export const hostLog = (v: View, id: string): Promise<{ text: string }> =>
  v.hub.host.call(() => v.hub.host.api.jobLog({ id }));

export const hostSchedules = (v: View): Promise<unknown> => v.hub.host.call(() => v.hub.host.api.schedules({}));

export async function hostAgain(v: View, which: string, body: Record<string, unknown>): Promise<string> {
  const ref = { queue: str(body['queue']), id: str(body['id']) };
  await v.hub.host.call(() => (which === 'retry' ? v.hub.host.api.retry(ref) : v.hub.host.api.dismiss(ref)));
  return which === 'retry' ? 'Trying it again.' : 'Dismissed.';
}

export async function hostRunNow(v: View, body: Record<string, unknown>): Promise<string> {
  const name = str(body['name']);
  if (!SCHEDULES.has(name)) throw new Refusal('Unknown schedule.');
  await v.hub.host.call(() => v.hub.host.api.runNow({ name: name as 'janitor' }));
  return 'Started; it shows below.';
}
