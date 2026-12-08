// An agent's code deploy without recreating its container: the releases folder is mounted into it (render.ts), the
// Accounts app runs from /opt/agentlab/app (a link to `releases/current`) and each command from its bundle in the
// release's bin/ (linked from /usr/local/bin). Only agentlab's own supervisor programs restart, so T3, the chats and
// everything else in the container keep running. Each program has a key (reload.ts records it): the files it runs.
import type { Cluster } from '../../../utils/config.ts';
import { deploy, release } from '../../stacks/index.ts';
import { codeKey, READY_S, STEADY_S, type Job, type Part } from './codekey.ts';
import { clock, run as runCommand, runAsync, type Sleep } from '../../../utils/util.ts';
import { hashTree } from '../../../utils/treehash.ts';

export const SUPERVISOR = ['supervisorctl', '-c', '/etc/agent-supervisord.conf'];
const ACCOUNTS_HEALTH = 'http://localhost:8790/health';

interface Program {
  name: string; // the supervisor program
  bin?: string; // its command's bundle in the release's bin/; else it runs the Accounts app
  optional?: boolean; // started only on demand: restarted only while it runs
}

export const PROGRAMS: Program[] = [
  { name: 'accounts' },
  { name: 'code-mode', optional: true },
  { name: 'agent-worker', bin: 'agent-worker' },
  { name: 'shim-sync', bin: 'agent-shim-sync' },
  { name: 'docker-proxy', bin: 'docker-on-demand' },
];

// The key of what a program runs in the release at `dir`: what its bundle was made from (a bundle holds the path of the
// release that built it, so its bytes differ from one release to the next), else its bytes; or the Accounts app's files.
export function programKey(dir: string, p: Program): string {
  if (p.bin) {
    const made = release.commandKey(dir, p.bin);
    return made ? hashTree(dir, [], ['command', p.name, made]) : hashTree(dir, [`${release.BIN}/${p.bin}`], p.name);
  }
  return codeKey(dir, { id: 'accounts', entry: release.entry('accounts'), reads: [release.migrations('accounts')] });
}

const supervisor = (container: string, ...args: string[]): string[] => [
  'docker',
  'exec',
  container,
  ...SUPERVISOR,
  ...args,
];

// A program's state and, when it runs, for how long (from `supervisorctl status`).
export function parseStatus(text: string): Record<string, { state: string; uptime: number }> {
  const out: Record<string, { state: string; uptime: number }> = {};
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+([A-Z]+)\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const up = /uptime (\d+):(\d+):(\d+)/.exec(m[3] ?? '');
    const uptime = up ? Number(up[1]) * 3600 + Number(up[2]) * 60 + Number(up[3]) : 0;
    out[m[1] ?? ''] = { state: m[2] ?? '', uptime };
  }
  return out;
}

function statuses(container: string, names: string[]): Record<string, { state: string; uptime: number }> {
  return parseStatus(runCommand(supervisor(container, 'status', ...names), { check: false })[1]);
}

// '' once every program runs and has stayed up STEADY_S, and Accounts answers; else why not.
async function ready(container: string, names: string[], sleep: Sleep): Promise<string> {
  const deadline = clock.now() + READY_S;
  let why = 'not started';
  for (;;) {
    const seen = statuses(container, names);
    const bad = names.filter((n) => seen[n]?.state !== 'RUNNING');
    const young = names.filter((n) => (seen[n]?.uptime ?? 0) < STEADY_S);
    if (bad.length) why = bad.map((n) => `${n} ${seen[n]?.state ?? 'is missing'}`).join(', ');
    else if (young.length) why = `${young.join(', ')} not steady yet`;
    else if (
      names.includes('accounts') &&
      runCommand(['docker', 'exec', container, 'curl', '-fs', '-o', '/dev/null', ACCOUNTS_HEALTH], { check: false })[0]
    ) {
      why = 'the Accounts page does not answer';
    } else {
      return '';
    }
    if (clock.now() >= deadline) {
      const log = runCommand(['docker', 'exec', container, 'tail', '-n', '15', '/home/agent/logs/accounts.log'], {
        check: false,
      })[1].slice(-600);
      return `${why} after ${READY_S} s${names.includes('accounts') ? `: ${log}` : ''}`;
    }
    await sleep(0.5);
  }
}

// Whether the container mounts the releases folder (an agent not recreated since the mount came keeps its own code).
function mountsReleases(container: string): boolean {
  const [rc, out] = runCommand(['docker', 'inspect', '-f', '{{range .Mounts}}{{.Destination}} {{end}}', container], {
    check: false,
  });
  return rc === 0 && out.split(/\s+/).includes(release.DIR);
}

// One job per agent running our image.
export function agentJobs(cfg: Cluster, dir: string): Job[] {
  return cfg.agents
    .filter((a) => !a.image)
    .map((a): Job => {
      const stack = `agentlab-agent-${a.id}`;
      const containers = (): string[] => deploy.containers(cfg, stack, 'agent');
      const parts: Part[] = PROGRAMS.map((p) => ({ id: `agent-${a.id}/${p.name}`, key: programKey(dir, p) }));
      return {
        id: `agent-${a.id}`,
        stack,
        parts,
        containers,
        runsRelease: () => containers().every(mountsReleases),
        restart: async (moved, sleep) => {
          const container = containers()[0];
          if (!container) return `agent ${a.id} has no running container`;
          const wanted = moved.map((p) => p.id.slice(p.id.indexOf('/') + 1));
          const seen = statuses(container, wanted);
          // a program started on demand that is not running starts from the release anyway
          const names = wanted.filter(
            (n) => !PROGRAMS.find((p) => p.name === n)?.optional || seen[n]?.state === 'RUNNING',
          );
          if (!names.length) return '';
          // side by side: one restart of several programs stops and starts them one after another, each stop waiting
          // for its program to end (up to its stopwaitsecs)
          const results = await Promise.all(
            names.map(async (n): Promise<[string, number, string]> => {
              const [rc, out] = await runAsync(supervisor(container, 'restart', n), { check: false, timeout: 120 });
              return [n, rc, out];
            }),
          );
          const failed = results.filter(([, rc]) => rc);
          if (failed.length) {
            return `restarting ${failed.map(([n]) => n).join(', ')} in agent ${a.id} failed: ${failed.map(([, , out]) => out.slice(-300)).join('; ')}`;
          }
          return await ready(container, names, sleep);
        },
      };
    });
}
