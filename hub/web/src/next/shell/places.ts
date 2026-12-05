import type { Stack } from '../../api/types';
import type { Place } from '../ds/chrome';

/** The tabs: what waits on you, the work, and the two kinds of helpers. Search is the bar's last item. */
export const PLACES: Place[] = [
  { value: 'needs', label: 'Needs you', icon: 'inbox', to: '/next' },
  { value: 'docket', label: 'Docket', icon: 'board', to: '/next/docket' },
  { value: 'agents', label: 'Agents', icon: 'bot', to: '/next/agents', perf: 'tap-target' },
  { value: 'companions', label: 'Companions', icon: 'chat', to: '/next/companions' },
];

/** The machine's places: under More on a phone, in the sidebar on a desktop. */
export const MACHINE: Place[] = [
  { value: 'system', label: 'System', icon: 'server', to: '/next/system' },
  { value: 'design', label: 'Design system', icon: 'sparkle', to: '/next/design' },
];

/** A classic hub path's page in the new hub, '' when it has none yet (the classic page opens instead). */
export function nextPath(to: string): string {
  const m = /^\/(agents|companions|docket)(\/[^/?#]+)?$/.exec(to);
  return m ? `/next/${m[1]}${m[2] ?? ''}` : '';
}

/** An agent's own container: its stack's agent service, else the stack's first. */
export function agentContainer(stacks: Stack[] | undefined, agent: string): string {
  const stack = stacks?.find((s) => s.role === 'agent' && (s.label === agent || s.profile === agent || s.id.endsWith(agent)));
  return (stack?.containers.find((c) => c.service === 'agent') ?? stack?.containers[0])?.name ?? '';
}

/** The place a path belongs to: Channels sit under Companions. */
export function placeOf(path: string): string {
  const first = path.replace(/^\/next\/?/, '').split('/')[0] ?? '';
  if (first === '') return 'needs';
  if (first === 'channels') return 'companions';
  return first;
}
