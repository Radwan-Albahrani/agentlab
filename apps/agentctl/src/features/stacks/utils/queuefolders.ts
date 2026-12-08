// Every stack's queue folder on the host, made before its stack is deployed: Docker would otherwise create a missing
// bind mount as root, and a Valkey that runs as its own uid could not open its socket there.
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import type { Cluster } from '../../../utils/config.ts';
import * as render from './render.ts';
import { chown, type Plan } from '../../../utils/util.ts';

// A stack's queue folder: its socket and append-only files, owned by the uid its Valkey runs as, private to it (or to
// its group, for a queue other stacks use).
export async function queueFolders(cfg: Cluster, plan: Plan): Promise<void> {
  for (const { name, uid, gid, mode } of render.queues(cfg)) {
    const path = render.queueDir(cfg, name);
    let ok = false;
    try {
      const st = statSync(path);
      ok = st.isDirectory() && st.uid === uid && st.gid === gid && (st.mode & 0o777) === mode;
    } catch {
      ok = false;
    }
    if (ok) continue;
    await plan.do(`create the ${name} queue's folder ${path}`, null, () => {
      mkdirSync(path, { recursive: true, mode });
      chown(path, uid, gid);
      chmodSync(path, mode);
    });
  }
}
