// The compose files agentctl rendered from cluster.toml (read-only; edits belong in cluster.toml).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface Stack {
  id: string;
  modified: number;
}

export const composeFile = (rendered: string, sid: string): string =>
  join(rendered, 'compose', sid, 'docker-compose.yml');

// Every stack with a compose file, by name; a folder without one is no stack.
export function listed(rendered: string): Stack[] {
  let names: string[];
  try {
    names = readdirSync(join(rendered, 'compose')).sort();
  } catch {
    return [];
  }
  const out: Stack[] = [];
  for (const id of names) {
    try {
      const st = statSync(composeFile(rendered, id));
      if (st.isFile()) out.push({ id, modified: st.mtimeMs / 1000 });
    } catch {
      // a folder without a compose file
    }
  }
  return out;
}

export const readCompose = (rendered: string, sid: string): string => readFileSync(composeFile(rendered, sid), 'utf8');
