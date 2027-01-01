// The status an agent means: its name or id, or what Linear and people call it (In Review, todo, cancelled).
import type { StatusRole } from '@agentlab/core/docket-model';
import type { StatusRow } from '@/features/boards/index.ts';

const MEANT: Record<string, StatusRole> = {
  todo: 'ready',
  unstarted: 'ready',
  inprogress: 'working',
  started: 'working',
  doing: 'working',
  inreview: 'review',
  reviewing: 'review',
  complete: 'done',
  completed: 'done',
  closed: 'done',
  cancelled: 'canceled',
};

export function statusMeant(rows: StatusRow[], ref: string): StatusRow | undefined {
  const want = ref.trim().toLowerCase();
  const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return (
    rows.find((s) => s.id.toLowerCase() === want || s.name.toLowerCase() === want) ??
    rows.find((s) => plain(want) !== '' && plain(s.name) === plain(want)) ??
    rows.find((s) => s.role !== null && s.role === MEANT[plain(want)])
  );
}

export function noStatus(rows: StatusRow[], ref: string): string {
  return `No status ${ref} on this board. It has: ${rows.map((s) => s.name).join(', ')}.`;
}
