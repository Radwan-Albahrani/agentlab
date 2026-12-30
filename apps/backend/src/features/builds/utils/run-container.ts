// The container a build run gets: what it copies from the agent's own, every flag the host passes to docker, and how
// an end is read. The agent decides none of it.
import { posix } from 'node:path';
import {
  jobIp,
  RUN_AGENT_LABEL,
  RUN_ENV,
  RUN_LABEL,
  HOME_IN_AGENT,
  LOG_DIR,
  RUNS_DIR,
} from '@agentlab/core/build-runs';
import { SafeFolder } from '@agentlab/platform/files/safe';
import type { Runner } from '@/core/run.ts';

export const SLOT_LABEL = 'agentlab.build.slot';
export const CPU_SHARES = 512; // half an agent's (docker's default 1024)
export const OOM_SCORE = 500; // short of memory, the host takes a build before an agent's own programs
const PID_LIMIT = 16_384;
const NOT_FOUND = /no such (object|container)/i;

export interface Spec {
  image: string; // the image's id: pinned for the job
  user: string;
  runtime: string;
  hostname: string;
  binds: { source: string; target: string; ro: boolean }[];
}

export interface Inspected {
  Id: string;
  Image: string;
  Config: { User: string; Hostname: string; Env: string[] | null; Labels: Record<string, string> | null };
  HostConfig: { Runtime?: string };
  Mounts: { Type: string; Source: string; Destination: string; RW: boolean }[];
  State: { Status: string; ExitCode: number; OOMKilled: boolean };
}

// The container, null when there is none; throws when docker could not say.
export async function inspect(run: Runner, name: string): Promise<Inspected | null> {
  const { code, out } = await run(['docker', 'inspect', '--type', 'container', name]);
  if (code !== 0) {
    if (NOT_FOUND.test(out)) return null;
    throw new Error(`docker did not answer: ${out.slice(-200)}`);
  }
  return (JSON.parse(out) as Inspected[])[0] ?? null;
}

// The agent's own container, found by the home it mounts.
export async function agentContainer(run: Runner, home: string): Promise<Inspected | null> {
  const listed = await run(['docker', 'ps', '-q', '--no-trunc']);
  if (listed.code !== 0) throw new Error(`docker did not answer: ${listed.out.slice(-200)}`);
  const ids = listed.out.split(/\s+/).filter(Boolean);
  if (!ids.length) return null;
  const got = await run(['docker', 'inspect', ...ids]);
  if (got.code !== 0) throw new Error(`docker did not answer: ${got.out.slice(-200)}`);
  const wanted = home.replace(/\/+$/, '');
  return (
    (JSON.parse(got.out) as Inspected[]).find(
      (c) =>
        !c.Config.Labels?.[RUN_LABEL] &&
        c.Mounts.some((m) => m.Destination === HOME_IN_AGENT && m.Source.replace(/\/+$/, '') === wanted),
    ) ?? null
  );
}

// The firewall holds for `ip`: a job never starts at an address the rules don't name.
export async function firewalled(run: Runner, ip: string): Promise<boolean> {
  const { code, out } = await run(['nft', 'list', 'set', 'inet', 'agentlab', 'agents']);
  return code === 0 && out.split(/[^0-9.]+/).includes(ip);
}

// The containers build runs have now, ended ones included.
export async function listed(run: Runner): Promise<{ id: string; agent: string; slot: number }[]> {
  const format = `{{.Label "${RUN_LABEL}"}}\t{{.Label "${RUN_AGENT_LABEL}"}}\t{{.Label "${SLOT_LABEL}"}}`;
  const { code, out } = await run(['docker', 'ps', '-a', '--filter', `label=${RUN_LABEL}`, '--format', format]);
  if (code !== 0) throw new Error(`docker did not answer: ${out.slice(-200)}`);
  return out
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      const [id = '', agent = '', slot = '0'] = l.split('\t');
      return { id, agent, slot: Number(slot) };
    });
}

export function specOf(c: Inspected): Spec {
  return {
    image: c.Image,
    user: c.Config.User,
    runtime: c.HostConfig.Runtime ?? '',
    hostname: c.Config.Hostname,
    binds: c.Mounts.filter((m) => m.Type === 'bind' && !m.Source.endsWith('docker.sock')).map((m) => ({
      source: m.Source,
      target: m.Destination,
      ro: !m.RW,
    })),
  };
}

