import { useNavigate } from 'react-router';
import { useAgents } from '../../../shared/api/queries';
import { SegmentedControl, SegmentedControlItem } from '@agentlab/ui';

/** Companions and Channels share a tab: who helps you, and where they reach you. */
export function CompanionsOrChannels({ value }: { value: 'companions' | 'channels' }) {
  const navigate = useNavigate();
  return (
    <SegmentedControl
      aria-label="Show"
      value={value}
      onValueChange={(v) => {
        // a view of the same tab, as a segmented control is: it leaves no entry to go back through
        void navigate(v === 'channels' ? '/channels' : '/companions', { replace: true });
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
    (a.companions ?? []).map((c) => ({ ...c, agent: a.name, mine: a.mine === true })),
  );
  return { list, loading: agents.isPending };
}
