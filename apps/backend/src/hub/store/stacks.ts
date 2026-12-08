// The compose files agentctl rendered from cluster.toml (read-only; edits belong in cluster.toml).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Refusal } from '../../utils/answer.ts';

export interface Stack {
  id: string;
  modified: number;
}

export class Stacks {
  readonly rendered: string;

  constructor(rendered: string) {
    this.rendered = rendered;
  }

  private compose(sid: string): string {
    return join(this.rendered, 'compose', sid, 'docker-compose.yml');
  }

  list(): Stack[] {
    let names: string[];
    try {
      names = readdirSync(join(this.rendered, 'compose')).sort();
    } catch {
      return [];
    }
    const out: Stack[] = [];
    for (const id of names) {
      try {
        const st = statSync(this.compose(id));
        if (st.isFile()) out.push({ id, modified: st.mtimeMs / 1000 });
      } catch {
        // a folder without a compose file
      }
    }
    return out;
  }

  read(sid: string): string {
    if (!this.list().some((s) => s.id === sid)) throw new Refusal('Unknown stack.');
    return readFileSync(this.compose(sid), 'utf8');
  }
}
