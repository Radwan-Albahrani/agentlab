// The host's jobs on the Manage page: a job's log, the schedules, a failed job tried again or dismissed, a schedule run
// now. Each goes to the host's own jobs API; a Refusal carries the reason for the person.
import { asString as str } from '@agentlab/platform/utils/json';
import type { View } from '@/features/display/index.ts';
import { Refusal } from '@/core/answer.ts';

const SCHEDULES = new Set(['janitor', 'backup', 'update', 'deps-upgrade']);

export const hostLog = (v: View, id: string): Promise<{ text: string }> =>
  v.services.host.call(() => v.services.host.api.jobLog({ id }));

export const hostSchedules = (v: View): Promise<unknown> =>
  v.services.host.call(() => v.services.host.api.schedules({}));

export async function hostAgain(v: View, which: string, body: Record<string, unknown>): Promise<string> {
  const ref = { queue: str(body['queue']), id: str(body['id']) };
  if (which === 'retry') {
    await v.services.host.call(() => v.services.host.api.retry(ref));
    return 'Trying it again.';
  }
  const older = Array.isArray(body['older']) ? body['older'].map(str) : [];
  for (const id of [...older, ref.id])
    await v.services.host.call(() => v.services.host.api.dismiss({ queue: ref.queue, id }));
  return 'Dismissed.';
}

export async function hostRunNow(v: View, body: Record<string, unknown>): Promise<string> {
  const name = str(body['name']);
  if (!SCHEDULES.has(name)) throw new Refusal('Unknown schedule.');
  await v.services.host.call(() => v.services.host.api.runNow({ name: name as 'janitor' }));
  return 'Started; it shows below.';
}
