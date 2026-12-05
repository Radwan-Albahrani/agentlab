import { useNavigate } from 'react-router';
import { useAgents } from '../../api/queries';
import { SegmentedControl, SegmentedControlItem } from '../ds';

/** Companions and Channels share a tab: who helps you, and where they reach you. */
export function CompanionsOrChannels({ value }: { value: 'companions' | 'channels' }) {
  const navigate = useNavigate();
  return (
    <SegmentedControl
      aria-label="Show"
      value={value}
      onValueChange={(v) => {
        void navigate(v === 'channels' ? '/next/channels' : '/next/companions');
      }}
    >
      <SegmentedControlItem value="companions">Companions</SegmentedControlItem>
      <SegmentedControlItem value="channels">Channels</SegmentedControlItem>
    </SegmentedControl>
  );
}

/** Every companion the viewer sees, with its agent, from the agents list. */
export function useCompanionList() {
  const agents = useAgents();
  const list = (agents.data?.agents ?? []).flatMap((a) =>
    (a.companions ?? []).map((c) => ({ ...c, agent: a.name, mine: a.mine !== false })),
  );
  return { list, loading: agents.isPending };
}
