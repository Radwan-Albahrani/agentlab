import { useState } from 'react';
import type { IssueCard as DocketCard } from '@agentlab/core/docket';
import { MergedWatch } from '@/features/docket/components/MergedWatch';
import { useWatches } from '@/shared/api/queries';
import { useAct } from '@/shared/hooks/act';
import { watchOfPr } from '@/shared/utils/watch';

/** Render it for a card with a `watcher`; nothing while (or when) that agent's watches can't be read. */
export function MergedWork({ card }: { card: Pick<DocketCard, 'watcher' | 'pr'> }) {
  const { watcher, pr } = card;
  const read = useWatches(watcher, watcher !== '').data;
  const act = useAct();
  const [busy, setBusy] = useState(false);
  if (!pr || !read) return null;
  const found = watchOfPr(read, pr);
  const start = async () => {
    setBusy(true);
    await act(`/api/agents/${watcher}/watches/start`, { pr: pr.url });
    setBusy(false);
  };
  return (
    <MergedWatch
      watch={
        found
          ? { to: `/agents/${watcher}?watch=${encodeURIComponent(found.id)}#watches`, label: found.pill.label }
          : undefined
      }
      busy={busy}
      onStart={() => void start()}
    />
  );
}
