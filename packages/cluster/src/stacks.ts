// The stacks agentlab names after an agent or a companion, and the name a companion goes by: one rule for the hub's
// pages and the host's alerts.
import type { ClusterJson } from './schema.ts';

export const AGENT_STACK = 'agentlab-agent-';
export const COMPANION_STACK = 'agentlab-companion-';

export function displayName(c: Pick<ClusterJson, 'companions'>, name: string): string {
  const found = c.companions.find((x) => x.name === name);
  return found?.display_name || name.charAt(0).toUpperCase() + name.slice(1);
}