// Why `cwd` can't be a job's folder, or '': it must be a real folder below a writable mount, reached through no link.
export function folderRefusal(spec: Spec, cwd: string): string {
  const outside = 'the folder must be inside your home, workspace or another folder you can write';
  if (posix.normalize(cwd) !== cwd || cwd.includes('/../')) return outside;
  const under = spec.binds
    .filter((b) => cwd === b.target || cwd.startsWith(`${b.target}/`))
    .toSorted((a, b) => b.target.length - a.target.length)[0];
  if (!under || under.ro) return outside;
  try {
    using _folder = new SafeFolder(under.source, cwd.slice(under.target.length));
    return '';
  } catch {
    return 'the folder is missing or reached through a link';
  }
}

export const containerName = (id: string): string => `agentlab-build-${id.replaceAll('~', '_')}`;
export const logInAgent = (id: string): string => posix.join(HOME_IN_AGENT, RUNS_DIR, LOG_DIR, `${id}.log`);

// The env-file's text: the agent container's own variables, the few the caller named on top, then the job's marks.
export function envFile(own: readonly string[], asked: Record<string, string>, id: string): string {
  const env = new Map<string, string>();
  for (const line of own) {
    const at = line.indexOf('=');
    if (at > 0 && !line.includes('\n')) env.set(line.slice(0, at), line.slice(at + 1));
  }
  for (const [name, value] of Object.entries(asked)) env.set(name, value);
  env.set(RUN_ENV, id);
  return [...env].map(([name, value]) => `${name}=${value}\n`).join('');
}

export interface Launch {
  id: string;
  agent: string;
  subnet: string;
  slot: number;
  spec: Spec;
  command: readonly string[];
  cwd: string;
  memoryMb: number;
  cpus: number;
  pids: number;
  envPath: string;
  attempt: number;
  why: string; // why it runs again, '' on the first try
}

// A retried job's log says so; the command's own output goes to the same file.
const SHELL = 'exec >>"$1" 2>&1; [ "$2" = 1 ] || echo "--- run again (try $2): $3 ---"; shift 3; exec "$@"';

export function runArgs(o: Launch): string[] {
  const { spec } = o;
  return [
    'docker',
    'run',
    '--detach',
    '--name',
    containerName(o.id),
    '--label',
    `${RUN_LABEL}=${o.id}`,
    '--label',
    `${RUN_AGENT_LABEL}=${o.agent}`,
    '--label',
    `${SLOT_LABEL}=${o.slot}`,
    '--network',
    `agentlab-${o.agent}`,
    '--ip',
    jobIp(o.subnet, o.slot), // in the firewall's set, like the agent's own address
    '--hostname',
    spec.hostname,
    '--cgroup-parent',
    'agentlab.slice',
    '--memory',
    `${o.memoryMb}m`,
    '--memory-swap',
    `${o.memoryMb}m`,
    '--cpus',
    String(o.cpus),
    '--cpu-shares',
    String(CPU_SHARES),
    '--pids-limit',
    String(o.pids || PID_LIMIT),
    '--oom-score-adj',
    String(OOM_SCORE),
    '--shm-size',
    '1g',
    '--init',
    '--restart',
    'no',
    '--no-healthcheck', // the image's asks for the agent's own services
    '--security-opt',
    'no-new-privileges',
    ...(spec.runtime && spec.runtime !== 'runc' ? ['--runtime', spec.runtime] : []),
    ...(spec.user ? ['--user', spec.user] : []),
    '--workdir',
    o.cwd,
    '--env-file',
    o.envPath,
    ...spec.binds.flatMap((b) => ['--volume', `${b.source}:${b.target}${b.ro ? ':ro' : ''}`]),
    '--entrypoint',
    '/bin/bash',
    spec.image,
    '-c',
    SHELL,
    'build',
    logInAgent(o.id),
    String(o.attempt),
    o.why,
    ...o.command,
  ];
}

// Why an ended container was stopped from outside and is worth running again; '' when the command ended on its own.
export function interruption(state: Inspected['State'], rebooted: boolean): string {
  if (state.ExitCode === 0 && state.Status === 'exited') return '';
  if (rebooted) return 'the machine restarted';
  if (state.OOMKilled) return 'it ran out of memory';
  if (state.ExitCode === 137) return 'it was killed (the machine was short of memory, or Docker restarted)';
  if (state.ExitCode === 143) return 'it was stopped';
  return '';
}
