// containers.json: the stacks and containers as the watcher last saw them. This feature writes it, and everyone else
// reads it through containersOf.
import { Containers } from '@agentlab/core/host';
import type { WatchFolder } from '../../../host/utils/watch-folder.ts';

const FILE = 'containers.json';

// The last snapshot, or undefined before the first (or when the file is not a snapshot).
export function containersOf(store: WatchFolder): Containers | undefined {
  const parsed = Containers.safeParse(store.load(FILE));
  return parsed.success ? parsed.data : undefined;
}

export function saveContainers(store: WatchFolder, containers: Containers): void {
  store.dump(FILE, containers);
}
