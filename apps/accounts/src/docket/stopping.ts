// Docket's loops (pipeline steps, mention runs) end once the service stops: they let go of their job, which goes back
// in line under a worker to follow its chat after the restart, and read nothing more.
import { idle, ReleasedError } from '@agentlab/platform/queue';

export function going(stopped: AbortSignal): void {
  if (stopped.aborted) throw new ReleasedError();
}

// Waits ms, cut short when the service stops.
export async function pause(stopped: AbortSignal, ms: number): Promise<void> {
  await idle(ms, stopped);
  going(stopped);
}
