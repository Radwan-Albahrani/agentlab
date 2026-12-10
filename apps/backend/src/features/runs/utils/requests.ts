// What happens to a request after it is made: its dispatch job's tries (sent, missed, refused for good), and what the
// agent's reports show of it (done).
import { RUNNING } from '@agentlab/core/docket-model';
import type { RequestRow } from '@/features/runs/view.repository.ts';
import type { RunRow } from './rows.ts';

// Who asked, as the request names it: a person, or the board's own rules (a slot freed, a move, an archive).
export function causeOf(by: string): RequestRow['cause'] {
  return by.startsWith('person:') ? 'person' : 'board';
}

export const isOpen = (r: RequestRow): boolean => r.state === 'queued' || r.state === 'sent';

// What a report taken settles of the run's open requests, as `[request id, patch]`: a stop is done once the run is
// over; a start or resume once it is not; an answer once the run no longer asks what it answered.
export function settled(
  before: RunRow,
  after: RunRow,
  pending: readonly RequestRow[],
): { id: string; patch: Pick<Partial<RequestRow>, 'state' | 'why'> }[] {
  const over = !RUNNING.includes(after.stage) && after.stage !== 'stopping';
  const out: { id: string; patch: Pick<Partial<RequestRow>, 'state' | 'why'> }[] = [];
  for (const r of pending) {
    if (!isOpen(r)) continue;
    if (r.kind === 'stop' && r.payload.waitsOwner && over) {
      out.push({ id: r.id, patch: { state: 'refused', why: 'the run ended' } }); // nothing left to stop
      continue;
    }
    const answered =
      r.kind === 'decide' &&
      (after.stage !== before.stage || after.ask?.kind !== r.payload.ask || after.ask?.text !== r.payload.askText);
    const taken =
      (r.kind === 'stop' && !r.payload.waitsOwner && over) ||
      ((r.kind === 'start' || r.kind === 'resume') && RUNNING.includes(after.stage)) ||
      answered;
    if (taken) out.push({ id: r.id, patch: { state: 'done' } });
  }
  return out;
}
