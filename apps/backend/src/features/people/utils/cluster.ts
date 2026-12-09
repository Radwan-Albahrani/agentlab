// Who is in the cluster: the owners of its agents and its admins, each by lower-cased address, once, in order.
import type { ClusterJson } from '@agentlab/platform/cluster';

export function peopleOf(c: Pick<ClusterJson, 'agents' | 'auth'>): string[] {
  const all = [...c.agents.map((a) => a.owner), ...c.auth.admins].map((e) => e.trim().toLowerCase());
  return [...new Set(all.filter(Boolean))].sort();
}
