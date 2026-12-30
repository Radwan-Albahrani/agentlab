// The host's side of a build run's files: what it writes into the agent's home (through SafeFolder, the folder is the
// agent's) and what it keeps for itself.
import { join } from 'node:path';
import { RUNS_DIR, STATE_DIR, type RunState } from '@agentlab/core/build-runs';
import { SafeFolder } from '@agentlab/platform/files/safe';
import type { Paths } from '@/core/utils/host-settings.ts';

// The root-only folder of each job's environment (it holds the agent's own secrets).
export const keptDir = (paths: Paths): string => join(paths.state, 'builds');
export const askedFile = (paths: Paths, id: string): string => join(keptDir(paths), `${id}.asked.json`);
export const envPathOf = (paths: Paths, id: string): string => join(keptDir(paths), `${id}.env`);
// Where the throttle's broker looks for the host's own jobs.
export const spoolDir = (paths: Paths): string => join(paths.throttle, 'builds');

export const short = (command: readonly string[]): string => {
  const line = command.join(' ').replaceAll(/\s+/g, ' ');
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
};

export function writeState(home: string, state: RunState): void {
  using folder = new SafeFolder(home, `${RUNS_DIR}/${STATE_DIR}`, { create: true });
  folder.writeJsonFile(`${state.name}.json`, state);
}
