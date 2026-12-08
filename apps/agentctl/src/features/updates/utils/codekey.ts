// What reload.ts and agentreload.ts share: the key of the files something runs in a release, and what a reload restarts.
import { workspaceMembers } from '@agentlab/platform/workspace';
import { importedFiles } from '@agentlab/platform/imports';
import { hashTree } from '../../../utils/treehash.ts';
import type { Sleep } from '../../../utils/util.ts';

export const READY_S = 90; // a restarted unit has this long to come up healthy
export const STEADY_S = 3; // and must stay up this long, with no restart of its own
export const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

// What a unit runs in a release: its entry file and the folders it reads at run time (its migrations, the web bundle).
export interface Runs {
  id: string;
  entry: string;
  reads: string[];
}

// The key of what `unit` runs in the release folder `dir`: the install's files, every manifest, the files its entry
// reaches through its imports (the backend's other deploy targets and the packages it does not import are no change)
// and the folders it reads.
export function codeKey(dir: string, unit: Runs): string {
  const manifests = workspaceMembers(dir).map((m) => `${m.dir}/package.json`);
  return hashTree(dir, [...WORKSPACE_FILES, ...manifests, ...importedFiles(dir, [unit.entry]), ...unit.reads], unit.id);
}

// One thing a job runs from the release, by the id code.json records it under, and the key of the files it runs.
export interface Part {
  id: string;
  key: string;
}

// What is restarted together: a service's container, or the programs of an agent's container.
export interface Job {
  id: string;
  stack: string;
  parts: Part[];
  containers: () => string[]; // its running containers
  runsRelease: () => boolean; // false: its container still carries its own code (an agent not recreated yet)
  restart: (parts: Part[], sleep: Sleep) => Promise<string>; // '' once they are up, else why not
}
