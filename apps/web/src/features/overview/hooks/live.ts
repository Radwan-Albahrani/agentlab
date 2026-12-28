import { useNav, useNowBoard } from '@/shared/api/queries';
import { useNow } from '@agentlab/ui';
import { liveList, type Live } from '@/features/overview/utils/live';
import { hostNames } from '@/shared/utils/hostAgent';

/** What goes on right now: issue runs, watches, reviews and the rest, and the agents' other chats. */
export function useLive(): { live: Live[]; loading: boolean } {
  const now = useNowBoard();
  const hosts = hostNames(useNav().data?.agents);
  const at = useNow();
  return { live: liveList(now.data, hosts, at), loading: now.isPending };
}
