import { useAct } from '../../api/useAct';
import type { Confirm } from '../../lib/feedback';

export function useAccountAct(agent: string) {
  const act = useAct();
  return (body: Record<string, unknown>, confirm?: Confirm) =>
    act(`/api/agents/${agent}/accounts/act`, body, { confirm, quiet: true });
}
