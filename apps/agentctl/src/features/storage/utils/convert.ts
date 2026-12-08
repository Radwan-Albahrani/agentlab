// Hands-off ext4 -> btrfs conversion of an agent disk (disks.ts): `apply` starts it as a background job and goes on,
// and nobody has to do anything else. The job (`agentctl storage convert <disk>`, run as the transient unit
// agentlab-convert-<disk> at idle disk and CPU priority) copies the disk into a new btrfs image while everything runs,
// and swaps the images only while the disk's agents are idle, stopping them just for the seconds the last changes and
// the remount take: no T3 turn is cut off.
//
// Its state (<data>/state/convert-<disk>.json) moves along CONVERT; each move but to starting is an event on the hub's
// feed:
//   starting   -> copying    apply launched the job (it checks the job came up, and says so)
//              -> blocked
//              -> paused     the job never came up: why is the unit's last words
//   copying    -> waiting    the bulk is copied; the agents are waited for
//              -> paused     no room above the host's reserve, or the copy failed: why is kept
//   waiting    -> switching  every agent on the disk idle: the last changes, then the swap
//              -> copying    still busy after CATCH_UP_S: another pass keeps the last changes small
//              -> paused
//   switching  -> done       the btrfs image took the ext4 one's place
//              -> paused     anything before the swap leaves the ext4 disk as it was
//   paused     -> starting   the next apply (or the hub's Retry) starts the job again; the copy so far is resumed
//              -> copying    the job run by hand
//              -> blocked    a tool the conversion runs is missing (btrfs-progs): nothing starts
//   blocked    -> copying    the next apply or update installed it and starts the job again
//   done        final
// The host keeps its reserve ([storage] host_reserve) throughout. While a pass copies, the state file also holds how far
// it got (copied, rate, eta, pass), every PROGRESS_S; while waiting, which agents are mid-turn (busy).
import { mkdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { client } from '@agentlab/core';
import { host } from '@agentlab/core/host';
import { replaceFile } from '@agentlab/platform/files/safe';
import { refused } from '../../agents/index.ts';
import { DEFAULT_PATH, hostSocket, type Cluster } from '../../../utils/config.ts';
import { deploy } from '../../stacks/index.ts';
import * as disks from './disks.ts';
import { close, openLock, record, tryExclusive } from '../../../utils/lock.ts';
import { IllegalStateError, machine, moveTo } from '../../../utils/machine.ts';
import {
  CHECKOUT,
  clock,
  exists,
  Failed,
  isFile,
  isObject,
  LOCK,
  loadJson,
  Plan,
  run,
  say,
  self,
  warn,
  which,
  writeJson,
  type Sleep,
} from '../../../utils/util.ts';

export type State = 'starting' | 'copying' | 'waiting' | 'switching' | 'paused' | 'blocked' | 'done';
export const CONVERT = machine<State>('conversion', {
  starting: ['copying', 'blocked', 'paused'],
  copying: ['waiting', 'paused'],
  waiting: ['switching', 'copying', 'paused'],
  switching: ['done', 'paused'],
  paused: ['starting', 'copying', 'blocked'],
  blocked: ['copying'],
  done: [],
});
// everything: hardlinks, ACLs, extended attributes, sparse files; progress2: the pass's bytes so far on stdout
export const COPY = ['rsync', '-aHAXS', '--numeric-ids', '--info=progress2'];
// The commands the conversion runs that a host may lack, and their packages (all in preflight.BASE).
export const TOOLS: Record<string, string> = {
  'mkfs.btrfs': 'btrfs-progs',
  btrfs: 'btrfs-progs',
  rsync: 'rsync',
  chattr: 'e2fsprogs',
};
// The idle I/O class needs BFQ, which WSL's disks don't use; these keep a live pass gentle anyway: the job's page
// cache capped, and its rate capped. The last pass, with the agents stopped, runs uncapped.
export const CACHE = '2G';
export const CACHE_MAX = '3G'; // its page cache is given back above CACHE; this only stops a runaway
export const LIVE_RATE = ['--bwlimit=100m'];
export const COPY_FOR_S = 12 * 3600;
export const WATCH_S = 5; // how often a copy checks the host's free space against its reserve
export const IDLE_POLL_S = 60;
export const CATCH_UP_S = 3600; // agents busy this long: another live pass, so the stopped one stays short
export const WAIT_FOR_S = 7 * 86400; // agents never idle for a week: paused, tried again on a later apply
export const PROGRESS_S = 10; // how often a pass saves how far it got
export const LAUNCH_WAIT_S = 10; // how long apply waits to see the job come up

export interface Progress {
  state: State;
  at: number;
  why: string;
  data: number; // bytes on the ext4 disk when the copy began
  started: number;
  copied?: number; // bytes this pass copied so far (rsync's count, before compression)
  rate?: number; // bytes/s lately
  eta?: number; // s left, 0 unknown
  passes?: number; // this pass's number: 1 the bulk copy, more the catch-up passes
  fresh?: boolean; // this pass started on an empty image: copied / data is how far it is
  busy?: string[]; // while waiting: the agents mid-turn
}

export interface Launch {
  disk: string;
  started: boolean;
  why: string;
}

export function unitName(disk: string): string {
  return `agentlab-convert-${disk}`;
}

function pathOf(cfg: Cluster, disk: string): string {
  return `${cfg.data}/state/convert-${disk}.json`;
}

export function progress(cfg: Cluster, disk: string): Progress | null {
  const got = loadJson(pathOf(cfg, disk));
  return isObject(got) && typeof got['state'] === 'string' ? (got as unknown as Progress) : null;
}

function minutes(s: number): string {
  return s < 5400 ? `${Math.max(1, Math.round(s / 60))} min` : `${(s / 3600).toFixed(0)} h`;
}

// The one line `agentctl status` and doctor print (the hub words it the same way); '' once done.
export function line(p: Progress, running: boolean): string {
  const head = 'ext4 → btrfs · ';
  const { state } = p;
  if (['starting', 'copying', 'waiting', 'switching'].includes(state) && !running) {
    return `${head}Stopped (interrupted): the next agentctl apply resumes it`;
  }
  switch (state) {
    case 'starting':
      return `${head}Starting`;
    case 'copying': {
      const copied = p.copied ?? 0;
      const n = p.passes ?? 1;
      if (!p.fresh || !p.data) return `${head}Catching up (pass ${n}) · ${(copied / 2 ** 30).toFixed(1)} GB so far`;
      const eta = p.eta ?? 0;
      const left = eta ? ` · ~${minutes(eta)} left` : '';
      const pct = Math.min(99, Math.floor((100 * copied) / p.data));
      return `${head}Copying ${pct}% · ${(copied / 2 ** 30).toFixed(0)} of ${(p.data / 2 ** 30).toFixed(0)} GB${left}`;
    }
    case 'waiting': {
      const busy = p.busy ?? [];
      return `${head}Copied · switches when its agents are idle${busy.length ? ` (${busy.join(', ')} mid-turn)` : ''}`;
    }
    case 'switching':
      return `${head}Switching (back in seconds)`;
    case 'paused':
      return `${head}Paused: ${p.why || 'stopped'} · sudo agentctl apply retries`;
    case 'blocked':
      return `${head}Waiting for ${p.why} · sudo agentctl update installs it`;
    case 'done':
      return '';
  }
}

// Every conversion under way: disk -> [moving along (not stopped, paused or blocked), its line].
export function lines(cfg: Cluster): Map<string, [boolean, string]> {
  const out = new Map<string, [boolean, string]>();
  let units: disks.Unit[];
  try {
    units = disks.units(cfg);
  } catch (error) {
    if (error instanceof Failed) return out; // sizes it cannot work out: doctor says why
    throw error;
  }
  for (const u of units) {
    const p = progress(cfg, u.name);
    const running = active(u.name);
    const text = p ? line(p, running) : '';
    if (p && text) out.set(u.name, [running && p.state !== 'paused' && p.state !== 'blocked', text]);
  }
  return out;
}

function save(cfg: Cluster, disk: string, p: Progress): void {
  mkdirSync(dirname(pathOf(cfg, disk)), { recursive: true });
  writeJson(pathOf(cfg, disk), p);
}

// Along CONVERT, saved, and told on the hub's feed; anything else throws.
export async function move(cfg: Cluster, disk: string, p: Progress, state: State, why = ''): Promise<void> {
  p.state = moveTo(CONVERT, p.state, state);
  p.at = clock.now();
  p.why = why;
  save(cfg, disk, p);
  if (state === 'starting') return; // apply says whether it came up, then the job's own moves follow
  const titles: Record<Exclude<State, 'starting'>, string> = {
    copying: `${disk} disk: copying to btrfs (in the background, nothing stops)`,
    waiting: `${disk} disk: copied; switches to btrfs the next time its agents are idle`,
    switching: `${disk} disk: switching to btrfs (its agents are idle; back in seconds)`,
    paused: `${disk} disk: btrfs conversion paused`,
    blocked: `${disk} disk: btrfs conversion waits for ${why} (not installed yet; nothing was copied)`,
    done: `${disk} disk is btrfs now`,
  };
  const fix = 'the next agentctl update or apply installs it, then the copy starts by itself';
  await event(cfg, titles[state], state === 'blocked' ? fix : why, state !== 'paused');
}

// A line on the hub's event feed, through the host's API: the host writes the feed's file and nobody else does.
export async function event(cfg: Cluster, title: string, detail = '', ok = true): Promise<void> {
  try {
    const api = client({ event: host.event }, { base: 'http://host', unix: hostSocket(cfg), timeoutMs: 3000 });
    await api.event({ kind: 'storage', title: title.slice(0, 300), detail: detail.slice(0, 1000), ok });
  } catch {
    // the feed is a courtesy: a conversion never stops for it (the host is down or being updated)
  }
}

export function active(disk: string): boolean {
  const state = run(['systemctl', 'is-active', unitName(disk)], { check: false })[1].trim();
  return state === 'active' || state === 'activating';
}

// From apply: the background job for an ext4 disk the config wants on btrfs, unless one already runs; whether it came
// up (null: nothing launched, or a dry run).
export async function start(
  cfg: Cluster,
  u: disks.Unit,
  plan: Plan,
  configPath: string = DEFAULT_PATH,
  sleep: Sleep = clock.sleep,
): Promise<Launch | null> {
  if (active(u.name)) return null;
  const p = progress(cfg, u.name);
  if (p && ['starting', 'copying', 'waiting', 'switching'].includes(p.state)) {
    await move(cfg, u.name, p, 'paused', 'interrupted (the host restarted?)'); // a job that died (a reboot): resumed
  }
  const got = await plan.do(
    `convert the ${u.name} disk to btrfs in the background (no stop until its agents are idle)`,
    null,
    () => launch(cfg, u.name, configPath, sleep),
  );
  return isObject(got) ? (got as unknown as Launch) : null;
}

// `agentctl storage convert <disk> --start` (the hub's Retry): the job started as apply would.
export async function retry(cfg: Cluster, disk: string, configPath: string): Promise<Launch> {
  const u = disks.units(cfg).find((x) => x.name === disk);
  if (!u) throw new Failed(`no disk ${disk}`);
  if (disks.fsType(u.image) !== 'ext4') throw new Failed(`the ${disk} disk is not ext4: nothing to convert`);
  return (await start(cfg, u, new Plan(false), configPath)) ?? { disk, started: true, why: 'it runs already' };
}

// The job in its own unit, then a look that it came up: the state file leaves starting, or the unit still runs after
// LAUNCH_WAIT_S. Said either way; one that never came up is paused with the unit's last words.
export async function launch(
  cfg: Cluster,
  disk: string,
  configPath: string,
  sleep: Sleep = clock.sleep,
): Promise<Launch> {
  let p = progress(cfg, disk);
  if (p === null || p.state === 'done') {
    p = { state: 'starting', at: clock.now(), why: '', data: 0, started: clock.now() };
    save(cfg, disk, p); // the hub shows it from now on
  } else if (p.state === 'paused') {
    await move(cfg, disk, p, 'starting');
  }
  run(['systemctl', 'reset-failed', unitName(disk)], { check: false });
  const [rc, out] = run(
    [
      'systemd-run',
      '--unit',
      unitName(disk),
      '--collect',
      '-p',
      'IOSchedulingClass=idle',
      '-p',
      'Nice=19',
      '-p',
      'Slice=agentlab.slice',
      '-p',
      `MemoryHigh=${CACHE}`,
      '-p',
      `MemoryMax=${CACHE_MAX}`,
      '-p',
      'MemorySwapMax=0',
      `--setenv=AGENTLAB_CHECKOUT=${CHECKOUT}`,
      ...self(),
      '--config',
      resolve(configPath),
      'storage',
      'convert',
      disk,
    ],
    { check: false },
  );
  let waited = 0;
  let up = rc === 0;
  while (up && waited < LAUNCH_WAIT_S) {
    const now = progress(cfg, disk);
    if (now && now.state !== 'starting' && now.state !== 'blocked') break;
    up = active(disk);
    await sleep(0.5);
    waited += 0.5;
  }
  const now = progress(cfg, disk) ?? p;
  if (['copying', 'waiting', 'switching'].includes(now.state) || (up && active(disk))) {
    say(`  ${disk} disk: conversion started: watch it on the hub's Storage page or \`agentctl status\``);
    return { disk, started: true, why: '' };
  }
  const why =
    now.state === 'blocked'
      ? `waits for ${now.why} (the next agentctl update installs it)`
      : now.state === 'paused' && now.why
        ? now.why
        : lastWords(disk, out);
  if (now.state === 'starting') await move(cfg, disk, now, 'paused', `the job did not start: ${why}`);
  warn(`${disk} disk: conversion did NOT start: ${why}`);
  return { disk, started: false, why };
}

// Why a job that should have run did not: systemd-run's error, else the end of the unit's journal.
function lastWords(disk: string, launchOut: string): string {
  const [, log] = run(['journalctl', '-u', unitName(disk), '-n', '6', '--no-pager', '-o', 'cat'], { check: false });
  const said = `${launchOut}\n${log}`.split('\n').filter((x) => x.trim() && !x.includes('No entries'));
  return said.slice(-3).join(' / ').slice(-300) || `it exited at once (journalctl -u ${unitName(disk)})`;
}

// The background job: copying -> waiting -> switching -> done, or paused with why; blocked without TOOLS.
export async function job(cfg: Cluster, disk: string, sleep: Sleep = clock.sleep): Promise<void> {
  const u = disks.units(cfg).find((x) => x.name === disk);
  if (!u) throw new Failed(`no disk ${disk}`);
  if (disks.fsType(u.image) === 'btrfs') return;
  let p = progress(cfg, disk);
  if (p === null || p.state === 'done')
    p = { state: 'paused', at: clock.now(), why: '', data: 0, started: clock.now() };
  const s = new Staged(u);
  const missing = [
    ...new Set(
      Object.entries(TOOLS)
        .filter(([tool]) => !which(tool))
        .map(([, pkg]) => pkg),
    ),
  ].sort();
  if (missing.length) {
    // checked before anything is made or copied
    s.discardUnmade();
    if (p.state === 'paused' || p.state === 'starting') await move(cfg, disk, p, 'blocked', missing.join(', '));
    warn(`${disk} disk: btrfs conversion waits for ${missing.join(', ')}: sudo agentctl update installs it`);
    return;
  }
  try {
    if (['starting', 'paused', 'blocked'].includes(p.state)) await move(cfg, disk, p, 'copying');
    if (p.state === 'copying') {
      const floor = room(cfg, u); // before the new image takes any space
      p.data = disks.io.usage(u.mount)?.used ?? 0;
      const fresh = !exists(s.image) || disks.fsType(s.image) !== 'btrfs';
      s.ready();
      for (const a of cfg.agents) {
        // flagged before the copy writes them: the databases arrive without copy-on-write
        if (!u.stacks.includes(`agentlab-agent-${a.id}`)) continue;
        for (const sub of disks.NOCOW)
          refused(() => {
            disks.nocow(s.mount, `${relative(u.mount, a.path)}/${sub}`);
          });
      }
      p.passes = 0;
      await s.copy(false, floor, sleep, meter(cfg, disk, p, fresh));
      await move(cfg, disk, p, 'waiting', `${(p.data / 2 ** 30).toFixed(0)} GiB copied`);
    }
    s.ready(); // mounted again if the job came back to a copy made before
    for (;;) {
      // a turn that starts just before the switch sends it back to waiting, nothing stopped
      await waitIdle(cfg, u, s, p, sleep);
      if (await switchOver(cfg, u, s, p, sleep)) return;
    }
  } catch (error) {
    if (!(error instanceof Failed) && !(error instanceof IllegalStateError)) throw error;
    if (p.state !== 'paused') await move(cfg, disk, p, 'paused', error.message.slice(0, 300));
    warn(`${disk} disk: conversion paused: ${error.message}`);
  }
}

export type Seen = (copied: number, seconds: number) => void; // bytes copied so far, seconds into the pass

// A new live pass's progress keeper: the bytes so far, the rate over the last stretch and the time left, saved every
// PROGRESS_S (a small file write: the copy never waits on it).
export function meter(cfg: Cluster, disk: string, p: Progress, fresh: boolean): Seen {
  Object.assign(p, { passes: (p.passes ?? 0) + 1, fresh, copied: 0, rate: 0, eta: 0 });
  save(cfg, disk, p);
  let lastBytes = 0;
  let lastAt = 0;
  return (copied, s) => {
    if (s - lastAt < PROGRESS_S) return;
    const now = (copied - lastBytes) / (s - lastAt);
    const rate = p.rate ? 0.5 * p.rate + 0.5 * now : now; // smoothed: rsync's flow is bursty
    const left = fresh ? p.data - copied : 0; // a catch-up pass copies only what changed: no telling the end
    Object.assign(p, { copied, rate: Math.round(rate), eta: left > 0 && rate > 0 ? Math.round(left / rate) : 0 });
    lastBytes = copied;
    lastAt = s;
    save(cfg, disk, p);
  };
}

// rsync's --info=progress2 lines ('  1,234,567  42%  10.5MB/s  0:01:23 (xfr#9, to-chk=1/20)', \r-ended): the bytes so
// far, or null for a line that says none.
export function progressBytes(lineText: string): number | null {
  const head = lineText.trim().split(/\s+/)[0] ?? '';
  const digits = head.replaceAll(',', '').replaceAll('.', '');
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

// The host's reserve in bytes, once it is sure a copy of the disk fits above it.
function room(cfg: Cluster, u: disks.Unit): number {
  const use = disks.io.usage(u.mount);
  const hostUse = disks.io.usage(dirname(u.image));
  const floor = hostUse ? disks.reserveBytes(cfg, hostUse.size) : 0;
  if (!use || !hostUse || hostUse.avail - use.used * disks.HEADROOM < floor) {
    const data = use ? `${(use.used / 2 ** 30).toFixed(0)} GiB` : 'its data';
    throw new Failed(
      `the host needs room for a copy of ${data} and still its reserve (${(floor / 2 ** 30).toFixed(0)} GiB)`,
    );
  }
  return floor;
}

// A copy run: the rsync process the job watches; tests replace it.
export interface CopyProcess {
  exited: Promise<number>;
  kill(): void;
  lines(onLine: (text: string) => void): Promise<void>; // stdout, line by line (\r or \n)
  errors(): Promise<string>; // stderr's last lines
}

export const spawner = {
  copy(cmd: string[]): CopyProcess {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
    return {
      exited: proc.exited,
      kill: () => {
        proc.kill('SIGKILL');
      },
      lines: async (onLine) => {
        let rest = '';
        const decoder = new TextDecoder();
        for await (const chunk of proc.stdout) {
          const parts = (rest + decoder.decode(chunk, { stream: true })).split(/[\r\n]/);
          rest = parts.pop() ?? '';
          for (const part of parts) onLine(part);
        }
        if (rest) onLine(rest);
      },
      errors: async () => (await new Response(proc.stderr).text()).split('\n').slice(-10).join('\n'),
    };
  },
};

// The new btrfs image (<image>.btrfs), mounted beside the disk (<mount>.btrfs) while it is filled: made the first time,
// the same one (its copy so far) after an interruption.
export class Staged {
  readonly name: string;
  readonly old: string;
  readonly src: string;
  readonly image: string;
  readonly mount: string;
  readonly host: string;

  constructor(u: disks.Unit) {
    this.name = u.name;
    this.old = u.image;
    this.src = u.mount;
    this.image = `${u.image}.btrfs`;
    this.mount = `${u.mount}.btrfs`;
    this.host = dirname(u.image);
  }

  ready(): void {
    if (!exists(this.image) || disks.fsType(this.image) !== 'btrfs') {
      try {
        unlinkSync(this.image);
      } catch {
        // none yet
      }
      disks.create(this.image, statSync(this.old).size, this.name, 'btrfs');
    }
    if (!disks.io.isMount(this.mount)) {
      mkdirSync(this.mount, { recursive: true });
      run(['modprobe', 'btrfs'], { check: false });
      run(['mount', '-o', disks.MOUNT_OPTIONS.btrfs, this.image, this.mount]);
    }
  }

  // Removes a half-made image (formatting failed, so not btrfs) and only that: never a copy so far, a mounted image,
  // or the live disk.
  discardUnmade(): void {
    if (isFile(this.image) && !disks.io.isMount(this.mount) && disks.fsType(this.image) !== 'btrfs')
      unlinkSync(this.image);
  }

  // The disk's files into the new image, exactly, stopped the moment the host has `floor` bytes or less free (0: no
  // watch), and then the image is dropped to give its space back; rsync's 24 (a file vanished while it copied) is fine
  // on a live pass. `seen` hears how far it got at every watch.
  async copy(del: boolean, floor: number, sleep: Sleep, seen?: Seen): Promise<void> {
    if (!disks.io.isMount(this.mount)) throw new Failed(`${this.image} is not mounted at ${this.mount}`); // never the host's disk
    const proc = spawner.copy([...COPY, ...(del ? ['--delete'] : LIVE_RATE), `${this.src}/`, `${this.mount}/`]);
    let got = 0;
    let code: number | null = null;
    const reading = proc.lines((text) => {
      const n = progressBytes(text);
      if (n !== null) got = n;
    });
    const errors = proc.errors();
    void proc.exited.then((c) => {
      code = c;
    });
    let waited = 0;
    for (;;) {
      await Promise.resolve();
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- set by proc.exited's callback above
      if (code !== null) break;
      seen?.(got, waited);
      const hostUse = disks.io.usage(this.host);
      if (floor && (hostUse === null || hostUse.avail <= floor)) {
        proc.kill();
        await proc.exited;
        this.drop();
        throw new Failed(
          `the host came down to its reserve (${(floor / 2 ** 30).toFixed(0)} GiB free): the copy was dropped`,
        );
      }
      if (waited > COPY_FOR_S) {
        proc.kill();
        await proc.exited;
        throw new Failed('the copy ran too long');
      }
      await Promise.race([sleep(WATCH_S), proc.exited]);
      waited += WATCH_S;
    }
    await reading;
    const rc = await proc.exited;
    if (rc && !(rc === 24 && !del))
      throw new Failed(`copying ${this.src} failed (${rc}): ${(await errors).slice(-300)}`);
  }

  // Gone: unmounted and deleted, its space back to the host.
  drop(): void {
    if (disks.io.isMount(this.mount)) run(['umount', '--lazy', this.mount], { check: false });
    try {
      unlinkSync(this.image);
    } catch {
      // gone already
    }
    try {
      rmdirSync(this.mount);
    } catch {
      // gone already
    }
  }
}

// The disk's agents mid-turn.
function busyAgents(cfg: Cluster, u: disks.Unit): string[] {
  return cfg.agents
    .filter((a) => u.stacks.includes(`agentlab-agent-${a.id}`) && deploy.agentBusy(cfg, a))
    .map((a) => a.id);
}

// Until every agent on the disk is idle; another live pass every CATCH_UP_S keeps the last changes small, and one more
// right before the switch.
async function waitIdle(cfg: Cluster, u: disks.Unit, s: Staged, p: Progress, sleep: Sleep): Promise<void> {
  let waited = 0;
  let sincePass = 0;
  for (let busy = busyAgents(cfg, u); busy.length; busy = busyAgents(cfg, u)) {
    if (JSON.stringify(busy) !== JSON.stringify(p.busy)) {
      p.busy = busy; // the hub says who it waits for
      save(cfg, u.name, p);
    }
    if (waited > WAIT_FOR_S) throw new Failed('its agents were not idle once in a week');
    if (sincePass >= CATCH_UP_S) {
      await move(cfg, u.name, p, 'copying', 'a catch-up pass while its agents work');
      await s.copy(false, room(cfg, u), sleep, meter(cfg, u.name, p, false));
      await move(cfg, u.name, p, 'waiting');
      sincePass = 0;
    }
    await sleep(IDLE_POLL_S);
    waited += IDLE_POLL_S;
    sincePass += IDLE_POLL_S;
  }
  await s.copy(false, room(cfg, u), sleep);
}

// With the disk's stacks stopped (seconds: only what changed since the last pass is left), the last copy, then the
// btrfs image takes the ext4 one's place -> true; false, with nothing stopped, if a turn started meanwhile or another
// agentctl change runs (the job holds agentctl's lock only for these seconds, never while it copies).
async function switchOver(cfg: Cluster, u: disks.Unit, s: Staged, p: Progress, sleep: Sleep): Promise<boolean> {
  if (busyAgents(cfg, u).length) return false;
  const fd = openLock(LOCK);
  if (fd === undefined) return swap(cfg, u, s, p, sleep); // no lock file to share (tests, not root)
  try {
    if (!tryExclusive(fd)) return false;
    record(fd, `${process.pid} storage convert (switching)\n`);
    return await swap(cfg, u, s, p, sleep);
  } finally {
    close(fd);
  }
}

async function swap(cfg: Cluster, u: disks.Unit, s: Staged, p: Progress, sleep: Sleep): Promise<boolean> {
  await move(cfg, u.name, p, 'switching');
  const { image: img, mount: mnt } = u;
  const quiet = new Plan(false);
  const running = u.stacks.filter((st) => deploy.stackContainers(cfg, st).some((c) => c.state === 'running'));
  let held: string[] = [];
  try {
    // a failure before the swap leaves the ext4 disk as it was, and the copy so far for the next attempt
    for (const st of running) await deploy.stop(cfg, st, quiet);
    await disks.waitStopped(cfg, running, sleep);
    held = disks.holders(mnt);
    if (held.length) run(['docker', 'stop', ...held]);
    run(['systemctl', 'set-property', '--runtime', unitName(u.name), 'MemoryHigh=infinity'], { check: false });
    await s.copy(true, 0, sleep); // nothing writes now
    run(['umount', s.mount]);
    await disks.unmount(mnt, img, sleep);
    replaceFile(s.image, img);
    disks.fstabBtrfs(img);
  } finally {
    await disks.bringBack(cfg, u, running, held, true, true, quiet);
    try {
      rmdirSync(s.mount);
    } catch {
      // still mounted or gone
    }
  }
  const now = disks.io.usage(mnt)?.used ?? 0;
  await move(
    cfg,
    u.name,
    p,
    'done',
    `${(p.data / 2 ** 30).toFixed(0)} GiB on ext4, ${(now / 2 ** 30).toFixed(0)} GiB on btrfs (compressed)`,
  );
  return true;
}
